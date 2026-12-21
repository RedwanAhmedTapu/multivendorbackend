// src/services/order-accounting.service.ts
//
// PHASE 2 BATCH 1C-1 — the ONE shared voucher-posting integration layer.
// Every code path that marks a payment PAID or an order DELIVERED funnels
// through here (no copy-paste per path):
//   • postEvent0aForConfirmedPayment — Event 0a (order placement escrow),
//     called by payment.service.confirmPayment / payment-gateway confirm
//     variants BEFORE the order is marked CONFIRMED/PAID (voucher failure
//     blocks confirmation; idempotency key per engine spec, so duplicate
//     webhooks post nothing).
//   • postDeliveryVoucherForVendorOrder — Events 1 / 1-COD / 2 / 13 via
//     accountingService.createDeliveryVoucher, per vendorOrder, with the
//     per-SKU VAT + per-line commission resolution from Batch 1A-2.
// Event 0b (split-funded) and Events 12 (store-credit delivery) post via the
// same engine when store-credit payments exist (no producer today — see
// Batch 1C-1 report assumptions).
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../config/prisma.ts";
import { AccountingService } from "./accounting.services.ts";
import { reverseAgentCommissionForReturnSafe } from "../modules/agent/services/agent-commission.service.ts";

const accountingService = new AccountingService();

/** The engine validates `createdBy` against a real user — resolve a platform
 *  admin once per call instead of the engine's rejected "system" sentinel. */
async function systemActorId(): Promise<string> {
  const admin = await prisma.user.findFirst({ where: { role: "ADMIN" }, select: { id: true } });
  return admin?.id ?? "system";
}

/** Event 0a — escrow held on successful online payment. Idempotent per
 *  ORDER_PLACED:gateway:orderId key; duplicate webhooks return the existing
 *  voucher (engine-level) and post nothing new. */
export async function postEvent0aForConfirmedPayment(args: {
  orderId: string;
  paymentId: string;
  customerId?: string | null;
  amount: Decimal | number;
  paymentGatewayId: string;
  createdBy?: string;
}) {
  return accountingService.createEvent0aOnlinePayment({
    orderId: args.orderId,
    customerId: args.customerId ?? undefined,
    amount: args.amount,
    paymentGatewayId: args.paymentGatewayId,
    createdBy: !args.createdBy || args.createdBy === "system" ? await systemActorId() : args.createdBy,
  });
}

export interface DeliveryVoucherItem {
  id: string;
  variantId: string;
  quantity: number;
  price: Decimal | number;
  // immutable sale-time snapshot (OrderItem columns; null = legacy line)
  taxRate?: Decimal | number | null;
  taxAmount?: Decimal | number | null;
  taxTreatment?: "STANDARD" | "ZERO" | "EXEMPT" | "LEGACY" | null;
  // PHASE 2 BATCH 1C-3A: sale-time COGS basis (null = legacy line)
  unitCost?: Decimal | number | null;
  variant?: { taxRate: Decimal | number | null; avgCost?: Decimal | number | null; product?: { categoryId: string | null } | null } | null;
}

/** Events 1 / 1-COD / 2 / 13 — delivery recognition, ONE shared function for
 *  every DELIVERED path (admin updateVendorOrderStatus, vendor updateStatus,
 *  courier-webhook cascades). Idempotent per DELIVERED:deliveryId:method:
 *  variant:orderId (engine key) — duplicate deliveries post nothing. */
export async function postDeliveryVoucherForVendorOrder(args: {
  orderId: string;
  vendorId: string;
  deliveryId: string;
  paymentMethod: "ONLINE" | "COD" | "STORE_CREDIT";
  items: DeliveryVoucherItem[];
  /** 1C-12: per-orderItem quantity scope for ONE courier consignment
   *  (multi-warehouse orders ship several consignments; each DELIVERED event
   *  must recognize only its own share). Absent = full VendorOrder scope
   *  (legacy/single-consignment behavior). */
  lineScope?: Array<{ orderItemId: string; quantity: number }>;
  shippingCost?: Decimal | number | null;
  courierCharge?: Decimal | number | null;
  discountAmount?: Decimal | number;
  platformFundedDiscount?: Decimal | number;
  deliveryDate?: Date;
  createdBy?: string;
}) {
  // resolve variant taxRate + product category for lines that arrived without it
  const items = await Promise.all(
    args.items.map(async (item) => {
      if (item.variant && (item.variant as any).avgCost !== undefined) return item;
      const v = await prisma.productVariant.findUnique({
        where: { id: item.variantId },
        select: { taxRate: true, avgCost: true, product: { select: { categoryId: true } } },
      });
      return { ...item, variant: v ?? null };
    }),
  );

  // 1C-12: apply the consignment quantity scope. The scope REPLACES each
  // line's quantity; the sale-time taxAmount snapshot covers the FULL line,
  // so a scoped line carries its proportional share (snapshot itself stays
  // immutable on OrderItem — this is per-voucher derivation only).
  const scopeByItem = new Map(
    (args.lineScope ?? []).map((s) => [s.orderItemId, s.quantity]),
  );
  const scopedItems = items.map((item) => {
    if (!args.lineScope) return item;
    const scopedQty = scopeByItem.get(item.id);
    if (scopedQty === undefined || scopedQty >= item.quantity) return item;
    const ratio = item.quantity > 0 ? new Decimal(scopedQty).dividedBy(item.quantity) : new Decimal(1);
    const scaledTax =
      item.taxAmount !== null && item.taxAmount !== undefined
        ? new Decimal(item.taxAmount).times(ratio)
        : null;
    return { ...item, quantity: scopedQty, taxAmount: scaledTax };
  });

  let itemsTotal = new Decimal(0);
  let productVat = new Decimal(0);
  let commissionBase = new Decimal(0);
  let commissionVat = new Decimal(0);
  let aitAmount = new Decimal(0);
  let cogsAmount = new Decimal(0);
  const missingAvgCost: string[] = [];
  const [vatSetting, aitEnabledSetting, aitRateSetting] = await Promise.all([
    getSetting("commission_vat_rate"),
    getSetting("ait_enabled"),
    getSetting("ait_rate"),
  ]);
  const aitEnabled = aitEnabledSetting?.value === "true";
  const aitRate = aitRateSetting ? Number(aitRateSetting.value) : 0;
  const override = vatSetting && vatSetting.value !== "same_as_line_tax"
    ? new Decimal(vatSetting.value).dividedBy(100)
    : null;
  // PHASE 2 BATCH 1C-2c: per-SKU voucher metadata (spec line_item_details)
  // Also persists commission & AIT rate snapshots so historical orders remain
  // auditable and never silently recalculate if rates change later.
  const lineDetails: Array<Record<string, unknown>> = [];
  for (const item of scopedItems) {
    const lineTotal = new Decimal(item.price).times(item.quantity);
    // The sale-time snapshot (OrderItem.taxRate/taxAmount/taxTreatment) is
    // authoritative; ProductVariant.taxRate is NOT consulted for lines that
    // carry a snapshot. Legacy lines (snapshot null) fall back to the current
    // variant rate and are marked LEGACY in the voucher details.
    const hasSnapshot = item.taxRate !== null && item.taxRate !== undefined;
    const lineTaxRate = hasSnapshot
      ? new Decimal(item.taxRate).dividedBy(100)
      : new Decimal(item.variant?.taxRate ?? 0).dividedBy(100);
    const categoryId = item.variant?.product?.categoryId ?? null;
    const resolved = await resolveRate(args.vendorId, categoryId);
    const lineCommission = lineTotal.times(resolved.rate);
    const lineAit =
      aitEnabled && Number.isFinite(aitRate) && aitRate > 0
        ? lineCommission.times(aitRate).dividedBy(100).toDecimalPlaces(2)
        : new Decimal(0);
    itemsTotal = itemsTotal.plus(lineTotal);
    // line VAT: prefer the snapshotted tax amount; legacy lines compute from
    // the current variant rate (marked LEGACY — sale-time tax not provable).
    const lineVat = hasSnapshot && item.taxAmount != null
      ? new Decimal(item.taxAmount)
      : lineTotal.times(lineTaxRate);
    productVat = productVat.plus(lineVat);
    commissionBase = commissionBase.plus(lineCommission);
    aitAmount = aitAmount.plus(lineAit);
    commissionVat = commissionVat.plus(
      override ? lineCommission.times(override) : lineCommission.times(lineTaxRate),
    );
    // COGS per line: the immutable sale-time unitCost snapshot when present
    // (Batch 1C-3A); legacy lines (no snapshot) fall back to the current
    // ProductVariant.avgCost with a loud warning — the original basis cannot
    // be proven for them.
    const hasUnitCost = item.unitCost !== null && item.unitCost !== undefined;
    const avgCost = hasUnitCost ? item.unitCost : (item.variant as any)?.avgCost;
    if (avgCost === null || avgCost === undefined || Number(avgCost) === 0) {
      missingAvgCost.push(item.variantId);
    } else {
      cogsAmount = cogsAmount.plus(new Decimal(avgCost).times(item.quantity));
    }
    lineDetails.push({
      order_item_id: item.id,
      sku_id: item.variantId,
      category_id: categoryId,
      qty: item.quantity,
      unit_price: new Decimal(item.price).toString(),
      line_base: lineTotal.toString(),
      tax: hasSnapshot ? lineVat.toString() : null,
      discount: 0, // no order-line discount column exists (order-level only)
      tax_treatment: hasSnapshot
        ? (item.taxTreatment ?? (lineTaxRate.greaterThan(0) ? "STANDARD" : "ZERO"))
        : "LEGACY",
      commission_rate: Number(resolved.rate.times(100).toFixed(2)),
      commission_rate_source: resolved.source,
      commission_amount: lineCommission.toDecimalPlaces(2).toString(),
      ait_enabled: aitEnabled,
      ait_rate: aitEnabled ? aitRate : 0,
      ait_amount: lineAit.toString(),
      net_earning: lineTotal.minus(lineCommission).minus(lineAit).toDecimalPlaces(2).toString(),
    });
  }
  if (missingAvgCost.length > 0) {
    console.warn(
      `[order-accounting] COGS WARNING: variant(s) with null/0 avgCost on order ${args.orderId} — ` +
        `COGS posted without them: ${missingAvgCost.join(", ")}. Fix ProductVariant.avgCost on the SKU master.`,
    );
  }

  const createdBy = !args.createdBy || args.createdBy === "system" ? await systemActorId() : args.createdBy;

  // K4 (2026-12-20): the delivery voucher and its CommissionRecord snapshot
  // rows commit in ONE transaction — a crash can never leave a POSTED voucher
  // without its records (or vice versa). createMany + eventKey @unique make
  // provider/webhook retries structurally idempotent.
  return prisma.$transaction(async (tx) => {
    const voucherResult: any = await accountingService.createDeliveryVoucher({
      orderId: args.orderId,
      vendorId: args.vendorId,
      deliveryId: args.deliveryId,
      lineItemDetails: lineDetails,
      paymentMethod: args.paymentMethod,
      productBase: itemsTotal,
      productVat,
      shippingBase: new Decimal(args.shippingCost ?? 0),
      shippingVat: new Decimal(0),
      commissionBase,
      commissionVat,
      aitAmount,
      courierCostBase: new Decimal(args.courierCharge ?? 0),
      courierCostVat: new Decimal(0),
      cogsAmount,
      discountAmount: args.discountAmount,
      platformFundedDiscount: args.platformFundedDiscount,
      deliveryDate: args.deliveryDate,
      createdBy,
      db: tx,
    });

    const platformVoucher = voucherResult?.platform;
    if (platformVoucher?.status === "POSTED") {
      await recordDeliveryCommissionSnapshots(tx, {
        orderId: args.orderId,
        vendorId: args.vendorId,
        voucherId: platformVoucher.id,
        lineDetails,
      });
    }
    return voucherResult;
  });
}

/** K4: CommissionRecord delivery-recognition writer.
 *  Copies the POSTED delivery voucher's per-line commission snapshot VERBATIM
 *  (rate percent, amount, source) — it never resolves commission rates and
 *  never touches vouchers, ledger entries, or vendor balances. This is a
 *  reporting/reconciliation sub-ledger only. */
export async function recordDeliveryCommissionSnapshots(
  tx: any,
  args: { orderId: string; vendorId: string; voucherId: string; lineDetails: Array<Record<string, any>> },
) {
  const skuIds = [...new Set(args.lineDetails.map((d) => d.sku_id).filter(Boolean))] as string[];
  const variants = skuIds.length
    ? await tx.productVariant.findMany({
        where: { id: { in: skuIds } },
        select: { id: true, productId: true, product: { select: { name: true } } },
      })
    : [];
  const bySku = new Map(variants.map((v: any) => [v.id, v]));

  const seen = new Map<string, number>();
  const rows: any[] = [];
  args.lineDetails.forEach((d, idx) => {
    const rate = Number(d.commission_rate);
    const amount = Number(d.commission_amount);
    if (!Number.isFinite(rate) || !Number.isFinite(amount)) return; // no commission evidence — skip, never fabricate
    const orderItemId = typeof d.order_item_id === "string" ? d.order_item_id : null;
    let keyPart = orderItemId ?? `line#${idx}`;
    const dup = seen.get(keyPart) ?? 0;
    seen.set(keyPart, dup + 1);
    if (dup > 0) keyPart = `${keyPart}#${dup}`; // deterministic per persisted array order
    const variant: any = bySku.get(d.sku_id);
    if (!variant?.productId) {
      console.warn(`[K4] commission record skipped — no product for sku ${d.sku_id} on order ${args.orderId}`);
      return;
    }
    rows.push({
      orderId: args.orderId,
      orderItemId,
      vendorId: args.vendorId,
      productId: variant.productId,
      productName: variant.product?.name ?? "",
      quantity: Number(d.qty) || 0,
      productPrice: new Decimal(d.unit_price ?? 0),
      totalAmount: new Decimal(d.line_base ?? 0),
      commissionRate: new Decimal(rate),
      commissionAmount: new Decimal(amount),
      vatOnCommission: null,
      voucherId: args.voucherId,
      eventKey: `crec:${args.voucherId}:${keyPart}`,
      rateSource: typeof d.commission_rate_source === "string" ? d.commission_rate_source : null,
      status: "RECOGNIZED",
      recognizedAt: new Date(),
    });
  });
  if (rows.length) {
    await tx.commissionRecord.createMany({ data: rows, skipDuplicates: true });
  }
}

// commission resolution reused from Batch 1A-2 (single source)
import { resolveCommissionRateForLine as resolveRate } from "./admin.order.service.ts";
import { getPlatformSetting as getSetting } from "../modules/shared/platform-settings.ts";

// ── PHASE 2 BATCH 1C-2: returns / goodwill / 0a reversal ──────────────────

/** Events 3 (full) / 4 (partial via refunded lines) — per-line VAT +
 *  commission + COGS restock, resolved with the shared per-line logic. */
type ReturnLineItem = {
  id: string; variantId: string; quantity: number; price: Decimal | number;
  returnedQty?: number; unitCost?: Decimal | number | null;
  variant?: { taxRate: Decimal | number | null; avgCost?: Decimal | number | null; product?: { categoryId: string | null } | null } | null;
};

async function loadVendorReturnItems(vendorReturnId: string, db: any): Promise<ReturnLineItem[]> {
  const vr = await db.vendorReturn.findUnique({
    where: { id: vendorReturnId },
    include: {
      items: {
        include: {
          orderItem: { select: { price: true, unitCost: true, taxRate: true, taxTreatment: true } },
          variant: { select: { taxRate: true, product: { select: { categoryId: true } } } },
        },
      },
    },
  });
  if (!vr || vr.items.length === 0) throw new Error("Linked VendorReturn has no items");
  return vr.items.map((ri: any) => ({
    id: ri.orderItemId,
    variantId: ri.variantId,
    quantity: ri.orderItem.quantity, // shipped/sold quantity (for the shipped-qty guard)
    price: ri.orderItem.price,
    returnedQty: ri.quantity, // actual returned quantity from the VendorReturnItem
    unitCost: ri.orderItem.unitCost,
    // PHASE 2 BATCH 1C-6A: the return voucher needs the SALE-TIME tax
    // snapshot and the variant's categoryId — without them the VAT reversal
    // leg is dropped entirely (rate resolved as 0) and the commission
    // resolver cannot reach VENDOR_CATEGORY / CATEGORY levels. The
    // OrderItem snapshot is authoritative; snapshot-less legacy lines fall
    // back to the current variant rate.
    variant: {
      taxRate: ri.orderItem.taxRate ?? ri.variant?.taxRate ?? null,
      product: { categoryId: ri.variant?.product?.categoryId ?? null },
    },
  }));
}

async function loadDeliverySnapshotMap(orderId: string | undefined, vendorId: string, db: any) {
  const map = new Map<string, { commissionRate: number; aitEnabled: boolean; aitRate: number }>();
  if (!orderId) return map;
  const deliveryVouchers = await db.voucher.findMany({
    where: { orderId, vendorId, eventTrigger: "DELIVERED", entityType: "ADMIN", status: "POSTED" },
    select: { lineItemDetails: true },
  });
  for (const v of deliveryVouchers) {
    if (!Array.isArray(v.lineItemDetails)) continue;
    for (const d of v.lineItemDetails as Array<Record<string, any>>) {
      if (typeof d.commission_rate === "number") {
        const key = String(d.order_item_id ?? d.sku_id ?? "");
        if (key) {
          map.set(key, {
            commissionRate: d.commission_rate,
            aitEnabled: Boolean(d.ait_enabled),
            aitRate: typeof d.ait_rate === "number" ? d.ait_rate : 0,
          });
        }
      }
    }
  }
  return map;
}

async function sumReturnAmounts(items: ReturnLineItem[], vendorId: string, orderId?: string, db: any = prisma) {
  let productBase = new Decimal(0); let productVat = new Decimal(0);
  let commissionBase = new Decimal(0); let commissionVat = new Decimal(0);
  let aitAmount = new Decimal(0);
  let cogsToRestore = new Decimal(0);
  // K4 Phase 2b: per-item commission breakdown — identical math to the totals
  // above (same lineCommission values), exposed so the CommissionRecord
  // reversal writer and the voucher's lineItemDetails can allocate the
  // POSTED commissionBase without re-resolving anything.
  const perItem: Array<{ orderItemId: string; returnedQty: number; commission: Decimal; commissionVat: Decimal }> = [];
  const [snapshotMap, aitEnabledSetting, aitRateSetting] = await Promise.all([
    loadDeliverySnapshotMap(orderId, vendorId, db),
    getSetting("ait_enabled"),
    getSetting("ait_rate"),
  ]);
  const fallbackAitEnabled = aitEnabledSetting?.value === "true";
  const fallbackAitRate = aitRateSetting ? Number(aitRateSetting.value) : 0;

  for (const item of items) {
    const returnedQty = item.returnedQty ?? item.quantity;
    const lineTotal = new Decimal(item.price).times(returnedQty);
    const lineTaxRate = new Decimal(item.variant?.taxRate ?? 0).dividedBy(100);
    const snap = snapshotMap.get(item.id) ?? snapshotMap.get(item.variantId);
    const commFraction = snap
      ? new Decimal(snap.commissionRate).dividedBy(100)
      : (await resolveRate(vendorId, item.variant?.product?.categoryId ?? null)).rate;
    const lineCommission = lineTotal.times(commFraction);
    const itemAitEnabled = snap ? snap.aitEnabled : fallbackAitEnabled;
    const itemAitRate = snap ? snap.aitRate : fallbackAitRate;
    const lineAit =
      itemAitEnabled && Number.isFinite(itemAitRate) && itemAitRate > 0
        ? lineCommission.times(itemAitRate).dividedBy(100).toDecimalPlaces(2)
        : new Decimal(0);
    productBase = productBase.plus(lineTotal);
    productVat = productVat.plus(lineTotal.times(lineTaxRate));
    commissionBase = commissionBase.plus(lineCommission);
    const lineCommissionVat = lineCommission.times(lineTaxRate);
    commissionVat = commissionVat.plus(lineCommissionVat);
    perItem.push({ orderItemId: item.id, returnedQty, commission: lineCommission, commissionVat: lineCommissionVat });
    aitAmount = aitAmount.plus(lineAit);
    // PHASE 2 BATCH 1C-3A (F1): refund COGS reverses the SALE-TIME basis —
    // OrderItem.unitCost snapshot. Legacy lines (no snapshot) fall back to the
    // current variant avgCost with a loud warning (basis unprovable).
    const hasUnitCost = item.unitCost !== null && item.unitCost !== undefined;
    const avgCost = hasUnitCost ? item.unitCost : (item.variant as any)?.avgCost;
    if (hasUnitCost || (avgCost !== null && avgCost !== undefined && Number(avgCost) > 0)) {
      if (!hasUnitCost) console.warn(`[order-accounting] refund COGS WARNING: item ${item.id} has no unitCost snapshot — using CURRENT avgCost ${avgCost} (legacy; basis unprovable).`);
      cogsToRestore = cogsToRestore.plus(new Decimal(avgCost).times(returnedQty));
    } else {
      console.warn(`[order-accounting] COGS WARNING: variant ${item.variantId} has null/0 avgCost — return COGS not restored for it.`);
    }
  }
  return { productBase, productVat, commissionBase, commissionVat, aitAmount, cogsToRestore, perItem };
}

/** Read-only settlement preview for a CONFIRMED VendorReturn: the exact
 *  amounts the return voucher would reverse, and `settlement` = the amount
 *  the customer is owed for those goods (product base + VAT; delivery
 *  charges and PG fees are non-refundable by policy). Used to validate a
 *  refund's amount BEFORE any voucher is posted. */
export async function previewReturnSettlement(vendorReturnId: string, db: any = prisma) {
  const items = await loadVendorReturnItems(vendorReturnId, db);
  const vr = await db.vendorReturn.findUnique({ where: { id: vendorReturnId }, select: { vendorId: true, vendorOrderId: true, vendorOrder: { select: { orderId: true } } } });
  const amounts = await sumReturnAmounts(items, vr!.vendorId, vr?.vendorOrder?.orderId, db);
  return { ...amounts, settlement: amounts.productBase.plus(amounts.productVat), vendorId: vr!.vendorId, vendorOrderId: vr!.vendorOrderId };
}

/** K4 Phase 2b — CommissionRecord reversal writer for a POSTED return voucher.
 *  The voucher's commissionBase is the authoritative reversal target; original
 *  RECOGNIZED rows stay immutable and each reversal is a separate REVERSED row
 *  linked via reversesRecordId. Per item: quantity allocates oldest-first
 *  (createdAt ASC) capped by remaining quantity; amount is proportional to each
 *  record's remaining per-unit commission, capped by remaining amount. Any
 *  voucher commission that cannot be allocated against recognized records is
 *  returned as an explicit exception — never fabricated into zero-qty rows and
 *  never silently discarded. Reporting-only: no voucher/ledger/wallet writes. */
export async function recordReturnCommissionReversals(
  db: any,
  args: {
    orderId: string;
    vendorId: string;
    voucherId: string;
    commissionBase: Decimal | number;
    perItem: Array<{ orderItemId: string; returnedQty: number; commission: Decimal | number }>;
  },
) {
  const itemIds = [...new Set(args.perItem.map((p) => p.orderItemId))];
  const empty = { written: 0, exceptions: [] as Array<{ orderItemId: string; amount: string }>, skippedLegacy: [] as string[] };
  if (!itemIds.length) return empty;

  const all = await db.commissionRecord.findMany({
    where: { orderItemId: { in: itemIds } },
    orderBy: { createdAt: "asc" },
  });
  const sourcesByItem = new Map<string, any[]>();
  const usedByRecord = new Map<string, { qty: number; amount: Decimal }>();
  for (const r of all) {
    if (r.status === "REVERSED") {
      if (!r.reversesRecordId) continue;
      const u = usedByRecord.get(r.reversesRecordId) ?? { qty: 0, amount: new Decimal(0) };
      u.qty += Number(r.quantity) || 0;
      u.amount = u.amount.plus(new Decimal(r.commissionAmount?.toString?.() ?? r.commissionAmount ?? 0).abs());
      usedByRecord.set(r.reversesRecordId, u);
      continue;
    }
    const list = sourcesByItem.get(r.orderItemId) ?? [];
    list.push(r);
    sourcesByItem.set(r.orderItemId, list);
  }

  const rows: any[] = [];
  const exceptions: Array<{ orderItemId: string; amount: string }> = [];
  const skippedLegacy: string[] = [];
  // headroom per pending row for voucher-level paise residual distribution
  const headroom: Decimal[] = [];

  for (const p of args.perItem) {
    const sources = (sourcesByItem.get(p.orderItemId) ?? []).map((r) => {
      const used = usedByRecord.get(r.id) ?? { qty: 0, amount: new Decimal(0) };
      const remQty = Math.max(0, (Number(r.quantity) || 0) - used.qty);
      const remAmt = Decimal.max(new Decimal(0), new Decimal(r.commissionAmount?.toString?.() ?? r.commissionAmount ?? 0).minus(used.amount));
      return { r, remQty, remAmt };
    }).filter((s) => s.remQty > 0);
    if (!sources.length) {
      if (new Decimal(p.commission).greaterThan(0)) {
        skippedLegacy.push(p.orderItemId);
        exceptions.push({ orderItemId: p.orderItemId, amount: new Decimal(p.commission).toDecimalPlaces(2).toString() });
      }
      continue;
    }

    // 1) quantity allocation, oldest-first
    let qLeft = p.returnedQty;
    const alloc: Array<{ s: (typeof sources)[number]; qty: number }> = [];
    for (const s of sources) {
      if (qLeft <= 0) break;
      const qty = Math.min(s.remQty, qLeft);
      if (qty > 0) { alloc.push({ s, qty }); qLeft -= qty; }
    }
    if (qLeft > 0) {
      console.warn(`[K4] return commission reversal: item ${p.orderItemId} on voucher ${args.voucherId} returned qty ${p.returnedQty} exceeds recognized qty — excess ${qLeft} unallocated`);
      exceptions.push({ orderItemId: p.orderItemId, amount: new Decimal(p.commission).times(qLeft).dividedBy(p.returnedQty || 1).toDecimalPlaces(2).toString() });
    }

    // 2) amount allocation — proportional to deserved (allocQty × remAmt/remQty),
    //    sequential caps at remAmt; unallocated remainder is an exception.
    const deserved = alloc.map(({ s, qty }) => ({ s, qty, d: new Decimal(s.remAmt).times(qty).dividedBy(s.remQty) }));
    const D = deserved.reduce((t, x) => t.plus(x.d), new Decimal(0));
    let aLeft = new Decimal(p.commission);
    const shares: Array<{ s: (typeof sources)[number]; qty: number; amount: Decimal }> = [];
    if (D.greaterThan(0) && aLeft.greaterThan(0)) {
      let dLeft = D;
      for (let i = 0; i < deserved.length; i++) {
        const x = deserved[i];
        const entitled = i === deserved.length - 1
          ? aLeft
          : aLeft.times(x.d).dividedBy(dLeft);
        const share = Decimal.min(entitled, x.s.remAmt);
        shares.push({ s: x.s, qty: x.qty, amount: share });
        aLeft = aLeft.minus(share);
        dLeft = dLeft.minus(x.d);
        if (aLeft.lessThanOrEqualTo(0)) break;
      }
    }
    if (aLeft.greaterThan(0)) {
      exceptions.push({ orderItemId: p.orderItemId, amount: aLeft.toDecimalPlaces(2).toString() });
    }

    // 3) currency rounding — round each share to 2dp, then distribute the
    //    item's rounding drift across its rows respecting remAmt headroom
    //    (positive drift) or non-negative amounts (negative drift). Any drift
    //    that cannot be placed folds into the item's exception — caps hold.
    const rounded = shares.map((sh) => ({ ...sh, amount: sh.amount.toDecimalPlaces(2) }));
    const unroundedSum = shares.reduce((t, sh) => t.plus(sh.amount), new Decimal(0));
    let drift = unroundedSum.toDecimalPlaces(2).minus(rounded.reduce((t, sh) => t.plus(sh.amount), new Decimal(0)));
    for (let i = rounded.length - 1; i >= 0 && !drift.isZero(); i--) {
      const row = rounded[i];
      const step = drift.isPositive()
        ? Decimal.min(drift, row.s.remAmt.minus(row.amount))
        : Decimal.min(drift.abs(), row.amount).times(-1);
      if (step.isZero()) continue;
      row.amount = row.amount.plus(step);
      drift = drift.minus(step);
    }
    // aLeft was already pushed as this item's exception above; only stray
    // rounding drift that could not be placed needs merging in.
    const strayDrift = drift.abs();
    if (strayDrift.greaterThan(0)) {
      const prior = exceptions.filter((e) => e.orderItemId === p.orderItemId);
      const priorSum = prior.reduce((t, e) => t.plus(e.amount), new Decimal(0));
      for (const e of prior) exceptions.splice(exceptions.indexOf(e), 1);
      exceptions.push({
        orderItemId: p.orderItemId,
        amount: priorSum.plus(strayDrift).toDecimalPlaces(2).toString(),
      });
    }

    for (const sh of rounded) {
      const src = sh.s.r;
      rows.push({
        orderId: args.orderId,
        orderItemId: p.orderItemId,
        vendorId: args.vendorId,
        productId: src.productId,
        productName: src.productName,
        quantity: sh.qty,
        productPrice: new Decimal(src.productPrice?.toString?.() ?? src.productPrice ?? 0),
        totalAmount: new Decimal(src.productPrice?.toString?.() ?? src.productPrice ?? 0).times(sh.qty),
        commissionRate: new Decimal(src.commissionRate?.toString?.() ?? src.commissionRate ?? 0),
        commissionAmount: sh.amount.negated(),
        vatOnCommission: null,
        voucherId: args.voucherId,
        eventKey: `crev:${args.voucherId}:${p.orderItemId}`,
        rateSource: src.rateSource ?? null,
        status: "REVERSED",
        recognizedAt: new Date(),
        reversedAt: new Date(),
        reversesRecordId: src.id,
      });
      headroom.push(sh.s.remAmt.minus(sh.amount));
    }
  }

  // 4) voucher-level paise reconciliation — rows must sum to
  //    commissionBase MINUS the already-quantified exceptions (unallocatable
  //    commission is reported, never pushed into rows). Only rounding drift
  //    remains to distribute; leftovers fold into exceptions.
  const voucherTarget = new Decimal(args.commissionBase).toDecimalPlaces(2);
  const exceptionTotal = exceptions.reduce((t, e) => t.plus(e.amount), new Decimal(0));
  const expectedRowsTotal = voucherTarget.minus(exceptionTotal);
  let voucherAllocated = rows.reduce((t, r) => t.plus(new Decimal(r.commissionAmount).abs()), new Decimal(0));
  let drift = expectedRowsTotal.minus(voucherAllocated);
  for (let i = rows.length - 1; i >= 0 && !drift.isZero(); i--) {
    // drift > 0 → need MORE reversal magnitude; commissionAmount is stored
    // negative, so a positive magnitude step subtracts from it.
    const cur = new Decimal(rows[i].commissionAmount).abs();
    const step = drift.isPositive()
      ? Decimal.min(drift, headroom[i])
      : Decimal.min(drift.abs(), cur).times(-1);
    if (step.isZero()) continue;
    rows[i].commissionAmount = new Decimal(rows[i].commissionAmount).minus(step);
    if (step.isPositive()) headroom[i] = headroom[i].minus(step);
    drift = drift.minus(step);
  }
  if (!drift.isZero()) {
    const lastItem = args.perItem[args.perItem.length - 1]?.orderItemId ?? "unknown";
    exceptions.push({ orderItemId: lastItem, amount: drift.abs().toDecimalPlaces(2).toString() });
    console.warn(`[K4] return commission reversal voucher-level unreconciled amount ${drift.abs().toString()} on voucher ${args.voucherId}`);
  }

  if (rows.length) {
    await db.commissionRecord.createMany({ data: rows, skipDuplicates: true });
  }
  if (exceptions.length || skippedLegacy.length) {
    console.warn(`[K4] return commission reversal exceptions on voucher ${args.voucherId}:`, JSON.stringify({ exceptions, skippedLegacy }));
  }
  return { written: rows.length, exceptions, skippedLegacy };
}

export async function postReturnVoucherForOrder(args: {
  orderId: string; vendorId: string; returnId: string;
  items: { id: string; variantId: string; quantity: number; price: Decimal | number; returnedQty?: number; unitCost?: Decimal | number | null;
    variant?: { taxRate: Decimal | number | null; avgCost?: Decimal | number | null; product?: { categoryId: string | null } | null } | null }[];
  paymentMethod: "ONLINE" | "COD" | "STORE_CREDIT";
  refundAmount?: Decimal | number; // partial when < itemsTotal
  vendorReturnId?: string; // PHASE 2 BATCH 1C-5B: quantity-based accounting from a linked VendorReturn
  createdBy?: string;
  db?: any; // caller-owned transaction client — voucher + payable writes join it
}) {
  // per-vendor COA is lazily seeded (idempotent per name) before any posting
  await accountingService.seedVendorCOA(args.vendorId, await systemActorId());
  const pdb: any = args.db ?? prisma;
  let items: ReturnLineItem[] = [];
  if (args.vendorReturnId) {
    // PHASE 2 BATCH 1C-5B: quantity-based return accounting from the persistent
    // VendorReturnItem rows (E1 follow-up). Legacy `args.items` is ignored —
    // returned quantities come from the confirmed physical return.
    items = await loadVendorReturnItems(args.vendorReturnId, pdb);
  } else {
    items = await Promise.all(args.items.map(async (item) => {
      if (item.variant) return item;
      const v = await prisma.productVariant.findUnique({
        where: { id: item.variantId },
        select: { taxRate: true, avgCost: true, product: { select: { categoryId: true } } },
      });
      return { ...item, variant: v ?? null };
    }));
  }
  // PHASE 2 BATCH 1C-5B: transaction-safe quantity validation — total returned
  // per OrderItem across ALL CONFIRMED returns (including this one) must never
  // exceed the shipped/sold quantity. FOR UPDATE on the vendor_orders row
  // serializes concurrent returns for the same vendor order. When the caller
  // owns the transaction the guard runs on its client directly (the caller's
  // tx already holds the row locks until commit).
  if (args.vendorReturnId) {
    const guard = async (q: any) => {
      const voId = (await q.vendorReturn.findUnique({ where: { id: args.vendorReturnId! }, select: { vendorOrderId: true } }))!.vendorOrderId;
      await q.$executeRaw`SELECT "id" FROM "vendor_orders" WHERE "id" = ${voId} FOR UPDATE`;
      for (const item of items) {
        if (item.returnedQty === undefined || item.returnedQty <= 0) {
          throw new Error(`Invalid returned quantity for item ${item.id}: ${item.returnedQty}`);
        }
        const prior = await q.vendorReturnItem.aggregate({
          where: { orderItemId: item.id, return: { vendorOrderId: voId, status: "CONFIRMED", id: { not: args.vendorReturnId } } },
          _sum: { quantity: true },
        });
        const alreadyReturned = prior._sum.quantity ?? 0;
        if (alreadyReturned + item.returnedQty > item.quantity) {
          throw new Error(
            `Return quantity exceeds shipped quantity for item ${item.id}: shipped ${item.quantity}, already returned ${alreadyReturned}, requested ${item.returnedQty}`,
          );
        }
      }
    };
    if (args.db) await guard(pdb);
    else await prisma.$transaction((tx) => guard(tx));
  }
  const { productBase, productVat, commissionBase, commissionVat, aitAmount, cogsToRestore, perItem } = await sumReturnAmounts(items, args.vendorId, args.orderId, pdb);
  const isPartial = args.refundAmount !== undefined && new Decimal(args.refundAmount).lessThan(productBase);
  // PHASE 2 BATCH 1C-3A + 1C-5B: COGS reversal uses the sale-time unitCost
  // snapshot × actual returned quantity. The financial refund amount is a
  // SEPARATE concept (recorded on the Refund row) and does NOT scale COGS.
  const voucherResult = await accountingService.createReturnVoucher({
    orderId: args.orderId, returnId: args.returnId, vendorId: args.vendorId,
    lineItemId: isPartial ? `partial:${args.returnId}` : undefined,
    productBase, productVat, commissionBase, commissionVat, aitAmount, cogsToRestore,
    refundMethod: args.paymentMethod === "COD" ? "PG" : "PG",
    createdBy: args.createdBy ?? (await systemActorId()),
    db: args.db,
    // K4 Phase 2b: persist the per-item commission breakdown on the voucher so
    // the admin reconciliation report can compare voucher commissionBase
    // against CommissionRecord reversals without re-resolving rates.
    lineItemDetails: {
      commissionReversal: perItem.map((p) => ({
        order_item_id: p.orderItemId,
        returned_qty: p.returnedQty,
        commission: p.commission.toString(),
        commission_vat: p.commissionVat.toString(),
      })),
    },
  });
  // K4 Phase 2b: CommissionRecord reversal rows share the caller's transaction
  // and are written only for a POSTED platform voucher (same convention as the
  // delivery writer). Reporting sub-ledger only — no financial side effects.
  const platformVoucher = (voucherResult as any)?.platform;
  if (platformVoucher?.status === "POSTED" && platformVoucher?.id) {
    await recordReturnCommissionReversals(pdb, {
      orderId: args.orderId,
      vendorId: args.vendorId,
      voucherId: platformVoucher.id,
      commissionBase,
      perItem,
    });
  }
  return voucherResult;
}

// PHASE 2 BATCH 1C-5D — VendorReturn consumption for refunds.
// A refund CONSUMES the order's unconsumed CONFIRMED VendorReturns and posts
// ONE Event 3/4 voucher PER consumed return, keyed `vret:{vendorReturnId}` so
// the engine's unique idempotencyKey makes double consumption structurally
// impossible: any later refund that links an already-posted return produces
// the SAME key and is an engine-level no-op. Consumption rules:
//   - claim = SELECT … FOR UPDATE on vendor_returns rows where refundId IS
//     NULL (or already this refund — crash-safe retry), then refundId set;
//     rows claimed by ANOTHER refund drop out on re-evaluation, so two
//     concurrent refunds can never consume the same return;
//   - only SUCCESS paths call this — FAILED/PROCESSING refunds never claim,
//     so the physical return stays available for a later valid refund;
//   - a refund may consume MULTIPLE returns (one voucher each) and a vendor
//     order with no confirmed return gets NO voucher (no goods came back).
export async function consumeVendorReturnsForRefund(args: {
  orderId: string;
  refundId: string;
  paymentMethod: "COD" | "ONLINE" | "STORE_CREDIT";
  refundAmount: Decimal | number;
  createdBy?: string;
  db?: any; // caller-owned transaction client: claim + vouchers + payable sync commit or roll back together
}) {
  const order = await (args.db ?? prisma).order.findUnique({
    where: { id: args.orderId },
    include: { vendorOrders: { select: { id: true, vendorId: true, items: true } } },
  });
  if (!order) throw new Error("Order not found for return consumption");

  const consumed: Array<{ vendorReturnId: string; vendorId: string }> = [];
  const db: any = args.db ?? prisma;
  for (const vo of order.vendorOrders) {
    // When the caller owns the transaction the claim runs on its client
    // directly (Prisma strips $transaction from tx clients); the FOR UPDATE
    // + guarded update still serialize against concurrent refunds because
    // the caller's transaction holds the row locks until commit.
    const claim = async (q: any) => {
      const rows = await q.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "vendor_returns"
        WHERE "vendorOrderId" = ${vo.id}
          AND "status" = 'CONFIRMED'
          AND ("refundId" IS NULL OR "refundId" = ${args.refundId})
        FOR UPDATE`;
      if (rows.length === 0) return [];
      await q.vendorReturn.updateMany({
        where: { id: { in: rows.map((r: { id: string }) => r.id) } },
        data: { refundId: args.refundId },
      });
      return rows;
    };
    const rows = args.db
      ? await claim(db)
      : await prisma.$transaction((tx) => claim(tx));
    for (const vr of rows) {
      await postReturnVoucherForOrder({
        orderId: args.orderId,
        vendorId: vo.vendorId,
        returnId: `vret:${vr.id}`,
        items: vo.items,
        paymentMethod: args.paymentMethod,
        refundAmount: args.refundAmount,
        vendorReturnId: vr.id,
        createdBy: args.createdBy,
        db,
      });
      // Agent commission reversal (docs/agent-system-plan.md §5.2): idempotent
      // per (commission, return); never throws into the refund flow.
      await reverseAgentCommissionForReturnSafe(vr.id);
      consumed.push({ vendorReturnId: vr.id, vendorId: vo.vendorId });
    }
  }
  return consumed;
}

/** Event 5 — platform goodwill refund (platform expense, no vendor entry). */
export async function postGoodwillRefundVoucher(args: {
  orderId: string; refundId: string; amount: Decimal | number; refundMethod?: "PG" | "WALLET"; createdBy?: string;
}) {
  return accountingService.createGoodwillRefundVoucher({
    orderId: args.orderId, refundId: args.refundId, amount: args.amount,
    refundMethod: args.refundMethod, createdBy: args.createdBy ?? (await systemActorId()),
  });
}

/** Reverse the Event 0a escrow voucher for a paid order (paid pre-delivery
 *  cancel). Idempotent: no POSTED 0a voucher → no-op. The ledger actor stays
 *  the system user (the audit FK must point at a real platform user); the
 *  real initiator is recorded on the audit row (11.4). */
export async function reverseEvent0aForOrder(orderId: string, reason: string, initiatorUserId?: string) {
  const v0a = await prisma.voucher.findFirst({
    where: { eventTrigger: "ORDER_PLACED", orderId, status: "POSTED" },
    select: { id: true },
  });
  if (!v0a) return { reversed: false, reason: "no posted Event 0a voucher" };
  await accountingService.performVoucherReversal(v0a.id, reason, {
    actorUserId: await systemActorId(),
    initiatorUserId: initiatorUserId ?? null,
    source: "ORDER_CANCEL",
  });
  return { reversed: true, voucherId: v0a.id };
}

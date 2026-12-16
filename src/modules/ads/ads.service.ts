// src/modules/ads/ads.service.ts
//
// Advertisement system: vendor ad campaigns (PRODUCT / STORE / BANNER),
// FIXED_DURATION purchases and CPC wallet billing, admin review/priority,
// public serving and click charging.
//
// Financial rules (server-side only — clients never send prices/charges):
//   - FIXED_DURATION: vendor submits → PENDING_REVIEW → admin approves →
//     PAYMENT_PENDING → verified gateway payment → ACTIVE with startAt=paidAt.
//   - CPC: vendor submits → PENDING_REVIEW → admin approves → wallet must
//     cover at least one click (bidCpc) → ACTIVE; each valid click debits the
//     wallet atomically (conditional balance>=amount update) and writes an
//     AdWalletTxn(AD_SPEND) + AdClick + AdDailyStat row.
//   - manualPriority (admin) overrides automatic serve order per placement.

import { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma.ts";
import { createNotification, notifyAdmins, notifyVendor } from "../../lib/notify.ts";

const db = prisma as any;

// ── constants ────────────────────────────────────────────────────────────
export const AD_TYPES = ["PRODUCT", "STORE", "BANNER"] as const;
export const BILLING_MODELS = ["FIXED_DURATION", "CPC"] as const;
export const DESTINATION_TYPES = ["PRODUCT", "STORE", "CAMPAIGN_PAGE", "EXTERNAL"] as const;
/** Statuses in which a vendor may still edit/withdraw. */
const VENDOR_EDITABLE = ["DRAFT", "REJECTED"];
/** Statuses that may serve. */
const SERVABLE = ["ACTIVE"];

const DEC = (v: unknown) => new Prisma.Decimal(String(v ?? 0));

function httpError(status: number, message: string) {
  const e: any = new Error(message);
  e.status = status;
  return e;
}

// ── shared helpers ───────────────────────────────────────────────────────
async function getPlacement(placement: string) {
  return db.adPlacementConfig.findUnique({ where: { placement } });
}

async function getPackage(packageId: string) {
  return db.adPackage.findUnique({ where: { id: packageId } });
}

/** CPC bounds live in the Setting table (key "ads.cpc") so admins can tune
 *  them without a deploy. Missing/invalid → safe defaults. */
export async function getCpcConfig() {
  const row = await db.setting.findUnique({ where: { key: "ads.cpc" } });
  const v = (row?.value ?? {}) as Record<string, unknown>;
  const num = (x: unknown, d: number) => (Number.isFinite(Number(x)) && Number(x) > 0 ? Number(x) : d);
  return {
    minCpc: num(v.minCpc, 5),
    maxCpc: num(v.maxCpc, 500),
    recommendedCpc: num(v.recommendedCpc, 20),
    defaultDailyBudget: num(v.defaultDailyBudget, 500),
  };
}

async function assertVendorOwnsProducts(vendorId: string, productIds: string[]) {
  if (!productIds.length) return;
  const count = await db.product.count({
    where: { id: { in: productIds }, vendorId, isDeleted: false, deletedAt: null },
  });
  if (count !== productIds.length) throw httpError(403, "One or more products do not belong to your store");
}

/** Idempotent seed: default placements so the storefront slots and the
 *  vendor form have somewhere to serve. Runs once at server start; existing
 *  admin edits are never overwritten. */
const DEFAULT_PLACEMENTS = [
  { placement: "HOME_SPONSORED_PRODUCTS", label: "Homepage · Sponsored products", adTypes: ["PRODUCT"], maxSlots: 24, sortOrder: 1 },
  { placement: "HOME_FEATURED_STORES", label: "Homepage · Featured stores", adTypes: ["STORE"], maxSlots: 8, sortOrder: 2 },
  { placement: "HOME_BANNERS", label: "Homepage · Banner ads", adTypes: ["BANNER"], maxSlots: 4, sortOrder: 3 },
  { placement: "CATEGORY_SPONSORED_PRODUCTS", label: "Category page · Sponsored products", adTypes: ["PRODUCT"], maxSlots: 12, sortOrder: 4 },
  { placement: "CATEGORY_FEATURED_STORES", label: "Category page · Featured stores", adTypes: ["STORE"], maxSlots: 4, sortOrder: 5 },
  { placement: "SEARCH_SPONSORED_PRODUCTS", label: "Search / products · Sponsored products", adTypes: ["PRODUCT"], maxSlots: 12, sortOrder: 6 },
];

export async function ensureDefaultAdConfig() {
  try {
    for (const p of DEFAULT_PLACEMENTS) {
      await db.adPlacementConfig.upsert({
        where: { placement: p.placement },
        create: p,
        update: {},
      });
    }
  } catch {
    // Table may not exist yet (migration pending) — non-fatal at boot.
  }
}

// ── wallet ───────────────────────────────────────────────────────────────
export async function getOrCreateWallet(vendorId: string) {
  return db.vendorAdWallet.upsert({
    where: { vendorId },
    create: { vendorId },
    update: {},
  });
}

/** Credit a verified top-up exactly once (idempotent on idempotencyKey). */
export async function creditWalletTopup(tx: any, args: {
  vendorId: string; amount: Prisma.Decimal | number | string;
  idempotencyKey: string; topupPaymentId?: string; note?: string;
}) {
  const amount = DEC(args.amount);
  const wallet = await tx.vendorAdWallet.upsert({
    where: { vendorId: args.vendorId },
    create: { vendorId: args.vendorId, balance: amount },
    update: { balance: { increment: amount } },
  });
  // Re-read for balanceAfter inside the same tx.
  const fresh = await tx.vendorAdWallet.findUnique({ where: { id: wallet.id } });
  try {
    await tx.vendorAdWalletTxn.create({
      data: {
        walletId: wallet.id,
        vendorId: args.vendorId,
        type: "TOPUP",
        amount,
        balanceAfter: fresh.balance,
        idempotencyKey: args.idempotencyKey,
        adTopupPaymentId: args.topupPaymentId,
        note: args.note,
      },
    });
  } catch (e: any) {
    if (e?.code === "P2002") return { credited: false as const };
    throw e;
  }
  return { credited: true as const, balance: fresh.balance };
}

/** Atomic CPC debit. Returns false when balance is insufficient — never negative. */
export async function debitWalletForClick(tx: any, args: {
  vendorId: string; amount: Prisma.Decimal | number | string;
  idempotencyKey: string; adCampaignId: string; adClickId?: string; note?: string;
}) {
  const amount = DEC(args.amount);
  const wallet = await tx.vendorAdWallet.findUnique({ where: { vendorId: args.vendorId } });
  if (!wallet || DEC(wallet.balance).lessThan(amount)) return { debited: false as const };
  const res = await tx.vendorAdWallet.updateMany({
    where: { id: wallet.id, balance: { gte: amount } },
    data: { balance: { decrement: amount } },
  });
  if (res.count !== 1) return { debited: false as const };
  const fresh = await tx.vendorAdWallet.findUnique({ where: { id: wallet.id } });
  try {
    await tx.vendorAdWalletTxn.create({
      data: {
        walletId: wallet.id,
        vendorId: args.vendorId,
        type: "AD_SPEND",
        amount,
        balanceAfter: fresh.balance,
        idempotencyKey: args.idempotencyKey,
        adCampaignId: args.adCampaignId,
        adClickId: args.adClickId,
        note: args.note,
      },
    });
  } catch (e: any) {
    if (e?.code === "P2002") return { debited: false as const };
    throw e;
  }
  return { debited: true as const, balance: fresh.balance };
}

// ── vendor: campaigns ────────────────────────────────────────────────────
export async function vendorListAds(vendorId: string, query: { status?: string; page?: number; limit?: number }) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const where: any = { vendorId };
  if (query.status) where.status = query.status;
  const [items, total] = await Promise.all([
    db.adCampaign.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * limit,
      take: limit,
      include: {
        package: { select: { name: true, durationDays: true, price: true } },
        products: { include: { product: { select: { id: true, name: true, images: { select: { url: true }, orderBy: { sortOrder: "asc" }, take: 1 } } } } },
        purchasePayments: { orderBy: { createdAt: "desc" }, take: 1, select: { id: true, status: true, amount: true, gateway: true, paidAt: true } },
        _count: { select: { clicks: true } },
      },
    }),
    db.adCampaign.count({ where }),
  ]);
  return { items, total, page, limit };
}

export async function vendorGetAd(vendorId: string, id: string) {
  const ad = await db.adCampaign.findFirst({
    where: { id, vendorId },
    include: {
      package: true,
      products: { include: { product: { select: { id: true, name: true, approvalStatus: true, isDeleted: true, images: { select: { url: true }, orderBy: { sortOrder: "asc" }, take: 1 } } } } },
      purchasePayments: { orderBy: { createdAt: "desc" } },
      dailyStats: { orderBy: { date: "desc" }, take: 30 },
    },
  });
  if (!ad) throw httpError(404, "Not found");
  return ad;
}

async function validateAdInput(input: any, vendorId: string) {
  const type = String(input.type || "");
  const billingModel = String(input.billingModel || "");
  if (!AD_TYPES.includes(type as any)) throw httpError(400, "Invalid ad type");
  if (!BILLING_MODELS.includes(billingModel as any)) throw httpError(400, "Invalid billing model");

  const placementKey = String(input.placement || "").trim();
  const placement = await getPlacement(placementKey);
  if (!placement || !placement.isActive) throw httpError(400, "Placement is not available");
  if (placement.adTypes?.length && !placement.adTypes.includes(type)) {
    throw httpError(400, `Placement does not accept ${type} ads`);
  }

  const productIds: string[] = Array.isArray(input.productIds) ? input.productIds.map(String) : [];
  if (type === "PRODUCT") {
    if (!productIds.length) throw httpError(400, "Select at least one product");
    await assertVendorOwnsProducts(vendorId, productIds);
  }
  if (type === "BANNER" && !String(input.bannerImage || "").trim()) {
    throw httpError(400, "Banner image is required");
  }

  let packageId: string | null = null;
  let durationDays: number | null = null;
  if (billingModel === "FIXED_DURATION") {
    if (!input.packageId) throw httpError(400, "Select a duration package");
    const pkg = await getPackage(String(input.packageId));
    if (!pkg || !pkg.isActive) throw httpError(400, "Package is not available");
    if (pkg.adTypes?.length && !pkg.adTypes.includes(type)) throw httpError(400, "Package does not cover this ad type");
    if (pkg.placements?.length && !pkg.placements.includes(placementKey)) throw httpError(400, "Package does not cover this placement");
    packageId = pkg.id;
    durationDays = pkg.durationDays;
  }

  const cpc = billingModel === "CPC" ? await getCpcConfig() : null;
  const bidCpc = billingModel === "CPC" ? DEC(input.bidCpc) : new Prisma.Decimal(0);
  if (cpc && (bidCpc.lessThan(cpc.minCpc) || bidCpc.greaterThan(cpc.maxCpc))) {
    throw httpError(400, `Bid must be between ${cpc.minCpc} and ${cpc.maxCpc}`);
  }
  const dailyBudget = billingModel === "CPC" ? DEC(input.dailyBudget ?? cpc?.defaultDailyBudget ?? 0) : new Prisma.Decimal(0);
  if (billingModel === "CPC" && dailyBudget.lessThanOrEqualTo(0)) throw httpError(400, "Daily budget is required for CPC ads");
  const totalBudget = input.totalBudget != null && billingModel === "CPC" ? DEC(input.totalBudget) : null;

  // Destination validation — external URLs are HTTPS-only and never fetched.
  // Non-external destinations are ownership-checked: a vendor may only point
  // an ad at their own products, their own store, or an existing campaign page.
  let destinationType = input.destinationType ? String(input.destinationType) : null;
  let destinationId: string | null = null;
  let destinationUrl: string | null = null;
  if (type === "STORE" && !destinationType) {
    // Store ads always land on the advertiser's own storefront.
    destinationType = "STORE";
  }
  if (destinationType) {
    if (!DESTINATION_TYPES.includes(destinationType as any)) throw httpError(400, "Invalid destination type");
    if (destinationType === "EXTERNAL") {
      const raw = String(input.destinationUrl || "").trim();
      let u: URL;
      try { u = new URL(raw); } catch { throw httpError(400, "Invalid destination URL"); }
      if (u.protocol !== "https:") throw httpError(400, "External destinations must use https");
      const host = u.hostname.toLowerCase();
      if (!host.includes(".") || host === "localhost" || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.endsWith(".local") || host.endsWith(".internal")) {
        throw httpError(400, "Destination host is not allowed");
      }
      destinationUrl = u.toString();
    } else if (destinationType === "STORE") {
      // /store/[vendorId] — the only valid store destination is the advertiser's own.
      destinationId = vendorId;
    } else {
      destinationId = String(input.destinationId || "").trim() || null;
      if (!destinationId) throw httpError(400, "Destination is required");
      if (destinationType === "PRODUCT") {
        await assertVendorOwnsProducts(vendorId, [destinationId]);
      } else if (destinationType === "CAMPAIGN_PAGE") {
        const page = await db.campaignPage.findFirst({ where: { slug: destinationId }, select: { id: true } });
        if (!page) throw httpError(400, "Campaign page not found — use its URL slug");
      }
    }
  }

  return { type, billingModel, placementKey, productIds, packageId, durationDays, bidCpc, dailyBudget, totalBudget, destinationType, destinationId, destinationUrl };
}

export async function vendorCreateAd(vendorId: string, input: any) {
  const v = await validateAdInput(input, vendorId);
  const name = String(input.name || "").trim();
  if (!name) throw httpError(400, "Name is required");
  const startAt = input.startAt ? new Date(input.startAt) : new Date();
  if (Number.isNaN(startAt.getTime())) throw httpError(400, "Invalid start date");
  const endAt = v.durationDays ? new Date(startAt.getTime() + v.durationDays * 86400000) : (input.endAt ? new Date(input.endAt) : null);
  if (endAt && !(startAt.getTime() < endAt.getTime())) throw httpError(400, "End date must be after the start date");

  let ad;
  try {
    ad = await db.$transaction(async (tx: any) => {
      const created = await tx.adCampaign.create({
        data: {
          vendorId,
          name,
          type: v.type,
          billingModel: v.billingModel,
          placement: v.placementKey,
          packageId: v.packageId,
          dailyBudget: v.dailyBudget,
          totalBudget: v.totalBudget,
          bidCpc: v.bidCpc,
          startAt,
          endAt,
          bannerImage: input.bannerImage || null,
          bannerImageMobile: input.bannerImageMobile || null,
          destinationType: v.destinationType,
          destinationId: v.destinationId,
          destinationUrl: v.destinationUrl,
          status: "PENDING_REVIEW",
          submittedAt: new Date(),
          products: v.type === "PRODUCT" ? { create: v.productIds.map((pid: string) => ({ productId: pid })) } : undefined,
        },
        include: { products: true },
      });
      return created;
    });
  } catch (e: any) {
    // Never surface a raw Postgres/Prisma error for a data-validation failure.
    if (String(e?.message ?? "").includes("check constraint")) {
      throw httpError(400, "The advertisement values are not valid for this billing model");
    }
    throw e;
  }

  notifyAdmins(
    { type: "PROMOTION", title: "New advertisement submitted", message: `${name} — ${v.type} / ${v.billingModel}`, actionUrl: "/admin-dashboard/advertisements", dedupeKey: `ad-submit-${ad.id}` },
    "advertisementApproval",
  ).catch(() => {});
  return ad;
}

export async function vendorUpdateAd(vendorId: string, id: string, input: any) {
  const ad = await db.adCampaign.findFirst({ where: { id, vendorId } });
  if (!ad) throw httpError(404, "Not found");
  if (!VENDOR_EDITABLE.includes(ad.status)) throw httpError(409, "This ad can no longer be edited");
  const v = await validateAdInput({ ...ad, ...input, productIds: input.productIds ?? undefined }, vendorId);
  return db.$transaction(async (tx: any) => {
    if (v.type === "PRODUCT" && input.productIds) {
      await tx.adCampaignProduct.deleteMany({ where: { adCampaignId: id } });
      await tx.adCampaignProduct.createMany({ data: v.productIds.map((pid: string) => ({ adCampaignId: id, productId: pid })) });
    }
    return tx.adCampaign.update({
      where: { id },
      data: {
        name: input.name ?? ad.name,
        type: v.type,
        billingModel: v.billingModel,
        placement: v.placementKey,
        packageId: v.packageId,
        dailyBudget: v.dailyBudget,
        totalBudget: v.totalBudget,
        bidCpc: v.bidCpc,
        bannerImage: input.bannerImage ?? ad.bannerImage,
        bannerImageMobile: input.bannerImageMobile ?? ad.bannerImageMobile,
        destinationType: v.destinationType,
        destinationId: v.destinationId,
        destinationUrl: v.destinationUrl,
        status: "PENDING_REVIEW",
        submittedAt: new Date(),
        reviewedById: null,
        reviewedAt: null,
        rejectionReason: null,
      },
    });
  });
}

export async function vendorWithdrawAd(vendorId: string, id: string) {
  const ad = await db.adCampaign.findFirst({ where: { id, vendorId } });
  if (!ad) throw httpError(404, "Not found");
  if (!["DRAFT", "PENDING_REVIEW", "REJECTED", "PAYMENT_PENDING"].includes(ad.status)) {
    throw httpError(409, "Only unsubmitted or unpaid ads can be withdrawn");
  }
  return db.adCampaign.update({ where: { id }, data: { status: "DRAFT", submittedAt: null } });
}

export async function vendorCancelAd(vendorId: string, id: string) {
  const ad = await db.adCampaign.findFirst({ where: { id, vendorId } });
  if (!ad) throw httpError(404, "Not found");
  if (["ENDED", "SUSPENDED"].includes(ad.status)) throw httpError(409, "Ad cannot be cancelled");
  return db.adCampaign.update({ where: { id }, data: { status: "ENDED", pausedReason: "Cancelled by vendor" } });
}

// ── admin: review & management ───────────────────────────────────────────
export async function adminListAds(query: any) {
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
  const where: any = {};
  if (query.status) where.status = String(query.status);
  if (query.type) where.type = String(query.type);
  if (query.billingModel) where.billingModel = String(query.billingModel);
  if (query.placement) where.placement = String(query.placement);
  if (query.vendorId) where.vendorId = String(query.vendorId);
  if (query.search) where.name = { contains: String(query.search), mode: "insensitive" };
  const [items, total] = await Promise.all([
    db.adCampaign.findMany({
      where, orderBy: { createdAt: "desc" }, skip: (page - 1) * limit, take: limit,
      include: {
        vendor: { select: { id: true, storeName: true } },
        package: { select: { name: true, durationDays: true, price: true } },
        products: { include: { product: { select: { id: true, name: true, images: { select: { url: true }, orderBy: { sortOrder: "asc" }, take: 1 } } } } },
        _count: { select: { clicks: true } },
      },
    }),
    db.adCampaign.count({ where }),
  ]);
  const walletAgg = await db.vendorAdWallet.aggregate({ _sum: { balance: true } });
  const statusCounts = await db.adCampaign.groupBy({ by: ["status"], _count: true });
  return { items, total, page, limit, walletFloat: walletAgg._sum.balance ?? 0, statusCounts };
}

export async function adminGetAd(id: string) {
  const ad = await db.adCampaign.findUnique({
    where: { id },
    include: {
      vendor: { select: { id: true, storeName: true, user: { select: { email: true, phone: true } } } },
      package: true,
      products: { include: { product: { select: { id: true, name: true, approvalStatus: true, isDeleted: true, images: { select: { url: true }, orderBy: { sortOrder: "asc" }, take: 1 } } } } },
      purchasePayments: { orderBy: { createdAt: "desc" } },
      clicks: { orderBy: { createdAt: "desc" }, take: 50 },
      dailyStats: { orderBy: { date: "desc" }, take: 60 },
    },
  });
  if (!ad) throw httpError(404, "Not found");
  return ad;
}

async function setStatus(adId: string, status: string, extra: Record<string, unknown> = {}, actorId?: string) {
  return db.adCampaign.update({ where: { id: adId }, data: { status: status as any, ...extra } });
}

export async function adminReviewAd(id: string, action: "approve" | "reject", actor: { id: string }, reason?: string) {
  const ad = await db.adCampaign.findUnique({ where: { id }, include: { package: true } });
  if (!ad) throw httpError(404, "Not found");
  if (ad.status !== "PENDING_REVIEW") throw httpError(409, "Ad is not pending review");

  if (action === "reject") {
    const updated = await setStatus(id, "REJECTED", { reviewedById: actor.id, reviewedAt: new Date(), rejectionReason: reason || "Rejected by admin" });
    notifyVendor(ad.vendorId, { type: "PROMOTION", title: "Advertisement rejected", message: `${ad.name}${reason ? `: ${reason}` : ""}`, actionUrl: "/vendor-dashboard/advertisements", dedupeKey: `ad-reject-${ad.id}-${Date.now()}` }).catch(() => {});
    return updated;
  }

  // Approve → payment gate. CPC with sufficient wallet can go ACTIVE now;
  // everything else waits in PAYMENT_PENDING for the vendor to pay/top-up.
  const now = new Date();
  let nextStatus = "PAYMENT_PENDING";
  if (ad.billingModel === "CPC") {
    const wallet = await getOrCreateWallet(ad.vendorId);
    if (new Prisma.Decimal(wallet.balance).greaterThanOrEqualTo(ad.bidCpc)) nextStatus = "ACTIVE";
  }
  const updated = await setStatus(id, nextStatus, {
    reviewedById: actor.id, reviewedAt: now,
    startAt: nextStatus === "ACTIVE" ? now : ad.startAt,
    ...(nextStatus === "ACTIVE" && ad.billingModel === "FIXED_DURATION" ? { paidAt: now } : {}),
  });
  notifyVendor(ad.vendorId, {
    type: "PROMOTION",
    title: nextStatus === "ACTIVE" ? "Advertisement activated" : "Advertisement approved — payment required",
    message: nextStatus === "ACTIVE" ? `${ad.name} is now live.` : `${ad.name} was approved. Complete payment to activate.`,
    actionUrl: "/vendor-dashboard/advertisements",
    dedupeKey: `ad-approve-${ad.id}`,
  }).catch(() => {});
  return updated;
}

export async function adminSetAdStatus(id: string, action: "pause" | "resume" | "suspend", actorId: string, reason?: string) {
  const ad = await db.adCampaign.findUnique({ where: { id } });
  if (!ad) throw httpError(404, "Not found");
  const map: Record<string, string> = { pause: "PAUSED", resume: "ACTIVE", suspend: "SUSPENDED" };
  const target = map[action];
  const allowed: Record<string, string[]> = {
    pause: ["ACTIVE", "OUT_OF_BUDGET"],
    resume: ["PAUSED", "OUT_OF_BUDGET"],
    suspend: ["ACTIVE", "PAUSED", "PAYMENT_PENDING", "PENDING_REVIEW"],
  };
  if (!allowed[action].includes(ad.status)) throw httpError(409, `Cannot ${action} an ad in status ${ad.status}`);
  const updated = await setStatus(id, target, { pausedReason: action === "suspend" ? reason || "Suspended by admin" : null });
  notifyVendor(ad.vendorId, { type: "PROMOTION", title: `Advertisement ${action === "suspend" ? "suspended" : action + "d"}`, message: ad.name, actionUrl: "/vendor-dashboard/advertisements", dedupeKey: `ad-${action}-${ad.id}-${Date.now()}` }).catch(() => {});
  return updated;
}

export async function adminSetPriority(id: string, manualPriority: number | null) {
  const ad = await db.adCampaign.findUnique({ where: { id } });
  if (!ad) throw httpError(404, "Not found");
  if (manualPriority != null && (!Number.isInteger(manualPriority) || manualPriority < 1 || manualPriority > 9999)) {
    throw httpError(400, "Priority must be an integer between 1 and 9999, or null to clear");
  }
  return db.adCampaign.update({ where: { id }, data: { manualPriority } });
}

// ── admin: packages / placements / pricing ───────────────────────────────
export async function adminListPackages() {
  return db.adPackage.findMany({ orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], include: { _count: { select: { campaigns: true } } } });
}
export async function adminUpsertPackage(id: string | null, input: any) {
  const data = {
    name: String(input.name || "").trim(),
    durationDays: Math.max(1, Math.floor(Number(input.durationDays) || 0)),
    price: new Prisma.Decimal(String(input.price ?? 0)),
    adTypes: Array.isArray(input.adTypes) ? input.adTypes.map(String) : [],
    placements: Array.isArray(input.placements) ? input.placements.map(String) : [],
    maxSlots: input.maxSlots != null ? Math.max(0, Math.floor(Number(input.maxSlots))) : null,
    requiresApproval: input.requiresApproval !== false,
    isActive: input.isActive !== false,
    sortOrder: Math.floor(Number(input.sortOrder) || 0),
  };
  if (!data.name || data.durationDays < 1 || data.price.lessThanOrEqualTo(0)) throw httpError(400, "Name, duration (≥1 day) and price (>0) are required");
  if (id) return db.adPackage.update({ where: { id }, data });
  return db.adPackage.create({ data });
}
export async function adminDeletePackage(id: string) {
  const used = await db.adCampaign.count({ where: { packageId: id } });
  if (used) throw httpError(409, "Package is referenced by existing ads — deactivate it instead");
  return db.adPackage.delete({ where: { id } });
}

export async function adminListPlacements() {
  return db.adPlacementConfig.findMany({ orderBy: [{ sortOrder: "asc" }, { placement: "asc" }] });
}
export async function adminUpsertPlacement(placement: string, input: any) {
  const data = {
    label: String(input.label || placement).trim(),
    adTypes: Array.isArray(input.adTypes) ? input.adTypes.map(String) : [],
    maxSlots: input.maxSlots != null ? Math.max(0, Math.floor(Number(input.maxSlots))) : null,
    isActive: input.isActive !== false,
    allowExternalUrl: input.allowExternalUrl === true,
    sortOrder: Math.floor(Number(input.sortOrder) || 0),
  };
  return db.adPlacementConfig.upsert({ where: { placement }, create: { placement, ...data }, update: data });
}
export async function adminGetCpcConfig() { return getCpcConfig(); }
export async function adminSetCpcConfig(input: any) {
  const clean = {
    minCpc: Math.max(0, Number(input.minCpc) || 0),
    maxCpc: Math.max(0, Number(input.maxCpc) || 0),
    recommendedCpc: Math.max(0, Number(input.recommendedCpc) || 0),
    defaultDailyBudget: Math.max(0, Number(input.defaultDailyBudget) || 0),
  };
  if (clean.maxCpc > 0 && clean.minCpc > clean.maxCpc) throw httpError(400, "minCpc cannot exceed maxCpc");
  return db.setting.upsert({ where: { key: "ads.cpc" }, create: { key: "ads.cpc", value: clean }, update: { value: clean } });
}

// ── wallet / payments (vendor) ───────────────────────────────────────────
export async function vendorGetWallet(vendorId: string) {
  const wallet = await getOrCreateWallet(vendorId);
  const [txns, topups] = await Promise.all([
    db.vendorAdWalletTxn.findMany({ where: { vendorId }, orderBy: { createdAt: "desc" }, take: 50 }),
    db.adTopupPayment.findMany({ where: { vendorId }, orderBy: { createdAt: "desc" }, take: 20 }),
  ]);
  return { wallet, txns, topups };
}

export async function vendorCreateTopupIntent(vendorId: string, input: { amount: unknown; gateway?: string; idempotencyKey?: string }) {
  const amount = DEC(input.amount);
  if (amount.lessThanOrEqualTo(0)) throw httpError(400, "Amount must be positive");
  const idempotencyKey = String(input.idempotencyKey || `topup-${vendorId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  try {
    return await db.adTopupPayment.create({
      data: { vendorId, walletId: (await getOrCreateWallet(vendorId)).id, amount, gateway: String(input.gateway || "auto"), idempotencyKey },
    });
  } catch (e: any) {
    if (e?.code === "P2002") throw httpError(409, "Duplicate top-up request");
    throw e;
  }
}

/** Called by the verified payment layer once a top-up is confirmed. Idempotent. */
export async function settleTopupPayment(paymentId: string, gatewayRef?: string) {
  return db.$transaction(async (tx: any) => {
    const p = await tx.adTopupPayment.findUnique({ where: { id: paymentId } });
    if (!p) return { outcome: "NOT_FOUND" as const };
    if (p.status === "PAID") return { outcome: "ALREADY" as const };
    if (p.status !== "PENDING") return { outcome: "SKIPPED" as const, status: p.status };
    await tx.adTopupPayment.update({
      where: { id: p.id },
      data: { status: "PAID", paidAt: new Date(), transactionId: gatewayRef || p.transactionId, gatewayMeta: p.gatewayMeta },
    });
    const credit = await creditWalletTopup(tx, {
      vendorId: p.vendorId, amount: p.amount,
      idempotencyKey: `topup-credit-${p.id}`, topupPaymentId: p.id,
    });
    return { outcome: "PAID" as const, credited: credit.credited };
  });
}

export async function vendorCreatePurchaseIntent(vendorId: string, adId: string) {
  const ad = await db.adCampaign.findFirst({ where: { id: adId, vendorId } });
  if (!ad) throw httpError(404, "Not found");
  if (ad.billingModel !== "FIXED_DURATION" || !ad.packageId) throw httpError(400, "Ad is not a fixed-duration purchase");
  if (ad.status !== "PAYMENT_PENDING") throw httpError(409, `Ad is ${ad.status} — payment is only available after approval`);
  const pkg = await getPackage(ad.packageId);
  if (!pkg) throw httpError(400, "Package missing");
  const existing = await db.adPurchasePayment.findFirst({ where: { adCampaignId: adId, status: "PENDING" } });
  if (existing) return existing;
  return db.adPurchasePayment.create({
    data: {
      vendorId, adCampaignId: adId, amount: pkg.price, gateway: "auto",
      idempotencyKey: `purchase-${adId}-${Date.now()}`,
    },
  });
}

export async function vendorGetTopup(id: string, vendorId: string) {
  const p = await db.adTopupPayment.findFirst({ where: { id, vendorId } });
  if (!p) throw httpError(404, "Not found");
  return p;
}

// ── serving (public) ─────────────────────────────────────────────────────
function adDisplayFields(ad: any) {
  return {
    id: ad.id,
    type: ad.type,
    placement: ad.placement,
    name: ad.name,
    vendorId: ad.vendorId,
    storeName: ad.vendor?.storeName ?? null,
    bannerImage: ad.bannerImage,
    bannerImageMobile: ad.bannerImageMobile,
    destinationType: ad.destinationType,
    destinationId: ad.destinationId,
    destinationUrl: ad.destinationUrl,
    products: (ad.products || []).map((p: any) => ({
      id: p.product?.id, name: p.product?.name, image: p.product?.images?.[0]?.url ?? null,
    })),
  };
}

/** Eligible ads for a placement, manual priority first then newest. */
export async function serveAds(placement: string, limit = 10) {
  const cfg = await getPlacement(placement);
  if (!cfg || !cfg.isActive) return [];
  const now = new Date();
  const ads = await db.adCampaign.findMany({
    where: {
      placement,
      status: { in: SERVABLE },
      startAt: { lte: now },
      AND: [{ OR: [{ endAt: null }, { endAt: { gte: now } }] }],
      OR: [
        { billingModel: "FIXED_DURATION", paidAt: { not: null } },
        { billingModel: "CPC", bidCpc: { gt: 0 }, dailyBudget: { gt: 0 } },
      ],
      vendor: { status: "ACTIVE" },
      ...(cfg.maxSlots ? {} : {}),
    },
    include: {
      vendor: { select: { storeName: true, status: true } },
      products: { include: { product: { select: { id: true, name: true, approvalStatus: true, isDeleted: true, deletedAt: true, vendorId: true, images: { select: { url: true }, orderBy: { sortOrder: "asc" }, take: 1 } } } } },
    },
    orderBy: [{ manualPriority: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }],
    take: Math.min(50, Math.max(1, limit * 3)),
  });
  // Eligibility re-checks the schema can't express.
  const cpc = await getCpcConfig();
  const out: any[] = [];
  for (const ad of ads) {
    if (cfg.adTypes?.length && !cfg.adTypes.includes(ad.type)) continue;
    if (cfg.maxSlots && out.length >= cfg.maxSlots) break;
    if (ad.billingModel === "CPC") {
      // Budget + wallet sanity at serve time.
      const spent = DEC(ad.spentToday);
      if (spent.plus(ad.bidCpc).greaterThan(ad.dailyBudget)) continue;
      if (ad.totalBudget != null && spent.greaterThanOrEqualTo(ad.totalBudget)) continue;
      const wallet = await db.vendorAdWallet.findUnique({ where: { vendorId: ad.vendorId }, select: { balance: true } });
      if (!wallet || DEC(wallet.balance).lessThan(ad.bidCpc)) continue;
    }
    if (ad.type === "PRODUCT") {
      const okProducts = (ad.products || []).filter((p: any) => p.product && !p.product.isDeleted && !p.product.deletedAt && p.product.approvalStatus === "ACTIVE" && p.product.vendorId === ad.vendorId);
      if (!okProducts.length) continue;
      ad.products = okProducts;
    }
    if (out.length < limit) out.push(adDisplayFields(ad));
    void cpc;
  }
  return out;
}

/** Public ad detail for click redirect validation. */
export async function getAdForClick(id: string) {
  const ad = await db.adCampaign.findUnique({
    where: { id },
    include: { vendor: { select: { status: true } } },
  });
  if (!ad || ad.status !== "ACTIVE") return null;
  const now = new Date();
  if (ad.startAt > now || (ad.endAt && ad.endAt < now)) return null;
  if (ad.vendor?.status !== "ACTIVE") return null;
  return ad;
}

// ── click charging ───────────────────────────────────────────────────────
/** Record a billable click. viewerKey must be a hashed client/session key —
 *  never a raw IP/user id. dedupeKey = campaign+target+viewer+hour bucket so
 *  refreshes/retries within the hour never double-charge. */
export async function recordClick(args: {
  adCampaignId: string; productId?: string | null; viewerKey: string;
}) {
  const ad = await getAdForClick(args.adCampaignId);
  if (!ad || ad.billingModel !== "CPC") return { charged: false as const, reason: "INELIGIBLE" as const };
  const hourBucket = new Date(Math.floor(Date.now() / 3600000) * 3600000).toISOString();
  const targetKey = args.productId || `campaign:${ad.id}`;
  const dedupeKey = `${ad.id}:${targetKey}:${args.viewerKey}:${hourBucket}`;

  // Budget pre-check (cheap, before tx).
  const spent = DEC(ad.spentToday);
  if (spent.plus(ad.bidCpc).greaterThan(ad.dailyBudget)) return { charged: false as const, reason: "DAILY_BUDGET" as const };
  if (ad.totalBudget != null && spent.greaterThanOrEqualTo(ad.totalBudget)) return { charged: false as const, reason: "TOTAL_BUDGET" as const };

  try {
    return await db.$transaction(async (tx: any) => {
      const click = await tx.adClick.create({
        data: {
          adCampaignId: ad.id,
          productId: args.productId || null,
          targetKey,
          vendorId: ad.vendorId,
          viewerKey: args.viewerKey,
          chargedAmount: ad.bidCpc,
          dedupeKey,
        },
      });
      const debit = await debitWalletForClick(tx, {
        vendorId: ad.vendorId, amount: ad.bidCpc,
        idempotencyKey: `click-${click.id}`, adCampaignId: ad.id, adClickId: click.id,
      });
      if (!debit.debited) {
        // Insufficient funds — keep the click row (it happened) but mark spend 0.
        await tx.adClick.update({ where: { id: click.id }, data: { chargedAmount: 0 } });
        return { charged: false as const, reason: "INSUFFICIENT_BALANCE" as const, clickId: click.id };
      }
      const today = new Date(); today.setUTCHours(0, 0, 0, 0);
      await tx.adDailyStat.upsert({
        where: { adCampaignId_targetKey_date: { adCampaignId: ad.id, targetKey, date: today } },
        create: { adCampaignId: ad.id, targetKey, productId: args.productId || null, date: today, clicks: 1, spend: ad.bidCpc },
        update: { clicks: { increment: 1 }, spend: { increment: ad.bidCpc } },
      });
      await tx.adCampaign.update({
        where: { id: ad.id },
        data: {
          spentToday: { increment: ad.bidCpc },
          spentTodayDate: today,
          ...(ad.totalBudget != null ? {} : {}),
        },
      });
      // Flip to OUT_OF_BUDGET when the daily cap is hit.
      const fresh = await tx.adCampaign.findUnique({ where: { id: ad.id }, select: { spentToday: true, dailyBudget: true } });
      if (DEC(fresh.spentToday).greaterThanOrEqualTo(fresh.dailyBudget)) {
        await tx.adCampaign.updateMany({ where: { id: ad.id, status: "ACTIVE" }, data: { status: "OUT_OF_BUDGET" } });
      }
      return { charged: true as const, clickId: click.id, amount: ad.bidCpc.toString() };
    });
  } catch (e: any) {
    if (e?.code === "P2002") return { charged: false as const, reason: "DEDUPE" as const };
    throw e;
  }
}

/** Impression ping from the storefront (best-effort, never billed). */
export async function recordImpressions(items: { adCampaignId: string; productId?: string | null }[]) {
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  await Promise.all(items.map(async (it) => {
    const ad = await db.adCampaign.findUnique({ where: { id: it.adCampaignId }, select: { id: true } });
    if (!ad) return;
    const targetKey = it.productId || `campaign:${it.adCampaignId}`;
    await db.adDailyStat.upsert({
      where: { adCampaignId_targetKey_date: { adCampaignId: it.adCampaignId, targetKey, date: today } },
      create: { adCampaignId: it.adCampaignId, targetKey, productId: it.productId || null, date: today, impressions: 1 },
      update: { impressions: { increment: 1 } },
    }).catch(() => {});
  }));
}

// ── lifecycle jobs (called by job-runner) ────────────────────────────────
export async function runAdLifecycleJobs() {
  const now = new Date();
  // 1. Expire fixed-duration / scheduled ads.
  const expired = await db.adCampaign.updateMany({
    where: { status: { in: ["ACTIVE", "PAUSED", "OUT_OF_BUDGET"] }, endAt: { lt: now } },
    data: { status: "ENDED" },
  });
  // 2. Activate PAYMENT_PENDING fixed-duration ads whose purchase settled.
  const payable = await db.adCampaign.findMany({
    where: { status: "PAYMENT_PENDING", billingModel: "FIXED_DURATION" },
    include: { purchasePayments: { where: { status: "PAID" }, take: 1 } },
  });
  let activated = 0;
  for (const ad of payable) {
    if (!ad.purchasePayments.length) continue;
    const res = await db.adCampaign.updateMany({
      where: { id: ad.id, status: "PAYMENT_PENDING" },
      data: { status: "ACTIVE", paidAt: ad.purchasePayments[0].paidAt ?? now, startAt: now, endAt: ad.package ? new Date(now.getTime() + (await getPackage(ad.packageId!))!.durationDays * 86400000) : ad.endAt },
    });
    activated += res.count;
    if (res.count) notifyVendor(ad.vendorId, { type: "PROMOTION", title: "Advertisement activated", message: ad.name, actionUrl: "/vendor-dashboard/advertisements", dedupeKey: `ad-live-${ad.id}` }).catch(() => {});
  }
  // 3. CPC: pause campaigns whose wallet can no longer cover one click.
  const cpcActive = await db.adCampaign.findMany({
    where: { status: { in: ["ACTIVE", "OUT_OF_BUDGET"] }, billingModel: "CPC" },
    select: { id: true, vendorId: true, bidCpc: true },
  });
  let paused = 0;
  for (const ad of cpcActive) {
    const w = await db.vendorAdWallet.findUnique({ where: { vendorId: ad.vendorId }, select: { balance: true } });
    if (!w || DEC(w.balance).lessThan(ad.bidCpc)) {
      const r = await db.adCampaign.updateMany({ where: { id: ad.id, status: { in: ["ACTIVE", "OUT_OF_BUDGET"] } }, data: { status: "PAUSED", pausedReason: "Insufficient wallet balance" } });
      paused += r.count;
    }
  }
  // 4. Reset daily spend counters.
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const yesterday = new Date(today.getTime() - 86400000);
  await db.adCampaign.updateMany({
    where: { spentTodayDate: { lt: today }, status: { in: ["ACTIVE", "OUT_OF_BUDGET", "PAUSED"] } },
    data: { spentToday: 0, spentTodayDate: today },
  });
  void yesterday;
  return { expired: expired.count, activated, paused };
}

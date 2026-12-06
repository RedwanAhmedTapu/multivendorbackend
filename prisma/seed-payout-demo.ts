// prisma/seed-payout-demo.ts
//
// Local-only demo data for the vendor payout admin + vendor screens.
//
// SAFETY: refuses to run unless BOTH DATABASE_URL and DIRECT_URL are set, point
// at the same local PostgreSQL (localhost / 127.0.0.1 / ::1), and name the
// same database. It never runs against Supabase or any remote host.
//
//   DATABASE_URL=postgresql://user:pass@127.0.0.1:55433/finix_payout_step3 \
//   DIRECT_URL=postgresql://user:pass@127.0.0.1:55433/finix_payout_step3 \
//   npx tsx prisma/seed-payout-demo.ts
//
// Demo logins (local only):
//   admin  payout-demo-admin@finixmart.local    / PayoutDemo#2026
//   vendor payout-demo-vendor@finixmart.local   / PayoutDemo#2026
// The second admin (payout-demo-approver@finixmart.local) exists so a batch
// created by one admin is approvable by the other (maker-checker).
//
// Idempotent: every row uses a deterministic id and is upserted / skipped.

import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

const prisma = new PrismaClient();

const ALLOWED_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const PASSWORD = "PayoutDemo#2026";

function target(name: "DATABASE_URL" | "DIRECT_URL") {
  const raw = process.env[name];
  if (!raw) throw new Error(`${name} is not set; refusing to seed blind.`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} is not a valid URL; refusing to seed.`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error(`${name} is not a postgres URL; refusing to seed.`);
  }
  if (!ALLOWED_HOSTS.has(url.hostname)) {
    throw new Error(`${name} points at ${url.hostname}, not a local database. Refusing.`);
  }
  const database = url.pathname.replace(/^\//, "");
  if (!database) throw new Error(`${name} has no database name; refusing to seed.`);
  return { host: url.hostname, port: url.port || "5432", database };
}

const a = target("DATABASE_URL");
const b = target("DIRECT_URL");
if (a.host !== b.host || a.database !== b.database) {
  throw new Error(
    `DATABASE_URL (${a.host}/${a.database}) and DIRECT_URL (${b.host}/${b.database}) must point at the same database. Refusing.`,
  );
}

console.log(`payout demo seed → ${a.host}:${a.port}/${a.database} (local only)`);

const DAY = 86_400_000;
const now = Date.now();
const isoDays = (days: number) => new Date(now + days * DAY).toISOString();

const VENDORS = [
  { id: "demo-vendor-01", storeName: "Dhaka Threads", balance: 18500 },
  { id: "demo-vendor-02", storeName: "Meghna Mart", balance: 9200 },
  { id: "demo-vendor-03", storeName: "Padma Electronics", balance: 42750 },
  { id: "demo-vendor-04", storeName: "Jamdani House", balance: 15800 },
  { id: "demo-vendor-05", storeName: "Chattogram Sports", balance: 26400 },
  { id: "demo-vendor-06", storeName: "Sylhet Tea Co.", balance: 7300 },
  { id: "demo-vendor-07", storeName: "Rangpur Crafts", balance: 12500 },
  { id: "demo-vendor-08", storeName: "Khulna Home", balance: 8200 },
  { id: "demo-vendor-09", storeName: "Barishal Fresh", balance: 31200 },
  { id: "demo-vendor-10", storeName: "Rajshahi Books", balance: 6400 },
];

const BATCHES = [
  {
    id: "demo-batch-paid",
    batchNumber: "DEMO-PAY-0001",
    status: "PAID" as const,
    scheduledFor: isoDays(-10),
    cycle: "WEEKLY" as const,
    periodKey: "2026-W44",
    createdById: "demo-admin-approver",
    approvedById: "demo-admin-payout",
    approvedAt: isoDays(-11),
    exportedAt: isoDays(-10),
    items: [
      { id: "demo-item-paid-07", vendorId: "demo-vendor-07", amount: "12500.00", status: "PAID" as const, method: "BANK_TRANSFER", reference: "FT-DEMO-000171", holder: "Rangpur Crafts", masked: "****8841" },
      { id: "demo-item-paid-08", vendorId: "demo-vendor-08", amount: "8200.00", status: "PAID" as const, method: "BKASH", reference: "BKH-DEMO-55210", holder: "Khulna Home", masked: "****3097" },
    ],
  },
  {
    id: "demo-batch-failed",
    batchNumber: "DEMO-PAY-0002",
    status: "FAILED" as const,
    scheduledFor: isoDays(-4),
    cycle: "WEEKLY" as const,
    periodKey: "2026-W45",
    createdById: "demo-admin-approver",
    approvedById: "demo-admin-payout",
    approvedAt: isoDays(-5),
    exportedAt: isoDays(-4),
    failedReason: "Bank transfer returned by the receiving bank; payout reversal posted.",
    items: [
      { id: "demo-item-failed-10", vendorId: "demo-vendor-10", amount: "6400.00", status: "FAILED" as const, method: "BANK_TRANSFER", reference: "FT-DEMO-000224", holder: "Rajshahi Books", masked: "****7712" },
    ],
  },
  {
    id: "demo-batch-exported",
    batchNumber: "DEMO-PAY-0003",
    status: "EXPORTED" as const,
    scheduledFor: isoDays(0),
    cycle: "WEEKLY" as const,
    periodKey: "2026-W46",
    createdById: "demo-admin-approver",
    approvedById: "demo-admin-payout",
    approvedAt: isoDays(-1),
    exportedAt: isoDays(0),
    items: [
      { id: "demo-item-exported-05", vendorId: "demo-vendor-05", amount: "26400.00", status: "APPROVED" as const, method: "BANK_TRANSFER", holder: "Chattogram Sports", masked: "****5120" },
      { id: "demo-item-exported-06", vendorId: "demo-vendor-06", amount: "7300.00", status: "HELD" as const, method: "BKASH", holder: "Sylhet Tea Co.", masked: "****6634", digits: "01911006634", heldReason: "Account verification is under review" },
    ],
  },
  {
    id: "demo-batch-pending",
    batchNumber: "DEMO-PAY-0004",
    status: "PENDING_APPROVAL" as const,
    scheduledFor: isoDays(1),
    cycle: "WEEKLY" as const,
    periodKey: "2026-W46",
    createdById: "demo-admin-approver",
    items: [
      { id: "demo-item-pending-03", vendorId: "demo-vendor-03", amount: "42750.00", status: "PENDING" as const, method: "BANK_TRANSFER", holder: "Padma Electronics", masked: "****9910" },
      { id: "demo-item-pending-04", vendorId: "demo-vendor-04", amount: "15800.00", status: "PENDING" as const, method: "BKASH", holder: "Jamdani House", masked: "****2275" },
    ],
  },
  {
    id: "demo-batch-draft",
    batchNumber: "DEMO-PAY-0005",
    status: "DRAFT" as const,
    scheduledFor: isoDays(3),
    cycle: "WEEKLY" as const,
    periodKey: "2026-W47",
    createdById: "demo-admin-approver",
    items: [
      { id: "demo-item-draft-01", vendorId: "demo-vendor-01", amount: "18500.00", status: "PENDING" as const, method: "BANK_TRANSFER", holder: "Dhaka Threads", masked: "****4402" },
      { id: "demo-item-draft-02", vendorId: "demo-vendor-02", amount: "9200.00", status: "PENDING" as const, method: "BKASH", holder: "Meghna Mart", masked: "****1188" },
    ],
  },
];

function calculation(balance: number, amount: number) {
  return {
    balance: balance.toFixed(2),
    pendingInWindow: "0.00",
    inOpenBatches: "0.00",
    available: balance.toFixed(2),
    payable: true,
    amount: amount.toFixed(2),
    reasons: [],
    computedAt: new Date(now).toISOString(),
    demo: true,
  };
}

async function main() {
  const password = await bcrypt.hash(PASSWORD, 10);

  const admin = await prisma.user.upsert({
    where: { id: "demo-admin-payout" },
    update: {},
    create: {
      id: "demo-admin-payout",
      name: "Payout Demo Admin",
      email: "payout-demo-admin@finixmart.local",
      password,
      role: "ADMIN",
      isActive: true,
      isVerified: true,
    },
    select: { id: true },
  });

  const approver = await prisma.user.upsert({
    where: { id: "demo-admin-approver" },
    update: {},
    create: {
      id: "demo-admin-approver",
      name: "Payout Demo Approver",
      email: "payout-demo-approver@finixmart.local",
      password,
      role: "ADMIN",
      isActive: true,
      isVerified: true,
    },
    select: { id: true },
  });

  for (const v of VENDORS) {
    await prisma.vendor.upsert({
      where: { id: v.id },
      update: {},
      create: {
        id: v.id,
        storeName: v.storeName,
        email: `${v.id}@finixmart.local`,
        status: "ACTIVE",
        verificationStatus: "VERIFIED",
        verifiedAt: new Date(now - 90 * DAY),
      },
    });

    const bank = Number(v.id.slice(-2)) % 2 === 1;
    const digits = `017${String(10000000 + Number(v.id.slice(-2)) * 137).slice(0, 8)}`;
    await prisma.vendorPaymentAccount.upsert({
      where: { id: `demo-account-${v.id}` },
      update: {},
      create: {
        id: `demo-account-${v.id}`,
        vendorId: v.id,
        type: bank ? "BANK" : "MOBILE_BANKING",
        ...(bank
          ? { accountName: v.storeName, accountNumber: digits }
          : { mobileProvider: "BKASH", walletNumber: digits, walletKind: "Merchant" }),
        label: bank ? "Payout · bank" : "Payout · bKash",
        isDefault: true,
        isActive: true,
        isPayoutDefault: true,
        payoutStatus: "VERIFIED",
        verifiedBy: admin.id,
        verifiedAt: new Date(now - 60 * DAY),
        verificationSource: "MANUAL_ADMIN",
      },
    });

    await prisma.vendorPayable.upsert({
      where: { vendorId: v.id },
      update: {},
      create: {
        vendorId: v.id,
        totalSales: v.balance.toFixed(2),
        totalCommission: (v.balance * 0.1).toFixed(2),
        totalPayable: v.balance.toFixed(2),
        balance: v.balance.toFixed(2),
        lastSaleAt: new Date(now - 12 * DAY),
        nextPayoutDate: new Date(now + 3 * DAY),
      },
    });
  }

  await prisma.user.upsert({
    where: { id: "demo-vendor-user" },
    update: {},
    create: {
      id: "demo-vendor-user",
      name: "Barishal Fresh (owner)",
      email: "payout-demo-vendor@finixmart.local",
      password,
      role: "VENDOR",
      isActive: true,
      isVerified: true,
      vendorId: "demo-vendor-09",
    },
    select: { id: true },
  });

  await prisma.vendorPayoutRule.upsert({
    where: { vendorId: "demo-vendor-10" },
    update: {},
    create: {
      vendorId: "demo-vendor-10",
      cycle: "MONTHLY",
      monthDays: [1, 15],
      minThreshold: "5000.00",
      settlementDelayDays: 10,
      note: "Demo: monthly override with a higher settlement delay.",
      updatedById: admin.id,
    },
  });

  for (const batch of BATCHES) {
    const active = batch.items.filter((i) => i.status !== "HELD");
    const totalAmount = active.reduce((s, i) => s + Number(i.amount), 0);
    await prisma.payoutBatch.upsert({
      where: { id: batch.id },
      update: {},
      create: {
        id: batch.id,
        batchNumber: batch.batchNumber,
        scheduledFor: new Date(batch.scheduledFor),
        status: batch.status,
        cycle: batch.cycle,
        periodKey: batch.periodKey,
        totalAmount: totalAmount.toFixed(2),
        vendorCount: active.length,
        createdById: batch.createdById,
        approvedById: "approvedById" in batch ? batch.approvedById : null,
        approvedAt: "approvedAt" in batch && batch.approvedAt ? new Date(batch.approvedAt) : null,
        exportedAt: "exportedAt" in batch && batch.exportedAt ? new Date(batch.exportedAt) : null,
        exportFormat: "exportedAt" in batch && batch.exportedAt ? "xlsx" : null,
        exportFileHash: "exportedAt" in batch && batch.exportedAt ? "demo-file-hash" : null,
        failedReason: "failedReason" in batch ? batch.failedReason : null,
        systemCreated: false,
        note: "Demo data (local database only).",
      },
    });

    for (const item of batch.items) {
      const isPaid = item.status === "PAID";
      await prisma.payoutBatchItem.upsert({
        where: { id: item.id },
        update: {},
        create: {
          id: item.id,
          batchId: batch.id,
          vendorId: item.vendorId,
          amount: item.amount,
          status: item.status,
          calculation: calculation(
            VENDORS.find((v) => v.id === item.vendorId)?.balance ?? Number(item.amount),
            Number(item.amount),
          ),
          method: isPaid || item.status === "FAILED" ? item.method : null,
          reference: isPaid || item.status === "FAILED" ? item.reference : null,
          paidAt: isPaid ? new Date(now - 10 * DAY) : null,
          paidById: isPaid ? admin.id : null,
          heldReason: "heldReason" in item ? item.heldReason : null,
          paymentAccountId: `demo-account-${item.vendorId}`,
          paymentMethod: item.method,
          paymentProviderName: item.method === "BKASH" ? "bKash" : item.method === "BANK_TRANSFER" ? "Bank" : null,
          accountHolderNameSnapshot: item.holder,
          maskedNumberSnapshot: item.masked,
          accountSnapshotHash: `demo-snapshot-${item.id}`,
          accountSnapshotAt: new Date(now - 2 * DAY),
        },
      });
    }
  }

  await prisma.payoutAuditLog.createMany({
    skipDuplicates: true,
    data: [
      { id: "demo-audit-1", entity: "PayoutBatch", entityId: "demo-batch-draft", action: "BATCH_CREATED", actorUserId: approver.id, actorName: "Payout Demo Approver", after: { batchNumber: "DEMO-PAY-0005", vendors: 2 }, createdAt: new Date(now - 2 * DAY) },
      { id: "demo-audit-2", entity: "PayoutBatch", entityId: "demo-batch-exported", action: "BATCH_APPROVED", actorUserId: admin.id, actorName: "Payout Demo Admin", after: { batchNumber: "DEMO-PAY-0003" }, createdAt: new Date(now - DAY) },
      { id: "demo-audit-3", entity: "PayoutBatch", entityId: "demo-batch-failed", action: "PAYOUT_REVERSED", actorUserId: admin.id, actorName: "Payout Demo Admin", after: { batchNumber: "DEMO-PAY-0002", reason: "Bank returned the transfer" }, createdAt: new Date(now - 3 * DAY) },
    ],
  });

  console.log("demo payout data ready:");
  console.log(`  admin login   payout-demo-admin@finixmart.local / ${PASSWORD}`);
  console.log(`  vendor login  payout-demo-vendor@finixmart.local / ${PASSWORD}`);
  console.log(`  vendors ${VENDORS.length} · batches ${BATCHES.length}`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

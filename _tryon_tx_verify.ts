// _tryon_tx_verify.ts — READ-ONLY-ish verification of the MEDIUM-finding fixes
// against a REAL PostgreSQL + Prisma (disposable DB only).
//
// Run:
//   DATABASE_URL=postgresql://postgres@127.0.0.1:55440/tryon_tx_verify \
//   DIRECT_URL=postgresql://postgres@127.0.0.1:55440/tryon_tx_verify \
//   npx tsx _tryon_tx_verify.ts
//
// The script only writes to the disposable tryon_tx_verify database. It uses
// the mock provider, stubbed object storage, and an entitlement stub — no real
// provider, no R2, no vendor/plan credits beyond test ledger rows in the
// disposable DB.

import { PrismaClient } from "@prisma/client";
import { createTryOnSettingsService, TRY_ON_DEFAULTS } from "./src/modules/try-on/settings.service.ts";
import { createTryOnCreditsService } from "./src/modules/try-on/credits.service.ts";
import { createTryOnReservationsService } from "./src/modules/try-on/reservations.service.ts";
import { createTryOnJobs } from "./src/modules/try-on/render-worker.ts";

const prisma = new PrismaClient();
const U = "tx-user-1";
const V = "tx-vendor-1";
const C = "tx-cat-1";
const P = "tx-prod-1";
const results: string[] = [];
function report(name: string, ok: boolean, detail = "") {
  results.push(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
}

async function main() {
  // ── Seed minimal FK parents ──────────────────────────────────────────
  await prisma.user.create({ data: { id: U, password: "x", role: "CUSTOMER" } });
  await prisma.vendor.create({ data: { id: V, storeName: "TX Vendor" } });
  await prisma.category.create({ data: { id: C, name: "TXCat", slug: "txcat" } });
  await prisma.product.create({ data: { id: P, name: "TX Dress", slug: "tx-dress", vendorId: V, categoryId: C } });
  const provider = await prisma.tryOnProvider.create({
    data: { key: "mock-tx", name: "Mock TX", kind: "MOCK", isActive: true, supportedTypes: ["APPAREL"], mockConfig: {} },
  });
  await prisma.categoryTryOnConfig.create({
    data: { categoryId: C, enabled: true, tryOnType: "APPAREL", providerId: provider.id, assetPolicy: { required: ["GARMENT_IMAGE"] } },
  });
  await prisma.productTryOnAsset.create({
    data: { productId: P, assetType: "GARMENT_IMAGE", r2Key: "tx/asset.webp", mimeType: "image/webp", bytes: 10, status: "READY" },
  });
  // Second vendor stack — V6/V7 need pools unaffected by V1–V5 ledger state
  // (and avoid the plan-grant collision documented below).
  const U2 = "tx-user-2", V2 = "tx-vendor-2", C2 = "tx-cat-2", P2 = "tx-prod-2";
  await prisma.user.create({ data: { id: U2, password: "x", role: "CUSTOMER" } });
  await prisma.vendor.create({ data: { id: V2, storeName: "TX Vendor 2" } });
  await prisma.category.create({ data: { id: C2, name: "TXCat2", slug: "txcat2" } });
  await prisma.product.create({ data: { id: P2, name: "TX Dress 2", slug: "tx-dress-2", vendorId: V2, categoryId: C2 } });
  await prisma.categoryTryOnConfig.create({
    data: { categoryId: C2, enabled: true, tryOnType: "APPAREL", providerId: provider.id, assetPolicy: { required: ["GARMENT_IMAGE"] } },
  });
  await prisma.productTryOnAsset.create({
    data: { productId: P2, assetType: "GARMENT_IMAGE", r2Key: "tx/asset2.webp", mimeType: "image/webp", bytes: 10, status: "READY" },
  });

  const settings = createTryOnSettingsService(prisma as any);
  await settings.putDefaults({ ...TRY_ON_DEFAULTS, costs: { APPAREL: 1 }, userFreePerMonth: 3, platformMonthlyBudgetCredits: 5000 });
  const credits = createTryOnCreditsService(prisma as any);
  const entitlementFor = async () => ({ allowed: true, granted: true, reason: null, monitor: false, limits: { credits: 5 } });
  const reservations = createTryOnReservationsService({ db: prisma as any, credits, settings, entitlementFor });
  const jobs = createTryOnJobs({
    db: prisma as any, settings, credits,
    photos: { sweepExpired: async () => 0 },
    presign: async (k: string) => `https://signed.test/${k}`,
    putObject: async () => {}, deleteObject: async () => {},
    logger: { info: () => {}, warn: () => {}, error: (...a: any[]) => console.log("  [job-err]", a[0]) },
  });
  const ctx = { signal: new AbortController().signal, now: new Date() };
  const newPhoto = () =>
    prisma.userTryOnPhoto.create({
      data: { userId: U, r2Key: `tx/photo-${Date.now()}-${Math.random()}.webp`, mimeType: "image/webp", bytes: 10, consentVersion: "v1", consentAt: new Date(), expiresAt: new Date(Date.now() + 864e5) },
    });
  const ledgerFor = (resId: string) => prisma.tryOnCreditLedger.findMany({ where: { reservationId: resId } });
  const newPhoto2 = () =>
    prisma.userTryOnPhoto.create({
      data: { userId: U2, r2Key: `tx/photo2-${Date.now()}-${Math.random()}.webp`, mimeType: "image/webp", bytes: 10, consentVersion: "v1", consentAt: new Date(), expiresAt: new Date(Date.now() + 864e5) },
    });

  // ══ V1: refund() atomic commit + concurrent duplicates (real PG) ══════
  {
    const photo = await newPhoto();
    const { reservation: r } = await reservations.createReservation({ userId: U, productId: P, photoId: photo.id, type: "", idempotencyKey: "v1-res" });
    report("V1a reservation created via SERIALIZABLE tx", r.status === "RENDERING" && r.pool === "USER_FREE", `pool=${r.pool} status=${r.status}`);

    const [a, b] = await Promise.all([
      credits.refund(r.id, "REFUND", prisma as any),
      credits.refund(r.id, "REFUND", prisma as any),
    ]);
    const refunds = (await ledgerFor(r.id)).filter((l) => l.reason === "REFUND");
    const fresh = await prisma.tryOnReservation.findUnique({ where: { id: r.id } });
    report("V1b concurrent refunds → one REFUND row, status REFUNDED",
      refunds.length === 1 && refunds[0].delta === 1 && fresh?.status === "REFUNDED",
      `refunds=${refunds.length} status=${fresh?.status} a=${JSON.stringify(a)} b=${JSON.stringify(b)}`);
  }

  // ══ V2: commitConfirmed via real render tick ══════════════════════════
  {
    const photo = await newPhoto();
    const { reservation: r } = await reservations.createReservation({ userId: U, productId: P, photoId: photo.id, type: "", idempotencyKey: "v2-res" });
    await jobs[0].run(ctx);
    const fresh = await prisma.tryOnReservation.findUnique({ where: { id: r.id } });
    const render = await prisma.tryOnRender.findUnique({ where: { reservationId: r.id } });
    const confirm = (await ledgerFor(r.id)).find((l) => l.reason === "CONFIRM");
    report("V2 render tick → CONFIRMED + SUCCEEDED + keys + CONFIRM marker",
      fresh?.status === "CONFIRMED" && render?.status === "SUCCEEDED" && !!render?.resultKey && !!render?.resultThumbKey && !!confirm,
      `res=${fresh?.status} render=${render?.status} resultKey=${render?.resultKey} confirm=${!!confirm}`);
  }

  // ══ V3: concurrent settlement ticks ═══════════════════════════════════
  {
    const photo = await newPhoto();
    const { reservation: r } = await reservations.createReservation({ userId: U, productId: P, photoId: photo.id, type: "", idempotencyKey: "v3-res" });
    await Promise.all([jobs[0].run(ctx), jobs[0].run(ctx)]);
    const confirms = (await ledgerFor(r.id)).filter((l) => l.reason === "CONFIRM");
    const fresh = await prisma.tryOnReservation.findUnique({ where: { id: r.id } });
    report("V3 racing render ticks → single CONFIRM", confirms.length === 1 && fresh?.status === "CONFIRMED",
      `confirms=${confirms.length} status=${fresh?.status}`);
  }

  // ══ V4: sweeper invariant on real PG ══════════════════════════════════
  {
    const photo = await newPhoto();
    const { reservation: r } = await reservations.createReservation({ userId: U, productId: P, photoId: photo.id, type: "", idempotencyKey: "v4-res" });
    await jobs[0].run(ctx);
    // Simulate a pre-fix straggler: CONFIRMED but render lost its keys.
    await prisma.tryOnRender.update({ where: { reservationId: r.id }, data: { resultKey: null, resultThumbKey: null } });
    await jobs[1].run(ctx);
    const render = await prisma.tryOnRender.findUnique({ where: { reservationId: r.id } });
    report("V4 sweeper flags CONFIRMED-without-resultKey",
      render?.status === "FAILED" && render?.error === "confirmed_missing_result_key",
      `render=${render?.status} error=${render?.error}`);
  }

  // ══ V5: interactive-$transaction rollback proof (mechanism) ═══════════
  {
    const photo = await newPhoto();
    const { reservation: r } = await reservations.createReservation({ userId: U, productId: P, photoId: photo.id, type: "", idempotencyKey: "v5-res" });
    await prisma.$transaction(async (tx) => {
      await tx.tryOnReservation.updateMany({ where: { id: r.id }, data: { status: "REFUNDED" } });
      await tx.tryOnCreditLedger.create({
        data: { pool: "USER_FREE", vendorId: V, userId: U, periodKey: "ALL", delta: 99, reason: "ADJUST", idempotencyKey: "v5-rollback-probe", reservationId: r.id },
      });
      throw new Error("simulated mid-commit crash");
    }).catch(() => {});
    const fresh = await prisma.tryOnReservation.findUnique({ where: { id: r.id } });
    const probe = await prisma.tryOnCreditLedger.findUnique({ where: { idempotencyKey: "v5-rollback-probe" } });
    report("V5 thrown tx rolls back BOTH writes (status + ledger)",
      fresh?.status === "RENDERING" && probe === null,
      `status=${fresh?.status} probeRow=${probe === null ? "absent" : "PRESENT!"}`);
  }

  // ══ V6: refund() joins an outer transaction (nested-tx behavior) ══════
  {
    const photo = await newPhoto2();
    const { reservation: r } = await reservations.createReservation({ userId: U2, productId: P2, photoId: photo.id, type: "", idempotencyKey: "v6-res" });
    // Pass the TX client → refund must join it, not open a nested tx.
    await prisma.$transaction(async (tx) => {
      await credits.refund(r.id, "REFUND", tx as any);
      throw new Error("outer rollback");
    }).catch(() => {});
    const afterOuterFail = await prisma.tryOnReservation.findUnique({ where: { id: r.id } });
    const refunds = (await ledgerFor(r.id)).filter((l) => l.reason === "REFUND");
    report("V6a refund inside outer tx rolls back with it",
      afterOuterFail?.status === "RENDERING" && refunds.length === 0,
      `status=${afterOuterFail?.status} refunds=${refunds.length}`);

    const out = await credits.refund(r.id, "REFUND", prisma as any);
    const fresh = await prisma.tryOnReservation.findUnique({ where: { id: r.id } });
    const refunds2 = (await ledgerFor(r.id)).filter((l) => l.reason === "REFUND");
    report("V6b standalone refund commits atomically after rollback",
      out.ok === true && fresh?.status === "REFUNDED" && refunds2.length === 1,
      `status=${fresh?.status} refunds=${refunds2.length}`);
  }

  // ══ V7: TEST budget isolation on real PG ══════════════════════════════
  {
    // Cap = current platform spend + 1, so exactly ONE more USER_FREE try
    // fits. Any TEST spend wrongly counted would make budgetLeft 0 already.
    const { tryOnPeriodKey, tryOnPeriodRange } = await import("./src/modules/try-on/try-on.periods.ts");
    const monthKey = tryOnPeriodKey(true, new Date());
    const range = tryOnPeriodRange(monthKey)!;
    const spendAgg = await prisma.tryOnCreditLedger.aggregate({
      where: { pool: { in: ["USER_FREE", "GUEST_PLATFORM"] }, reason: "RESERVE", createdAt: { gte: range.start, lt: range.end } },
      _sum: { delta: true },
    });
    const spend = -(spendAgg._sum.delta ?? 0);
    await settings.putDefaults({ platformMonthlyBudgetCredits: spend + 1 });
    await credits.grantCredits({ pool: "TEST", amount: 10, vendorId: V2, periodKey: "ALL", idempotencyKey: "v7-test-grant", note: "tx verify" }, prisma as any);
    const photo = await newPhoto2();
    const { reservation: t } = await reservations.createReservation({ userId: U2, productId: P2, photoId: photo.id, type: "", idempotencyKey: "v7-test", forcePool: "TEST" });
    await jobs[0].run(ctx);
    const tFresh = await prisma.tryOnReservation.findUnique({ where: { id: t.id } });
    report("V7a TEST reservation renders to CONFIRMED", t.pool === "TEST" && tFresh?.status === "CONFIRMED", `pool=${t.pool} status=${tFresh?.status}`);

    const photo2 = await newPhoto2();
    const { reservation: f1 } = await reservations.createReservation({ userId: U2, productId: P2, photoId: photo2.id, type: "", idempotencyKey: "v7-free1" });
    report("V7b USER_FREE still gets budget after TEST spend", f1.pool === "USER_FREE", `pool=${f1.pool}`);
    await jobs[0].run(ctx);

    const photo3 = await newPhoto2();
    const { reservation: f2 } = await reservations.createReservation({ userId: U2, productId: P2, photoId: photo3.id, type: "", idempotencyKey: "v7-free2" });
    report("V7c real USER_FREE spend exhausts budget → PLAN fallback", f2.pool === "PLAN", `pool=${f2.pool}`);
  }

  // ══ V8: plan-grant P2002/25P02 regression (the bug this fix addresses) ══
  {
    // User U already used all 3 USER_FREE tries (V2/V3/V4 CONFIRMED) and V5
    // already wrote `plan-grant:tx-vendor-1:2026-12`. The NEXT PLAN selection
    // re-attempts the same grant key inside the SERIALIZABLE reservation tx —
    // pre-fix this crashed with P2002→25P02→500.
    const photo = await newPhoto();
    const { reservation: pl } = await reservations.createReservation({ userId: U, productId: P, photoId: photo.id, type: "", idempotencyKey: "v8-plan-1" });
    report("V8a repeat PLAN reservation same month succeeds (grant key reused)", pl.pool === "PLAN", `pool=${pl.pool}`);

    const photoB = await newPhoto();
    const { reservation: pl2 } = await reservations.createReservation({ userId: U, productId: P, photoId: photoB.id, type: "", idempotencyKey: "v8-plan-2" });
    const grantRows = await prisma.tryOnCreditLedger.findMany({ where: { idempotencyKey: "plan-grant:tx-vendor-1:2026-12" } });
    report("V8b second PLAN reservation OK + exactly one GRANT row",
      pl2.pool === "PLAN" && grantRows.length === 1 && grantRows[0].delta === 5,
      `pool=${pl2.pool} grantRows=${grantRows.length}`);

    // Concurrent duplicate grants (autocommit path) → one row.
    const [g1, g2] = await Promise.all([
      credits.grantCredits({ pool: "WALLET", amount: 7, vendorId: V, periodKey: "ALL", idempotencyKey: "v8-dup-grant" }, prisma as any),
      credits.grantCredits({ pool: "WALLET", amount: 7, vendorId: V, periodKey: "ALL", idempotencyKey: "v8-dup-grant" }, prisma as any),
    ]);
    const dupRows = await prisma.tryOnCreditLedger.findMany({ where: { idempotencyKey: "v8-dup-grant" } });
    report("V8c concurrent duplicate grants → one ledger entry", g1.id === g2.id && dupRows.length === 1, `rows=${dupRows.length}`);

    // Concurrent reservation creation (different idempotency keys) — both for
    // U2/P2 which now resolves to PLAN (budget exhausted in V7) and hits the
    // vendor-2 grant upsert concurrently inside SERIALIZABLE txs.
    const outcomes = await Promise.allSettled([
      (async () => { const ph = await newPhoto2(); return reservations.createReservation({ userId: U2, productId: P2, photoId: ph.id, type: "", idempotencyKey: "v8-conc-a" }); })(),
      (async () => { const ph = await newPhoto2(); return reservations.createReservation({ userId: U2, productId: P2, photoId: ph.id, type: "", idempotencyKey: "v8-conc-b" }); })(),
    ]);
    const okCount = outcomes.filter((o) => o.status === "fulfilled").length;
    const errMsgs = outcomes.filter((o) => o.status === "rejected").map((o) => String((o as any).reason?.message ?? o.reason).slice(0, 80));
    report("V8d concurrent reservation creation attempted", true,
      `fulfilled=${okCount}/2 rejected=${errMsgs.join(" | ") || "none"}`);
  }

  const fails = results.filter((r) => r.startsWith("FAIL"));
  console.log(`\n=== ${results.length - fails.length}/${results.length} checks passed ===`);
  await prisma.$disconnect();
  process.exit(fails.length ? 1 : 0);
}

main().catch(async (e) => { console.error("FATAL", e); await prisma.$disconnect(); process.exit(2); });

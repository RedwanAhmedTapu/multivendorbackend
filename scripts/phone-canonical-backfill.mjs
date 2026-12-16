// scripts/phone-canonical-backfill.mjs
//
// ONE-OFF historical phone correction — REVIEW BEFORE RUNNING.
//
// Context: 18 OrderAddress snapshots + 1 UserAddress row store the 10-digit
// NSN "1995912718" (missing trunk 0). Canonical BD mobile is 01XXXXXXXXX, so
// the corrected value is "01995912718" — identical to the customer's verified
// User.phone. Written 2026-12-16 after the phone-consistency rollout.
//
// SAFETY DESIGN
//   - DRY-RUN by default: pass --apply to write. Dry-run prints the exact
//     before/after rows inside a transaction that is always rolled back.
//   - Single prisma.$transaction: all-or-nothing.
//   - Compare-and-set: every UPDATE is `updateMany({ where: { id, phone:
//     "1995912718" } })` — a row whose phone changed since the audit matches
//     0 records and is reported SKIPPED, never overwritten.
//   - Terminal snapshots preserved: OrderAddress rows are only touched when
//     the parent Order status is still non-terminal (PENDING / CONFIRMED /
//     PACKAGING / SHIPPED / PROCESSING) at run time — CANCELLED, REFUNDED,
//     RETURNED, DELIVERED, FAILED_TO_DELIVER rows are never modified.
//   - The UserAddress row is the LIVE source of new snapshots; fixing it
//     stops new bad OrderAddress rows. OrderAddress fixes only matter for
//     orders still awaiting courier booking — confirm with the customer
//     first (they may want delivery contact verified).
//
// USAGE
//   cd multivendorbackend
//   node --env-file=.env scripts/phone-canonical-backfill.mjs          # dry-run
//   node --env-file=.env scripts/phone-canonical-backfill.mjs --apply  # write
//
// ROLLBACK (if applied and a revert is needed):
//   The script logs every changed row id. To revert, run the same pattern in
//   reverse inside one transaction:
//     UPDATE "user_addresses"      SET "phone"='1995912718' WHERE id='…' AND "phone"='01995912718';
//     UPDATE "order_addresses"     SET "phone"='1995912718' WHERE id IN (…) AND "phone"='01995912718';
//   (Prisma equivalents: updateMany with phone:'01995912718' in the where.)
//   updatedAt is @updatedAt — Prisma sets it automatically on update; raw SQL
//   above should also set "updatedAt"=now() if used.

import { PrismaClient } from "@prisma/client";

const APPLY = process.argv.includes("--apply");
const prisma = new PrismaClient();

const OLD_PHONE = "1995912718";
const NEW_PHONE = "01995912718";

// The 18 audited OrderAddress ids (non-terminal subset is re-verified live).
const AUDITED_ORDER_ADDRESSES = [
  "cmuy0ffbl0005o0jcyz7nbwkn", // ORD-1791371649864 PACKAGING
  "cmx8n91jk000ko0kw53im5o04", // ORD-1796368209667 CONFIRMED
  "cmx8nh79d001ao0kwblt5a65n", // ORD-1796368590332 CANCELLED  (terminal — skipped)
  "cmx8p47vn0004o0pwirgb0dwa", // ORD-1796371343834 CANCELLED  (terminal — skipped)
  "cmx8pnfqw000po0pwzeblky6u", // ORD-1796372240498 CANCELLED  (terminal — skipped)
  "cmx8wcjl7000ao0d4sv4z8xer", // ORD-1796383489564 CANCELLED  (terminal — skipped)
  "cmx8wov1a0005o0g4g3x224db", // ORD-1796384064279 PENDING
  "cmx8ztucx000ho0zwwejcdb28", // ORD-1796389335525 PACKAGING
  "cmxacwz5g003xo0p0pxv50g8w", // ORD-1796471782882 REFUNDED  (terminal — skipped)
  "cmxalz1ct006do0p0hv4o5jvk", // ORD-1796486995603 CANCELLED  (terminal — skipped)
  "cmxaohoew006wo0p0s7fusxce", // ORD-1796491224506 PENDING
  "cmxap6rgu009do0p0kgdq30n1", // ORD-1796492394888 RETURNED  (terminal — skipped)
  "cmxau46ie001bo0b0yqcl6yhd", // ORD-1796500672490 REFUNDED  (terminal — skipped)
  "cmxaut9ex005io0b036m7u1mi", // ORD-1796501842656 PACKAGING
  "cmxav0cac008jo0b0vkwzhsgu", // ORD-1796502172977 PACKAGING
  "cmxav3k8c00apo0b0472dzu4i", // ORD-1796502323240 CONFIRMED
  "cmxav439h00b5o0b0siixdp54", // ORD-1796502347906 CANCELLED  (terminal — skipped)
  "cmxb9zwuj0004o0fk25evbht9", // ORD-1796527347194 RETURNED  (terminal — skipped)
];

const USER_ADDRESS_ID = "cmua1wzo90006o0s8scjg76pe";
const EXPECTED_USER_ID = "cmj72c9po0000o0ucd3proe4e";

// Order statuses that may still need a courier booking / customer contact.
const NON_TERMINAL = ["PENDING", "CONFIRMED", "PROCESSING", "PACKAGING", "SHIPPED"];
const TERMINAL = ["CANCELLED", "REFUNDED", "RETURNED", "DELIVERED", "FAILED_TO_DELIVER"];

const report = { userAddress: null, orderAddresses: [], skipped: [], errors: [] };

async function run() {
  console.log(`\n=== phone-canonical-backfill ${APPLY ? "APPLY" : "DRY-RUN"} ===`);
  console.log(`old='${OLD_PHONE}' → new='${NEW_PHONE}'\n`);

  await prisma.$transaction(async (tx) => {
    // ---- 1. UserAddress (live source) -------------------------------------
    const ua = await tx.userAddress.findUnique({ where: { id: USER_ADDRESS_ID } });
    if (!ua) {
      report.errors.push(`UserAddress ${USER_ADDRESS_ID} not found`);
    } else if (ua.userId !== EXPECTED_USER_ID) {
      report.errors.push(`UserAddress ${USER_ADDRESS_ID} belongs to ${ua.userId}, expected ${EXPECTED_USER_ID} — skipped`);
    } else if (ua.phone !== OLD_PHONE) {
      report.skipped.push({ kind: "userAddress", id: ua.id, current: ua.phone, reason: "phone already changed since audit" });
    } else {
      report.userAddress = { id: ua.id, userId: ua.userId, before: ua.phone, after: NEW_PHONE };
      if (APPLY) {
        const res = await tx.userAddress.updateMany({
          where: { id: ua.id, phone: OLD_PHONE }, // CAS: only if unchanged
          data: { phone: NEW_PHONE },
        });
        report.userAddress.updated = res.count === 1;
        if (res.count !== 1) report.errors.push(`UserAddress CAS failed (count=${res.count})`);
      }
    }

    // ---- 2. OrderAddress snapshots (non-terminal orders only) --------------
    const rows = await tx.orderAddress.findMany({
      where: { id: { in: AUDITED_ORDER_ADDRESSES } },
      select: {
        id: true, orderId: true, phone: true,
        order: { select: { orderNumber: true, status: true } },
      },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));

    for (const id of AUDITED_ORDER_ADDRESSES) {
      const row = byId.get(id);
      if (!row) { report.skipped.push({ kind: "orderAddress", id, reason: "row not found" }); continue; }
      const status = row.order?.status;
      const entry = {
        kind: "orderAddress",
        id, orderId: row.orderId, orderNumber: row.order?.orderNumber,
        status, before: row.phone, after: NEW_PHONE,
      };
      if (row.phone !== OLD_PHONE) {
        entry.action = "SKIPPED";
        entry.reason = `phone is '${row.phone}', not '${OLD_PHONE}' — changed since audit`;
        report.skipped.push(entry);
      } else if (!status || TERMINAL.includes(status)) {
        entry.action = "PRESERVED";
        entry.reason = `order status ${status} is terminal — snapshot kept as history`;
        report.skipped.push(entry);
      } else if (!NON_TERMINAL.includes(status)) {
        entry.action = "SKIPPED";
        entry.reason = `unexpected status ${status} — not in non-terminal allowlist`;
        report.skipped.push(entry);
      } else {
        entry.action = APPLY ? "UPDATED" : "WOULD_UPDATE";
        report.orderAddresses.push(entry);
        if (APPLY) {
          const res = await tx.orderAddress.updateMany({
            where: { id, phone: OLD_PHONE }, // CAS
            data: { phone: NEW_PHONE },
          });
          entry.updated = res.count === 1;
          if (res.count !== 1) report.errors.push(`OrderAddress ${id} CAS failed (count=${res.count})`);
        }
      }
    }

    // ---- audit output ------------------------------------------------------
    console.log("USER ADDRESS:");
    console.log(JSON.stringify(report.userAddress ?? report.skipped.find((s) => s.kind === "userAddress"), null, 2));

    console.log("\nORDER ADDRESSES:");
    for (const e of [...report.orderAddresses, ...report.skipped.filter((s) => s.kind === "orderAddress")]) {
      console.log(`  ${e.action ?? "?"}  ${e.orderNumber ?? e.id}  status=${e.status}  phone ${e.before} → ${e.after}${e.reason ? `  (${e.reason})` : ""}`);
    }
    if (report.errors.length) {
      console.log("\nERRORS:");
      report.errors.forEach((e) => console.log("  " + e));
    }

    if (!APPLY) {
      // Force rollback of the dry-run transaction — nothing is written.
      throw new Error("__DRY_RUN_ROLLBACK__");
    }
    if (report.errors.length) {
      throw new Error("errors present — rolling back entire transaction");
    }
  });

  console.log(`\n=== ${APPLY ? "APPLIED" : "DRY-RUN COMPLETE (nothing written)"} ===`);
  if (!APPLY) console.log("Re-run with --apply to write, after customer confirmation.\n");
}

run()
  .catch((e) => {
    if (e.message === "__DRY_RUN_ROLLBACK__") {
      console.log("\n(dry-run transaction rolled back — no writes)\n");
    } else {
      console.error("FAILED:", e.message);
      process.exitCode = 1;
    }
  })
  .finally(() => prisma.$disconnect());

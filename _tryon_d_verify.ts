import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const res = await p.tryOnReservation.findMany({ orderBy: { createdAt: "desc" }, take: 3, select: { id: true, productId: true, pool: true, credits: true, status: true, failureReason: true, createdAt: true } });
console.log("RESERVATIONS:", JSON.stringify(res, null, 1));
const renders = await p.tryOnRender.findMany({ orderBy: { createdAt: "desc" }, take: 3, select: { reservationId: true, status: true, error: true } });
console.log("RENDERS:", JSON.stringify(renders));
const ledger = await p.tryOnCreditLedgerEntry.findMany({ orderBy: { createdAt: "desc" }, take: 6, select: { pool: true, type: true, credits: true, userId: true, vendorId: true } });
console.log("LEDGER:", JSON.stringify(ledger));
await p.$disconnect();

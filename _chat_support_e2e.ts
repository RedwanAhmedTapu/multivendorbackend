// _chat_support_e2e.ts — live user→admin→user support-chat check against the
// running backend (http://localhost:5000). Read-only DB lookups; creates ONE
// USER_SUPPORT conversation + 2 messages in the dev database.
import "dotenv/config";
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const BASE = process.env.CHAT_BASE ?? "http://localhost:5000/api/chat";
const SECRET = process.env.ACCESS_TOKEN_SECRET!;
const SENTINEL = "csupportinbox0000000000001";

const tok = (id: string, role: string) => jwt.sign({ id, role }, SECRET, { expiresIn: "10m" });

async function api(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function main() {
  const customer = await prisma.user.findFirst({
    where: { role: "CUSTOMER", isActive: true },
    select: { id: true, name: true },
  });
  if (!customer) throw new Error("no active customer user");

  // admin-side support staff: prefer an EMPLOYEE with customerSupport, else ADMIN's employee
  const staffEmp = await prisma.employee.findFirst({
    where: { isActive: true, vendorId: null, user: { role: { in: ["ADMIN", "EMPLOYEE"] }, isActive: true } },
    orderBy: { createdAt: "asc" },
    select: { id: true, userId: true, user: { select: { id: true, role: true, isActive: true } }, permissions: true },
  });
  if (!staffEmp?.user) throw new Error("no admin-side staff user");

  console.log("customer:", customer.id, customer.name);
  console.log("staff user:", staffEmp.user.id, staffEmp.user.role, "emp:", staffEmp.id);

  const custTok = tok(customer.id, "CUSTOMER");
  const staffTok = tok(staffEmp.user.id, staffEmp.user.role);

  // 1) customer opens/reuses the support conversation via the sentinel
  const fc = await api(custTok, "POST", "/conversations/find-or-create", {
    type: "USER_SUPPORT",
    otherParticipant: { id: SENTINEL, type: "ADMIN", displayName: "FinixMart Support" },
  });
  console.log("find-or-create:", fc.status, JSON.stringify(fc.body?.data?.id ?? fc.body).slice(0, 200));
  if (fc.status !== 200) return;
  const convId = fc.body.data.id;

  // 2) customer sends a message
  const m1 = await api(custTok, "POST", "/messages", {
    conversationId: convId, content: "E2E test: hello from customer", clientId: `e2e-${Date.now()}`,
  });
  console.log("customer send:", m1.status, m1.body?.data?.senderType);

  // 3) staff replies (viaSupport — not a participant)
  const m2 = await api(staffTok, "POST", "/messages", {
    conversationId: convId, content: "E2E test: support reply", clientId: `e2e-${Date.now()}-s`,
  });
  console.log("staff send:", m2.status, m2.body?.data?.senderType);

  // 4) customer reads history — both messages present
  const hist = await api(custTok, "GET", `/messages/conversation/${convId}?limit=20`);
  const texts = (hist.body?.data ?? []).map((m: any) => `${m.senderType}:${m.content}`);
  console.log("history:", hist.status, JSON.stringify(texts));

  // 5) stranger check: another random customer must NOT read this conversation
  const other = await prisma.user.findFirst({ where: { role: "CUSTOMER", isActive: true, id: { not: customer.id } }, select: { id: true } });
  if (other) {
    const r = await api(tok(other.id, "CUSTOMER"), "GET", `/messages/conversation/${convId}`);
    console.log("stranger read (expect 404):", r.status);
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());

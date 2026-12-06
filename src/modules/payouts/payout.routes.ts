// src/modules/payouts/payout.routes.ts
//
//   /api/admin/payouts   ADMIN only: policy + per-cycle settings, vendor rules /
//                        holds, payout accounts (verification queue), preview,
//                        batches (draft → submit → approve → export), items
//                        (hold / resume / cancel / mark paid / fail / reverse),
//                        proofs, transactions, lists, statement, audit.
//   /api/vendor/payouts  the store owner's own summary, statement, export and
//                        payout accounts. The vendor id always comes from the
//                        session, never from the request.
// The legacy /api/payout routes (disabled processor, 410) are untouched.
//
// The payout module is always on. The legacy /api/payout routes (disabled
// processor, 410) are untouched. Payouts are owner/admin only; no vendor
// staff here.

import { Router, type Request, type Response } from "express";
import multer from "multer";
import { authenticateUser, authorizeRoles } from "../../middlewares/auth.middleware.ts";
import type { AuthRequest } from "../../middlewares/auth.middleware.ts";
import { actorOf, handle, qInt, qStr, requireVendorOwner, vendorOf } from "../subscriptions/http.ts";
import { payoutService, type PayoutService } from "./payout.service.ts";

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(file.mimetype)) {
      cb(new Error("Proofs must be a JPG, PNG, WebP image or a PDF"));
      return;
    }
    cb(null, true);
  },
}).single("file");

/**
 * Full bank numbers are sensitive. There is no permission key for this in the
 * role model, so access is an explicit admin allowlist from the environment:
 * PAYOUT_VIEW_SENSITIVE="userId1,userId2" (or "*"). Anything else gets the
 * masked sheet, which is the default everywhere else in this module.
 */
export function canViewSensitive(req: AuthRequest): boolean {
  const raw = String(process.env.PAYOUT_VIEW_SENSITIVE ?? "").trim();
  if (!raw) return false;
  const allowed = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const ids = [req.user?.rawId, req.user?.id].filter(Boolean) as string[];
  return allowed.includes("*") || ids.some((id) => allowed.includes(id));
}

/**
 * `payout:paid-without-proof` has no key in the role model either: the waiver
 * is an explicit per-admin environment grant, closed by default. The service
 * still requires a ≥15-character reason and records + audits the waiver.
 */
export function canWaiveProof(req: AuthRequest): boolean {
  const raw = String(process.env.PAYOUT_PAID_WITHOUT_PROOF ?? "").trim();
  if (!raw) return false;
  const allowed = raw.split(",").map((s) => s.trim()).filter(Boolean);
  const ids = [req.user?.rawId, req.user?.id].filter(Boolean) as string[];
  return allowed.includes("*") || ids.some((id) => allowed.includes(id));
}

const sendXlsx = (res: Response, file: { buffer: Buffer; fileName: string }) => {
  res.setHeader("Content-Type", XLSX_MIME);
  res.setHeader("Content-Disposition", `attachment; filename="${file.fileName}"`);
  res.send(file.buffer);
};

const itemFilters = (req: Request) => ({
  status: qStr(req.query.status),
  vendorId: qStr(req.query.vendorId),
  batchId: qStr(req.query.batchId),
  method: qStr(req.query.method),
  search: qStr(req.query.search),
  from: qStr(req.query.from),
  to: qStr(req.query.to),
  page: qInt(req.query.page),
  pageSize: qInt(req.query.pageSize),
});

export function createAdminPayoutRouter(get: () => PayoutService = payoutService) {
  const r = Router();
  r.use(authenticateUser, authorizeRoles("ADMIN"));
  const s = () => get();

  r.get("/overview", handle(async (_req, res) => res.json({ success: true, data: await s().overview() })));
  r.get("/policy", handle(async (_req, res) => res.json({ success: true, data: await s().getPolicy() })));
  r.put("/policy", handle(async (req, res) => res.json({ success: true, data: await s().setPolicy(req.body, actorOf(req)) })));

  r.get("/cycles", handle(async (_req, res) => res.json({ success: true, data: await s().getCycleSettings() })));
  r.put("/cycles/:cycle", handle(async (req, res) => res.json({ success: true, data: await s().setCycleSetting(req.params.cycle, req.body ?? {}, actorOf(req)) })));

  r.get("/rules", handle(async (_req, res) => res.json({ success: true, data: await s().listRules() })));
  r.put("/rules/:vendorId", handle(async (req, res) => res.json({ success: true, data: await s().setRule(req.params.vendorId, req.body ?? {}, actorOf(req)) })));
  r.post("/vendors/:vendorId/:action", handle(async (req, res) => {
    const action = req.params.action;
    if (!["hold", "release", "pause", "resume"].includes(action)) {
      res.status(404).json({ success: false, code: "NOT_FOUND", message: "Unknown action" });
      return;
    }
    res.json({ success: true, data: await s().setVendorState(req.params.vendorId, action as "hold", req.body ?? {}, actorOf(req)) });
  }));
  r.get("/vendors/:vendorId/eligibility", handle(async (req, res) => res.json({ success: true, data: await s().eligibilityFor(req.params.vendorId) })));

  // ─── payout accounts + verification queue ────────────────────────────────
  r.get("/accounts", handle(async (req, res) => res.json({ success: true, data: await s().listAllAccounts({ status: qStr(req.query.status), active: req.query.active === undefined ? undefined : req.query.active === "true" || req.query.active === "1", page: qInt(req.query.page), pageSize: qInt(req.query.pageSize) }) })));
  r.get("/vendors/:vendorId/accounts", handle(async (req, res) => res.json({ success: true, data: await s().listAccounts(req.params.vendorId) })));
  r.post("/vendors/:vendorId/accounts", handle(async (req, res) => res.status(201).json({ success: true, data: await s().createAccount(req.params.vendorId, req.body ?? {}, actorOf(req)) })));
  r.patch("/accounts/:accountId", handle(async (req, res) => res.json({ success: true, data: await s().updateAccount(null, req.params.accountId, req.body ?? {}, actorOf(req)) })));
  r.post("/accounts/:accountId/default", handle(async (req, res) => res.json({ success: true, data: await s().makeAccountDefault(null, req.params.accountId, actorOf(req)) })));
  r.post("/accounts/:accountId/verify", handle(async (req, res) => res.json({ success: true, data: await s().verifyAccount(req.params.accountId, req.body ?? {}, actorOf(req)) })));
  r.post("/accounts/:accountId/reject", handle(async (req, res) => res.json({ success: true, data: await s().rejectAccount(req.params.accountId, req.body?.reason, actorOf(req)) })));
  r.post("/accounts/:accountId/disable", handle(async (req, res) => res.json({ success: true, data: await s().disableAccount(null, req.params.accountId, req.body?.reason, actorOf(req)) })));

  r.get("/preview", handle(async (req, res) => res.json({ success: true, data: await s().preview({ onlyDue: req.query.onlyDue === "1" || req.query.onlyDue === "true", date: qStr(req.query.date), cycle: qStr(req.query.cycle), search: qStr(req.query.search) }) })));

  // ─── batches ─────────────────────────────────────────────────────────────
  r.get("/batches", handle(async (req, res) => res.json({ success: true, data: await s().listBatches({ status: qStr(req.query.status), cycle: qStr(req.query.cycle), search: qStr(req.query.search), from: qStr(req.query.from), to: qStr(req.query.to), page: qInt(req.query.page), pageSize: qInt(req.query.pageSize) }) })));
  r.post("/batches", handle(async (req, res) => res.status(201).json({ success: true, data: await s().createBatch(req.body ?? {}, actorOf(req)) })));
  r.get("/batches/:id", handle(async (req, res) => res.json({ success: true, data: await s().getBatch(req.params.id) })));
  r.post("/batches/:id/submit", handle(async (req, res) => res.json({ success: true, data: await s().submitBatch(req.params.id, actorOf(req)) })));
  r.post("/batches/:id/approve", handle(async (req, res) => res.json({ success: true, data: await s().approveBatch(req.params.id, actorOf(req)) })));
  r.post("/batches/:id/cancel", handle(async (req, res) => res.json({ success: true, data: await s().cancelBatch(req.params.id, req.body?.reason, actorOf(req)) })));
  r.post("/batches/:id/refresh-accounts", handle(async (req, res) => res.json({ success: true, data: await s().refreshAccountSnapshots(req.params.id, actorOf(req)) })));
  r.post("/batches/:id/export", handle(async (req, res) => {
    const out = await s().exportBatch(req.params.id, actorOf(req), { fullNumbers: canViewSensitive(req) });
    res.setHeader("X-Export-Sha256", out.hash);
    sendXlsx(res, out);
    return undefined;
  }));

  // ─── items, proofs, payment / failure / reversal ─────────────────────────
  r.get("/items", handle(async (req, res) => res.json({ success: true, data: await s().listItems(itemFilters(req)) })));
  r.get("/items/:id", handle(async (req, res) => res.json({ success: true, data: await s().getItem(req.params.id) })));
  r.post("/items/:id/hold", handle(async (req, res) => res.json({ success: true, data: await s().holdItem(req.params.id, req.body?.reason, actorOf(req)) })));
  r.post("/items/:id/resume", handle(async (req, res) => res.json({ success: true, data: await s().resumeItem(req.params.id, actorOf(req), { batchId: req.body?.batchId }) })));
  r.post("/items/:id/release", handle(async (req, res) => res.json({ success: true, data: await s().resumeItem(req.params.id, actorOf(req), { batchId: req.body?.batchId }) })));
  r.post("/items/:id/cancel", handle(async (req, res) => res.json({ success: true, data: await s().cancelItem(req.params.id, req.body?.reason, actorOf(req)) })));
  r.post("/items/:id/mark-paid", handle(async (req, res) => {
    const body = { ...(req.body ?? {}) };
    // Proof waiver is an explicit grant; without it the waiver fields are
    // dropped so the service enforces trxId + at least one proof file.
    if (!canWaiveProof(req)) {
      delete body.waiverReason;
      body.waiver = undefined;
    }
    res.json({ success: true, data: await s().markItemPaid(req.params.id, body, actorOf(req)) });
  }));
  r.post("/items/:id/fail", handle(async (req, res) => res.json({ success: true, data: await s().failItem(req.params.id, req.body ?? {}, actorOf(req)) })));
  r.post("/items/:id/confirm-reversal", handle(async (req, res) => res.json({ success: true, data: await s().confirmReversal(req.params.id, req.body ?? {}, actorOf(req)) })));

  r.get("/items/:id/proofs", handle(async (req, res) => res.json({ success: true, data: await s().listProofs(req.params.id) })));
  r.post("/items/:id/proofs", (req, res, next) => proofUpload(req, res, (err) => (err ? next(err) : next())), handle(async (req, res) => {
    const file = (req as Request & { file?: Express.Multer.File }).file;
    const input = {
      ...(req.body ?? {}),
      ...(file ? { file: file.buffer, mimeType: file.mimetype, filename: file.originalname } : {}),
    };
    res.status(201).json({ success: true, data: await s().addProof(req.params.id, input, actorOf(req)) });
  }));
  r.get("/proofs/:proofId/url", handle(async (req, res) => res.json({ success: true, data: await s().proofSignedUrl(req.params.proofId) })));

  r.get("/transactions", handle(async (req, res) => res.json({ success: true, data: await s().listTransactions({ event: qStr(req.query.event), vendorId: qStr(req.query.vendorId), batchId: qStr(req.query.batchId), search: qStr(req.query.search), from: qStr(req.query.from), to: qStr(req.query.to), page: qInt(req.query.page), pageSize: qInt(req.query.pageSize) }) })));

  r.get("/vendors/:vendorId/statement", handle(async (req, res) => res.json({ success: true, data: await s().vendorStatement(req.params.vendorId, { from: qStr(req.query.from), to: qStr(req.query.to), status: qStr(req.query.status), page: qInt(req.query.page), pageSize: qInt(req.query.pageSize) }) })));
  r.post("/vendors/:vendorId/statement/export", handle(async (req, res) => {
    const out = await s().vendorStatementExport(req.params.vendorId, { from: qStr(req.query.from) ?? qStr(req.body?.from), to: qStr(req.query.to) ?? qStr(req.body?.to) });
    sendXlsx(res, out);
    return undefined;
  }));

  r.get("/audit", handle(async (req, res) => res.json({ success: true, data: await s().listAudit({ entity: qStr(req.query.entity), entityId: qStr(req.query.entityId), action: qStr(req.query.action), limit: qInt(req.query.limit) }) })));
  return r;
}

export function createVendorPayoutRouter(get: () => PayoutService = payoutService) {
  const r = Router();
  r.use(authenticateUser, requireVendorOwner);
  const s = () => get();

  r.get("/summary", handle(async (req, res) => res.json({ success: true, data: await s().vendorSummary(vendorOf(req)) })));

  r.get("/statement", handle(async (req, res) => res.json({ success: true, data: await s().vendorStatement(vendorOf(req), { from: qStr(req.query.from), to: qStr(req.query.to), status: qStr(req.query.status), page: qInt(req.query.page), pageSize: qInt(req.query.pageSize) }) })));
  r.post("/statement/export", handle(async (req, res) => {
    const out = await s().vendorStatementExport(vendorOf(req), { from: qStr(req.query.from) ?? qStr(req.body?.from), to: qStr(req.query.to) ?? qStr(req.body?.to) });
    sendXlsx(res, out);
    return undefined;
  }));

  r.get("/accounts", handle(async (req, res) => res.json({ success: true, data: await s().listAccounts(vendorOf(req)) })));
  r.post("/accounts", handle(async (req, res) => res.status(201).json({ success: true, data: await s().createAccount(vendorOf(req), req.body ?? {}, actorOf(req)) })));
  r.patch("/accounts/:accountId", handle(async (req, res) => res.json({ success: true, data: await s().updateAccount(vendorOf(req), req.params.accountId, req.body ?? {}, actorOf(req)) })));
  r.post("/accounts/:accountId/default", handle(async (req, res) => res.json({ success: true, data: await s().makeAccountDefault(vendorOf(req), req.params.accountId, actorOf(req)) })));
  r.post("/accounts/:accountId/disable", handle(async (req, res) => res.json({ success: true, data: await s().disableAccount(vendorOf(req), req.params.accountId, req.body?.reason, actorOf(req)) })));

  return r;
}

// src/modules/auth/routes/mfa.routes.ts
import { Router } from "express";
import type { Request, Response } from "express";
import {
  status,
  setupStart,
  setupVerify,
  disable,
  regenerateCodes,
  sessions,
  revokeSession,
  getPolicy,
  putPolicy,
  enrollmentStart,
  verify,
} from "../controllers/mfa.controller.ts";
import {
  authenticateUser,
  authorizeRoles,
} from "../../../middlewares/auth.middleware.ts";
import {
  authGeneralRateLimiter,
  mfaVerifyLimiter,
} from "../../../middlewares/rateLimit.middleware.ts";

const router = Router();

router.use(authGeneralRateLimiter);

// Public, challenge-scoped login completion.
router.post("/verify", mfaVerifyLimiter, (req: Request, res: Response) => verify(req, res));
router.post("/enrollment/start", mfaVerifyLimiter, (req: Request, res: Response) =>
  enrollmentStart(req, res)
);

// Authenticated self-service management (self-scoped by req.user.rawId).
router.get("/status", authenticateUser, (req, res) => status(req as any, res));
router.post("/setup/start", authenticateUser, (req, res) => setupStart(req as any, res));
router.post("/setup/verify", authenticateUser, (req, res) => setupVerify(req as any, res));
router.post("/disable", authenticateUser, (req, res) => disable(req as any, res));
router.post("/recovery-codes/regenerate", authenticateUser, (req, res) =>
  regenerateCodes(req as any, res)
);
router.get("/sessions", authenticateUser, (req, res) => sessions(req as any, res));
router.delete("/sessions/:sessionId", authenticateUser, (req, res) =>
  revokeSession(req as any, res)
);

// Admin-only enforcement policy.
router.get("/policy", authenticateUser, authorizeRoles("ADMIN"), (req, res) =>
  getPolicy(req as any, res)
);
router.put("/policy", authenticateUser, authorizeRoles("ADMIN"), (req, res) =>
  putPolicy(req as any, res)
);

export default router;

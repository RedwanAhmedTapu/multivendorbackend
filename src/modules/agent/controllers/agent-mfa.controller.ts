// src/modules/agent/controllers/agent-mfa.controller.ts
// Agent MFA self-service management. Mirrors the user MFA endpoints but
// scoped by the agent token (authenticateAgent → req.agent.id). Uses the
// shared MFA core services with kind "agent" (AgentMfa /
// AgentMfaRecoveryCode tables). Secrets and recovery codes are never logged.
import bcrypt from "bcryptjs";
import { handle, ok, AgentError } from "../agent-http.ts";
import { agentDb } from "../agent-db.ts";
import type { AgentRequest } from "../middlewares/agent-auth.middleware.ts";
import {
  getMfaStatus,
  startEnrollment,
  confirmEnrollment,
  verifySecondFactor,
  disableMfa,
} from "../../auth/mfa/mfa.service.ts";
import { regenerateRecoveryCodes } from "../../auth/mfa/recovery-code.service.ts";

async function verifyAgentPassword(agentId: string, password: unknown): Promise<void> {
  const agent = await agentDb.prisma.agent.findUnique({
    where: { id: agentId },
    select: { passwordHash: true },
  });
  if (!agent || typeof password !== "string" || !(await bcrypt.compare(password, agent.passwordHash))) {
    throw new AgentError("Invalid password", 403, "INVALID_PASSWORD");
  }
}

// GET /api/agent/auth/mfa/status
export const status = handle(async (req: AgentRequest, res) => {
  ok(res, await getMfaStatus("agent", req.agent!.id));
});

// POST /api/agent/auth/mfa/setup/start  { password }
export const setupStart = handle(async (req: AgentRequest, res) => {
  await verifyAgentPassword(req.agent!.id, req.body?.password);
  const agent = await agentDb.prisma.agent.findUnique({
    where: { id: req.agent!.id },
    select: { id: true, email: true, agentCode: true },
  });
  if (!agent) throw new AgentError("Agent not found", 404, "NOT_FOUND");
  ok(res, await startEnrollment("agent", agent.id, agent.email ?? agent.agentCode));
});

// POST /api/agent/auth/mfa/setup/verify  { code }
export const setupVerify = handle(async (req: AgentRequest, res) => {
  const result = await confirmEnrollment("agent", req.agent!.id, String(req.body?.code ?? ""));
  ok(res, { message: "MFA enabled", recoveryCodes: result.recoveryCodes });
});

// POST /api/agent/auth/mfa/disable  { password, code | recoveryCode }
export const disable = handle(async (req: AgentRequest, res) => {
  await verifyAgentPassword(req.agent!.id, req.body?.password);
  const valid = await verifySecondFactor("agent", req.agent!.id, {
    code: typeof req.body?.code === "string" ? req.body.code : undefined,
    recoveryCode: typeof req.body?.recoveryCode === "string" ? req.body.recoveryCode : undefined,
  });
  if (!valid) throw new AgentError("Invalid verification code", 403, "MFA_VERIFY_FAILED");
  await disableMfa("agent", req.agent!.id);
  ok(res, { message: "MFA disabled" });
});

// POST /api/agent/auth/mfa/recovery-codes/regenerate  { password, code }
export const regenerateCodes = handle(async (req: AgentRequest, res) => {
  await verifyAgentPassword(req.agent!.id, req.body?.password);
  const valid = await verifySecondFactor("agent", req.agent!.id, {
    code: typeof req.body?.code === "string" ? req.body.code : undefined,
  });
  if (!valid) throw new AgentError("Invalid verification code", 403, "MFA_VERIFY_FAILED");
  const recoveryCodes = await regenerateRecoveryCodes("agent", req.agent!.id);
  ok(res, { recoveryCodes });
});

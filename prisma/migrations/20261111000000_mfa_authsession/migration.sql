-- MFA + AuthSession registry (additive, CREATE-only).
-- UserMfa / MfaRecoveryCode / AuthSession for user accounts and the
-- AgentMfa / AgentMfaRecoveryCode mirrors for the separate agent identity.
-- No existing table or data is modified.

-- CreateEnum
CREATE TYPE "public"."MfaStatus" AS ENUM ('PENDING', 'ENABLED', 'DISABLED');

-- AlterEnum
-- PostgreSQL 12+ allows ADD VALUE inside a transaction as long as the new
-- value is not used in the same transaction; this migration never uses it.
ALTER TYPE "public"."LoginMethod" ADD VALUE IF NOT EXISTS 'MFA';

-- CreateTable
CREATE TABLE "public"."user_mfa" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "totpSecretEnc" TEXT NOT NULL,
    "status" "public"."MfaStatus" NOT NULL DEFAULT 'PENDING',
    "enabledAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_mfa_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."mfa_recovery_codes" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mfa_recovery_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."auth_sessions" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "refreshTokenHash" TEXT NOT NULL,
    "ip" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "auth_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."agent_mfa" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "totpSecretEnc" TEXT NOT NULL,
    "status" "public"."MfaStatus" NOT NULL DEFAULT 'PENDING',
    "enabledAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "agent_mfa_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public"."agent_mfa_recovery_codes" (
    "id" TEXT NOT NULL,
    "agentId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_mfa_recovery_codes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "user_mfa_userId_key" ON "public"."user_mfa"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "mfa_recovery_codes_codeHash_key" ON "public"."mfa_recovery_codes"("codeHash");

-- CreateIndex
CREATE INDEX "mfa_recovery_codes_userId_idx" ON "public"."mfa_recovery_codes"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "auth_sessions_refreshTokenHash_key" ON "public"."auth_sessions"("refreshTokenHash");

-- CreateIndex
CREATE INDEX "auth_sessions_userId_revokedAt_idx" ON "public"."auth_sessions"("userId", "revokedAt");

-- CreateIndex
CREATE UNIQUE INDEX "agent_mfa_agentId_key" ON "public"."agent_mfa"("agentId");

-- CreateIndex
CREATE UNIQUE INDEX "agent_mfa_recovery_codes_codeHash_key" ON "public"."agent_mfa_recovery_codes"("codeHash");

-- CreateIndex
CREATE INDEX "agent_mfa_recovery_codes_agentId_idx" ON "public"."agent_mfa_recovery_codes"("agentId");

-- AddForeignKey
ALTER TABLE "public"."user_mfa" ADD CONSTRAINT "user_mfa_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."mfa_recovery_codes" ADD CONSTRAINT "mfa_recovery_codes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."auth_sessions" ADD CONSTRAINT "auth_sessions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."agent_mfa" ADD CONSTRAINT "agent_mfa_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "public"."agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."agent_mfa_recovery_codes" ADD CONSTRAINT "agent_mfa_recovery_codes_agentId_fkey" FOREIGN KEY ("agentId") REFERENCES "public"."agents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

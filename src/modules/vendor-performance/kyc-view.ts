// src/modules/vendor-performance/kyc-view.ts
//
// Phase 4: per-document KYC view for the admin compliance tab. Pure — the
// service loads documents + notice ledger and this module applies the same
// rules the sweep and the score use.

import {
  vendorDocumentTypeConfig,
  type VendorDocumentContext,
} from "../../constants/vendor-documents.ts";
import {
  daysUntilExpiry,
  documentState,
  kycStatus,
  kycValidWeightPct,
  shouldRestrictKyc,
  type KycConfig,
  type KycState,
} from "./kyc.ts";
import { addDays } from "./metrics.ts";

export interface KycNoticeView {
  window: number;
  notifiedAt: Date;
}

export interface VendorKycDocumentInput {
  id: string;
  type: string;
  /** Stored DocumentVerificationStatus. */
  verificationStatus: string;
  expiresAt: Date | null;
  createdAt: Date;
  notices?: KycNoticeView[];
}

export interface VendorKycDocumentView {
  id: string;
  type: string;
  label: string;
  status: string;
  state: KycState;
  requiresExpiry: boolean;
  expiresAt: Date | null;
  createdAt: Date;
  /** Whole days until expiry; negative once past. Null without a date. */
  daysLeft: number | null;
  /** Days left in the grace window after expiry; negative once past grace. */
  graceDaysLeft: number | null;
  notices: KycNoticeView[];
}

export interface VendorKycView {
  headline: string | null;
  validWeightPct: number | null;
  restricted: boolean;
  documents: VendorKycDocumentView[];
}

export function buildVendorKycView(
  documents: readonly VendorKycDocumentInput[],
  ctx: VendorDocumentContext,
  now: Date,
  config: KycConfig,
): VendorKycView {
  const expiringSoonDays = Math.max(...config.noticeWindows, 0);

  const mapped: VendorKycDocumentView[] = documents.map((document) => {
    const typeConfig = vendorDocumentTypeConfig(document.type);
    const expiresAt = document.expiresAt;
    return {
      id: document.id,
      type: document.type,
      label: typeConfig?.label ?? document.type,
      status: document.verificationStatus,
      state: documentState(
        { type: document.type, status: document.verificationStatus, expiresAt },
        now,
        expiringSoonDays,
      ),
      requiresExpiry: typeConfig?.requiresExpiry ?? false,
      expiresAt,
      createdAt: document.createdAt,
      daysLeft: expiresAt ? daysUntilExpiry(expiresAt, now) : null,
      graceDaysLeft: expiresAt
        ? daysUntilExpiry(addDays(expiresAt, config.graceDays), now)
        : null,
      notices: [...(document.notices ?? [])].sort((a, b) => a.window - b.window),
    };
  });

  mapped.sort(
    (a, b) => a.label.localeCompare(b.label) || b.createdAt.getTime() - a.createdAt.getTime(),
  );

  const ruleInputs = documents.map((document) => ({
    type: document.type,
    status: document.verificationStatus,
    expiresAt: document.expiresAt,
    createdAt: document.createdAt,
  }));

  return {
    headline: kycStatus(ruleInputs, ctx, now, config),
    validWeightPct: kycValidWeightPct(ruleInputs, ctx, now, config),
    restricted: shouldRestrictKyc(ruleInputs, ctx, now, config),
    documents: mapped,
  };
}

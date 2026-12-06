// Payout cutover switches. The batch-based payout module is always on; the
// legacy processVendorPayouts flow stays disabled (its /api/payout routes
// answer 410 and its order loop would rewrite DELIVERED -> REFUNDED).
//
//   LEGACY_PAYOUT_ORDER_REWRITE  kept for the in-service guard only; the
//                                surrounding flow can never run now.
const isOn = (raw: string | undefined): boolean =>
  /^(1|true|yes|on)$/i.test(String(raw ?? "").trim());

export const payoutBatchEnabled = (): boolean => true;

export const legacyPayoutOrderRewriteEnabled = (): boolean =>
  isOn(process.env.LEGACY_PAYOUT_ORDER_REWRITE);

/**
 * The legacy flow is permanently off: the batch module is always enabled,
 * so the old payout path (including its destructive order-status rewrite)
 * must never run.
 */
export const legacyPayoutFlowEnabled = (): boolean => false;

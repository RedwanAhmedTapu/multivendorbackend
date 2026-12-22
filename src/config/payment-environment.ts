// Single source for payment-gateway credential environment selection.
//
// PAYMENT_ENVIRONMENT=SANDBOX|PRODUCTION explicitly pins the environment.
//
// Launch safety (first production deploy = EPS SANDBOX only):
//   - NODE_ENV=production REQUIRES PAYMENT_ENVIRONMENT to be set explicitly;
//     missing/invalid values throw at module load (process refuses to boot).
//   - PAYMENT_ENVIRONMENT=PRODUCTION additionally requires
//     PAYMENT_ALLOW_LIVE_PAYMENTS=true — live charging is a deliberate,
//     two-key decision, never a NODE_ENV side effect.
//   - Outside production the fallback remains SANDBOX (dev/test never touch
//     live gateways).
export type PaymentEnvironment = "SANDBOX" | "PRODUCTION";

const override = (process.env.PAYMENT_ENVIRONMENT || "").trim().toUpperCase();

function resolve(): PaymentEnvironment {
  if (override === "SANDBOX") return "SANDBOX";
  if (override === "PRODUCTION") {
    if (process.env.PAYMENT_ALLOW_LIVE_PAYMENTS === "true") return "PRODUCTION";
    throw new Error(
      "PAYMENT_ENVIRONMENT=PRODUCTION requires PAYMENT_ALLOW_LIVE_PAYMENTS=true (live payments not authorized)",
    );
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "PAYMENT_ENVIRONMENT must be explicitly set to SANDBOX or PRODUCTION when NODE_ENV=production",
    );
  }
  return "SANDBOX";
}

export const PAYMENT_ENVIRONMENT: PaymentEnvironment = resolve();

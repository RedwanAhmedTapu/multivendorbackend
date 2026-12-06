# Proposal — move the courier booking environment into the database

**Status: PROPOSAL ONLY. Nothing below has been applied.** No schema change, no
migration, no code change. The only SQL that exists is
`reports/proposed-booking-environment-migration.sql`, outside
`prisma/migrations`, and it is additive data only.

## 1. Goal

Replace the `COURIER_BOOKING_ENV` environment variable with an admin setting:

- stored in the database, default **SANDBOX**;
- changed from the Courier admin UI only;
- switching **to PRODUCTION** requires typing `PRODUCTION` in a modal;
- every change is written to an audit log with the admin id and timestamp;
- the checkout/booking code reads the setting **at request time**, so a change
  takes effect on the next booking without a restart.

## 2. Storage — reuse what already exists

| Need | Existing model | Table |
| --- | --- | --- |
| The setting | `PlatformSettings` (`key @unique`, `value`) | `platform_settings` |
| The audit trail | `AuditLog` (`action`, `entity`, `entityId`, `oldData`, `newData`, `userId`, `createdAt`) | `audit_logs` |

Key: `courier.booking_environment`; values: `SANDBOX` | `PRODUCTION`.

Because both tables already exist, **no DDL and no `prisma migrate` step is
required.** The SQL file is only an optional idempotent seed.

## 3. Backend plan (diff sketches)

### 3.1 Reading the setting at request time

`src/services/courier.service.ts` — replace the synchronous env read:

```ts
// REMOVE
export function courierBookingEnvironment(env = process.env) { ... }

// ADD
export const BOOKING_ENV_SETTING_KEY = 'courier.booking_environment';

/**
 * Precedence, highest first:
 *   1. COURIER_BOOKING_ENV=sandbox (case-insensitive)  -> SANDBOX, always.
 *      Rollout lockdown: the DB setting cannot lift this back to PRODUCTION.
 *   2. platform_settings['courier.booking_environment']='PRODUCTION' -> PRODUCTION.
 *   3. Everything else — missing row, empty/unknown value, read error — SANDBOX.
 *
 * COURIER_BOOKING_ENV=production is deliberately NOT a force-production switch;
 * only 'sandbox' binds, everything else defers to the DB.
 */
export async function resolveBookingEnvironment(
  db = prisma,
  env = process.env,
): Promise<'SANDBOX' | 'PRODUCTION'> {
  if ((env.COURIER_BOOKING_ENV ?? '').trim().toLowerCase() === 'sandbox') {
    return 'SANDBOX';
  }
  try {
    const row = await db.platformSettings.findUnique({
      where: { key: BOOKING_ENV_SETTING_KEY },
      select: { value: true },
    });
    return (row?.value ?? '').trim().toUpperCase() === 'PRODUCTION'
      ? 'PRODUCTION'
      : 'SANDBOX';
  } catch {
    // Unreadable DB must never mean production.
    return 'SANDBOX';
  }
}
```

`createCourierOrderForVendor` (currently line ~2824):

```diff
-    const bookingEnvironment = courierBookingEnvironment();
+    const bookingEnvironment = await resolveBookingEnvironment();
```

No module-level cache: a setting change applies to the next booking. The read is
one indexed lookup; it can be hoisted into the existing transaction if that
matters later.

`courier-hub.controller.ts` `serverInfo` becomes `await resolveBookingEnvironment()`.

### 3.2 Writing the setting (admin only)

New handler on the hub controller, alongside `serverInfo`:

```ts
async setBookingEnvironment(req, res) {
  const environment = requireEnvironment(req.body?.environment);
  if (environment === 'PRODUCTION' && req.body?.confirmPhrase !== 'PRODUCTION') {
    return res.status(400).json({
      success: false,
      code: 'CONFIRMATION_REQUIRED',
      message: 'Type PRODUCTION to confirm this change',
    });
  }
  const before = await resolveBookingEnvironment();
  await prisma.$transaction([
    prisma.platformSettings.upsert({
      where: { key: BOOKING_ENV_SETTING_KEY },
      create: { key: BOOKING_ENV_SETTING_KEY, value: environment },
      update: { value: environment },
    }),
    prisma.auditLog.create({
      data: {
        action: 'COURIER_BOOKING_ENV_CHANGED',
        entity: 'PlatformSettings',
        entityId: BOOKING_ENV_SETTING_KEY,
        oldData: { value: before },
        newData: { value: environment },
        userId: req.user?.id ?? null,
      },
    }),
  ]);
  return res.json({ success: true, data: { bookingEnvironment: environment } });
}
```

Route (inside the already-admin-guarded hub router):

```ts
router.put('/booking-environment', authorizeRoles('ADMIN'), ctrl.setBookingEnvironment);
```

Rules the handler enforces:

- `environment` is required (missing → 400 `ENVIRONMENT_REQUIRED`, no default);
- switching **to PRODUCTION** requires `confirmPhrase === "PRODUCTION"` exactly;
  switching **to SANDBOX** needs no phrase;
- **every** change is audited (both directions), in the same transaction as the
  setting write, with the authenticated admin's `userId` and the automatic
  `createdAt` timestamp;
- the response never returns anything but the new value.

The generic `fail()` mapping already returns `EnvironmentRequiredError` as 400.

### 3.3 Admin UI

- `CourierShell` booking-environment badge becomes the control for admins:
  a **Change** button opening a modal.
- The modal:
  - SANDBOX: neutral, confirm button "Switch to SANDBOX".
  - PRODUCTION: red banner; a text input; the confirm button is disabled until
    the admin types exactly `PRODUCTION`; the button reads "Switch to PRODUCTION".
  - Shows the current value and warns that live orders will use production
    credentials.
- New RTK endpoint `setCourierBookingEnvironment` → `PUT /courier/hub/booking-environment`,
  invalidating `getCourierServerInfo`.
- After success, refetch `server-info` so the badge and every tab show the new
  value. The per-tab SANDBOX/PRODUCTION switch is unrelated and does not move.

### 3.4 Tests to add

1. reader returns SANDBOX when the row is absent;
2. reader returns SANDBOX for an unknown value (`"prod"`, `""`) and when the DB
   read throws;
3. reader returns PRODUCTION for `PRODUCTION`;
4. `COURIER_BOOKING_ENV=sandbox` forces SANDBOX even when the row says
   PRODUCTION (case-insensitive: `sandbox`, `SANDBOX`, ` Sandbox `);
5. any other env value (`production`, empty, unset) does **not** bind — the DB
   decides;
6. reader is called per request (a change between two calls is observed);
7. `setBookingEnvironment` refuses PRODUCTION without the exact phrase;
8. `setBookingEnvironment` writes the setting **and** an `AuditLog` row with
   `userId`, `oldData`/`newData` and an automatic `createdAt` timestamp;
9. `setBookingEnvironment` ignores any client-supplied environment on the
   booking path (the reader is the only source);
10. booking uses the value read at request time (inject a fake reader).

`tests/courier-booking-environment.test.ts` currently exercises the env-var
function; it will be rewritten against the injected reader.

## 4. Deploy risk — read before approving

Today `COURIER_BOOKING_ENV` unset means **PRODUCTION**. The requested default is
**SANDBOX**. If the code change ships without a seed, the first booking after
deploy goes to a sandbox provider with sandbox credentials and will not produce a
real shipment. Choose one:

| Option | Effect at deploy | Notes |
| --- | --- | --- |
| (a) seed `SANDBOX` | live booking switches to sandbox immediately | matches the requested default; needs an admin to flip to PRODUCTION |
| (b) seed `PRODUCTION` | live booking continues unchanged | preserves current behaviour; admin flips deliberately later |
| (c) no seed, temporary default to current effective value | live unchanged | one extra release, then default becomes SANDBOX |

Recommendation: **(b)** if these codes are already taking live orders, otherwise
**(a)**. Either way the seed is the only SQL and it is additive.

### Rollout lock (independent of the seed choice)

While rolling out, start the backend with `COURIER_BOOKING_ENV=sandbox`
(command-line override only, no `.env` edit). Under the precedence above that
forces SANDBOX for every booking even if the DB row says PRODUCTION, so the
admin UI cannot flip live booking to production while the lock is on. Remove the
override when you are ready to hand full control to the DB setting. Note the
mirror image: only the literal `sandbox` binds; `COURIER_BOOKING_ENV=production`
is ignored, so production is never reachable through an env value.

## 5. What is deliberately unchanged

- Steadfast has no sandbox API; booking it while the setting is SANDBOX is still
  refused, now with a message naming the setting instead of the env var.
- Per-environment credentials and the sandbox host allowlist are untouched.
- No pricing or mapping rows are read differently; only the environment value
  they are filtered by.
- The scheduled auto-sync stays retired.

## 6. Approval checklist

- [ ] Choose the seed option in §4.
- [ ] Approve the new `PUT /courier/hub/booking-environment` endpoint and audit
      action name `COURIER_BOOKING_ENV_CHANGED`.
- [ ] Approve making `resolveBookingEnvironment` async at the booking call site.
- [ ] Approve the UI modal (typed `PRODUCTION`, red styling).
- [ ] Only then: run the seed SQL (optionally) and apply the code change.

# Courier Hub — local e2e verification report

Status: **backend + mapping ready for SANDBOX credentials** — migration, both
seeds and the mapping workspace are done; provider catalogue sync is waiting for
the user to save SANDBOX credentials (section 8), and two environment blockers are
reported in sections 4 and 7.

Environment: `multivendorbackend` (Express 5 + TS ESM, Prisma 6.16.1) against the
**local** database only:

```
postgresql://postgres@127.0.0.1:55433/finixmart_local
```

Supabase was never written to. Nothing in this run was committed, pushed or
deployed.

## 1. Environment migration (local only)

Migration: `prisma/migrations/20261120140000_courier_environment_namespace`

Applied with:

```
npx prisma migrate deploy      # NOT db push
```

Pre-apply verification (condition 1):

| Check | Result |
|---|---|
| `"Environment"` enum | `SANDBOX, PRODUCTION` — exists |
| `courier_sync_runs.environment` | `text NOT NULL` — string literal `'PRODUCTION'` in the CASE backfill is a compatible text comparison |
| `courier_provider_locations.environment` | enum `"Environment"`, `NOT NULL`, now added |
| `courier_serviceable_areas.environment` | enum `"Environment"`, `NOT NULL`, now added |

`prisma migrate status` (local datasource): **89 migrations found — Database schema
is up to date!**

Before → after row counts:

| Table | Before | After |
|---|---|---|
| `courier_provider_locations` | 0 | 0 |
| `courier_serviceable_areas` | 0 | 0 |
| `courier_sync_runs` | 0 | 0 |
| `locations` | 62 | 62 |

SQL safety review (comments stripped): additive `ADD COLUMN IF NOT EXISTS`,
backfill `UPDATE`s, four index replacements (`DROP INDEX` + `CREATE INDEX` on the
same tables). **No `DROP TABLE`, no `DROP COLUMN`, no `TRUNCATE`, no `DELETE`, no
`ALTER COLUMN`.** Legacy serviceable areas were backfilled to `PRODUCTION` as
approved.

Widened keys: `(courierProviderId, externalId, environment)` and
`(courierProviderId, courierAreaId, environment)`; supporting indexes include
`environment`. All upserts/deactivations (`sync-runner.ts`) and lookups
(`courier.service.ts`) are environment-scoped.

## 2. Master location seed (local only)

Script: `scripts/seed-bd-locations.mjs` — local-only URL guard, insert-only,
deterministic ids, `ON CONFLICT DO NOTHING`, `SEED-BD-*` external codes.

### Attribution

Data source: **Open Admin Data — "Bangladesh Administrative Divisions"**,
`data/hierarchy.json`, https://github.com/open-admin-data/bangladesh-administrative-divisions,
**CC-BY-4.0** ("Data from Open Admin Data (https://openadmindata.org/bd/) —
CC-BY-4.0").

### Counts

| Level | Inserted |
|---|---|
| DIVISION | 8 |
| DISTRICT | 64 |
| THANA (upazila) | 495 |
| **Total** | **567** |

- `locations`: 62 → **629**; second run inserted **0** (idempotent).
- Per-level after seed: DIVISION 10, DISTRICT 78, THANA 541.
- Legacy rows untouched: 62 (6 with a non-seed `external_code`, 56 with `NULL`).

### Dhaka coverage (condition 2)

Seeded Dhaka district (`SEED-BD-DIS-BD3026`) has **only its 5 upazilas**: Dhamrai,
Dohar, Keraniganj, Nawabganj, Savar.

| Requested thana | Found in seeded Dhaka district |
|---|---|
| Gulshan | no — only legacy junk row `external_code = GUL` |
| Banani | no |
| Dhanmondi | no |
| Mirpur | no — exists only as an upazila of **Kushtia** |
| Uttara | no |
| Mohammadpur | no — exists only as an upazila of **Magura** |

Mapping hazard noted: name-only matching would attach Dhaka metro provider zones to
Kushtia/Magura upazilas. The matcher must require the parent district.

### Candidate open source for metro thanas (approved: option a)

`nuhil/bangladesh-geocode` → `postcodes.json` (BBS / UN OCHA **CC BY-IGO** +
GeoNames **CC BY 4.0**). 1,349 rows; filter `district_id = '47'` → 51 rows → 24
distinct thanas, of which **19 are Dhaka metro thanas**:

Demra, Dhaka Cantt., Dhanmondi, Gulshan, Jatrabari, Khilgaon, Khilkhet, Lalbag,
Mirpur, Mohammadpur, Motijheel, New market, Palton, Ramna, Sabujbag, Sutrapur,
Tejgaon, Tejgaon Industrial Area, Uttara.

**Banani is not present in this or any other open dataset inspected.** It was added
from the official DMP list — https://dmp.gov.bd/find-your-local-police/ (government
page, not a licensed dataset). No other name was added without a source.

## 2b. Metro thana seed (local only)

Script: `scripts/seed-bd-metro-thanas.mjs` — local-only URL guard, insert-only,
`ON CONFLICT DO NOTHING`, ids `seed-bd-dmp-dhk-XX-<slug>`, external codes
`SEED-BD-DMP-DHK-XX`, parent `SEED-BD-DIS-BD3026` (seeded Dhaka district).
Attribution is in the script header and repeated here:

- 19 thana names: nuhil/bangladesh-geocode `data/postcodes.json`, BBS / UN OCHA
  **CC BY-IGO**, GeoNames **CC BY 4.0** (https://github.com/nuhil/bangladesh-geocode).
- Banani: DMP — https://dmp.gov.bd/find-your-local-police/.

Observed:

| Check | Result |
|---|---|
| First run | **20 inserted** (19 + Banani) |
| Second run | **0 inserted** (idempotent) |
| `locations` | 629 → **649** (DIVISION 10, DISTRICT 78, THANA 561) |
| Legacy `GUL` row | untouched |
| Sample chain | `Dhaka > Dhaka > Gulshan` |

All six requested metro names (Gulshan, Banani, Dhanmondi, Mirpur, Uttara,
Mohammadpur) now exist under the seeded Dhaka district.

## 2c. Mapping engine (implemented, dry-run first)

| Piece | File |
|---|---|
| Pure matcher (normalize, aliases, zone grouping, representative, parent rule) | `src/modules/courier/mapping/matcher.ts` |
| Mapping service (preview / apply / reviewed create / list / re-point / master search) | `src/modules/courier/mapping/mapping.service.ts` |
| Admin endpoints | `src/modules/courier/courier-hub.{controller,routes}.ts` |
| Admin UI | `multivendorsite/src/components/courier/hub/MappingPanel.tsx`, page `/admin-dashboard/courier/mapping` |

Endpoints (admin/employee only, under `/api/courier/hub`):

| Method + path | Behaviour |
|---|---|
| `GET /mappings/preview?providerId&environment` | dry-run decisions; **writes nothing** |
| `POST /mappings/apply` | inserts AUTO rows only (`legacyUnverified=false`); idempotent; never updates/deletes |
| `POST /mappings/review` | saves one reviewed NEEDS_REVIEW/UNMATCHED unit; unit re-derived server-side |
| `GET /mappings` | paginated saved mappings with master name/district, searchable |
| `PATCH /mappings/:id` | re-points one mapping at another THANA; refuses a thana already used |
| `GET /mappings/locations` | THANA search for the picker |

Rules encoded:

- AUTO requires exact normalized name **and** matching parent district. Name-only
  matches elsewhere (Mirpur → Kushtia) are NEEDS_REVIEW.
- Aliases are review-only (Chittagong/Chattogram, Comilla/Cumilla, Barisal/Barishal,
  Bogra/Bogura, Jessore/Jashore, Cox's Bazar, Dhaka Cantt./Cantonment, …).
- One mapping per provider + environment + master thana (checked in apply, reviewed
  create and re-point; not just in the UI).
- Pathao zones are one unit; the representative is the area named after the zone,
  else the lowest area id, and is marked in the UI. Booking uses a specific area
  when the address has one, otherwise the representative.
- Existing mappings are never overwritten or deleted.

Seeded-only candidates (approved and applied 2026-11-20): AUTO/alias candidate
selection is restricted to master rows whose `external_code` starts `SEED-BD-`.
Legacy duplicates (e.g. the old `GUL` Gulshan row) can no longer force a seeded
match into review; a name that exists only in legacy rows is reported UNMATCHED.
Legacy rows are neither modified nor deleted, and the manual picker stays
unfiltered (`GET /mappings/locations` unchanged).

Tests (DB-free, in-memory Prisma stubs):

```
npx tsx --test tests/courier-mapping-*.test.ts
# 29 tests, 29 pass   (matcher 17, service 12)
```

Coverage: exact+parent AUTO; parent mismatch; missing parent; ambiguity; aliases;
unmatched; seeded-vs-legacy duplicate (seeded wins); legacy-only name is UNMATCHED;
zone grouping and representative fallback; non-THANA ignored; availability
roll-up; preview writes nothing; apply creates only AUTO; second apply no-op;
existing mapping untouched; master-already-mapped downgrade; P2002 skip;
environment isolation; list/search; 1:1 re-point guard; reviewed create and its
refusals.

All 242 courier backend tests pass. Backend `tsc --noEmit`: 597 errors — the same
pre-existing baseline, none in the new files. Admin `tsc --noEmit`: 89
pre-existing errors, none in the new files; `npm run build` succeeds and emits
`/admin-dashboard/courier/mapping`.

## 3. Provider catalogue granularity (approved)

| Provider level | Sync stores | Master level |
|---|---|---|
| Pathao city | cityId + name on every area row | `DISTRICT` (Dhaka city → seeded Dhaka district) |
| Pathao zone | zoneId + name on every area row | `THANA` |
| Pathao area | areaId + name (finest) | none — booking-only; one representative area per zone supplies `delivery_area_id` |
| RedX division | real DIVISION row | `DIVISION` |
| RedX district | real DISTRICT row (`cityName` = district) | `DISTRICT` |
| RedX thana/area | real THANA row | `THANA` |

Confirmed model: Pathao zones are grouped and mapped to THANA through a
deterministic representative area (name equal to the zone name first, else lowest
area id). Booking uses the customer's specific Pathao area when the address has
one, otherwise the representative. RedX rows map per level with the parent district
required.

## 4. Local backend

Launch wrapper (sanitized, no secrets). Note: sync has **no environment-variable
gate** any more — `COURIER_SYNC_ENABLED`, `COURIER_SYNC_ALLOW_PRODUCTION` and the
scheduled-sync switch `COURIER_AUTO_SYNC` were removed. The environment for every
sync/mapping/credential call comes only from the admin UI switch.

```
DATABASE_URL=postgresql://postgres@127.0.0.1:55433/finixmart_local
DIRECT_URL=postgresql://postgres@127.0.0.1:55433/finixmart_local
COURIER_BOOKING_ENV=sandbox            (still an env var — see §12 proposal)
COURIER_LIVE_QUOTES=off
NODE_ENV=development
PORT=5000
npx tsx src/server.ts
```

There is nothing to add or remove on the command line for a PRODUCTION catalogue
sync: the admin selects PRODUCTION in the UI and confirms the red
"Run in PRODUCTION" dialog.

Observed on the 5055 instance started for verification:

- PID 27356; log `✅ Server running on port 5055`; `GET /api/locations` → 200.
- **9 Prisma sessions, all `datname=finixmart_local`, client `127.0.0.1/32`.**
- Only non-loopback socket: Redis at `44.211.221.170:19600` (from the existing
  `.env`). **No Supabase connection.**
- Pre-existing log noise: `SMTP … 535 Authentication Credentials Invalid`
  (unrelated to courier).

### Re-check after the user stopped 25100 / 27356 / 26328 / 24056 — STOP condition still met

Checked 2026-11-20 evening (after Memurai was reported installed). The user-owned
PIDs were partly gone but the remote-socket condition is **not** clear:

| Check | Result |
|---|---|
| `:5000` | **LISTENING, PID 6228** (`ts-node src/server.ts`, started 20:22:08) |
| PID 6228 → shared Redis | **ESTABLISHED** `44.211.221.170:19600` (local 64765) |
| `:5055` | **still bound, PID 27356** (`tsx src/server.ts`, started 16:03:08) |
| PID 27356 → shared Redis | **ESTABLISHED** `44.211.221.170:19600` (local 51834) |
| PID 24056 (nodemon) | **still alive**, no TCP sockets |
| PID 25100 | gone (confirmed) |
| Supabase pooler (non-local 5432/6543) | **no sockets** — clean |
| `:6379` | **no listener, no Memurai process, no Memurai/Redis service** |

Process tree (all orphans of earlier sessions — parents are `cmd.exe`/`npx`
wrappers, not live terminals):

```
6228 ts-node src/server.ts  <- 27564 cmd <- 27160 npx <- 14692 cmd <- 24056 nodemon
27356 tsx src/server.ts     <- 18164 tsx-cli <- 17384 npx <- 2728 cmd (finixmart-local-backend.cmd)
```

Per instruction: **nothing was killed and no backend was started.** The Memurai
check could not run because (a) no Memurai process/service/listener exists on this
host, and (b) `REDIS_PASSWORD` is **not set in the agent shell environment**.

### Redis — local Memurai (target of the new launch line)

`src/config/redis.ts` requires `REDIS_HOST`, `REDIS_PORT`, `REDIS_USERNAME` and
`REDIS_PASSWORD` (it throws when any is missing), sets no TLS option and has no
`REDIS_URL` / disable switch; `initRedis()` is awaited on startup
(`src/server.ts`). The `.env` host is the shared Redis Cloud instance
(`redis-19600.c16.us-east-1-2.ec2.redns.redis-cloud.com:19600`), so the planned
launch line overrides all four on the command line:

```
REDIS_HOST=127.0.0.1
REDIS_PORT=6379
REDIS_USERNAME=default
REDIS_PASSWORD=<from the operator shell env; never printed or written>
```

No local Redis is currently reachable: nothing listens on 6379/6380, and no
Memurai executable or service is registered. **No sync or order test has been run.**

## 4b. Customer contact safety (prepared)

Test customers for the later e2e flow will use `@finixmart.test` emails so no real
email or SMS can be delivered; the SMTP credentials are already invalid in local
logs, giving a second layer of protection.

## 5. Promotion order (to Supabase)

1. Phase 1 courier migration(s).
2. `20261120140000_courier_environment_namespace`.
3. Code deploy.

**The working tree now requires the new `environment` column.** Until the
environment migration is promoted, any Supabase-backed dev server will fail on
courier queries; a locally built server must not be launched against Supabase.

## 6. Security constraints honoured

- No Supabase writes (read-only SELECT only); no production booking or order calls.
- No `.env` edits; no `npm run dev` / nodemon reading `.env` started by this work.
- No commit, push or deploy.
- Credentials are entered by the user on the admin page; none were read or printed.

## 7. Blockers (report-only)

1. **Orphaned backend processes still talk to the shared Redis.** PID 6228 holds
   `:5000` and is ESTABLISHED to `44.211.221.170:19600`; PID 27356 holds `:5055`
   and is also ESTABLISHED there; PID 24056 (nodemon) is alive with no sockets.
   They must be stopped by the operator — nothing here kills them. No Supabase
   pooler sockets remain, and PID 25100 is gone.
2. **No local Redis on this host.** No process, service or listener on 6379/6380;
   `REDIS_PASSWORD` is not present in the agent shell environment. Until Memurai is
   actually reachable and its password exported, the sanitized launch line cannot
   run and no PING can be performed.

## 8. Next steps (in order)

1. User saves Pathao then RedX **SANDBOX** credentials in the admin UI. No sync is
   started before that confirmation.
2. Pathao, then RedX SANDBOX catalogue sync via `/admin-dashboard/courier/sync`.
3. Location Mapping dry-run for the provider: show stats (auto / needs review /
   unmatched / already mapped), then apply the AUTO rows and review the rest.
4. Seed local-only `courier_pricing_rules` for the mapped test areas and compare
   the checkout charge against those rows.
5. SANDBOX-only booking-flow e2e test with `@finixmart.test` customers.
6. Fill in the remaining sections (sync results, e2e evidence, bugs, unmapped list,
   risks).

## 9. Admin courier UX restructure (2026-11-20)

### 9.1 Audit — what existed, what overlapped

| Page | What it showed | Overlap / problem |
| --- | --- | --- |
| Courier Management (`/courier`) | Overview KPIs, provider cards, full **Pathao** tab (cities → zones → areas, add/delete mappings), full **RedX** tab (same), **Areas** tab (same list, delete mappings), **Pricing Rules** | Mapped locations were edited in three different tabs; the Mapping page did the same thing more safely. No environment context. |
| Courier Credentials (`/courier/credentials`) | Provider list, add provider, add/edit credentials, test, refresh token, delete. Own environment `<select>` defaulting to PRODUCTION. Own production/sandbox sub-tabs | Second, competing "provider status" surface; environment default disagreed with everything else. |
| Location Sync (`/courier/sync`) | Provider capability cards, sync start/resume/cancel, sync history, provider location inventory, data-quality warnings | Exposed "legacy mappings" as jargon; had no link to where review actually happens. |
| Mapping (`/courier/mapping`) | Dry-run preview, apply AUTO rows, needs-review list, edit/re-point mapping, own environment `<select>` | The only correct place to edit mapping, but nothing in the UI said so. |

Duplication summary: mapping editing lived in four places; provider state in two;
environment selector in three with different defaults (SANDBOX, PRODUCTION,
PRODUCTION).

### 9.2 New structure — one section, four tabs

A shared shell (`src/components/courier/CourierShell.tsx`) renders the title,
one-line description, the environment switch, the booking-environment note, the
PRODUCTION warning and the four-tab strip. Tab routes are unchanged so old URLs
keep working:

| Tab | Route | Owns |
| --- | --- | --- |
| Providers | `/admin-dashboard/courier` | Provider list with active/inactive, priority, auth type, production + sandbox base URLs, per-environment credential state; Pricing Rules sub-tab |
| Credentials | `/admin-dashboard/courier/credentials` | Add provider, add/edit/test/refresh/delete credentials for the selected environment |
| Location Sync | `/admin-dashboard/courier/sync` | Start/resume/cancel sync, sync history, provider location catalogue; "Review in Mapping" link for mappings that need confirmation |
| Mapping | `/admin-dashboard/courier/mapping` | Dry-run, apply AUTO rows, needs-review list, edit/re-point — the only place mapping is edited |

Pickup Stores (`/courier/courier-store`) is not a fifth tab: it is a provider
action reachable from the Providers tab and the sidebar, and it now uses the same
shell and environment switch.

Removed: `PathaoManagement`, `RedXManagement` and `ServiceableAreasManagement`
from `courier/page.tsx` (~878 lines). Every mapping action they offered exists in
the Mapping tab. Pricing Rules moved to a sub-tab of Providers. The sidebar now
lists Providers · Credentials · Location Sync · Mapping · Pickup Stores. No other
legacy courier URLs existed in the codebase, so the tabs keeping their original
paths is the only redirect behaviour needed.

### 9.3 Environment switch (UI-only source of truth)

- One switch in the shell: **SANDBOX | PRODUCTION**, default SANDBOX.
- Stored in the URL (`?env=`) and in `localStorage` (`courier:environment`); a
  `?env=` value wins on load, then localStorage, then SANDBOX.
- **Every API call carries the environment explicitly.** Sync start/resume/retry/
  cancel, provider list, provider locations, data-quality, mapping preview/apply/
  review/list/update, and every credential list/get/create/update/delete/toggle/
  test/refresh send `environment` (query string on GET/DELETE, body on POST/PUT/
  PATCH, depending on the endpoint).
- **The backend rejects a missing or invalid environment** with HTTP 400
  `ENVIRONMENT_REQUIRED`. It never defaults to PRODUCTION (or SANDBOX).
- Cross-environment actions are refused with HTTP 409 `ENVIRONMENT_MISMATCH`: a
  run, mapping row or credential row belongs to one environment, and resuming,
  cancelling, re-pointing or editing it from the other environment is rejected.
- **No environment-variable gates.** `COURIER_SYNC_ENABLED` and
  `COURIER_SYNC_ALLOW_PRODUCTION` were deleted. "Sync now" works whenever
  credentials exist for the selected environment. The "sync disabled" error path
  and its UI notice are gone.
- **Non-configurable sandbox host allowlist stays in code.** A SANDBOX run may
  only call `courier-api-sandbox.pathao.com` or `sandbox.redx.com.bd`, even if a
  client sends a different sandbox base URL. PRODUCTION is allowed by design (the
  admin confirms it), and the sandbox allowlist never applies to it.
- **One reusable in-page confirm modal** (not `window.alert`/`confirm`) precedes
  every action that calls a provider or writes data: sync start/resume/cancel/
  retry, mapping auto-apply, reviewed save, mapping re-point, credential save/
  delete/test/token-refresh. It shows the provider name, the action and the
  environment in large text. PRODUCTION is red with a red banner and the confirm
  button reads **Run in PRODUCTION**; SANDBOX is neutral (**Run in SANDBOX**, or a
  caller-supplied label such as "Delete credentials"). No typing is required —
  sync is a read-only catalogue fetch.
- Info line under the switch: order booking environment is still owned by the
  server (`COURIER_BOOKING_ENV`) and is not changed by this switch. Moving it into
  the database is proposed in §12 and **not applied**.
- Read-only server badge (`GET /api/courier/hub/server-info`): the booking
  environment only. The former "production sync allowed/blocked" badge was
  removed with the flags.

### 9.4 Plain-language pass

- Raw enums replaced in UI text: `OAUTH2` → OAuth 2.0, `API_KEY` → API key,
  `BEARER` → Bearer token; run rows show "Locations · Sandbox" instead of
  `LOCATIONS · SANDBOX`.
- Legacy — Not Verified / Legacy — unverified → **Needs review**; "Verified" →
  **Confirmed**; the sync banner now says how many saved mappings still need an
  admin to confirm them and links to Mapping.
- The empty credential state names the provider and environment and offers
  "Add <Environment> credentials".

### 9.5 Files changed

Backend: `src/modules/courier/courier-hub.controller.ts` (+`serverInfo`),
`src/modules/courier/courier-hub.routes.ts` (+`GET /hub/server-info`).

Frontend added: `src/components/courier/CourierShell.tsx`,
`src/components/courier/CourierEnvironment.tsx`,
`src/app/admin-dashboard/@main/courier/layout.tsx`.

Frontend changed: `src/app/admin-dashboard/@main/courier/page.tsx`,
`src/app/admin-dashboard/@main/courier/credentials/page.tsx`,
`src/app/admin-dashboard/@main/courier/courier-store/page.tsx`,
`src/components/courier/hub/SyncPanel.tsx`,
`src/components/courier/hub/MappingPanel.tsx`,
`src/features/courierHubApi.ts`, `src/app/admin-dashboard/layout.tsx`.

## 10. Pathao sync failure — root cause and fix (2026-11-20)

### 10.1 What the data showed

Read-only SELECT on `courier_sync_runs` for the Pathao provider (re-checked
2026-11-21): **two runs, both SANDBOX**, both `FAILED` with `LOCATIONS`,
`totalFetched = 0` and `lastError = "Pathao get cities failed: Request failed
with status code 401"` (2026-11-20T15:54:20Z and 16:34:29Z). There is no
PRODUCTION Pathao run in the table. No credential or token values were selected,
stored or printed.

The active SANDBOX Pathao credential held a cached access token whose recorded
expiry was 2026-12-05 (row last updated 2026-09-06), i.e. still "valid" by the
local clock. Pathao had already invalidated it. The PRODUCTION credential row
has no token at all (`tokenExpiresAt = null`), so it was never the source of
these failures.

### 10.2 Why it failed (plain language)

1. `getValidPathaoToken` returned any cached token that had not reached its local
   expiry. There was no way to learn that the provider had revoked it.
2. When Pathao answered 401, `pathaoGetCities` (and the other Pathao calls) threw
   a plain `Error`. Nothing cleared the token, nothing re-authenticated, nothing
   retried.
3. If the refresh-token grant was rejected there was no fallback to the
   username/password grant, so the run could not recover at all.
4. Provider errors were not classified, so the sync runner could not tell a
   permanent auth failure from a 429 or a 5xx. Every failure was final instead of
   retryable.

### 10.3 Fix (backend `src/services/courier.service.ts`)

- `isPathaoTokenFresh` requires a real expiry more than 5 minutes away.
- `loginPathao`: refresh-token grant first, falling back to the password grant,
  per environment.
- `pathaoAuthedRequest`: one authenticated request wrapper used by every Pathao
  call. On 401/403 it re-logs in once and retries once; a second 401 becomes a
  `ProviderAuthError`.
- `mapPathaoError`: 401/403 → `ProviderAuthError`; 429 → `ProviderRateLimitError`
  with the `Retry-After` delay (seconds or HTTP date); 5xx / timeout / DNS /
  connection reset → `ProviderTemporaryError`; anything else →
  `ProviderProtocolError`.
- Base URL per environment comes from the credential's provider row
  (`sandboxBaseUrl` / `productionBaseUrl`); a missing host is a configuration
  error, not a silent request to an empty URL.
- Credential lookup is still by `(provider, environment)`, so a SANDBOX token can
  never be attached to a PRODUCTION request (asserted by a test).
- Token issue/refresh failures no longer log the provider's response body.

### 10.4 Tests (no network, hand-rolled stubs)

`tests/courier-pathao-auth.test.ts` — 8 tests:

1. cached but revoked token is replaced and the request retried exactly once;
2. expired token refreshes, and a rejected refresh falls back to password grant;
3. 429 maps to a retryable error carrying the Retry-After delay;
4. 503 and timeout map to temporary (retryable) errors;
5. a second 401 becomes a permanent auth error and stops (GET called twice);
6. SANDBOX and PRODUCTION use different hosts and tokens;
7. adapter accepts both response shapes and rejects non-list payloads;
8. the sync runner does not retry a `ProviderAuthError` (1 attempt, run FAILED).

## 11. Verification status

Re-run on 2026-11-21 after the UI-controlled-sync change (section 12):

| Check | Result |
| --- | --- |
| Backend `tsc --noEmit` | 597 errors — identical to the pre-change baseline; **0 errors in `src/modules/courier/**`** (all 39 returned in courier files are pre-existing lines in `controllers/courier*.ts`, `services/courier.service.ts`) |
| Courier backend tests (`npx tsx --test tests/courier-*.test.ts`) | 250/250 pass, 0 fail (242 existing + 8 new environment/sandbox cases) |
| Frontend `tsc --noEmit` | 0 errors matching `courier` (89 errors project-wide, all pre-existing outside the courier area) |
| Frontend `eslint` on courier files | 0 errors, 9 pre-existing warnings |
| `npm run build` (`next build --webpack`) | succeeded, exit 0, compiled in 34.3s; all five courier routes emitted. Only pre-existing dynamic-server-usage warnings on `/` |
| Browser walkthrough of the four tabs | **not done by the agent** — the admin area needs an interactive sign-in; see below |
| Live Pathao call | **not made** — needs a backend restart first and your go-ahead |

### Still unverified

1. The four tabs have not been clicked through in a browser. Backend (:5000) and
   frontend (:3000) were running in earlier sessions, but sign-in is interactive,
   so this step needs you (or an approved session) to log in.
2. The new environment code is **not live yet**: the backend must be restarted to
   pick up `requireEnvironment`, the retired `courierSyncJobs`, and
   `GET /api/courier/hub/server-info`. Until then the old bundle answers.
3. A real SANDBOX Pathao sync has not been run; the fix is proven only against
   mocked HTTP.
4. PRODUCTION sync is permitted by code (no env flag) but has not been run.

## 12. UI-controlled sync (design change) — 2026-11-21

This section supersedes every earlier statement that sync is gated by server
flags.

### 12.1 What changed

**Backend**

- `src/modules/courier/environment.ts` (new): `requireEnvironment()`,
  `EnvironmentRequiredError` (400 / `ENVIRONMENT_REQUIRED`),
  `EnvironmentMismatchError` (409 / `ENVIRONMENT_MISMATCH`).
- `src/modules/courier/sync/sync.types.ts`: `SyncDisabledError` deleted.
- `src/modules/courier/sync/sync.service.ts`: `courierSyncEnabled` and
  `courierSyncAllowProduction` deleted; `StartSyncInput.environment` is required;
  `startSync`/`resumeRun`/`cancelRun`/`listProviders`/`listProviderLocations`/
  `dataQuality` require an environment; resume/cancel compare it to the run row;
  the sandbox host allowlist is unchanged and non-configurable.
- `src/modules/courier/courier-hub.controller.ts`: every handler reads
  `requireEnvironment(...)` from the query or body; `serverInfo` returns
  `{ bookingEnvironment }` only.
- `src/modules/courier/mapping/mapping.service.ts`: `preview`, `apply`, `list`,
  `createManual`, `updateLocation` require an environment; `updateLocation`
  rejects a mapping from the other environment.
- `src/controllers/courier.controller.ts`: list/get/create/update/delete/toggle/
  test/refresh verify the requested environment against the stored credential
  row before any write or provider call; `handleCredentialError` maps the two
  environment errors to their status codes instead of the 500 handler.
- `src/modules/courier/sync/sync.jobs.ts`: the scheduled auto-sync is **retired**
  (`courierSyncJobs()` returns `[]`). An unattended job has no UI switch to read,
  and defaulting it to either environment would break the no-default rule.
  `COURIER_AUTO_SYNC` therefore no longer has any effect.

**Frontend**

- `CourierEnvironment.tsx`: `requestConfirm(options): Promise<boolean>` backed by
  one in-page modal (provider, action and environment in large text; red
  PRODUCTION banner and "Run in PRODUCTION"; neutral SANDBOX). `confirmProduction`
  and `window.confirm` are gone.
- `courierHubApi.ts`: `CourierServerInfo` is `{ bookingEnvironment }`;
  `environment` is required on providers, data-quality, provider locations,
  preview, apply, review, mappings list, update and sync
  start/resume/retry/cancel.
- `courierApi.ts`: `environment` is required on credential get/update/delete/
  toggle/test/refresh (and already on create/list).
- `SyncPanel`, `SyncRunDrawer`, `MappingPanel`, `CourierShell` and the
  credentials page are wired to the modal and send the environment on every call.

### 12.2 What the sync path writes — Redis check

Before running any live sync, the sync path was audited for Redis writes because
the `.env` Redis instance is shared with production:

- `grep -ri "redis" src/modules/courier` → **no matches**.
- The sync runner, sync service and mapping service import Prisma only.
- A sync writes exactly these tables: `courier_sync_runs`
  (`courierSyncRun`), `courier_sync_batches` (`courierSyncBatch`),
  `courier_provider_locations` (`courierProviderLocation`) and
  `courier_servicable_areas` (`courierServicableAreas`, when the legacy mapping
  path is used).
- `src/services/courier.service.ts` (booking/quotes/webhooks) has no Redis usage.
- The Express cache middleware is not mounted on `/api/courier/hub`.

**Conclusion:** a location sync writes nothing to Redis. Shared Redis traffic from
the backend comes from other modules (sessions/cache), not from the courier sync
path.

### 12.3 Booking environment — proposal only, NOT applied

The design for moving `COURIER_BOOKING_ENV` into the database is written up in
`reports/proposed-booking-environment.md`, with the (optional, additive) SQL in
`reports/proposed-booking-environment-migration.sql`. **No schema change, no
migration and no code change were applied.** The proposal reuses the existing
`platform_settings` and `audit_logs` tables, so it needs no DDL at all.

## 13. Connection test + history — 2026-11-21

Implements requirement B: an audited, read-only "Test connection" per provider and
environment, with a shared error classifier, per-step results and an append-only
history table.

### 13.1 Audit of the previous Test button (before this change)

| Provider | What the old button called | Business data created? | Token written? | Environment honoured? | History? |
| --- | --- | --- | --- | --- | --- |
| Pathao | `POST /aladdin/api/v1/issue-token` (via `pathaoIssueToken`) | **No** — OAuth password grant only | **Yes** — encrypted `accessToken`/`tokenExpiresAt` on the credential row | Yes (`assertCredentialEnvironment`) | **No** |
| RedX | `GET /api/v1/areas` (via `redxGetAreas`) | No | No (static `API-ACCESS-TOKEN`) | Yes | **No** |
| Steadfast | Frontend-only balance check (`GET /get_balance` via `useLazySteadfastGetBalanceQuery`) — the backend endpoint returned "not implemented" | No | No (Api-Key/Secret-Key pair) | Yes | **No** |
| Anything else | Backend replied `Credential testing not implemented for this provider` | No | No | Yes | **No** |

No old path created an order, booking or pickup. The gaps were: no Steadfast
support in the backend, no plain-language failure classification, no host check,
and no stored history.

### 13.2 What a test does now — per provider

The provider adapter owns an optional read-only `connection` probe
(`src/modules/courier/providers/adapter.types.ts`), so the service never branches
on provider names.

| Provider | Step 1 — TOKEN | Step 2 — READ-ONLY CALL | Sandbox host |
| --- | --- | --- | --- |
| Pathao | `POST issue-token` (password grant). **Creates no business data**; the token POST only exchanges saved credentials for an access token — see the code comment in `pathao.adapter.ts`. Never returns the token; only `expires_in` / `tokenExpiresAt` metadata is surfaced. | `GET` city list, reports row count | `courier-api-sandbox.pathao.com` (allowlisted) |
| RedX | Not applicable — uses the saved `API-ACCESS-TOKEN` | `GET /api/v1/areas`, reports row count | `sandbox.redx.com.bd` (allowlisted) |
| Steadfast | Not applicable — uses the saved Api-Key/Secret-Key | `GET /get_balance`; a 401/403 is `AUTH_FAILED`, 429 is `RATE_LIMITED`, ≥500 is `SERVER_ERROR`, a missing numeric `current_balance` is `SHAPE_MISMATCH` | **No sandbox host** — a SANDBOX test is refused before any network call |

Step 3 is the HOST CHECK. If step 1 fails, step 2 is skipped with
`"Step 2 skipped because no token was issued."`. Skipped steps are reported in the
response but never persisted.

### 13.3 Host safety

`src/modules/courier/sandbox-allowlist.ts` is the single source of truth used by
both sync and connection test:

- SANDBOX → host must be exactly `courier-api-sandbox.pathao.com` or
  `sandbox.redx.com.bd`; anything else is `BAD_URL` **before** any call.
- PRODUCTION → provider's production host; a sandbox host in PRODUCTION is
  `BAD_URL` and the UI says to switch the environment.
- PRODUCTION tests additionally require `confirmProduction: true`, which the UI
  only sends after the red confirm modal.

### 13.4 History table — **APPLIED 2026-11-21**

The additive migration `prisma/migrations/20261121120000_courier_connection_checks`
matches `schema.prisma` (`CourierConnectionCheck`, line 4721) and was applied to
Supabase with `prisma migrate deploy` after `migrate status` reported no drift and
no pending migrations. It is exactly the approved SQL (one table, two indexes; no
`DROP`/`DELETE`/`TRUNCATE`, no foreign keys).

Backup and counts (direct connection, `pg_dump` written outside the repo):

| Table | Before | After |
| --- | --- | --- |
| `users` | 17 | 17 |
| `courier_providers` | 3 | 3 |
| `courier_credentials` | 8 | 8 |
| `courier_sync_runs` | 3 | 3 |
| `courier_connection_checks` | absent | present, 0 rows |

Post-apply verification: 14 columns, primary key plus both named indexes present,
and `GET /api/courier/hub/connection-checks?environment=SANDBOX` returns
`historyAvailable: true`. A manual test now persists rows (`historyRecorded: true`).

### 13.5 Backend contract

| Endpoint | Rules |
| --- | --- |
| `POST /api/courier/hub/connection-checks/test` | Body `providerId` (or `provider`), `environment` (**required**, 400 `ENVIRONMENT_REQUIRED`), optional `credentialId`, `confirmProduction` (required for PRODUCTION). A failed connection is HTTP 200 with `data.ok = false` — only request/scope errors are 4xx. |
| `GET /api/courier/hub/connection-checks` | `environment` required; optional `providerId`, `take` (1–100, default 50), `skip`. Newest first. |

Classifier (`connection/connection.classifier.ts`) reuses the typed errors
`ProviderAuthError`, `ProviderRateLimitError` (Retry-After), `ProviderTemporaryError`
and `ProviderProtocolError`, then falls back to HTTP-status/message heuristics for
the legacy plain-`Error` RedX/Steadfast wrappers. Categories:
`AUTH_FAILED`, `RATE_LIMITED`, `TIMEOUT`, `NETWORK`, `BAD_URL`, `SERVER_ERROR`,
`SHAPE_MISMATCH`, `NOT_CONFIGURED`, `OK`. Messages are fixed plain-language
templates (e.g. "Pathao rejected the login. Check the client ID, client secret,
username and password.", "…did not answer within 30s.", "The … endpoint was not
found (404). Check the base URL on the Providers page.", "…rate limiting requests.
Retry after 30s.") and never include tokens or response bodies.

Sync runs also write **one row per run** (never per request) from the engine's
`finally` path: COMPLETED → `OK`, FAILED/PARTIAL → classified from `run.lastError`,
CANCELLED → no row (operator action, not a provider verdict). A missing table is
logged and swallowed so it can never fail a sync.

### 13.6 UI (Credentials tab, per provider + environment)

- "Connection test" card: Working / Failing / Never tested chip, last success and
  last failure times, check count, and a "Test connection" button with the help
  text "This checks that the saved credentials can log in and read data. It does
  not create orders." The button is disabled when no credentials are saved.
- After a test, the card lists each step (Token / Read-only call / Host check)
  with Passed / Failed / Skipped, HTTP status, latency, host and plain-language
  reason, plus the token line ("Token issued, expires …" / "Token not issued: …"
  / "Not applicable: … uses a saved token/key.").
- The per-row Token Status cell now shows the connection chip (Working / Failing /
  Never tested) plus last success/failure dates; "Not authenticated" is gone and
  only factual token presence ("Token present", "static key", "not stored yet")
  remains on the first line.
- History card: time, trigger (Manual test / Sync run / Booking / Quote), step,
  result + category, reason, response time (+HTTP), and who. Newest first, last
  50, with a Refresh button.
- Both actions pass through the existing `requestConfirm` modal, which is red for
  PRODUCTION. `confirmProduction` is sent only after the modal is accepted.

### 13.7 Safety notes

1. **Run SANDBOX first.** A successful Pathao token test writes the encrypted
   access token to the credential row (existing behaviour, unchanged by this
   work). A SANDBOX token is never reused for PRODUCTION — the credential row is
   environment-scoped and the service refuses cross-environment credentials
   (`ENVIRONMENT_MISMATCH`).
2. No live provider call was made while building this. All tests are mocked.
3. The only Supabase write is the approved additive migration (§13.4); no data
   table row was inserted, updated or deleted.
4. The scheduled auto-sync remains retired (`courierSyncJobs()` returns `[]`).

### 13.8 Tests and verification

New tests (all no-network, DB-free fakes):

- `tests/courier-connection-service.test.ts` — 28 tests: full Pathao SANDBOX happy
  path (3 persisted rows, no token leak), token-failure skip rule, every category,
  legacy plain-Error classification without echo, sandbox-host refusal before any
  call, missing/invalid URL, Steadfast SANDBOX refusal, Steadfast PRODUCTION
  success, PRODUCTION-without-confirm refusal, PRODUCTION pointed at a sandbox
  host, missing/inactive credentials, `ENVIRONMENT_REQUIRED`, cross-environment
  credential, unknown provider, missing history table (non-fatal), pagination and
  filtering, `recordSyncRunCheck` success/failure/cancelled/missing-table, and a
  single-shape classifier assertion.
- `tests/courier-connection-probes.test.ts` — 8 tests: Pathao token returns only
  lifetime metadata; city/area list shape validation; Steadfast
  `supportsSandbox = false`, balance shape, 401 → `ProviderAuthError`.

| Check | Result (2026-11-21) |
| --- | --- |
| Backend `tsc --noEmit` | 597 errors — identical baseline; **0 in `src/modules/courier/**` and `tests/courier*`** |
| Courier backend tests (`npx tsx --test tests/courier-*.test.ts`) | **286/286 pass**, 0 fail (250 existing + 36 new) |
| Frontend `tsc --noEmit` | **0 errors matching `courier`** (120 project-wide errors, all pre-existing outside the courier area) |
| `npm run build` (`next build --webpack`) | exit 0, compiled in 25.0s; courier routes emitted |
| Live provider call | **not made** — awaiting your SANDBOX credentials confirmation |
| Migration | **applied** 2026-11-21 via `prisma migrate deploy`; row counts unchanged, table + both indexes verified |

### 13.9 First live SANDBOX connection tests — 2026-11-21

Authorized manual tests through `POST /api/courier/hub/connection-checks/test`
(`environment: "SANDBOX"`, no `credentialId`, no `confirmProduction`).

| Provider | Step | Result | Category | Latency |
| --- | --- | --- | --- | --- |
| Pathao | TOKEN | passed — token issued, expires 2027-02-19T06:29:15Z | OK | 21,414 ms |
| Pathao | READ_ONLY_CALL (cities) | passed — 64 rows | OK | 20,352 ms |
| Pathao | HOST_CHECK | passed — allowlisted | OK | — |
| RedX | TOKEN | skipped — not applicable (saved token) | OK | — |
| RedX | READ_ONLY_CALL (areas) | passed — 1 row | OK | 554 ms |
| RedX | HOST_CHECK | passed — allowlisted | OK | — |

- Hosts actually used: `courier-api-sandbox.pathao.com` and `sandbox.redx.com.bd`
  only. No PRODUCTION row was written; the production hosts
  (`api-hermes.pathao.com`, `openapi.redx.com.bd`) were never targeted.
- History: 5 rows persisted (`historyRecorded: true`), all `SANDBOX`,
  `MANUAL_TEST`, `OK`; the skipped RedX token step is reported but not persisted
  by design.
- Credential rows touched: the active platform SANDBOX rows only. Pathao's
  encrypted token and `tokenExpiresAt` were refreshed (expected); RedX is
  unchanged (static token).
- Note: RedX's sandbox area endpoint returned a single area object — that is the
  provider's sandbox data, not a parser error (the adapter asserts `areas` is an
  array).
- Step-level `httpStatus` is `null` on success because the probes return only a
  count; it is populated when a failure carries an HTTP status.

## 14. Token-step auth classification + Pathao page split — 2026-11-21

### 14.1 The bug

A PRODUCTION Pathao "Test connection" with a fake credential produced a 400
from `/aladdin/api/v1/issue-token` carrying an OAuth `invalid_client` body and
was classified **SHAPE_MISMATCH** ("check the provider API version"), with the
step row persisted at 06:54:05 as `TOKEN / SHAPE_MISMATCH`.

Cause: `mapPathaoError` treated only 401/403 as auth. A 400 fell through to
`ProviderProtocolError`, and the classifier's protocol branch maps any status it
does not recognise to `SHAPE_MISMATCH`.

### 14.2 Fix

- `connection.classifier.ts`
  - `TOKEN_AUTH_STATUSES = {400, 401, 403, 422}` applies **only** at the TOKEN
    step (`isTokenAuthStatus`), in both the typed and legacy-error branches.
  - A 400/422 on a data step stays `SHAPE_MISMATCH`; a 2xx without
    `access_token` stays `SHAPE_MISMATCH` (message “not the expected shape”).
  - `classifyStoredFailure` (sync runs) uses the same rule: a login message
    (“rejected the token issue/token refresh request”, `invalid_client`,
    `invalid_grant`, no access token) with 400/422/no status is `AUTH_FAILED`
    and uses the login wording; a shape hit still wins.
  - Login wording aligned: “Pathao rejected the login. Check client ID, client
    secret, username and password.”
- `courier.service.ts`
  - `mapPathaoError(error, label, kind)`: `kind='token'` widens auth statuses to
    400/401/403/422 for the issue-token and refresh-token calls.
  - `pathaoIssueToken` / `pathaoRefreshToken` validate the 2xx body before
    writing anything: a missing `access_token` raises
    `ProviderProtocolError` (and a non-finite `expires_in` no longer produces an
    Invalid Date).
  - `loginPathao`’s “no access token” guard is now a protocol error, so a shape
    problem is never reported as an auth problem.
- UI (`courier/credentials/page.tsx`): the status chip now shows the plain-
  language cause next to “Failing”, taken from the newest failing check (or the
  just-returned result). The Step 1 line renders the backend message, which is
  now the login wording.

### 14.3 Pathao traversal split

`fetchLocationPage` used to chain city-list → zone-list → area-list inside one
page; page one therefore needed ~40 s in the sandbox and always exceeded the
30 s page budget (run `cmwq1nvml0006o0y89oqf7gii`: 3 attempts × 30 s + 0.5 s +
1.0 s backoff ≈ 92 s, 0 rows).

Each page now performs **exactly one** provider request and passes the phase
back through the checkpoint (`phase: ZONES | AREAS`, legacy checkpoints are
read as before). The Pathao adapter declares `pageTimeoutMs: 60_000`, which the
sync service uses when no explicit budget is configured.

Estimated requests for a full Pathao sync: `1 + C + Σ zones(c)` = 1 + 64 + 64·z̄
in the sandbox (≈385 at 5 zones/city, ≈705 at 10; ~20 s each → 2–4 hours).
Each page is also one batch row. A city filter is required before running a
full sandbox sync; its source list is a product decision, not implemented yet.

### 14.4 Verification (2026-11-21)

| Check | Result |
| --- | --- |
| Backend `tsc --noEmit` | 597 errors — identical to baseline, 0 in the touched courier files |
| Courier suites (`npx tsx --test tests/courier-*.test.ts`) | 296/296 pass |
| New tests | token 400 → AUTH_FAILED; token 422 → AUTH_FAILED; 400 on a data step → SHAPE_MISMATCH; 2xx without token → SHAPE_MISMATCH; end-to-end token 400 test; sync run with a 400 at login → AUTH_FAILED, 1 attempt, 0 data requests; one-request-per-page walk; adapter page budget honoured |
| Frontend `tsc --noEmit` | 89 errors project-wide (pre-existing), 0 matching `courier` |
| Frontend `npm run build` | compiled successfully in 18.5s |
| Live traffic | one RedX SANDBOX sync: COMPLETED, 1 fetched / 1 unchanged, 1 batch, 2.9 s to completion, host `sandbox.redx.com.bd` only; zero Pathao calls in the new process |

## 15. Optional Pathao city filter — 2026-11-21

### 15.1 Where the filter is stored (no migration)

The run record needed no new column. `courier_sync_runs.current_checkpoint`
already carries an arbitrary JSON checkpoint and `runSync` seeds its very first
page from it (`sync-runner.ts`), so `startSync` writes
`{ syncOptions: { cityIds: [...] } }` there at creation. The Pathao adapter
reads it on the first page and copies it into every checkpoint it writes, so a
resume keeps the filter even if the run failed before the first batch. Absent
`cityIds` means the full catalogue and the seeded checkpoint is not written.

### 15.2 Backend

- `POST /api/courier/hub/providers/:provider/sync` accepts an optional
  `cityIds` array. The service validates before any run row exists: it must be
  a non-empty array of positive integers; strings, floats, zero/negative,
  `null` members and an empty array are refused with
  `400 SYNC_OPTIONS_INVALID`. Duplicates are collapsed. A provider with no
  city concept (no `listSyncCities` on its adapter) also refuses `cityIds`
  rather than silently syncing everything.
- `pathao.adapter.ts` filters the city list after its single city request.
  Cities outside the filter never get a zone-list or area-list request.
  Non-matching ids are skipped (no provider-side membership check happens
  before the run, by design).
- `GET /api/courier/hub/providers/:provider/cities?environment=…` returns the
  modal's options: `source: SYNCED` when the catalogue already holds city rows
  (deduplicated, sorted, no provider call), `PROVIDER` when it spent exactly one
  read-only city request, `UNSUPPORTED` for flat-list providers. Environment is
  required and the sandbox host allowlist applies before that request.

### 15.3 Frontend

`SyncPanel.tsx` now opens a dedicated start-sync modal instead of the generic
confirm dialog. It shows the environment in large text (PRODUCTION in rose with
its warning banner), the provider, the action, and an optional “Only these
cities” checkbox list with the help text “Leave every box unticked to sync the
full catalogue. If you tick cities, only those cities are fetched — other
cities get no zone or area requests.” The list is loaded lazily from the new
endpoint (a single read-only request only when nothing is synced), with
loading, error/retry and unsupported states. `cityIds` is sent only when at
least one city is ticked.

### 15.4 Verification (2026-11-21)

| Check | Result |
| --- | --- |
| Backend `tsc --noEmit` | 597 errors — identical to baseline, 0 in the touched courier files |
| Courier suites (`npx tsx --test tests/courier-*.test.ts`) | 305/305 pass (296 prior + 9 new) |
| New tests | filter skips unselected cities; resume keeps the filter from the run checkpoint; malformed ids rejected with no run row; empty list rejected; cityIds rejected for a provider without a city concept; options from synced catalogue with zero provider calls; one provider request when unsynced; flat-list provider → UNSUPPORTED; sandbox host guard on the options endpoint |
| Frontend `tsc --noEmit` | 89 errors project-wide (pre-existing), 0 in `SyncPanel`/`courierHubApi`/`CourierEnvironment` |
| Frontend `npm run build` | compiled successfully |
| Migration | none — filter uses the existing `current_checkpoint` JSON |

### 15.5 Dhaka-only sandbox estimate (read-only probes, 2026-11-21)

Two probes were run against `courier-api-sandbox.pathao.com` only, one request
each (the active SANDBOX credential's token is valid until 2027-02-19, so no
token issue/refresh and no write occurred):

| Probe | Result | Time |
| --- | --- | --- |
| City list | 64 cities; **Dhaka = city id 1** | 21.5 s |
| Zone list for city 1 | **367 zones** | 20.5 s |

Dhaka-only sync cost: **369 provider requests** = 1 city-list + 1 Dhaka
zone-list + 367 area-list calls (one per zone). At the measured ~20.5 s per
call that is **≈2 h 05 m – 2 h 10 m**, plus 370 committed batch rows (the
request-free “advance city” page is a batch too). A retried call adds another
~20 s per attempt (max 3 attempts per page, 60 s page budget).

No Pathao location rows are synced yet (0 rows in `courier_provider_locations`
for any environment), so the filter's city list will come from one city
request on first open of the modal.

## 16. Provider-wise rate limiting — 2026-11-21

### 16.1 Audit (code only, before the change)

Every courier network call in the running backend funnels through
`src/services/courier.service.ts`; the sync engine and the connection test call
that class through the adapter registry. The unmounted legacy files
(`src/courier.ts`, `src/services/courier.ts`, `src/services/CourierServiceManager.ts`,
`src/controllers/courierController.ts`, `src/routes/corierRoutes.ts`) call the
providers too, but nothing mounts them, so they are out of scope.

| Call path | Provider calls | Throttle before | Concurrency cap | Timeout | 429 handling before |
| --- | --- | --- | --- | --- | --- |
| Location sync | Pathao city/zone/area list; RedX area list | none | none (one worker per run, but parallel runs possible) | 30 s axios + 60 s Pathao page budget | Pathao adapter threw `ProviderRateLimitError`; the runner retried with exponential backoff, no shared cooldown |
| Connection test | Pathao token issue + city list; RedX area list; Steadfast balance | none | none | 30 s | raw axios error classified per probe |
| Quotes | Pathao price calculation; RedX charge calculation | none | none | 30 s | raw error to the caller |
| Booking | Pathao create order; RedX create parcel; Steadfast create order | none | none | 30 s | error classified to REJECTED/UNKNOWN |
| Pickup | RedX pickup store list/create; Steadfast create return request | none | none | 30 s | raw error |
| Status polling | Pathao order info; RedX parcel track; Steadfast status check | none | none | 30 s | raw error |

Two call paths could always run at the same time against the same provider and
environment — the sync worker is independent of the request handlers — and the
provider saw every request as it came.

### 16.2 Design

One in-memory limiter per `(providerId, ENVIRONMENT)`, used by **all** of the
call sites above:

- `maxRequestsPerMinute` — rolling 60 s cap on request *starts*.
- `minGapMs` — minimum spacing between starts; doubled on a 429.
- `maxConcurrent` — requests in flight at once (default 1).
- Priority queue: `BOOKING = PICKUP` (rank 0) → `QUOTE` (1) → `TEST` (2) →
  `SYNC` (3). A queued booking always takes the next slot, so a running sync
  cannot delay a customer order. Sync pages, connection probes and adapter
  city lists are wrapped in `withProviderPriority(...)`, which propagates to
  the nested transport call through `AsyncLocalStorage`.
- 429: honours `Retry-After` (seconds or HTTP date), enters a cooldown clamped
  to 1 s–15 min, doubles the gap (max 8×) and keeps the doubled gap for 5 min
  after the cooldown ends. A running sync writes
  `Rate limited, resumes at <ISO time>` to the run's `lastError` while it
  waits; the status stays RUNNING and the notice is cleared when the next page
  commits. `SyncPanel` shows it in amber and the rate-limit endpoint exposes
  the live cooldown.
- One active sync per `(provider, environment)`: `startSync` refuses a second
  run with `SyncConflictError` and a friendly message naming the environment.

Settings live in the existing `platform_settings` key/value table — **no
migration**: key `courier.rate_limits.<providerId>.<ENVIRONMENT>`, value JSON
`{ maxRequestsPerMinute, minGapMs, maxConcurrent }`. Admin edits persist and
apply immediately (cache + `configure`), no restart.

The shipped defaults — **20 requests/minute, 1000 ms gap, 1 concurrent** — are
**placeholders**, not the couriers' documented limits. They exist only so the
gate is conservative before real values are entered.

### 16.3 Multi-instance limitation (stated, not solved)

Counters and the queue are per process. Settings are shared through Postgres,
but with N backend instances each enforces its own quota, so the provider can
see up to N× the configured rate. The shared production Redis is deliberately
not used. Strict cross-instance enforcement needs a DB-backed counter — for
example, a table keyed by `(courier_provider_id, environment, window_start)`
with an atomic `UPDATE … RETURNING` and transaction-scoped advisory locks;
until that exists, run **one** backend instance for courier automation.

### 16.4 API and UI

- `GET /api/courier/hub/rate-limits?environment=SANDBOX|PRODUCTION` — settings
  plus live state (`requestsLastMinute`, `inFlight`, `queued`,
  `effectiveMinGapMs`, `gapMultiplier`, `cooldownUntil`) per provider.
- `PUT /api/courier/hub/rate-limits/:provider` — ADMIN only; body carries the
  three limits and the environment; the server validates the same bounds as
  the UI (1–600, 0–600000, 1–10).
- Providers tab (`RateLimitsPanel`): per-provider cards show the limits, a
  "Placeholder defaults" / "Admin set" badge, the live counters and the
  cooldown notice. Editing is ADMIN-only, in a modal with plain help text; the
  shared confirm modal names the environment in large text before saving. The
  panel polls every 10 s; state is read-only.

### 16.5 Tests and verification (2026-11-21)

| Check | Result |
| --- | --- |
| Backend `tsc --noEmit` | 597 errors — identical to baseline, 0 in `src/modules/courier/**` or `tests/courier*` |
| Courier suites (`npx tsx --test tests/courier-*.test.ts`) | **315/315 pass**, 0 fail, 0 cancelled (305 prior + 10 new) |
| New `tests/courier-rate-limit.test.ts` | min gap; per-minute cap; `maxConcurrent` 1 queueing; BOOKING/PICKUP ahead of QUOTE/TEST/SYNC; typed 429 and `Retry-After` header → cooldown + doubled gap + recovery; second sync refused; sync and connection test share one queue; run surfaces and clears the notice; test-harness shortcuts disabled when `NODE_ENV=production` |
| Frontend `tsc --noEmit` | 89 errors project-wide (below the ~120 baseline), 0 in courier files |
| Frontend `npm run build` | exit 0 |
| Migration | none — settings reuse `platform_settings` |

No provider call was made and no sync was started for this work; every test is
network-free and DB-free.

### 16.6 SQL that would be needed (shown, NOT applied)

Two schema changes are *optional* and were deliberately not applied:

```sql
-- A) Let SANDBOX and PRODUCTION syncs coexist (the current partial index
--    blocks the pair even though each environment has its own quota).
DROP INDEX IF EXISTS "courier_sync_runs_one_running";
CREATE UNIQUE INDEX "courier_sync_runs_one_running"
  ON "courier_sync_runs" ("courierProviderId", "syncType", "environment")
  WHERE "status" = 'RUNNING';

-- B) Only if strict multi-instance enforcement becomes a requirement.
CREATE TABLE "courier_provider_rate_limit_counters" (
  "courierProviderId" TEXT NOT NULL,
  "environment"       TEXT NOT NULL,
  "windowStart"       TIMESTAMPTZ NOT NULL,
  "requestCount"      INTEGER NOT NULL DEFAULT 0,
  "lastStartAt"       TIMESTAMPTZ,
  "cooldownUntil"     TIMESTAMPTZ,
  CONSTRAINT "courier_provider_rate_limit_counters_pkey"
    PRIMARY KEY ("courierProviderId", "environment", "windowStart")
);
```

Until (A) is applied, the service guard (per provider + environment) gives the
friendly error; the DB index is the backstop and its message names the other
environment.

## 17. First live SANDBOX sync with the rate limiter — 2026-11-21

### 17.1 Guard change (NODE_ENV)

The test-harness shortcuts are now doubly opt-in: `NODE_TEST_CONTEXT` must be
set **and** `NODE_ENV` must not be `production` (`isTestHarness()` in
`rate-limit.service.ts`). Under `NODE_ENV=production` the limiter always uses the
real cached/background settings read and the unref'd production clock, even if
a test runner leaks `NODE_TEST_CONTEXT`. Test: "the harness shortcuts are
disabled when NODE_ENV=production".

### 17.2 Restart and endpoint checks

The previous backend process (PID 18368) was stopped only after its socket tree
showed no connection other than the Supabase pooler pool and the known Redis
socket. Relaunched with `PORT=5000 COURIER_BOOKING_ENV=sandbox
COURIER_LIVE_QUOTES=off npx tsx src/server.ts`; boot log clean apart from the
pre-existing SMTP credential failure (unrelated). `server-info` →
`{"bookingEnvironment":"SANDBOX"}`; `providers?environment=SANDBOX` 200;
`rate-limits?environment=SANDBOX` 200 (placeholders 20/1000/1, defaults);
`rate-limits` without `environment` → 400 `ENVIRONMENT_REQUIRED`.

### 17.3 The run

One sync via `POST /api/courier/hub/providers/pathao/sync`
`{environment:"SANDBOX", cityIds:[62]}` → 202, run `cmwq64nbw0001o0ysk403j3af`.

| Field | Value |
| --- | --- |
| Status | COMPLETED (08:50:59.987Z → 08:54:27.605Z, 207.6 s) |
| Batches | **9 committed**, all COMPLETED, 0 errors |
| Provider requests | **8** = 1 city list + 1 zone list (Bandarban) + 6 area lists |
| Fetched / created | 82 / 82 (0 updated, 0 unchanged, 0 deactivated, 0 failed) |
| Retries / timeouts / 429s | none recorded; limiter `cooldownUntil: null`, `gapMultiplier: 1`, zero notices |
| Host | `courier-api-sandbox.pathao.com` only (allowlist guard + the only outbound provider socket during the run) |

Batch map: `1` city list → `2` zone list (6 zones: Alikadam 714, Bandarban Sadar
166, Kalaghata 692, Lama 696, Roanchhari 693, Thanchi 695) → `3–8` area lists
(10, 49, 2, 5, 12, 4) → `9` request-free city advance. The extra ninth batch is
the documented request-free page (report §15.5); the expected number of
*provider requests* was 8 and that matched.

Rows are Pathao **areas stored as level THANA** with the zone as parent
(`externalParentId`), which is the adapter's existing mapping — zones are not
stored as their own inventory rows. All 82 rows: `isPresent = true`,
`deactivatedAt = null`.

### 17.4 Read-only checks after the run

| Check | Result |
| --- | --- |
| `courier_provider_locations` by provider+environment | pathao/SANDBOX 82, redx/SANDBOX 1; **0 PRODUCTION rows** for any provider |
| Run checkpoint `syncOptions` | `{"cityIds":[62]}` (carried through every batch) |
| `courier_connection_checks` SYNC rows for this run | exactly **1** (window startedAt−5m … completedAt+5m): ok, category OK, hostCalled null, "Sync completed: 82 fetched, 82 created, 0 updated, 0 deactivated.", adminUserId = run initiator |
| Limiter, pathao SANDBOX | within a minute of the run `requestsLastMinute` = 1 (the run's last call); rechecked after the window aged out → 0 in flight, 0 queued, no cooldown, gapMultiplier 1 |

No other sync was started and mapping was not run.

## 18. Zone-level provider inventory (ZONE / AREA split) — 2026-11-21

### 18.1 Why

The adapter stored Pathao **areas** as `level = "THANA"` rows whose parent was the
zone, and zones existed only inside the checkpoint. The matcher therefore grouped
area rows back into zones, but the catalogue said "THANA" for a booking area: the
stored level was wrong, and a one-area zone stored nothing that represented the
zone itself.

### 18.2 Change (no migration)

| File | Change |
| --- | --- |
| `providers/adapter.types.ts` | `ProviderLocationLevel` gains `ZONE` and `AREA` |
| `providers/pathao.adapter.ts` | ZONES phase emits one row per zone: `externalId "zone:<id>"`, `level "ZONE"`, `externalParentId` = city id; AREA rows now `level "AREA"` (was THANA) |
| `mapping/matcher.ts` | `buildProviderUnits` builds units from ZONE rows only; AREA rows supply the representative booking id, `memberCount` and capabilities. The `zoneName \|\| name` fallback is gone: a unit with no zone name is NEEDS_REVIEW and an area name is never compared to a master thana. A zone with no area rows is NEEDS_REVIEW ("no bookable area"). Legacy THANA rows that still carry a zone id are skipped until a resync. RedX THANA rows (no zone id) are unchanged. |
| `mapping/mapping.service.ts` | Preview fetches `level IN (ZONE, THANA, AREA)` only; `createManual` refuses a unit with no bookable area (`UNIT_NOT_BOOKABLE`). Master THANA filters unchanged. |

No schema change: `courier_provider_locations.level` is a String column, and the
`zone:` prefix keeps zone ids from colliding with numeric area ids in the
`(courierProviderId, externalId, environment)` identity.

### 18.3 Tests

Backend `tsc --noEmit`: **597 errors, identical to the baseline**, 0 in
`src/modules/courier`, 0 in `tests/`. All 25 courier suites: **321 / 321 pass**
(was 315). New cases: zone row emitted with `zone:` id, area rows are AREA, a
zone with no zone name is NEEDS_REVIEW and is not matched by an area name,
AREA-only rows produce no units, a zone with no areas is not bookable, legacy
THANA+zone rows are ignored, mapping service fetches only ZONE/THANA/AREA, and
`createManual` refuses an unbookable zone. The traversal, city-filter and resume
tests were updated for the extra zone rows (filtered run 6 rows, failed run 4,
resumed 6).

## 19. Seed impact check for the Supabase `locations` table — 2026-11-21

READ-ONLY audit. No seed was applied, no row was written. Scripts used (both
untracked, SELECT-only, no INSERT/UPDATE/DELETE): `scripts/_tmp-locations-audit.mjs`,
`scripts/_tmp-locations-refs.mjs`, `scripts/_tmp-seed-dryrun.mjs` (requires
`--dry-run`).

### 19.1 Who reads `locations`

| Consumer | Entry point | Endpoint |
| --- | --- | --- |
| Customer checkout address modal | `src/app/checkout/page.tsx` → `AddressModal` → `components/addressmodalcart/AddressForm.tsx:42-46` (`divisions` → `districts` → `thanas`) | `GET /api/locations/divisions`, `/districts`, `/thanas` |
| Customer address book | `src/app/user-dashboard/@main/address/page.tsx` → `AddressFormModal` (same hooks) | same |
| Vendor onboarding | `src/components/vendorinfo/AddressStep.tsx:268-270` | same |
| Vendor warehouse | `components/warehouse/WarehouseFormDialog.tsx` → `LocationPickerDialog.tsx:183-187` | same |
| Admin location CRUD | `components/locations/*` | `/api/locations` (tree, search, CRUD) |
| Admin courier mapping/stores | `admin-dashboard/@main/courier/page.tsx:373`, `components/courier/LocationSelectorDialog.tsx:72` | `GET /api/locations/leaf` |
| Courier booking (backend) | `src/services/courier.service.ts:3841-3851, 4003-4016` | resolves from/to names by id |
| Courier mapping (backend) | `src/modules/courier/mapping/mapping.service.ts:78-82, 284-285, 459-465` | THANA / DISTRICT rows |

Backend service: `src/services/location.service.ts` — divisions 111-116,
districts 123-133, thanas 140-150, leaf 490-503, search 460-485.

### 19.2 What is in the table today (62 rows, 0 SEED-BD-*)

| Level | Rows | Real | Junk / orphan |
| --- | --- | --- | --- |
| DIVISION | 2 | **Dhaka** (DHA), **Chittagong** (CTG) | — |
| DISTRICT | 14 | **Dhaka** (DHA-01), **Chittagong** (CTG-01) | 12 rows named `1c27mux…-whlB`, `c26amuw…-wh2loc`, parent `null` |
| THANA | 46 | **Gulshan** (GUL, under Dhaka), **Kotwali** (KOT, under Chittagong) | 44 rows named `1c12-loc-…`, `1c13-loc-…`, parent `null` |
| TOTAL | 62 | 6 | 56 |

Duplicate names ignoring level: `Dhaka` (DIVISION, DISTRICT) and `Chittagong`
(DIVISION, DISTRICT). No duplicate `level + name`.

### 19.3 What a customer or vendor sees after the proposed seed

The seed adds 8 DIVISION + 64 DISTRICT + 495 THANA = **567** rows, all
`SEED-BD-*`.

- **Divisions:** 10 options. **"Dhaka" appears twice** (legacy DHA + seeded
  SEED-BD-DIV-BD30). Seeded "Chattogram" sits beside legacy "Chittagong".
- **Districts:** choosing a seeded division shows only that division's seeded
  districts (4–6). Choosing legacy Dhaka shows one district (Dhaka), legacy
  Chittagong one. The 12 junk districts (parent null) never appear under a
  division.
- **Thanas:** seeded districts list their upazilas (4–14). **Metro thanas such
  as Mirpur, Uttara, Banani are not in the dataset** (it is upazila-level), so a
  Dhaka customer still cannot pick them — the seeded catalogue improves the
  country but does not solve the Dhaka-metro case.
- **Database integrity:** 56 junk rows stay; nothing is updated or deleted.
- **Courier mapping** would finally see a real, parented thana catalogue
  (currently only 2 valid THANA→DISTRICT→DIVISION chains).

### 19.4 Is there a hide/visibility switch? No

`locations` has `id, name, name_local, parent_id, level, external_code,
is_cod_supported, is_dg_cod_supported, is_leaf_node, sort_order, created_at,
updated_at`. No `is_active`, `status` or `visibility` column, and no endpoint
filter that could hide a subset. `is_leaf_node` is set by the seed (`true` for
upazilas) but drives the admin courier leaf list, not the customer pickers.

### 19.5 Tables pointing at `locations`

| Table.column | Rows | Distinct location ids | Notes |
| --- | --- | --- | --- |
| `courier_orders.deliveryLocationId` | 48 | 8 | 35 × Gulshan (GUL); 13 spread over 7 junk district rows |
| `order_addresses.locationId` | 37 | 2 | Dhaka district (DHA-01) 24, Gulshan (GUL) 13 |
| `user_addresses.locationId` | 2 | 1 | Gulshan (GUL) |
| `vendor_warehouses.locationId` | 10 | 6 | Dhaka district 4, Gulshan 2, Kotwali 1, **3 junk district ids** |
| `courier_serviceable_areas.locationId` | 3 | 1 | Gulshan (GUL) |
| `courier_pricing_rules.toLocationId` | 2 | 1 | Gulshan (GUL) |
| `courier_pricing_rules.fromLocationId` | 0 | 0 | — |
| `courier_price_cache.from/toLocationId` | 0 | 0 | — |
| `locations.parent_id` | — | — | 56 of 62 rows have `parent_id = null` |

No row in `user_addresses` or `order_addresses` points at an `external_code
NULL` row; the three junk references are all `vendor_warehouses`.

### 19.6 Column defaults / NOT NULL (information_schema)

| Column | Nullable | Default |
| --- | --- | --- |
| id | NO | — (cuid from Prisma) |
| name | NO | — |
| level | NO | — (enum `location_level`) |
| is_leaf_node | NO | `false` |
| created_at | NO | `CURRENT_TIMESTAMP` |
| updated_at | NO | `CURRENT_TIMESTAMP` |
| name_local, parent_id, external_code, is_cod_supported, is_dg_cod_supported, sort_order | YES | — |

The proposed INSERT (id, name, name_local, parent_id, level, external_code,
is_leaf_node, sort_order) satisfies every constraint; `created_at`/`updated_at`
defaults fire.

### 19.7 Dry run of the proposed seed

`node scripts/_tmp-seed-dryrun.mjs --dry-run`:

| Level | Planned | Already present by external_code | Would insert |
| --- | --- | --- | --- |
| DIVISION | 8 | 0 | 8 |
| DISTRICT | 64 | 0 | 64 |
| THANA | 495 | 0 | 495 |
| **Total** | **567** | **0** | **567** |

`locations` 62 → **629** (estimate). Name collisions with existing rows:
`Dhaka` at DIVISION and DISTRICT only (the dataset uses "Chattogram", so no
exact `Chittagong` collision). The earlier 587 figure was an estimate; the
dataset actually yields 567.

### 19.8 Recommendation (awaiting approval — nothing applied)

**Seed behind a visibility flag, not into the customer pickers.** Add one
additive, defaulted column and insert the seeded rows hidden:

```sql
-- one statement, additive, no backfill
ALTER TABLE "locations" ADD COLUMN "is_active" boolean NOT NULL DEFAULT true;
```

```prisma
model locations {
  // ...existing fields
  is_active Boolean @default(true)
}
```

```ts
// src/services/location.service.ts — only the three picker endpoints change
async getDivisions() {
  return prisma.locations.findMany({
    where: { level: 'DIVISION', parent_id: null, is_active: true },
    orderBy: { sort_order: 'asc' },
  });
}
async getDistricts(divisionId?: string) {
  const where: any = { level: 'DISTRICT', is_active: true };
  if (divisionId) where.parent_id = divisionId;
  ...
}
async getThanas(districtId?: string) {
  const where: any = { level: 'THANA', is_active: true };
  if (districtId) where.parent_id = districtId;
  ...
}
```

`getAll`, `getById`, `getChildren`, `search`, `getLeafLocations` and
`getCodLocations` stay unfiltered so the admin tree and the courier leaf picker
still see the full master. The seed INSERT then adds `"is_active" = false` to
its column list (and the metro-thana script does the same).

Trade-offs:

| Option | Effect on customers | Cost |
| --- | --- | --- |
| **A. Seed as proposed** | two "Dhaka" divisions, Chattogram/Chittagong pair, 495 new upazilas in every address picker | none (but visibly wrong data) |
| **B. Seed + `is_active` flag (recommended)** | pickers unchanged (62 legacy rows) until rows are flipped | 1 additive column + 3 query filters + seed column |
| **C. Separate courier master table** | pickers unchanged | must repoint 5 courier FKs (53 rows) and the booking from/to lookups — much larger |

Migration-free fallback if even an additive column is unwanted: filter the three
pickers with `external_code NOT LIKE 'SEED-BD-%'`. It works today but hard-codes
the seed convention and leaves no way to promote a seeded row later.

Nothing has been applied. The SQL, Prisma field, service diff and seed-script
column change above wait for explicit approval.

## 20. Active environment drives the courier system — 2026-11-21

One admin setting now decides the environment used by checkout quoting, stored
rate / pricing-rule lookup, warehouse pickup-store resolution, booking, pickup
and auto-mapping. The UI switch is only a **view** selector. Nothing below was
committed, pushed, deployed, migrated or applied to any database.

### 20.1 Audit findings

| Selection point | Before | Now |
| --- | --- | --- |
| Admin UI switch (`?env=` + `localStorage`) | Presented as the source of truth for some calls, a view selector for others | `VIEWING` only — every sync/test/mapping/credential call still sends it explicitly |
| Hub routes (`/api/courier/hub/...`) | Environment must be supplied; no default | Unchanged (400 `ENVIRONMENT_REQUIRED`) |
| Checkout quote (`calculateDeliveryFees` → `buildCheckoutQuote` → `quoteWarehouseShipments` → `getLowestDeliveryQuote` → live/stored charge) | `environment` defaulted to PRODUCTION | Resolves the live Active environment once and threads it through both the live and stored branches |
| Booking (`createCourierOrderForVendor` → `createPathaoOrder` / `createRedXOrder` / Steadfast) | Defaulted to PRODUCTION | Resolves the live env, refuses a stored-env mismatch, then books in that env |
| Serviceable-area / pickup-store lookups (`getCourierServiceableArea`, `getPickupServiceableArea`, `resolveWarehousePickup`) | `environment` had a PRODUCTION default | Environment parameter is required; callers pass the resolved value |
| Status polling | There is no provider-poll path in the codebase (statuses arrive via webhooks and admin transitions) | Nothing to wire; recorded here so the gap is explicit |
| Provider transport helpers (issue/refresh token, city/zone/area lists, order info, track, balance, `createPathaoOrder`/`createRedXOrder`) | `environment: Environment = 'PRODUCTION'` | Still defaulted, but every live user-facing caller passes the resolved env explicitly. These are latent defaults inside transport/private methods, not entry-point defaults. Making all 25 required is a follow-up hardening item (it widens the diff across admin/sync callers and was outside the quote/booking scope). |

**Do orders store the environment?** No. `Order` (`orders`) and `CourierOrder`
(`courier_orders`) have no environment column in `schema.prisma`; nothing else
(JSON column or settings row) records it either. Additive SQL is shown in
§20.5 and **not applied**. Until it is applied, `order-environment.ts` detects
the missing column once and every read returns `null` / every write is a no-op,
so the running build works before and after the migration.

**Read-only audit snapshot** (taken earlier in this task against the local
database; the local Postgres at `127.0.0.1:55433` was not reachable for a fresh
tuple at the final verification pass, so these are the recorded figures):

| Item | Value |
| --- | --- |
| `platform_settings` key `courier.active_environment` | absent |
| `orders` | 139 total, 108 not CANCELLED |
| `courier_orders` | 48 |
| PRODUCTION `courier_serviceable_areas` | 0 |
| PRODUCTION `warehouse_courier_pickups` (via credential) | 0 |
| PRODUCTION `courier_connection_checks` | none (all recorded checks are SANDBOX) |
| PRODUCTION `courier_provider_locations` | 0 |

### 20.2 Resolver and switch endpoint

`src/modules/courier/active-environment.ts`:

- Resolution precedence: `COURIER_BOOKING_ENV=sandbox` (literal, case/space
  insensitive) **forces SANDBOX**, reason `FORCED_BY_SERVER`; otherwise the
  stored `courier.active_environment` value if it is valid (`SETTING`);
  otherwise `SANDBOX` with reason `DEFAULT`. A missing row, an invalid value or
  any read error resolves SANDBOX — never PRODUCTION.
- Request-time read with a 5 s in-process cache (`CACHE_TTL_MS = 5_000`).
- `GET /api/courier/hub/server-info` returns `activeEnvironment`,
  `activeEnvironmentReason`, `forcedByServer` and a back-compat
  `bookingEnvironment` with the same value.
- `GET /api/courier/hub/active-environment` returns the resolved state,
  PRODUCTION readiness and the last 10 audits (ADMIN + EMPLOYEE).
- `PUT /api/courier/hub/active-environment` is **ADMIN only**. PRODUCTION
  requires `confirmPhrase === "PRODUCTION"` and a passing checklist
  (`server_flag`, `credentials`, `connection`, `mapping`, `pickup`); SANDBOX
  needs no phrase. A PRODUCTION switch while a sync run for PRODUCTION is
  `RUNNING` is refused (`SYNC_RUNNING`). The settings upsert and the
  `audit_logs` row (`COURIER_ACTIVE_ENVIRONMENT_CHANGED`, old/new value, admin
  id, IP, user agent) commit in **one** transaction; an unchanged value writes
  no audit row and reports `changed: false`.

### 20.3 Wiring

- `resolveCourierEnvironment(explicit?)` in `courier.service.ts` — an explicit
  normalised value wins (used by admin/hub calls); otherwise the Active
  environment.
- Quote: `getLowestDeliveryQuote` and `buildCheckoutQuote` resolve **once**, so
  the live quote and the stored-rate/pricing-rule fallback run in the same
  environment. The quote hash includes it.
- Booking: the environment is resolved and the order's stored environment is
  read **before** the atomic claim. A mismatch throws `REJECTED` with
  "This order was placed in <stored>; the system is now <active>. Re-quote or
  cancel." and leaves the intent unclaimed (`BOOKING_PENDING`). Booking then
  uses `bookingEnvironment` for credentials, pricing, provider call and
  persistence. Legacy rows without a stored environment book in the live
  environment, as before.
- Steadfast is still refused in SANDBOX (no sandbox endpoint exists) and is
  skipped by courier selection there.
- The non-configurable SANDBOX host allowlist and "a SANDBOX token is never
  used for PRODUCTION" are unchanged. `COURIER_LIVE_QUOTES` stays a separate
  switch and remains off.

### 20.4 UI

- `CourierShell`: a persistent "LIVE SYSTEM USES" badge (Production red /
  Sandbox green / Unknown slate), a reason badge (server flag / admin setting /
  default), a separate "VIEWING" Sandbox|Production switch, and a mismatch
  line: "You are viewing X data, but the live system uses Y. Sync, connection
  tests and mapping writes here still use X." The old "Booking env" badge and
  `COURIER_BOOKING_ENV` info paragraph are gone.
- Providers tab: an "Active environment" card (live state + reason, readiness
  checklist, "Use Sandbox" / "Use Production…" buttons, recent changes). The
  PRODUCTION switch opens a modal requiring the typed phrase and shows the
  red impact notice, including that orders placed under Sandbox are refused at
  booking until re-quoted.

### 20.5 Additive SQL for per-order environment — **shown, NOT applied**

```sql
-- Additive, nullable; no backfill. Code works before and after this.
ALTER TABLE "orders"         ADD COLUMN IF NOT EXISTS "environment" VARCHAR(16);
ALTER TABLE "courier_orders" ADD COLUMN IF NOT EXISTS "environment" VARCHAR(16);
```

No enum is used so this migration has no dependency on `"Environment"`. Values
are normalised to `SANDBOX` / `PRODUCTION` by the application.

### 20.6 Idempotent seed for the setting

```sql
INSERT INTO "platform_settings" ("id", "key", "value", "note", "updatedAt")
VALUES (
  'courier-active-environment-setting',
  'courier.active_environment',
  'SANDBOX',
  'Live courier environment; changed from the admin Active environment card',
  CURRENT_TIMESTAMP
)
ON CONFLICT ("key") DO NOTHING;
```

- **Is this a Supabase write?** Yes, if run against Supabase. It is a single
  row insert and was **not** run anywhere.
- The code does not need this row: absent → SANDBOX/`DEFAULT`, which is the
  intended default. Seeding it only makes the stored value explicit (and makes
  the admin card show `SETTING` instead of `DEFAULT`).
- `id` is supplied because `PlatformSettings.id` has no database default
  (Prisma generates the cuid); `updatedAt` is `@updatedAt` (also no DB default).

### 20.7 Dev defaults — diff only, **not applied**

`npm run dev` currently runs nodemon with no environment defaults. There is no
`nodemon.json`. Proposed diff (create one, and stop repeating the flags in the
script):

```diff
--- a/package.json
+++ b/package.json
@@
-    "dev": "npx nodemon --watch \"src/**/*.ts\" --exec \"npx ts-node\" src/server.ts",
+    "dev": "npx nodemon",
```

```diff
--- /dev/null
+++ b/nodemon.json
@@
+{
+  "watch": ["src/**/*.ts"],
+  "exec": "npx ts-node src/server.ts",
+  "env": {
+    "COURIER_BOOKING_ENV": "sandbox",
+    "COURIER_LIVE_QUOTES": "off"
+  }
+}
```

Consequence to note before applying: under the new design
`COURIER_BOOKING_ENV=sandbox` **forces** SANDBOX and cannot be lifted from the
admin UI (by design — it is the rollout lock). So `npm run dev` would always be
SANDBOX until that variable is removed and the process restarted.

### 20.8 Customer impact while the Active environment is SANDBOX — verified 2026-11-21

Live system at verification time: active environment **SANDBOX**
(`reason = FORCED_BY_SERVER`), `COURIER_LIVE_QUOTES=off`, database = Supabase
(`current_database() = postgres`).

**(a) What a real customer sees at checkout today — no quote, no order.**

- Live layer (`getLowestLiveDeliveryCharge`): with live quotes off, Pathao and
  RedX are skipped entirely (no price API, no cache read). **Steadfast is still
  priced from `courier_pricing_rules` — it is not excluded from pricing.** There
  is no Steadfast rule in the database, so that path throws.
- Stored fallback (`getLowestStoredDeliveryCharge`): Pathao/RedX are skipped
  because each needs an ACTIVE warehouse pickup store and
  `warehouse_courier_pickups` has **0 rows**; Steadfast needs a rule and has
  none.
- Result: the delivery quote fails with **"No courier available for this
  delivery route"**, `quote.complete = false`, and `placeOrder` refuses with the
  same message (`src/services/order.service.ts:1022-1025`). A customer cannot
  obtain a shipping fee and cannot place an order. No mispriced live order can
  be created while this state lasts.
- "Is Steadfast excluded?" It depends on the layer: **booking selection**
  refuses Steadfast in SANDBOX (`src/services/courier.service.ts:1274`), but
  **pricing does not**. If an admin adds a Steadfast rule (or lets live quotes
  resolve), a SANDBOX customer would see a Steadfast shipping price that cannot
  be booked — Steadfast has a PRODUCTION credential only and selection skips it.
  No rule exists today, so this mismatch is latent, not visible.
- Pricing rules have **no environment column**: one rule serves both
  environments.

**(b) Are the 139 orders real or test?** Aggregated by customer email domain
only; no email, name or phone was read or printed.

| Email domain of the ordering customer | Orders | Not cancelled |
|---|---|---|
| no linked user (`orders.userId` NULL or user has no email) | 107 | 93 |
| `t.local` (test domain) | 32 | 32 |
| any real external domain | **0** | 0 |
| **Total** | **139** | **125** |

All 139 orders are consistent with test/seed data: 32 belong to `@t.local`
accounts, the other 107 have no linked user at all, and none has a real
customer domain. `orders.createdAt` in the last 30 days: **0**.

**(c) Which orders does "refuse booking when the stored environment differs"
affect?** Only orders that carry a stored environment that differs from the live
one. Both `orders.environment` and `courier_orders.environment` are **absent**
from Supabase (migration not applied), so every existing row is **legacy =
unknown**. The rule treats unknown as "no evidence of a mismatch" and books in
the live environment (`courier.service.ts:2953-2965`). Therefore **0 of the 139
orders are refused today**. The practical exposure is not a refusal but the
opposite: any booking made later runs against whatever environment is live then.

| Read-only state (Supabase) | Count |
|---|---|
| `orders` total / not cancelled / last 30 days | 139 / 125 / 0 |
| `courier_orders` (all rows) | 48 — DELIVERED 32, RETURNED 9, FAILED_DELIVERY 7 |
| `courier_orders` with `status = PENDING_PICKUP` (unbooked intents) | **0** |
| `vendor_orders` awaiting dispatch (PENDING 12, PACKAGING 33) | **45** |
| `orders.environment` / `courier_orders.environment` columns | absent |
| `courier.active_environment` setting row | absent |

The 45 awaiting-dispatch vendor orders are the ones that would be booked into
whichever environment is live at dispatch time. With the columns absent they
carry no environment at all.

**(d) Recommended safeguard — diff only, NOT applied.**

Block the switch to PRODUCTION while anything is still waiting to be booked, so
SANDBOX-era orders cannot silently create real shipments after the switch. The
check is conservative for legacy rows (unknown environment), which is exactly
the gap in (c).

```diff
--- a/src/modules/courier/active-environment.ts
+++ b/src/modules/courier/active-environment.ts
@@ export type ReadinessKey =
   | "server_flag"
   | "credentials"
   | "connection"
   | "mapping"
-  | "pickup";
+  | "pickup"
+  | "booking_backlog";
@@ type ReadinessDb = {
   courierServicableAreas: { count: (args: any) => Promise<number> };
   warehouseCourierPickup: { count: (args: any) => Promise<number> };
+  vendorOrder: { count: (args: any) => Promise<number> };
+  courierOrder: { count: (args: any) => Promise<number> };
 };
@@ export async function evaluateProductionReadiness(
   items.push({
     key: "pickup",
     ...
   });
+
+  // Legacy rows carry no stored environment (columns absent) and are booked in
+  // whichever environment is live. Booking one of them after a switch would
+  // create a real shipment from a test-era order, so nothing may be left
+  // waiting when PRODUCTION goes live.
+  const unshippedVendorOrders = await db.vendorOrder.count({
+    where: { status: { in: ["PENDING", "CONFIRMED", "PACKAGING"] } },
+  });
+  const unbookedIntents = await db.courierOrder.count({
+    where: { status: "PENDING_PICKUP", courierTrackingId: null },
+  });
+  const backlog = unshippedVendorOrders + unbookedIntents;
+  items.push({
+    key: "booking_backlog",
+    ok: backlog === 0,
+    label: "No orders are still waiting for dispatch or courier booking",
+    detail: backlog
+      ? `${unshippedVendorOrders} vendor order(s) still await dispatch and ${unbookedIntents} booking intent(s) are unbooked; finish or cancel them before going live`
+      : "Nothing is waiting to be booked",
+  });
```

Follow-ups this diff needs before it can be applied: the readiness fake in
`tests/courier-active-environment.test.ts` must gain `vendorOrder.count` /
`courierOrder.count` stubs, and the switch error message will list the new item.
Against today's Supabase data this safeguard would **block** the PRODUCTION
switch (45 awaiting-dispatch vendor orders), which is the intended outcome until
those test orders are processed or cancelled. Nothing was applied.

### 20.9 Tests and verification (2026-11-21)

| Check | Result |
| --- | --- |
| Backend `tsc --noEmit` | **597 errors — identical to the pre-change baseline**; the environment hardening (§20.12) added 0. 0 in `src/modules/courier/active-environment.ts` or `src/services/order-environment.ts` |
| Courier suites (`npx tsx --test tests/courier-*.test.ts`) | **353 / 353 pass**, 0 fail, 0 skipped (26 suites), re-run after the hardening |
| New `tests/courier-active-environment.test.ts` | 10 tests: precedence; invalid target writes nothing; exact phrase; readiness checklist keys; >24 h check; server flag; success writes setting+audit inside one transaction; Sandbox switch without phrase; sync-running block; same-value no-op; live/stored quote parity |
| New `tests/courier-booking-environment.test.ts` | 21 tests: default SANDBOX; stored PRODUCTION; flag override; invalid/unreadable → SANDBOX; booking threads one env to selection, lookups and provider call; mismatch refusal leaves the intent unclaimed; courier_orders fallback; Steadfast refused in SANDBOX |
| Legacy suites updated | `courier-pricing`, `courier-redaction`, `courier-booking-intent`, `courier-booking-outcomes` now pin PRODUCTION because their fixtures exercise Steadfast, which the new SANDBOX default correctly excludes. Default resolution itself remains covered by `courier-booking-environment.test.ts` |
| Frontend `tsc --noEmit` | 89 project-wide errors, all pre-existing; 0 in the touched courier files |
| Frontend `npm run build` | succeeded (exit 0), all routes emitted |

### 20.10 Restart and endpoint verification — done 2026-11-21

Pre-restart inspection: PID 28820 and PID 13104 (and their trees) were **already
gone**; nothing was killed. The frontend was not touched.

Relaunched one backend, exactly the approved command:

```
cd E:/project/finixmartproject/multivendorbackend && PORT=5000 COURIER_BOOKING_ENV=sandbox COURIER_LIVE_QUOTES=off npx tsx src/server.ts
```

`netstat` reports no listener on `:5000` on this host (seen before), so liveness
was checked over HTTP. A temporary in-process script minted an ADMIN bearer from
`ACCESS_TOKEN_SECRET` and an admin that already has an active `Employee` row (so
auth performs no write) and called the endpoints; the script was deleted after
use.

| Check | Result |
|---|---|
| `GET /api/courier/hub/server-info` | 200 — `environment: "SANDBOX"`, `reason: "FORCED_BY_SERVER"`, `forcedByServer: true` |
| `GET /api/courier/hub/active-environment` | 200 — readiness checklist returned, `allowed: false` |
| `PUT /api/courier/hub/active-environment` → `PRODUCTION` | **409 `READINESS_FAILED`** with the failing checklist — refused before any transaction |
| Side effects of the refused PUT | `platform_settings` row still absent; `audit_logs` row for `courier_active_environment` still **0**. Nothing switched |

The `PUT` was deliberately refused twice over: the server flag
(`COURIER_BOOKING_ENV=sandbox`) would also hold SANDBOX even if the setting were
written.

`evaluateProductionReadiness` today (Supabase, re-evaluated with the same function):

| Item | Result | Evidence |
|---|---|---|
| `server_flag` | **fails on the running server** | `COURIER_BOOKING_ENV=sandbox` is set on this process |
| `credentials` | passes | all 3 active providers have an active PRODUCTION credential |
| `connection` | **fails** | RedX and Steadfast have **never** been tested in PRODUCTION |
| `mapping` | passes | 2 PRODUCTION serviceable-area mappings |
| `pickup` | **fails** | no ACTIVE PRODUCTION warehouse pickup mapping |

Pathao's PRODUCTION connection check is currently reported OK, but two check
rows share the newest timestamp with one `ok = true` and one `ok = false`; the
`findFirst … orderBy checkedAt desc` tie can return either, so that item can
flip between evaluations. The switch is correctly blocked regardless.

Production prerequisites, in order (all currently unmet):

1. An **active PRODUCTION credential** for every enabled provider.
2. A **PRODUCTION connection check that is OK and younger than 24 h** for each
   provider (run from the Credentials tab with the red confirm modal).
3. **At least one PRODUCTION location mapping** (`courier_serviceable_areas`).
4. **At least one warehouse pickup-store mapping** backed by a PRODUCTION
   credential (`warehouse_courier_pickups`).
5. **No sync RUNNING** for PRODUCTION at the moment of switching.
6. Remove `COURIER_BOOKING_ENV=sandbox` (if set) and restart — the server flag
   always wins over the DB setting.
7. Optional but recommended for mismatch enforcement: apply the two additive
   columns in §20.5, plus the §20.8(d) booking-backlog gate. Without them, legacy
   orders are booked in the live environment and no mismatch can be detected.

The checklist above is exactly what `evaluateProductionReadiness` returns and
what the Active environment card renders; the switch endpoint re-evaluates it
server-side and refuses with HTTP 409 + the failing items.

### 20.11 Read-only Supabase snapshot (2026-11-21)

Every number below is a `SELECT count(*)`-style aggregate from **Supabase**
(`current_database() = postgres`, `current_schema() = public`, the remote host
from `.env`). No personal data and no credential values were read; no writes.

| Table | Scope | Rows |
|---|---|---|
| `orders` | total / not cancelled / created in last 30 days | 139 / 125 / 0 |
| `courier_orders` | total | 48 |
| `courier_orders` | by status | DELIVERED 32, RETURNED 9, FAILED_DELIVERY 7 |
| `courier_serviceable_areas` | Pathao PRODUCTION | 1 |
| | RedX PRODUCTION | 1 |
| | RedX SANDBOX | 1 |
| | Pathao SANDBOX | 0 |
| `warehouse_courier_pickups` | all | **0** |
| `courier_connection_checks` | Pathao PRODUCTION | 2 (newest 2026-11-21 06:54Z: one ok, one failed) |
| | Pathao SANDBOX | 8 (newest 2026-11-21 09:09Z, ok) |
| | RedX SANDBOX | 3 (newest 2026-11-21 07:13Z, ok) |
| | RedX PRODUCTION / Steadfast (either env) | 0 / 0 — never tested |
| `courier_provider_locations` | Pathao SANDBOX / Pathao PRODUCTION | 82 / 0 |
| | RedX SANDBOX / RedX PRODUCTION | 1 / 0 |
| | Steadfast (either env) | 0 (Steadfast has no catalogue API) |
| `courier_sync_runs` | Pathao SANDBOX | COMPLETED 1, FAILED 3 (latest 2026-11-21 08:50Z; latest FAILED 06:45Z) |
| | RedX SANDBOX | COMPLETED 2 (latest 2026-11-21 07:13Z) |
| | any PRODUCTION run | 0 |
| `courier_pricing_rules` | Pathao, active | 2 rules, both destination-specific, base price 120 |
| | RedX / Steadfast | 0 / 0 |
| `platform_settings` `courier.active_environment` | row | absent |
| `information_schema.columns` | `orders.environment`, `courier_orders.environment` | absent |

Note: the earlier local-database snapshot (2 serviceable areas, 0 pickups,
"0 PRODUCTION mappings") mixed local and remote data. Supabase actually holds
2 PRODUCTION serviceable mappings and no pickup mapping at all. The local
Postgres (`127.0.0.1:55433`) is not involved in any number in this section.

### 20.12 Hardening — no helper can default to PRODUCTION

All **25** transport/private helpers on `CourierService` that carried
`environment: Environment = 'PRODUCTION'` now take `environment` as a
**required** parameter (24 typed `Environment`, 1 `syncServiceableAreas` with the
literal union `'SANDBOX' | 'PRODUCTION'`; the parameter was already last in every
signature, so no call order changed). Call sites fixed:

- `createCourierOrderForVendor` → `steadfastCreateOrder` now receives
  `bookingEnvironment` (this call previously relied on the PRODUCTION default).
- `redxGetAreas` — `filters` is now declared `| undefined` (still required) so the
  required `environment` can follow it; both callers already pass `undefined`.
- `POST /api/courier/admin/serviceable-areas/sync` — the controller now requires
  `environment` in the body (`requireEnvironment`), returns
  `400 ENVIRONMENT_REQUIRED` when it is missing, and routes that error through
  the shared handler. No HTTP surface silently defaults to PRODUCTION any more
  for this writer.

Verification: backend `tsc --noEmit` = **597**, the same pre-hardening count
(two "expected an argument" errors appeared during the change and were fixed;
one parameter-order error `TS1016` appeared and was fixed). All **353** courier
tests still pass. The backend was **not** restarted for this change.

Residual PRODUCTION defaults, deliberately out of this change's scope: the
legacy `/api/courier/...` handlers in `src/controllers/courier.controller.ts`
(~14 `environment = 'PRODUCTION'` query/body destructures) and
`src/middlewares/courier.middleware.ts:354`. They feed these helpers explicitly,
so the helpers can no longer default, but an HTTP caller that omits
`environment` still gets PRODUCTION from the handler itself. Hardening those is
a separate, interface-breaking change and is not applied.




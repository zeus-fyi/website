# Dockingbird customer accounts and licensing

Customers sign in at `/account/` to claim an assigned license, receive the new key by email, view their licenses and manage linked computers. The Worker calls the private license authority at `https://license.zeus.fyi/_portal`. A license's status, term and active computers come from that service.

## Deployment

From `dockingbird/`, apply all versioned D1 migrations to the database bound as `WAITLIST_DB`. **D1 migrations MUST be applied before running `wrangler deploy`**, because Worker queries depend on columns introduced by `0006_portal_budget_and_cache.sql`. Use a separate Worker, database, authority credentials and mail configuration for each test environment.

```sh
npx wrangler d1 migrations apply dockingbird-waitlist --local
npx wrangler d1 migrations apply dockingbird-waitlist --remote
```

Use `wrangler d1 migrations apply` for both local and production databases. Wrangler tracks which migrations have run. `schema.sql` is the reference snapshot used by tests. `0001_portal.sql` handles an empty database, a waitlist-only database, and an unversioned portal database, including one initialized from the snapshot. `0002_portal_client_budget.sql` adds the indexed client budget and restores any portal indexes that an earlier snapshot upgrade omitted. `0003_portal_login_nonce.sql` adds browser-bound challenges and a verification failure history. It carries forward the previous day's failures and lets outstanding pre-nonce codes finish their original 15-minute lifetime. `0004_portal_entitlement_bounds.sql` enforces the authority's portal seat, computer-per-seat, term, and trial bounds on `entitlements`, rolling back if an existing out-of-bounds row requires operator review first. `0005_portal_ongoing_plans.sql` restricts active open-ended (`term_days = null`) entitlements to `pro` and `team` while exempting already-revoked legacy rows. `0006_portal_budget_and_cache.sql` adds atomic per-user cooldown columns (`users.last_provider_lookup_at`, `last_claim_at`, `last_rekey_at`, `release_window_started_at`, `release_window_count`), D1 positive license snapshot caching (`user_licenses.cached_license_json`, `cached_at`), and `login_codes.is_known_account` (backfilling `is_known_account = 1` for existing `login_codes` rows matching a row in `users` or an active `revoked_at IS NULL` row in `entitlements`) plus `idx_login_codes_known_expires` to isolate known-account and unknown-mailbox 24-hour code budgets. [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/).

Before applying `0005_portal_ongoing_plans.sql` to an existing database, run this pre-flight check to confirm no active open-ended entitlements use a plan other than `pro` or `team` (any matching row will roll back `0005` cleanly for operator review):

```sql
SELECT canonical_email, plan, seats, computers_per_seat, term_days, granted_at
FROM entitlements
WHERE revoked_at IS NULL AND term_days IS NULL AND plan NOT IN ('pro', 'team');
```

If any rows are returned, remediate each reviewed row before re-running `wrangler d1 migrations apply` (either assign an explicit bounded `term_days` in `1..400`, update `plan` to `'pro'`/`'team'`, or revoke obsolete grants — `0005` preserves already-revoked legacy rows):

```sql
-- Option A: convert an active open-ended grant to an explicit bounded term (1-400 days)
UPDATE entitlements SET term_days = 365
WHERE canonical_email = ?1 AND revoked_at IS NULL AND term_days IS NULL AND plan NOT IN ('pro', 'team');

-- Option B: revoke an obsolete open-ended grant before applying 0005
UPDATE entitlements SET revoked_at = ?2
WHERE canonical_email = ?1 AND revoked_at IS NULL AND term_days IS NULL AND plan NOT IN ('pro', 'team');
```

The initial unversioned-to-0001 upgrade preserves account IDs, license references, request keys, revocations and waitlist signups. It retires pre-pepper sign-in codes. Sessions established under a legacy alias must sign in again at the canonical mailbox.

Two conditions roll back the migration for ownership review. One is a pair of existing accounts with the same canonical address. The other is an existing account with a tagged address outside Gmail, where the tagged and untagged addresses could be independent mailboxes. Verify both addresses privately, reconcile the account and its licenses with the authority, expire affected legacy sessions, and update the old account to its verified canonical address before reapplying. Keep the original user ID when it is an authority provider reference. An unverified code request alone does not trigger ownership review.

Configure the Worker secrets through Wrangler:

```sh
npx wrangler secret put LICENSE_PORTAL_TOKEN
npx wrangler secret put LOGIN_CODE_PEPPER
npx wrangler secret put TURNSTILE_SECRET_KEY
npx wrangler secret put MAIL_FROM
```

Generate the login-code pepper from at least 32 random bytes, for example with `openssl rand -base64 32`. The Worker requires a UTF-8 secret of at least 32 bytes. Changing it invalidates outstanding codes. Set the public `TURNSTILE_SITE_KEY` for the portal hostname. Use a license authority credential scoped to the customer operations. The public Worker exposes no operator management endpoints.

The Worker serves the existing custom domain with `workers_dev` and `preview_urls` disabled. Confirm that the production custom domain or zone route points to the Worker when deploying. A half-hourly Cron Trigger prunes D1. The marketing pages keep their existing analytics configuration. Account pages and portal APIs use a dedicated CSP allowing the site and Cloudflare Turnstile, and the Worker sends HSTS.

### Email delivery

`wrangler.json` binds Cloudflare Email Service as `EMAIL` (`"send_email": [{ "name": "EMAIL" }]`). With the sender domain onboarded in Cloudflare Email Sending, set `MAIL_FROM` to a verified address or named sender such as `Dockingbird <no-reply@zeus.fyi>`. Sending to arbitrary customer addresses requires Workers Paid, starting at $5 per month with 3,000 outbound emails included per month. Workers Free supports verified destination addresses only. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [Email Service pricing](https://developers.cloudflare.com/email-service/platform/pricing/).

An injected `deps.sendMail` takes priority. Otherwise the Worker uses `EMAIL.send()` when bound. For Resend instead, omit the `send_email` binding, verify the sender with Resend, and set `MAIL_API_KEY` with `npx wrangler secret put MAIL_API_KEY`. A delivery failure consumes the pending code. Credentialed requests to Resend and the license authority reject redirects. [Email Sending Workers API](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/).

The account UI sends `emailKey: true` on claim and confirmed rotation. When the authority returns a fresh key, the portal emails it to the account’s verified canonical mailbox. The response includes `keyEmailSent` and the one-time key so the customer can copy it even if email fails. Existing claims and retries return no key and send no email. API callers can omit `emailKey` for a browser-only reveal.

### Rate limits

Both `PORTAL_LIMITER` (`namespace_id: "1001"`, `limit: 10`, `period: 60`) and `PORTAL_AUTHORITY_LIMITER` (`namespace_id: "1002"`, `limit: 1500`, `period: 60`) Workers Rate Limiting bindings are **required** and configured in `wrangler.json`. If either binding is absent or throws, affected portal auth and license routes fail closed with HTTP 503 and `GET /api/portal/config` reports `ready: false` (for 60 seconds after a runtime limiter failure, or until the next successful call to that binding). Use an account-unique integer `namespace_id` per Worker environment.

```json
{
  "ratelimits": [
    {
      "name": "PORTAL_LIMITER",
      "namespace_id": "1001",
      "simple": { "limit": 10, "period": 60 }
    },
    {
      "name": "PORTAL_AUTHORITY_LIMITER",
      "namespace_id": "1002",
      "simple": { "limit": 1500, "period": 60 }
    }
  ]
}
```

`PORTAL_LIMITER` checks IP (`ip:<clientKey>`) before Turnstile and verification, canonical mailbox (`mbox:<canonicalEmail>`) only after Turnstile passes on code requests (so unauthenticated or failed-Turnstile traffic cannot lock out a mailbox), and the authenticated account ID (`user:<id>`) across all sessions for customer license routes (`GET /api/portal/license`, `claim`, `rekey`, and `activations/release`).

Upstream license-authority traffic is protected by three layers:

1. **Authority Durable Object (global ceiling):** enforces global split ceilings of `1500/min` for reads (`license-get`) and `1500/min` for mutations (`issue`, `rekey`, `activation-release`).
2. **Website D1 (global per-user atomic cooldowns and snapshot cache):** enforces atomic compare-and-swap (CAS) slots globally across all Cloudflare locations — `60s` positive snapshot TTL (`user_licenses.cached_license_json` / `cached_at`), `60s` `?refresh=1` floor (`users.last_provider_lookup_at`), `5m` negative lookup cache (`users.last_provider_lookup_at`), `60s` uncached claim slot (`users.last_claim_at`), `5m` rekey cooldown (`users.last_rekey_at`), and `3` activation releases per `5m` window (`users.release_window_started_at`, `users.release_window_count`). When read rate limits return HTTP 429, `GET /api/portal/license` gracefully degrades to HTTP 200 with cached D1 snapshots (`refreshed: false, stale: true`) whenever cached state exists.
3. **`PORTAL_AUTHORITY_LIMITER` (per-location fail-closed backstop):** covers all four authority-backed routes (`GET /api/portal/license`, `claim`, `rekey`, and `activations/release`), gating `license-get` under `authority:read` (`1500/min`) and `issue`, `rekey`, and `activation-release` under `authority:write` (`1500/min`). Cloudflare Workers Rate Limiting applies independently at each Cloudflare location rather than globally; if the binding is missing or throws, all four routes fail closed with HTTP 503 (never hiding a broken binding behind cached data) and `GET /api/portal/config` reports `ready: false`. Cached reads and D1-rejected requests that make zero authority calls consume zero `PORTAL_AUTHORITY_LIMITER` budget, while D1 enforces the mailbox, client, global sign-in send, and per-user licensing cooldown budgets atomically across all locations. [Workers Rate Limiting API](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).

## Passwordless authentication

All browser POSTs require the same origin. Send JSON with `credentials: 'same-origin'`. Portal API responses use `Cache-Control: no-store`. The session cookie `__Host-db_session` and the 15-minute login challenge cookie `__Host-dockingbird_login` both use `Secure; HttpOnly; SameSite=Lax; Path=/`.

| Route | Input and result |
| --- | --- |
| `GET /api/portal/config` | Returns readiness, `auth.emailCode`, the public `turnstileSiteKey` when email sign-in is configured, licensing settings and `claimMode`. Explicit trial mode also includes `trialDays`. |
| `POST /api/portal/auth/request-code` | Send `{ "email": "...", "token": "..." }`. Render a fresh Turnstile token with action `portal-login` for each send or resend. The Worker checks success, hostname and action. On successful delivery, sets a fresh login cookie and returns `ok`, `expiresAt` and the actual `destination`. |
| `POST /api/portal/auth/verify` | Send `email` and the eight-digit `code` in the browser that requested it. The Worker requires its matching login cookie. Optional `displayName` excludes control and Unicode format characters. Success clears the challenge cookie, creates a 30-day cookie session, and returns `user` and `session`. The existing `/auth/verify-code` alias also works. |
| `GET /api/portal/session` | Returns the signed-in account and session or HTTP 401. The existing `/me` alias also works. |
| `POST /api/portal/auth/logout` | Revokes and expires the session, and clears both cookies. |

The Worker normalizes the address, strips the local part's `+` suffix, and folds Gmail dots and the `googlemail.com` domain. It sends the code to the resulting canonical mailbox. Sign-in codes use HMAC-SHA-256 keyed by `LOGIN_CODE_PEPPER`, bound to that mailbox. D1 stores the code digest, the attempt counter, and a domain-separated HMAC of a random 128-bit login nonce. Session tokens are randomly generated and stored as SHA-256 hashes.

A code expires after 15 minutes. A resend replaces the previous code for the same client and canonical mailbox. Other clients can still verify their own codes. In a rolling 15-minute window, one client can request up to five codes for a mailbox, and the mailbox can receive up to ten across all clients.

`PORTAL_CLIENT_DAILY_CODE_CAP` defaults to 20 per client per rolling 24 hours. The edge limiter and D1 use the same client identity from `CF-Connecting-IP`. An IPv4 address and its IPv4-mapped IPv6 form share one budget. All native IPv6 addresses in a /64 share one budget, including devices that rotate their interface addresses. Missing or invalid addresses share the `unknown` budget.

D1 stores an HMAC-SHA-256 of the normalized client key using a separate domain prefix and the login-code pepper, or the literal `unknown`. On upgrade, earlier hashes of individual IPv6 addresses still count toward the mailbox and global limits until they age out of the rolling window. Either 15-minute send limit returns `Retry-After: 900` while the daily budgets have capacity. Reaching either daily send cap returns HTTP 429 without a fixed retry interval.

Two strictly separate rolling 24-hour site budgets isolate unknown mailboxes from existing or entitled accounts using `login_codes.is_known_account` (indexed by `idx_login_codes_known_expires`). `PORTAL_DAILY_CODE_CAP` defaults to 500 per rolling 24 hours (capped at 2,500) and counts only new/unknown mailboxes (`is_known_account = 0`, addresses without an existing account in `users` or an active unrevoked row in `entitlements`). `PORTAL_KNOWN_DAILY_CODE_CAP` defaults to 5,000 per rolling 24 hours (capped at 10,000) and counts only existing accounts and currently entitled mailboxes (`is_known_account = 1`), while remaining subject to per-mailbox and per-client limits. Neither class can starve the other: 500 existing-customer sign-ins leave the unknown-mailbox budget untouched for brand-new Stripe buyers, and 500 unknown-mailbox requests leave the known-account budget untouched for existing customers. When accepted requests in either class reach 80% of that class's cap, the Worker logs a warning with the aggregate class count and configured cap. A reserved send counts even if mail delivery fails. Verification reserves an attempt before comparison and permits at most five attempts per eight-digit code. A missing or mismatched login cookie cannot spend an attempt on a nonce-bound code. Within a mailbox, ten failures in an hour or twenty in a day block the submitting client or the challenge nonce. A different client with a fresh challenge retains its own budget. A separate 100-failure backstop per mailbox per rolling 24 hours bounds distributed guessing while exempting any fresh nonce that has zero recorded failures, so distributed wrong guesses cannot lock out a customer verifying their own fresh code. When a live code has exhausted its five attempts or its challenge nonce is locked out by the nonce cap or mailbox backstop while the client still has budget, verification returns HTTP 429 `CODE_LOCKED` instructing the user to request a new code immediately. A successful comparison must also win atomic consumption before the Worker creates a session.

Every 30 minutes the Worker removes expired sessions, failure events older than 24 hours, and sign-in code rows whose expiry is more than 24 hours in the past. This preserves the failure history used by the rolling lockout. Account, entitlement and license-reference records persist separately.

## Granting and revoking licenses

The default `PORTAL_CLAIM_MODE` is `entitlement`. A private operator or billing process assigns an entitlement to the **canonical** mailbox in D1. For example, the following parameterized statement assigns a 30-day Pro license for three computers:

```sql
INSERT INTO entitlements(canonical_email, plan, seats, computers_per_seat, term_days, granted_at)
VALUES (?1, 'pro', 1, 3, 30, ?2);
```

Bind the canonical address and UTC grant timestamp. Entitlements must stay within the authority's portal bounds (`seats` 1–10, `computers_per_seat` 1–5, `term_days` null or 1–400, open-ended `term_days = null` grants restricted to `pro` and `team`, and `plan = 'trial'` requires `term_days` 1–90). An out-of-bounds grant fails with `422 ENTITLEMENT_INVALID` rather than retrying against the authority. A null `term_days` explicitly grants an open-ended entitlement on `pro` or `team`. An absent or revoked grant yields `403 NO_ENTITLEMENT` when a customer attempts a new claim. Setting `revoked_at` on the entitlement stops future claims. Revoke an already issued license at the authority as well.

For a bounded public trial, explicitly set `PORTAL_CLAIM_MODE=trial`. `PORTAL_TRIAL_DAYS` defaults to 14 and accepts whole days clamped to 1–90. A trial always has one seat, three computers, an end date and `on_expiry=refuse_starts`. Trials and term-limited entitlements cover the rest of the claim day plus the assigned number of full UTC days. A one-day trial claimed on December 1 at 23:50 UTC ends on December 3 at 00:00 UTC. Tabs claiming on the same UTC date submit identical terms. Revoked and orphaned license records block new issuance in either mode.

Operators manage custom terms, updates and revocations **out of band** with the license server's `cloudflare/scripts/admin.py`, or through a separate private Worker protected by Cloudflare Access. For an operator or Stripe grant, use `--provider website --provider-ref <canonical_email>`. Website claims use the persisted account ID. The portal looks up both references and backfills all discovered licenses in D1: `license-get` by `(provider, provider_ref)` paginates via `offset`/`limit` (returning `licenses`, `total_count`, and `next_offset` alongside the backward-compatible primary `license`), and the Worker follows up to 5 pages (100 licenses) so customers who purchase multiple Stripe or operator grants under the same canonical email discover and manage all of them automatically or by clicking **Refresh licenses**.

The authority's current provider and provider reference determine which account can see or manage a license. After an operator transfers a license, the next lookup detaches the former owner's stale reference and the new owner's lookup records the transfer. A license that disappears from the authority becomes an orphan. Investigate the recorded ID and owner before resolving it privately. Reinstating a revoked license at the authority clears its local revocation marker on the next successful read. Removing a row to start a second trial would discard the account's issuance history.

The authority handles the ownership check and the mutation in separate requests. If a transfer overlaps an unlink or rotation already in flight, the mutation can still take effect. The Worker checks ownership again before returning a rotated key.

### Support and incident recovery

Wrangler 4's `wrangler d1 execute` accepts SQL through `--command` or `--file` and has no positional parameter binding option. For the parameterized statements below, send a JSON body to `POST https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{database_id}/query` with a D1 Write bearer token and `Content-Type: application/json`. Put the SQL in `sql` and its bound values in the ordered `params` array. [Wrangler D1 commands](https://developers.cloudflare.com/d1/wrangler-commands/#execute) and [D1 query API](https://developers.cloudflare.com/api/resources/d1/subresources/database/methods/query/).

**Unlock a verified customer.** For a client or challenge lockout, the customer can request a fresh code from another client. Fresh zero-failure challenges are exempt from the 100-failure mailbox backstop, while subsequent retries after a wrong guess on that challenge remain subject to it. If support needs to reset the mailbox's failure history, verify ownership independently, bind the canonical mailbox to `?1` and the UTC ISO timestamp from 24 hours ago to `?2`, then have the customer request a fresh code.

```json
{
  "sql": "DELETE FROM login_failures WHERE canonical_email = ?1 AND created_at >= ?2;",
  "params": ["customer@example.com", "2026-12-01T09:00:00.000Z"]
}
```

**Recover accidental orphan markers.** If an incorrect `LICENSE_AUTHORITY_URL` caused valid licenses to return `KEY_UNKNOWN`, first restore the correct authority. Bind the incident start time (UTC ISO) to `?1` and inspect the affected records.

```sql
SELECT license_id, user_id, orphaned_at FROM user_licenses WHERE orphaned_at >= ?1;
```

Confirm each license ID and owner at the restored authority. Run the bulk update with the same timestamp only when every selected marker came from the incident. For a mixed set, restrict the update to the individually confirmed license IDs.

```sql
UPDATE user_licenses SET orphaned_at = NULL WHERE orphaned_at >= ?1;
```

## Customer license API

| Route | Behavior |
| --- | --- |
| `GET /api/portal/license` | Returns `licenses` containing all discovered, non-orphaned licenses, each with `entitlement` and `activations`, plus `refreshed` (`true` when live authority reads ran, `false` when served from D1 cache or suppressed by cooldown). Active paid licenses come first, then active trials, most recent first. Positive license snapshots are cached in D1 (`user_licenses.cached_license_json`, `cached_at`) for 60 seconds so routine reloads within 60 seconds make zero authority calls; stale local rows refresh via atomic per-license CAS. When an account has no active paid license, `provider_ref` discovery uses an atomic 5-minute CAS slot on `users.last_provider_lookup_at` (skipped when a recent check is still within TTL unless a live local row became orphaned during the request, an unrecorded claim cleared the marker, or `?refresh=1` is passed). `?refresh=1` claims an atomic 60-second CAS slot on `users.last_provider_lookup_at`; repeat calls within 60 seconds return HTTP 200 with cached D1 state, `refreshed: false`, `retryAfterSeconds`, and zero authority calls. When read rate limits return HTTP 429 (from `PORTAL_AUTHORITY_LIMITER` or the authority) and cached D1 snapshots exist, `GET` degrades gracefully to HTTP 200 with cached state (`refreshed: false, stale: true`); a missing or throwing `PORTAL_AUTHORITY_LIMITER` binding always fails closed with HTTP 503. The primary `license`, `entitlement`, `activations` and `install` fields remain available. For accounts without a license, use `canClaim` and `claimBlockCode` to render the next action. |
| `POST /api/portal/license/claim` | Validates terminal claim blocks and entitlement terms (or explicit trial mode) before making any authority call, returning `403 NO_ENTITLEMENT` or `422 ENTITLEMENT_INVALID` with zero upstream calls when unentitled or invalid. When D1 already holds a fresh non-revoked local license snapshot, returns `alreadyIssued: true` and `key: null` with zero authority calls. Otherwise claims an atomic 60-second per-user CAS slot (`users.last_claim_at`, returning `429 RATE_LIMITED` with `Retry-After` on contention) and runs an **uncached** live authority lookup across `[user.id, user.canonical_email]` (never suppressed by negative cache) so out-of-band Stripe/operator grants never result in duplicate issuance. Only if no owned license exists at the authority does it call `issue`, guarded by `PORTAL_AUTHORITY_LIMITER` (`authority:write`). A new key is returned once. If D1 recording fails after issuance, the response includes the key and `recorded: false` and clears `users.last_provider_lookup_at` best-effort so the next read backfills the reference immediately. Save the key before refreshing. |
| `POST /api/portal/license/rekey` | Send the selected `licenseId`, a `requestId` (8–64 letters, numbers, underscores or hyphens) and optional `release_activations`. Validates inputs, 15-minute fresh-login requirement (`403 REAUTH_REQUIRED`), and local D1 ownership first (zero authority calls on invalid/unowned requests), then enforces an atomic 5-minute per-user cooldown (`users.last_rekey_at`, returning `429 RATE_LIMITED` with `Retry-After`) and `PORTAL_AUTHORITY_LIMITER` (`authority:read` for ownership checks, `authority:write` for `rekey`). Each confirmed call rotates immediately and invalidates the previous key. The Worker forwards a 54-character request key, but the authority currently issues a fresh key on every rotation. If a response is lost, confirm another rotation to obtain a new key. Earlier plaintext cannot be recovered by retrying. |
| `POST /api/portal/license/activations/release` | Send `licenseId` and `activation_id`. Validates inputs and local D1 ownership first, then enforces an atomic per-user window of 3 releases per 5 minutes (`users.release_window_started_at`, `users.release_window_count`, returning `429 RATE_LIMITED` with `Retry-After`) and `PORTAL_AUTHORITY_LIMITER` (`authority:write`, plus `authority:read` when syncing stale/uncached/revoked rows). Passes `expected_provider_refs` (`[user.id, user.canonical_email]`) so the authority atomically verifies ownership and active status inside the same Durable Object transaction (preventing stale-transfer or revoked mutations even within the 60s snapshot cache window and isolating releases from read floods), then updates the cached snapshot best-effort. |

Both mutations require an active, unexpired license. Multiple eligible local licenses require an explicit ID. Unknown or unowned IDs return 404. Only fixed, allowlisted authority errors reach the browser. An unexpected upstream response or D1 outage yields a generic JSON 503. The customer sees the activation ID, label, linked date (`activated_at`, with `created_at` as a fallback for older records), and last-seen date.

## External authentication

An integration may supply a trusted `deps.resolveSession` when calling `handleRequest`. Verify the provider signature, issuer, audience and expiration, then require a verified email. An external proof for a tagged address on a non-Gmail domain does not establish ownership of the stripped mailbox. Use the provider's signed authentication time for rekey freshness. Token issuance or refresh time alone is insufficient.

```js
import { canonicalizeEmail, ensureUserByEmail, normalizeEmail } from './portal.mjs';

// verifyProviderCredential is the integration's provider-specific verifier.
// Return null for a missing/invalid credential. Propagate service outages.
async function resolveSession(request, env, db) {
  const claims = await verifyProviderCredential(request, env);
  if (claims?.email_verified !== true) return null;
  const email = normalizeEmail(claims.email);
  const canonical = canonicalizeEmail(email);
  if (!canonical) return null;
  if (email !== canonical && !/@(?:gmail|googlemail)\.com$/.test(email)) return null;

  const existing = await db.prepare('SELECT * FROM users WHERE canonical_email = ?')
    .bind(canonical).first();
  const user = existing ?? await ensureUserByEmail(db, canonical, { markLogin: true });
  const authTime = Number.isSafeInteger(claims.auth_time) ? new Date(claims.auth_time * 1000) : null;
  return {
    user,
    session: {
      authMethod: 'oidc',
      verifiedEmail: email,
      verifiedAt: authTime && Number.isFinite(authTime.getTime()) ? authTime.toISOString() : null,
    },
  };
}
```

Provisioning may also take place in the provider's verified login callback. Subsequent portal reads can reuse the existing local user without a D1 write. External sign-out and reauthentication must also end or renew the provider's own session.

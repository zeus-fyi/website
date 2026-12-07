import {
  DEFAULT_AUTHORITY_URL,
  PortalAuthorityError,
  createLicensePortalClient,
  normalizeAuthorityUrl,
} from './license_portal.mjs';

const PRODUCT_NAME = 'dockingbird';
const PROVIDER_NAME = 'website';
const FRESH_LOGIN_MS = 15 * 60 * 1000;
const LICENSE_SNAPSHOT_TTL_MS = 60 * 1000;
const PROVIDER_REFRESH_FLOOR_MS = 60 * 1000;
const PROVIDER_NEGATIVE_CACHE_MS = 5 * 60 * 1000;
const CLAIM_COOLDOWN_MS = 60 * 1000;
const REKEY_COOLDOWN_MS = 5 * 60 * 1000;
const RELEASE_WINDOW_MS = 5 * 60 * 1000;
const RELEASE_MAX_PER_WINDOW = 3;
const MAX_PROVIDER_REF_PAGES = 5;
const PROVIDER_REF_PAGE_LIMIT = 20;
const MAX_ENTITLEMENT_SEATS = 10;
const MAX_ENTITLEMENT_COMPUTERS_PER_SEAT = 5;
const MAX_ENTITLEMENT_TERM_DAYS = 400;
const MAX_TRIAL_TERM_DAYS = 90;
const PORTAL_ONGOING_PLANS = new Set(['pro', 'team']);
const MAX_RETRY_AFTER_SECONDS = 86_400;

class AuthorityLimitError extends Error {
  constructor(status, response) {
    super(status === 503 ? 'Authority limiter unavailable.' : 'Authority rate limit reached.');
    this.status = status;
    this.response = response;
  }
}

function isRateLimitError(error) {
  return (error instanceof AuthorityLimitError && error.status === 429)
    || (error instanceof PortalAuthorityError && error.status === 429);
}

function extractRetryAfterHeaders(error) {
  if (error instanceof PortalAuthorityError) {
    return safeRetryAfterHeader(error.retryAfter);
  }
  if (error instanceof AuthorityLimitError) {
    return safeRetryAfterHeader(error.response?.headers?.get?.('retry-after'));
  }
  return {};
}

export function json(body, status = 200, extraHeaders = {}) {
  return Response.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', ...extraHeaders },
  });
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeLicense(license) {
  if (!isPlainObject(license)) return null;
  const safe = {};
  const allowedFields = [
    'license_id',
    'product',
    'customer',
    'plan',
    'seat_unit',
    'seats',
    'computers_per_seat',
    'features',
    'limits',
    'status',
    'term_end',
    'grace_s',
    'lease_s',
    'terms',
    'on_expiry',
    'provider',
    'provider_ref',
    'created_at',
    'updated_at',
  ];
  for (const field of allowedFields) {
    if (license[field] !== undefined) {
      safe[field] = license[field];
    }
  }
  return safe;
}

export function buildInstallInstructions(authorityUrl = DEFAULT_AUTHORITY_URL) {
  let cleanBase;
  try {
    cleanBase = normalizeAuthorityUrl(authorityUrl);
  } catch {
    cleanBase = DEFAULT_AUTHORITY_URL;
  }
  const indexUrl = `${cleanBase}/simple/`;
  const uvInstallMacos = `UV_INDEX_ZEUSFYI_USERNAME=license UV_INDEX_ZEUSFYI_PASSWORD="$(pbpaste)" uv tool install dockingbird --index zeusfyi=${indexUrl}`;
  const uvInstallLinux = `read -rs UV_INDEX_ZEUSFYI_PASSWORD && UV_INDEX_ZEUSFYI_USERNAME=license UV_INDEX_ZEUSFYI_PASSWORD="$UV_INDEX_ZEUSFYI_PASSWORD" uv tool install dockingbird --index zeusfyi=${indexUrl}; unset UV_INDEX_ZEUSFYI_PASSWORD`;

  return {
    indexUrl,
    prerequisites: [
      'Apple silicon Mac or arm64 Linux',
      'Docker Desktop (or Docker Engine with docker-buildx-plugin on Linux)',
      'uv (macOS: brew install uv)',
    ],
    steps: [
      {
        id: 'install-cli',
        title: 'Install Dockingbird CLI with uv',
        description: 'Copy your license key to your clipboard, then install from the Zeusfyi private index without writing the key to shell history.',
        macos: uvInstallMacos,
        linux: uvInstallLinux,
      },
      {
        id: 'activate-license',
        title: 'Activate this computer',
        description: 'Paste your license key when prompted to claim one of your computer slots.',
        command: 'dockingbird license activate',
      },
      {
        id: 'install-ui',
        title: 'Install the Dockingbird desktop UI',
        description: 'Install the desktop interface for monitoring and controlling your agents.',
        command: 'dockingbird ui --install',
      },
      {
        id: 'start-agent',
        title: 'Start an agent session',
        description: 'Launch Dockingbird with Antigravity (or Claude Code / Codex) from your repository directory.',
        command: 'dockingbird agy',
        alternatives: ['dockingbird claude', 'dockingbird codex', 'dockingbird license status'],
      },
    ],
    commands: {
      uvInstallMacos,
      uvInstallLinux,
      activate: 'dockingbird license activate',
      installUi: 'dockingbird ui --install',
      startAgy: 'dockingbird agy',
      status: 'dockingbird license status',
    },
  };
}

export async function sha256Hex(value) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

const SAFE_AUTHORITY_ERRORS = new Map([
  ['KEY_UNKNOWN', [[404], 'License not found.']],
  ['ACTIVATION_UNKNOWN', [[404], 'Computer activation not found.']],
  ['SEATS_FULL', [[409], 'All computer slots for this license are in use. Unlink a computer first.']],
  ['RATE_LIMITED', [[429], 'Too many licensing requests. Please try again later.']],
  ['LICENSE_ENDED', [[409, 410], 'This license has ended and cannot be changed.']],
]);
const UNAVAILABLE = 'Licensing service is temporarily unavailable. Please try again.';
const CLAIM_FAILURES = {
  LICENSE_REVOKED: 'Your license has been revoked. Please contact support.',
  LICENSE_ORPHANED: 'Your license record needs review. Please contact support.',
  NO_ENTITLEMENT: 'Your account does not have a Dockingbird license assigned yet.',
};

function safeRetryAfterHeader(value) {
  if (typeof value !== 'string') return {};
  const trimmed = value.trim();
  if (!/^[1-9]\d{0,5}$/.test(trimmed)) return {};
  const seconds = Number(trimmed);
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= MAX_RETRY_AFTER_SECONDS
    ? { 'Retry-After': String(seconds) }
    : {};
}

function mapAuthorityError(error) {
  const allowed = SAFE_AUTHORITY_ERRORS.get(error.code);
  if (allowed && allowed[0].includes(error.status)) {
    const headers = error.status === 429 ? safeRetryAfterHeader(error.retryAfter) : {};
    return json({ code: error.code, error: allowed[1] }, error.status, headers);
  }
  console.error('License authority request failed', error.status, error.code);
  const headers = (error.status === 429 || error.status === 503) ? safeRetryAfterHeader(error.retryAfter) : {};
  return json({ code: 'AUTHORITY_UNAVAILABLE', error: UNAVAILABLE }, 503, headers);
}

export function claimPolicy(env) {
  if (env.PORTAL_CLAIM_MODE !== 'trial') return { claimMode: 'entitlement' };
  const rawDays = env.PORTAL_TRIAL_DAYS;
  const days = rawDays !== undefined && rawDays !== null && String(rawDays).trim() !== '' ? Number(rawDays) : NaN;
  return { claimMode: 'trial', trialDays: Number.isInteger(days) ? Math.max(1, Math.min(days, MAX_TRIAL_TERM_DAYS)) : 14 };
}

function termEnd(nowMs, days) {
  const today = new Date(nowMs);
  return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + days + 1)).toISOString();
}

function validEntitlementRow(grant) {
  if (typeof grant.plan !== 'string' || !/^[ -~]{1,64}$/.test(grant.plan)) return false;
  if (!Number.isSafeInteger(grant.seats) || grant.seats < 1 || grant.seats > MAX_ENTITLEMENT_SEATS) return false;
  if (
    !Number.isSafeInteger(grant.computers_per_seat)
    || grant.computers_per_seat < 1
    || grant.computers_per_seat > MAX_ENTITLEMENT_COMPUTERS_PER_SEAT
  ) {
    return false;
  }
  if (grant.term_days === null || grant.term_days === undefined) {
    return PORTAL_ONGOING_PLANS.has(grant.plan);
  }
  if (!Number.isSafeInteger(grant.term_days) || grant.term_days < 1 || grant.term_days > MAX_ENTITLEMENT_TERM_DAYS) {
    return false;
  }
  if (grant.plan === 'trial' && grant.term_days > MAX_TRIAL_TERM_DAYS) {
    return false;
  }
  return true;
}

function invalidEntitlement() {
  return json({
    code: 'ENTITLEMENT_INVALID',
    error: 'Your assigned license terms need review. Please contact support.',
  }, 422);
}

async function issueTerms(db, env, canonicalEmail, nowMs) {
  const policy = claimPolicy(env);
  if (policy.claimMode === 'trial') {
    return {
      status: 'ok',
      terms: { plan: 'trial', seats: 1, computers_per_seat: 3, term_end: termEnd(nowMs, policy.trialDays) },
    };
  }
  const grant = await db.prepare(
    'SELECT plan, seats, computers_per_seat, term_days FROM entitlements WHERE canonical_email = ?1 AND revoked_at IS NULL',
  ).bind(canonicalEmail).first();
  if (!grant) return { status: 'none' };
  if (!validEntitlementRow(grant)) return { status: 'invalid' };
  return {
    status: 'ok',
    terms: {
      plan: grant.plan,
      seats: grant.seats,
      computers_per_seat: grant.computers_per_seat,
      term_end: grant.term_days ? termEnd(nowMs, grant.term_days) : null,
    },
  };
}

function isUnknownLicense(error) {
  return error instanceof PortalAuthorityError && error.status === 404 && error.code === 'KEY_UNKNOWN';
}

async function readRows(statement) {
  const result = await statement.all();
  if (result.success !== true || !Array.isArray(result.results)) throw new Error('Could not read license references.');
  return result.results;
}

async function terminalClaimBlock(db, user) {
  const key = await claimRequestKey(user.id);
  const rows = await readRows(db.prepare(
    `SELECT revoked_at, orphaned_at, user_id FROM user_licenses
     WHERE (user_id IN (SELECT ?1 UNION ALL SELECT id FROM users WHERE canonical_email = ?2)
            AND (revoked_at IS NOT NULL OR orphaned_at IS NOT NULL))
        OR (request_key = ?3 AND user_id <> ?1)`,
  ).bind(user.id, user.canonical_email, key));
  if (rows.some(row => row.user_id === user.id && row.revoked_at !== null)) return 'LICENSE_REVOKED';
  return rows.length ? 'LICENSE_ORPHANED' : null;
}

function belongsToUser(license, user) {
  return license?.provider === PROVIDER_NAME
    && (license.provider_ref === user.id || license.provider_ref === user.canonical_email);
}

async function getOwnedLicense(client, user, query) {
  let live;
  try {
    live = await client.getLicense({ ...query, actor: `website:user:${user.id}` });
  } catch (error) {
    if (isUnknownLicense(error)) return null;
    throw error;
  }
  const license = live.license;
  if (!license.license_id || (query.license_id && license.license_id !== query.license_id)) {
    throw new PortalAuthorityError('AUTHORITY_RESPONSE_INVALID', 502, 'Unexpected license identifier.');
  }
  if (!belongsToUser(license, user) || (query.provider_ref && license.provider_ref !== query.provider_ref)) return null;
  return live;
}

async function getOwnedLicensesByRef(client, user, ref) {
  const owned = [];
  const seen = new Set();
  let offset = 0;
  for (let page = 0; page < MAX_PROVIDER_REF_PAGES; page += 1) {
    let res;
    try {
      const query = { provider: PROVIDER_NAME, provider_ref: ref, actor: `website:user:${user.id}` };
      if (offset > 0) {
        query.offset = offset;
        query.limit = PROVIDER_REF_PAGE_LIMIT;
      }
      res = await client.getLicense(query);
    } catch (error) {
      if (isUnknownLicense(error)) break;
      throw error;
    }
    const candidates = Array.isArray(res.licenses)
      ? res.licenses
      : (res.license ? [res] : []);
    if (candidates.length === 0) break;
    for (const entry of candidates) {
      const license = entry?.license;
      if (!license || typeof license.license_id !== 'string' || !license.license_id) {
        throw new PortalAuthorityError('AUTHORITY_RESPONSE_INVALID', 502, 'Unexpected license identifier.');
      }
      if (!belongsToUser(license, user) || license.provider_ref !== ref) continue;
      if (seen.has(license.license_id)) continue;
      seen.add(license.license_id);
      owned.push(entry);
    }
    const nextOffset = res.next_offset;
    if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset) break;
    offset = nextOffset;
  }
  return owned;
}

async function recordUserLicense(db, client, user, live, requestKey, nowIso) {
  const id = live.license.license_id;
  const local = await db.prepare('SELECT user_id, orphaned_at, revoked_at FROM user_licenses WHERE license_id = ?1').bind(id).first();
  if (local && (local.user_id !== user.id || local.orphaned_at !== null || local.revoked_at !== null)) {
    // A provider lookup may have raced a transfer. Read the assignment by id after observing the old binding.
    live = await getOwnedLicense(client, user, { license_id: id });
    if (!live) return null;
  }
  const { license } = live;
  const cachedJson = JSON.stringify(licenseDetails(live));
  const result = await db.prepare(
    `INSERT INTO user_licenses (license_id, user_id, product, plan, request_key, created_at, revoked_at, cached_license_json, cached_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?11, ?12)
     ON CONFLICT(license_id) DO UPDATE SET
       user_id = excluded.user_id, product = excluded.product, plan = excluded.plan, created_at = excluded.created_at,
       revoked_at = excluded.revoked_at, orphaned_at = NULL,
       cached_license_json = excluded.cached_license_json, cached_at = excluded.cached_at,
       request_key = CASE WHEN user_licenses.user_id = excluded.user_id AND user_licenses.request_key GLOB 'sync_*'
                          THEN excluded.request_key ELSE user_licenses.request_key END
     WHERE (user_licenses.user_id = ?8 AND user_licenses.orphaned_at IS ?9 AND user_licenses.revoked_at IS ?10)
        OR (user_licenses.user_id = excluded.user_id AND user_licenses.orphaned_at IS NULL AND user_licenses.revoked_at IS NULL)`,
  ).bind(id, user.id, license.product ?? PRODUCT_NAME, license.plan ?? 'standard', requestKey,
    license.created_at ?? nowIso, license.status === 'revoked' ? nowIso : null,
    local?.user_id ?? null, local?.orphaned_at ?? null, local?.revoked_at ?? null,
    cachedJson, nowIso).run();
  if (result.success === true && result.meta?.changes === 0) {
    const current = await db.prepare('SELECT license_id FROM user_licenses WHERE license_id = ?1').bind(id).first();
    if (current) return null; // A concurrent change displaced the ownership snapshot used by this write.
  }
  if (result.success !== true || result.meta?.changes !== 1) throw new Error('Failed to store license reference.');
  return live;
}

async function syncMarker(statement) {
  const result = await statement.run();
  if (result.success !== true || !Number.isInteger(result.meta?.changes)) throw new Error('Could not synchronize license status.');
}

async function persistLiveLocalRow(db, user, row, live, nowIso) {
  if (live.license.status === 'revoked' && row.revoked_at === null) {
    await syncMarker(db.prepare(
      'UPDATE user_licenses SET revoked_at = ?1 WHERE license_id = ?2 AND user_id = ?3 AND revoked_at IS NULL',
    ).bind(nowIso, row.license_id, user.id));
  } else if (live.license.status === 'active' && row.revoked_at !== null) {
    await syncMarker(db.prepare(
      'UPDATE user_licenses SET revoked_at = NULL WHERE license_id = ?1 AND user_id = ?2',
    ).bind(row.license_id, user.id));
  }
  // A different portal request may have rebound the local row while the authority read was in flight.
  const owned = await db.prepare(
    `SELECT license_id FROM user_licenses WHERE license_id = ?1 AND user_id = ?2 AND orphaned_at IS NULL
     AND (?3 <> 'active' OR revoked_at IS NULL)`,
  ).bind(row.license_id, user.id, live.license.status).first();
  if (!owned) return null;
  const cachedJson = JSON.stringify(licenseDetails(live));
  try {
    await db.prepare(
      `UPDATE user_licenses SET cached_license_json = ?1, cached_at = ?2, plan = ?3
       WHERE license_id = ?4 AND user_id = ?5 AND orphaned_at IS NULL`,
    ).bind(cachedJson, nowIso, live.license.plan ?? 'standard', row.license_id, user.id).run();
  } catch (error) {
    console.error('Could not persist cached license snapshot.', error);
  }
  return live;
}

async function syncRecordedLicense(db, client, user, row, nowIso) {
  const live = await getOwnedLicense(client, user, { license_id: row.license_id });
  if (!live) {
    await syncMarker(db.prepare(
      `UPDATE user_licenses SET orphaned_at = ?1, cached_license_json = NULL, cached_at = NULL
       WHERE license_id = ?2 AND user_id = ?3 AND orphaned_at IS NULL`,
    ).bind(nowIso, row.license_id, user.id));
    return null;
  }
  return persistLiveLocalRow(db, user, row, live, nowIso);
}

function isActive(license, nowMs) {
  return license.status === 'active' && (license.term_end == null || Date.parse(license.term_end) > nowMs);
}

function isFreshTimestamp(stampIso, nowMs, windowMs) {
  if (typeof stampIso !== 'string' || !stampIso) return false;
  const stampMs = Date.parse(stampIso);
  return Number.isFinite(stampMs) && stampMs <= nowMs && (nowMs - stampMs) < windowMs;
}

function hasRecentProviderLookup(user, nowMs, windowMs) {
  return isFreshTimestamp(user?.last_provider_lookup_at, nowMs, windowMs);
}

function computeRetryAfterSeconds(stampIso, nowMs, windowMs) {
  const maxSeconds = Math.max(1, Math.ceil(windowMs / 1000));
  if (typeof stampIso !== 'string' || !stampIso) return maxSeconds;
  const stampMs = Date.parse(stampIso);
  if (!Number.isFinite(stampMs)) return maxSeconds;
  const remainingMs = (stampMs + windowMs) - nowMs;
  if (remainingMs <= 0) return 1;
  return Math.min(maxSeconds, Math.max(1, Math.ceil(remainingMs / 1000)));
}

async function setProviderLookupMarker(db, userId, value) {
  try {
    const result = await db.prepare(
      'UPDATE users SET last_provider_lookup_at = ?1 WHERE id = ?2',
    ).bind(value, userId).run();
    if (result.success !== true) {
      console.error('Could not update provider lookup marker.');
    }
  } catch (error) {
    console.error('Could not update provider lookup marker.', error);
  }
}

async function claimLookupSlot(db, userId, nowMs, windowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - windowMs).toISOString();
  try {
    const prev = await db.prepare(
      'SELECT last_provider_lookup_at FROM users WHERE id = ?1',
    ).bind(userId).first();
    const result = await db.prepare(
      `UPDATE users SET last_provider_lookup_at = ?1
       WHERE id = ?2 AND (last_provider_lookup_at IS NULL OR last_provider_lookup_at <= ?3)`,
    ).bind(nowIso, userId, cutoffIso).run();
    if (result.success !== true) {
      console.error('Could not claim provider lookup slot.');
      return { claimed: false, stamp: prev?.last_provider_lookup_at ?? null, error: true };
    }
    if (result.meta?.changes === 1) {
      return { claimed: true, nowIso, prevStamp: prev?.last_provider_lookup_at ?? null };
    }
    const current = await db.prepare(
      'SELECT last_provider_lookup_at FROM users WHERE id = ?1',
    ).bind(userId).first();
    return { claimed: false, stamp: current?.last_provider_lookup_at ?? prev?.last_provider_lookup_at ?? null };
  } catch (error) {
    console.error('Could not claim provider lookup slot.', error);
    return { claimed: false, stamp: null, error: true };
  }
}

async function revertLookupSlot(db, userId, expectedStamp, prevStamp) {
  try {
    await db.prepare(
      'UPDATE users SET last_provider_lookup_at = ?1 WHERE id = ?2 AND last_provider_lookup_at = ?3',
    ).bind(prevStamp ?? null, userId, expectedStamp).run();
  } catch (error) {
    console.error('Could not revert provider lookup slot.', error);
  }
}

async function claimLicenseSyncSlot(db, userId, licenseId, nowMs, windowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - windowMs).toISOString();
  const result = await db.prepare(
    `UPDATE user_licenses SET cached_at = ?1
     WHERE license_id = ?2 AND user_id = ?3 AND orphaned_at IS NULL
       AND (cached_at IS NULL OR cached_at <= ?4)`,
  ).bind(nowIso, licenseId, userId, cutoffIso).run();
  if (result.success !== true) throw new Error('Could not claim license sync slot.');
  return { claimed: result.meta?.changes === 1, nowIso };
}

async function revertLicenseSyncSlot(db, userId, licenseId, expectedStamp, prevStamp) {
  try {
    await db.prepare(
      `UPDATE user_licenses SET cached_at = ?1
       WHERE license_id = ?2 AND user_id = ?3 AND cached_at = ?4`,
    ).bind(prevStamp ?? null, licenseId, userId, expectedStamp).run();
  } catch (error) {
    console.error('Could not revert license sync slot.', error);
  }
}

async function claimClaimSlot(db, userId, nowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - CLAIM_COOLDOWN_MS).toISOString();
  const prev = await db.prepare('SELECT last_claim_at FROM users WHERE id = ?1').bind(userId).first();
  const result = await db.prepare(
    `UPDATE users SET last_claim_at = ?1
     WHERE id = ?2 AND (last_claim_at IS NULL OR last_claim_at <= ?3)`,
  ).bind(nowIso, userId, cutoffIso).run();
  if (result.success !== true) throw new Error('Could not claim license issue slot.');
  if (result.meta?.changes === 1) {
    return { allowed: true, nowIso, prevStamp: prev?.last_claim_at ?? null };
  }
  const current = await db.prepare('SELECT last_claim_at FROM users WHERE id = ?1').bind(userId).first();
  return {
    allowed: false,
    retryAfterSeconds: computeRetryAfterSeconds(current?.last_claim_at, nowMs, CLAIM_COOLDOWN_MS),
  };
}

async function revertClaimSlot(db, userId, expectedStamp, prevStamp) {
  try {
    await db.prepare(
      'UPDATE users SET last_claim_at = ?1 WHERE id = ?2 AND last_claim_at = ?3',
    ).bind(prevStamp ?? null, userId, expectedStamp).run();
  } catch (error) {
    console.error('Could not revert claim cooldown slot.', error);
  }
}

async function claimRekeySlot(db, userId, nowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - REKEY_COOLDOWN_MS).toISOString();
  const prev = await db.prepare('SELECT last_rekey_at FROM users WHERE id = ?1').bind(userId).first();
  const result = await db.prepare(
    `UPDATE users SET last_rekey_at = ?1
     WHERE id = ?2 AND (last_rekey_at IS NULL OR last_rekey_at <= ?3)`,
  ).bind(nowIso, userId, cutoffIso).run();
  if (result.success !== true) throw new Error('Could not claim license rotation slot.');
  if (result.meta?.changes === 1) {
    return { allowed: true, nowIso, prevStamp: prev?.last_rekey_at ?? null };
  }
  const current = await db.prepare('SELECT last_rekey_at FROM users WHERE id = ?1').bind(userId).first();
  return {
    allowed: false,
    retryAfterSeconds: computeRetryAfterSeconds(current?.last_rekey_at, nowMs, REKEY_COOLDOWN_MS),
  };
}

async function revertRekeySlot(db, userId, expectedStamp, prevStamp) {
  try {
    await db.prepare(
      'UPDATE users SET last_rekey_at = ?1 WHERE id = ?2 AND last_rekey_at = ?3',
    ).bind(prevStamp ?? null, userId, expectedStamp).run();
  } catch (error) {
    console.error('Could not revert rekey cooldown slot.', error);
  }
}

async function claimReleaseSlot(db, userId, nowMs) {
  const nowIso = new Date(nowMs).toISOString();
  const cutoffIso = new Date(nowMs - RELEASE_WINDOW_MS).toISOString();
  const result = await db.prepare(
    `UPDATE users
     SET release_window_started_at = CASE
           WHEN release_window_started_at IS NULL OR release_window_started_at <= ?3 THEN ?1
           ELSE release_window_started_at
         END,
         release_window_count = CASE
           WHEN release_window_started_at IS NULL OR release_window_started_at <= ?3 THEN 1
           ELSE release_window_count + 1
         END
     WHERE id = ?2
       AND (release_window_started_at IS NULL
            OR release_window_started_at <= ?3
            OR release_window_count < ?4)`,
  ).bind(nowIso, userId, cutoffIso, RELEASE_MAX_PER_WINDOW).run();
  if (result.success !== true) throw new Error('Could not claim activation release slot.');
  if (result.meta?.changes === 1) {
    return { allowed: true };
  }
  const current = await db.prepare('SELECT release_window_started_at FROM users WHERE id = ?1').bind(userId).first();
  return {
    allowed: false,
    retryAfterSeconds: computeRetryAfterSeconds(current?.release_window_started_at, nowMs, RELEASE_WINDOW_MS),
  };
}

async function revertReleaseSlot(db, userId) {
  try {
    await db.prepare(
      `UPDATE users
       SET release_window_count = CASE WHEN release_window_count > 0 THEN release_window_count - 1 ELSE 0 END
       WHERE id = ?1`,
    ).bind(userId).run();
  } catch (error) {
    console.error('Could not revert activation release slot.', error);
  }
}

function sanitizeActivation(item) {
  if (!isPlainObject(item) || item.released_at || typeof item.activation_id !== 'string') return null;
  const activation = { activation_id: item.activation_id };
  for (const name of ['label', 'activated_at', 'created_at', 'last_seen_at']) {
    if (typeof item[name] === 'string' || item[name] === null) activation[name] = item[name];
  }
  return activation;
}

function licenseDetails(live) {
  const activations = [];
  for (const item of Array.isArray(live.activations) ? live.activations : []) {
    const activation = sanitizeActivation(item);
    if (activation) activations.push(activation);
  }
  const seats = Number(live.seats ?? live.license.seats ?? 1);
  const computersPerSeat = Number(live.computers_per_seat ?? live.license.computers_per_seat ?? 3);
  return {
    ...sanitizeLicense(live.license),
    entitlement: {
      seats, seatsHeld: Number(live.seats_held ?? 0), computersPerSeat,
      computersHeld: Number(live.computers_held ?? activations.length),
      computersMax: Number(live.computers_max ?? seats * computersPerSeat),
    },
    activations,
  };
}

function parseCachedLicense(raw, expectedLicenseId) {
  if (typeof raw !== 'string' || !raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed) || typeof parsed.license_id !== 'string' || !parsed.license_id) return null;
  if (expectedLicenseId && parsed.license_id !== expectedLicenseId) return null;
  if (!isPlainObject(parsed.entitlement) || !Array.isArray(parsed.activations)) return null;
  const safeLicense = sanitizeLicense(parsed);
  const activations = [];
  for (const item of parsed.activations) {
    const activation = sanitizeActivation(item);
    if (activation) activations.push(activation);
  }
  const seats = Number(parsed.entitlement.seats ?? safeLicense.seats ?? 1);
  const computersPerSeat = Number(parsed.entitlement.computersPerSeat ?? safeLicense.computers_per_seat ?? 3);
  return {
    ...safeLicense,
    entitlement: {
      seats,
      seatsHeld: Number(parsed.entitlement.seatsHeld ?? 0),
      computersPerSeat,
      computersHeld: Number(parsed.entitlement.computersHeld ?? activations.length),
      computersMax: Number(parsed.entitlement.computersMax ?? seats * computersPerSeat),
    },
    activations,
  };
}

function sortEntries(entries, nowMs) {
  const activePaid = (license) => isActive(license, nowMs) && license.plan !== 'trial';
  entries.sort((a, b) =>
    Number(activePaid(b.details)) - Number(activePaid(a.details))
    || Number(isActive(b.details, nowMs)) - Number(isActive(a.details, nowMs))
    || (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0)
    || a.details.license_id.localeCompare(b.details.license_id));
  return entries.map(entry => entry.details);
}

function readCachedLicenses(rows, nowMs) {
  const entries = [];
  for (const row of rows) {
    if (row.orphaned_at !== null) continue;
    const details = parseCachedLicense(row.cached_license_json, row.license_id);
    if (details) entries.push({ details, createdAt: details.created_at ?? row.created_at });
  }
  return sortEntries(entries, nowMs);
}

async function readLatestCachedLicenses(db, userId, nowMs) {
  const rows = await readRows(db.prepare(
    `SELECT license_id, revoked_at, orphaned_at, created_at, cached_license_json, cached_at
     FROM user_licenses WHERE user_id = ?1 ORDER BY created_at DESC`,
  ).bind(userId));
  return readCachedLicenses(rows, nowMs);
}

async function updateCachedAfterRelease(db, userId, licenseId, activationId, already) {
  try {
    const row = await db.prepare(
      'SELECT cached_license_json FROM user_licenses WHERE license_id = ?1 AND user_id = ?2 AND orphaned_at IS NULL',
    ).bind(licenseId, userId).first();
    const cached = parseCachedLicense(row?.cached_license_json, licenseId);
    if (!cached) return;
    const hadActivation = cached.activations.some(a => a.activation_id === activationId);
    const nextActivations = cached.activations.filter(a => a.activation_id !== activationId);
    let nextHeld = cached.entitlement.computersHeld;
    if (!already && (hadActivation || nextHeld > nextActivations.length)) {
      nextHeld = Math.max(0, nextHeld - 1);
    }
    const computersPerSeat = Math.max(1, cached.entitlement.computersPerSeat || 1);
    const nextSeatsHeld = nextHeld > 0
      ? Math.min(cached.entitlement.seats, Math.ceil(nextHeld / computersPerSeat))
      : 0;
    const updated = {
      ...cached,
      entitlement: {
        ...cached.entitlement,
        computersHeld: nextHeld,
        seatsHeld: nextSeatsHeld,
      },
      activations: nextActivations,
    };
    await db.prepare(
      'UPDATE user_licenses SET cached_license_json = ?1 WHERE license_id = ?2 AND user_id = ?3 AND orphaned_at IS NULL',
    ).bind(JSON.stringify(updated), licenseId, userId).run();
  } catch (error) {
    console.error('Could not update cached license after release.', error);
  }
}

async function buildGetLicenseResponse({
  db, user, env, nowMs, install, licenses, refreshed, stale = false, retryAfterSeconds, headers = {},
}) {
  const meta = {
    refreshed,
    ...(stale && { stale: true }),
    ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
  };
  if (licenses.length) {
    const { entitlement, activations, ...license } = licenses[0];
    return json({ hasLicense: true, canClaim: false, licenses, license, entitlement, activations, install, ...meta }, 200, headers);
  }
  let claimBlockCode = await terminalClaimBlock(db, user);
  if (!claimBlockCode) {
    const outcome = await issueTerms(db, env, user.canonical_email, nowMs);
    if (outcome.status === 'none') claimBlockCode = 'NO_ENTITLEMENT';
    else if (outcome.status === 'invalid') claimBlockCode = 'ENTITLEMENT_INVALID';
  }
  return json({
    hasLicense: false, canClaim: !claimBlockCode, claimBlockCode, licenses, license: null,
    entitlement: null, activations: [], install, ...meta,
  }, 200, headers);
}

async function discoverOwnedByRefs(db, client, user, refs, known, nowIso) {
  const discovered = [];
  for (const ref of refs) {
    const lives = await getOwnedLicensesByRef(client, user, ref);
    for (const live of lives) {
      const id = live.license.license_id;
      if (known.has(id)) continue;
      const requestKey = `sync_${(await sha256Hex(id)).slice(0, 48)}`;
      const saved = await recordUserLicense(db, client, user, live, requestKey, nowIso);
      if (!saved) continue;
      known.add(id);
      discovered.push({ details: licenseDetails(saved), createdAt: saved.license.created_at ?? nowIso });
    }
  }
  return discovered;
}

async function handleGetLicense({ db, client, user, env, nowMs, install, refresh }) {
  const nowIso = new Date(nowMs).toISOString();
  const allRows = await readRows(db.prepare(
    `SELECT license_id, revoked_at, orphaned_at, created_at, cached_license_json, cached_at
     FROM user_licenses WHERE user_id = ?1 ORDER BY created_at DESC`,
  ).bind(user.id));
  const activeRows = allRows.filter(row => row.orphaned_at === null);

  if (refresh) {
    const slot = await claimLookupSlot(db, user.id, nowMs, PROVIDER_REFRESH_FLOOR_MS);
    if (!slot.claimed) {
      const retryAfterSeconds = slot.error
        ? undefined
        : computeRetryAfterSeconds(slot.stamp, nowMs, PROVIDER_REFRESH_FLOOR_MS);
      const cached = readCachedLicenses(activeRows, nowMs);
      return buildGetLicenseResponse({
        db, user, env, nowMs, install, licenses: cached, refreshed: false, retryAfterSeconds,
      });
    }
    try {
      const activeRowById = new Map(activeRows.map(row => [row.license_id, row]));
      const known = new Set();
      const entries = [];
      for (const ref of new Set([user.id, user.canonical_email])) {
        const lives = await getOwnedLicensesByRef(client, user, ref);
        for (const live of lives) {
          const id = live.license.license_id;
          if (known.has(id)) continue;
          const existingRow = activeRowById.get(id);
          let saved;
          if (existingRow && existingRow.revoked_at === null) {
            saved = await persistLiveLocalRow(db, user, existingRow, live, nowIso);
          } else {
            const requestKey = `sync_${(await sha256Hex(id)).slice(0, 48)}`;
            saved = await recordUserLicense(db, client, user, live, requestKey, nowIso);
          }
          if (!saved) continue;
          known.add(id);
          entries.push({
            details: licenseDetails(saved),
            createdAt: saved.license.created_at ?? existingRow?.created_at ?? nowIso,
          });
        }
      }
      for (const row of activeRows) {
        if (known.has(row.license_id)) continue;
        const live = await syncRecordedLicense(db, client, user, row, nowIso);
        if (live) {
          known.add(row.license_id);
          entries.push({ details: licenseDetails(live), createdAt: live.license.created_at ?? row.created_at });
        }
      }
      return buildGetLicenseResponse({
        db, user, env, nowMs, install, licenses: sortEntries(entries, nowMs), refreshed: true,
      });
    } catch (error) {
      if (isRateLimitError(error)) {
        const cached = await readLatestCachedLicenses(db, user.id, nowMs);
        if (cached.length > 0) {
          return buildGetLicenseResponse({
            db, user, env, nowMs, install, licenses: cached, refreshed: false, stale: true,
            headers: extractRetryAfterHeaders(error),
          });
        }
        throw error;
      }
      await revertLookupSlot(db, user.id, slot.nowIso, slot.prevStamp);
      throw error;
    }
  }

  // Normal GET with no local non-orphaned licenses: atomic 5-minute negative-cache slot.
  if (activeRows.length === 0) {
    const slot = await claimLookupSlot(db, user.id, nowMs, PROVIDER_NEGATIVE_CACHE_MS);
    if (!slot.claimed) {
      return buildGetLicenseResponse({ db, user, env, nowMs, install, licenses: [], refreshed: false });
    }
    try {
      const entries = await discoverOwnedByRefs(
        db, client, user, new Set([user.id, user.canonical_email]), new Set(), nowIso,
      );
      return buildGetLicenseResponse({
        db, user, env, nowMs, install, licenses: sortEntries(entries, nowMs), refreshed: true,
      });
    } catch (error) {
      if (!isRateLimitError(error)) {
        await revertLookupSlot(db, user.id, slot.nowIso, slot.prevStamp);
      }
      throw error;
    }
  }

  // Normal GET with local non-orphaned licenses: serve fresh D1 snapshots with 0 authority calls,
  // and atomically sync stale rows via per-license cached_at CAS.
  const known = new Set();
  const entries = [];
  let didLiveSync = false;
  let orphanedInThisRequest = false;

  for (const row of activeRows) {
    const cached = parseCachedLicense(row.cached_license_json, row.license_id);
    const fresh = cached !== null && isFreshTimestamp(row.cached_at, nowMs, LICENSE_SNAPSHOT_TTL_MS);
    if (fresh) {
      known.add(row.license_id);
      entries.push({ details: cached, createdAt: cached.created_at ?? row.created_at });
      continue;
    }
    const syncSlot = await claimLicenseSyncSlot(db, user.id, row.license_id, nowMs, LICENSE_SNAPSHOT_TTL_MS);
    if (!syncSlot.claimed) {
      if (cached !== null) {
        known.add(row.license_id);
        entries.push({ details: cached, createdAt: cached.created_at ?? row.created_at });
        continue;
      }
      const freshRow = await db.prepare(
        'SELECT cached_license_json FROM user_licenses WHERE license_id = ?1 AND user_id = ?2 AND orphaned_at IS NULL',
      ).bind(row.license_id, user.id).first();
      const reloaded = parseCachedLicense(freshRow?.cached_license_json, row.license_id);
      if (reloaded !== null) {
        known.add(row.license_id);
        entries.push({ details: reloaded, createdAt: reloaded.created_at ?? row.created_at });
        continue;
      }
      return json({ code: 'AUTHORITY_UNAVAILABLE', error: UNAVAILABLE }, 503, { 'Retry-After': '1' });
    }
    try {
      const live = await syncRecordedLicense(db, client, user, row, nowIso);
      if (live) {
        didLiveSync = true;
        known.add(row.license_id);
        entries.push({ details: licenseDetails(live), createdAt: live.license.created_at ?? row.created_at });
      } else {
        orphanedInThisRequest = true;
      }
    } catch (error) {
      if (isRateLimitError(error)) {
        if (cached === null) {
          await revertLicenseSyncSlot(db, user.id, row.license_id, syncSlot.nowIso, row.cached_at);
        }
        const latestCached = await readLatestCachedLicenses(db, user.id, nowMs);
        if (latestCached.length > 0) {
          return buildGetLicenseResponse({
            db, user, env, nowMs, install, licenses: latestCached, refreshed: false, stale: true,
            headers: extractRetryAfterHeaders(error),
          });
        }
        throw error;
      }
      await revertLicenseSyncSlot(db, user.id, row.license_id, syncSlot.nowIso, row.cached_at);
      throw error;
    }
  }

  const hasActivePaid = entries.some((entry) => entry.details.plan !== 'trial' && isActive(entry.details, nowMs));
  if (!hasActivePaid) {
    const refs = entries.length === 0 ? new Set([user.id, user.canonical_email]) : new Set([user.canonical_email]);
    if (orphanedInThisRequest) {
      try {
        entries.push(...await discoverOwnedByRefs(db, client, user, refs, known, nowIso));
        didLiveSync = true;
        await setProviderLookupMarker(db, user.id, nowIso);
      } catch (error) {
        if (isRateLimitError(error) && entries.length > 0) {
          return buildGetLicenseResponse({
            db, user, env, nowMs, install, licenses: sortEntries(entries, nowMs), refreshed: false, stale: true,
            headers: extractRetryAfterHeaders(error),
          });
        }
        throw error;
      }
    } else if (!hasRecentProviderLookup(user, nowMs, PROVIDER_NEGATIVE_CACHE_MS)) {
      const backfillSlot = await claimLookupSlot(db, user.id, nowMs, PROVIDER_NEGATIVE_CACHE_MS);
      if (backfillSlot.claimed) {
        try {
          entries.push(...await discoverOwnedByRefs(db, client, user, refs, known, nowIso));
          didLiveSync = true;
        } catch (error) {
          if (isRateLimitError(error)) {
            if (entries.length > 0) {
              return buildGetLicenseResponse({
                db, user, env, nowMs, install, licenses: sortEntries(entries, nowMs), refreshed: false, stale: true,
                headers: extractRetryAfterHeaders(error),
              });
            }
            throw error;
          }
          await revertLookupSlot(db, user.id, backfillSlot.nowIso, backfillSlot.prevStamp);
          throw error;
        }
      }
    }
  }

  return buildGetLicenseResponse({
    db, user, env, nowMs, install, licenses: sortEntries(entries, nowMs), refreshed: didLiveSync,
  });
}

function refuseClaim(code) {
  return json({ code, error: CLAIM_FAILURES[code] }, 403);
}

async function claimRequestKey(userId) {
  const key = `claim_${userId}`;
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(key) && !/(zf-|zfr[ufl]_)/i.test(key)) return key;
  return `claim_${(await sha256Hex(`claim:${userId}`)).slice(0, 48)}`;
}

function alreadyIssued(license, install) {
  return json({
    alreadyIssued: true, licenseId: license.license_id, key: null, keyShownOnce: true,
    license: sanitizeLicense(license), install,
  });
}

async function recoverIssue({ db, client, user, nowMs, install }, requestKey, terms, id) {
  let licenseId = id;
  if (!licenseId) {
    const local = await db.prepare('SELECT license_id FROM user_licenses WHERE user_id = ?1 AND request_key = ?2')
      .bind(user.id, requestKey).first();
    licenseId = local?.license_id;
  }
  // Issue uses the user id. A separate operator grant by email is not evidence that this claim succeeded.
  const query = licenseId ? { license_id: licenseId } : { provider: PROVIDER_NAME, provider_ref: user.id };
  const live = await getOwnedLicense(client, user, query);
  if (!live) return refuseClaim('LICENSE_ORPHANED');
  const license = live.license;
  if (license.product !== PRODUCT_NAME) return refuseClaim('LICENSE_ORPHANED');
  const sameTerms = license.customer === user.email && license.plan === terms.plan && license.seats === terms.seats
    && license.computers_per_seat === terms.computers_per_seat && license.term_end === terms.term_end;
  // Without a known issue id, an operator may have edited or replaced the assignment after it was issued.
  // Show an owned assignment, but only attribute the claim key to a matching issuance.
  const storedKey = licenseId || sameTerms ? requestKey : `sync_${(await sha256Hex(license.license_id)).slice(0, 48)}`;
  const saved = await recordUserLicense(db, client, user, live, storedKey, new Date(nowMs).toISOString());
  if (!saved) return refuseClaim('LICENSE_ORPHANED');
  const blocked = await terminalClaimBlock(db, user);
  return blocked ? refuseClaim(blocked) : alreadyIssued(saved.license, install);
}

async function handleClaimLicense(context) {
  const { db, client, user, env, nowMs, install } = context;
  const blocked = await terminalClaimBlock(db, user);
  if (blocked) return refuseClaim(blocked);

  const outcome = await issueTerms(db, env, user.canonical_email, nowMs);
  if (outcome.status === 'none') return refuseClaim('NO_ENTITLEMENT');
  if (outcome.status === 'invalid') return invalidEntitlement();
  const { terms } = outcome;

  const nowIso = new Date(nowMs).toISOString();
  // Fast D1 local check: return alreadyIssued with 0 authority calls when D1 already holds a fresh non-revoked license.
  const localRows = await readRows(db.prepare(
    `SELECT license_id, revoked_at, orphaned_at, created_at, cached_license_json, cached_at
     FROM user_licenses WHERE user_id = ?1 AND orphaned_at IS NULL ORDER BY created_at DESC`,
  ).bind(user.id));

  if (localRows.length > 0) {
    const freshEntries = [];
    for (const row of localRows) {
      if (row.revoked_at !== null) continue;
      if (!isFreshTimestamp(row.cached_at, nowMs, LICENSE_SNAPSHOT_TTL_MS)) continue;
      const details = parseCachedLicense(row.cached_license_json, row.license_id);
      if (details && details.status !== 'revoked') {
        freshEntries.push({ details, createdAt: details.created_at ?? row.created_at });
      }
    }
    if (freshEntries.length > 0) {
      const [existing] = sortEntries(freshEntries, nowMs);
      return alreadyIssued(existing, install);
    }

    const syncedEntries = [];
    for (const row of localRows) {
      const cached = parseCachedLicense(row.cached_license_json, row.license_id);
      const syncSlot = await claimLicenseSyncSlot(db, user.id, row.license_id, nowMs, LICENSE_SNAPSHOT_TTL_MS);
      if (!syncSlot.claimed) {
        if (cached && cached.status !== 'revoked' && row.revoked_at === null) {
          syncedEntries.push({ details: cached, createdAt: cached.created_at ?? row.created_at });
          continue;
        }
        return json(
          { code: 'RATE_LIMITED', error: 'Too many licensing requests. Please try again later.' },
          429,
          { 'Retry-After': '1' },
        );
      }
      try {
        const live = await syncRecordedLicense(db, client, user, row, nowIso);
        if (live) {
          syncedEntries.push({ details: licenseDetails(live), createdAt: live.license.created_at ?? row.created_at });
        }
      } catch (error) {
        await revertLicenseSyncSlot(db, user.id, row.license_id, syncSlot.nowIso, row.cached_at);
        throw error;
      }
    }
    const syncedBlock = await terminalClaimBlock(db, user);
    if (syncedBlock) return refuseClaim(syncedBlock);
    if (syncedEntries.length > 0) {
      const [existing] = sortEntries(syncedEntries, nowMs);
      return alreadyIssued(existing, install);
    }
  }

  // Atomic per-user claim slot before performing the uncached authority lookup + issue.
  const claimSlot = await claimClaimSlot(db, user.id, nowMs);
  if (!claimSlot.allowed) {
    return json(
      { code: 'RATE_LIMITED', error: 'Too many licensing requests. Please try again later.' },
      429,
      { 'Retry-After': String(claimSlot.retryAfterSeconds) },
    );
  }

  try {
    // Always run an UNCACHED live provider_ref lookup before issuing so an out-of-band Stripe/operator
    // grant issued during a negative-cache window never causes a duplicate license to be minted.
    const discovered = await discoverOwnedByRefs(
      db, client, user, new Set([user.id, user.canonical_email]), new Set(), nowIso,
    );
    const syncedBlock = await terminalClaimBlock(db, user);
    if (syncedBlock) return refuseClaim(syncedBlock);
    if (discovered.length > 0) {
      const [existing] = sortEntries(discovered, nowMs);
      await setProviderLookupMarker(db, user.id, nowIso);
      return alreadyIssued(existing, install);
    }

    const requestKey = await claimRequestKey(user.id);
    let issued;
    try {
      issued = await client.issueLicense({
        ...terms, product: PRODUCT_NAME, customer: user.email, on_expiry: 'refuse_starts', provider: PROVIDER_NAME,
        provider_ref: user.id, request_key: requestKey, actor: `website:user:${user.id}`,
      });
    } catch (error) {
      if (
        error instanceof PortalAuthorityError
        && error.status === 409
        && (error.code === 'REQUEST_KEY_CONFLICT' || error.code === 'REQUEST_INVALID')
      ) {
        return recoverIssue(context, requestKey, terms, error.licenseId);
      }
      if (error instanceof PortalAuthorityError && error.status === 400 && error.code === 'REQUEST_INVALID') {
        console.error('License authority rejected claim terms', error.status, error.code);
        return invalidEntitlement();
      }
      throw error;
    }
    if (issued.license && (!belongsToUser(issued.license, user) || issued.license.license_id !== issued.license_id)) {
      return refuseClaim('LICENSE_ORPHANED');
    }
    if (issued.already_issued === true) return recoverIssue(context, requestKey, terms, issued.license_id);
    const live = issued.license ? { license: issued.license } : await getOwnedLicense(client, user, { license_id: issued.license_id });
    if (!live) return refuseClaim('LICENSE_ORPHANED');
    let license = live.license;
    let recorded = true;
    try {
      const saved = await recordUserLicense(db, client, user, live, requestKey, nowIso);
      if (!saved) return refuseClaim('LICENSE_ORPHANED');
      if (saved.license.status === 'revoked') return refuseClaim('LICENSE_REVOKED');
      license = saved.license;
    } catch (error) {
      if (error instanceof PortalAuthorityError || error instanceof AuthorityLimitError) throw error;
      console.error('Could not record newly issued license in D1', error);
      recorded = false;
    }
    if (!recorded) {
      // Clear any cached negative lookup so the next GET backfills the unrecorded license.
      await setProviderLookupMarker(db, user.id, null);
    } else {
      await setProviderLookupMarker(db, user.id, nowIso);
    }
    return json({
      keyEmailSent: await context.emailLicenseKey?.(issued.key),
      alreadyIssued: false, recorded, licenseId: issued.license_id, key: issued.key, keyShownOnce: true,
      license: sanitizeLicense(license), install,
    });
  } catch (error) {
    if (error instanceof AuthorityLimitError && error.status === 503) {
      await revertClaimSlot(db, user.id, claimSlot.nowIso, claimSlot.prevStamp);
    }
    throw error;
  }
}

function licenseNotActive() {
  return json({ code: 'LICENSE_NOT_ACTIVE', error: 'Only an active license can be changed.' }, 403);
}

function validId(id) {
  return typeof id === 'string' && /^[!-~]{1,128}$/.test(id);
}

async function handleLicenseMutation({ db, client, user, session, nowMs, body, path, emailLicenseKey }) {
  const rekey = path === '/api/portal/license/rekey';
  const releaseActivations = body.release_activations ?? body.releaseActivations ?? false;
  const activationId = body.activation_id ?? body.activationId;
  const explicitId = body.licenseId !== undefined || body.license_id !== undefined;
  let licenseId = body.licenseId ?? body.license_id;
  if (explicitId && !validId(licenseId)) return json({ error: 'A valid licenseId is required.' }, 422);
  if (!rekey && !validId(activationId)) return json({ error: 'A valid activation_id is required.' }, 422);
  if (rekey) {
    if (typeof releaseActivations !== 'boolean') return json({ error: 'release_activations must be a boolean.' }, 422);
    if (body.requestId !== undefined && (typeof body.requestId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(body.requestId))) {
      return json({ error: 'A valid requestId is required.' }, 422);
    }
    const verifiedAt = session?.authMethod === 'cookie' ? session.createdAt : session?.verifiedAt;
    const age = nowMs - Date.parse(verifiedAt);
    if (!Number.isFinite(age) || age < 0 || age > FRESH_LOGIN_MS) {
      return json({ code: 'REAUTH_REQUIRED', error: 'For your security, please sign in again before rotating your license key.' }, 403);
    }
  }

  if (!explicitId) {
    const rows = await readRows(db.prepare(
      `SELECT license_id FROM user_licenses
       WHERE user_id = ?1 AND revoked_at IS NULL AND orphaned_at IS NULL ORDER BY created_at DESC LIMIT 2`,
    ).bind(user.id));
    if (rows.length > 1) {
      return json({ code: 'LICENSE_ID_REQUIRED', error: 'Choose the license you want to change.' }, 409);
    }
    let candidate = rows[0];
    if (!candidate) {
      candidate = await db.prepare(
        'SELECT license_id FROM user_licenses WHERE user_id = ?1 AND revoked_at IS NOT NULL AND orphaned_at IS NULL LIMIT 1',
      ).bind(user.id).first();
    }
    licenseId = candidate?.license_id;
  }
  const missing = () => json({ error: 'No license found for this account.' }, 404);
  if (!licenseId) return missing();
  let row = await db.prepare(
    `SELECT license_id, revoked_at, cached_license_json, cached_at FROM user_licenses
     WHERE user_id = ?1 AND license_id = ?2 AND revoked_at IS NULL AND orphaned_at IS NULL`,
  ).bind(user.id, licenseId).first();
  if (!row) {
    // A revoked assignment may have been reinstated or transferred since the last read.
    row = await db.prepare(
      `SELECT license_id, revoked_at, cached_license_json, cached_at FROM user_licenses
       WHERE user_id = ?1 AND license_id = ?2 AND revoked_at IS NOT NULL AND orphaned_at IS NULL`,
    ).bind(user.id, licenseId).first();
    if (!row) return missing();
  }

  const actor = `website:user:${user.id}`;
  const nowIso = new Date(nowMs).toISOString();
  const expectedProviderRefs = [...new Set([user.id, user.canonical_email])];
  const cachedFresh = row.revoked_at === null && isFreshTimestamp(row.cached_at, nowMs, LICENSE_SNAPSHOT_TTL_MS)
    ? parseCachedLicense(row.cached_license_json, row.license_id)
    : null;
  const cachedAny = row.revoked_at === null
    ? parseCachedLicense(row.cached_license_json, row.license_id)
    : null;

  if (rekey) {
    const requestId = body.requestId ?? crypto.randomUUID();
    const requestKey = 'rekey_' + (await sha256Hex(licenseId + ':' + requestId)).slice(0, 48);
    const rekeySlot = await claimRekeySlot(db, user.id, nowMs);
    if (!rekeySlot.allowed) {
      return json(
        { code: 'RATE_LIMITED', error: 'Too many licensing requests. Please try again later.' },
        429,
        { 'Retry-After': String(rekeySlot.retryAfterSeconds) },
      );
    }
    try {
      if (!cachedFresh || !isActive(cachedFresh, nowMs)) {
        try {
          const live = await syncRecordedLicense(db, client, user, row, nowIso);
          if (!live) return missing();
          if (!isActive(live.license, nowMs)) return licenseNotActive();
        } catch (syncError) {
          // If read rate limits trip while a previously active cached snapshot exists, proceed to the
          // atomic authority mutation which re-checks expected_provider_refs + active status itself.
          if (!isRateLimitError(syncError) || !cachedAny || !isActive(cachedAny, nowMs)) {
            throw syncError;
          }
        }
      }
      const rotated = await client.rekeyLicense({
        license_id: licenseId,
        release_activations: releaseActivations,
        request_key: requestKey,
        expected_provider_refs: expectedProviderRefs,
        actor,
      });
      // Defense in depth: re-check ownership after rotation so a transfer during HTTP flight
      // suppresses plaintext key disclosure, while degrading gracefully if read rate limits trip
      // (the authority already verified expected_provider_refs atomically on the mutation).
      try {
        const current = await syncRecordedLicense(db, client, user, row, nowIso);
        if (!current) return missing();
        if (!isActive(current.license, nowMs)) return licenseNotActive();
      } catch (postSyncError) {
        if (!isRateLimitError(postSyncError)) throw postSyncError;
        if (releaseActivations) {
          try {
            const curRow = await db.prepare(
              'SELECT cached_license_json FROM user_licenses WHERE license_id = ?1 AND user_id = ?2 AND orphaned_at IS NULL',
            ).bind(licenseId, user.id).first();
            const curCached = parseCachedLicense(curRow?.cached_license_json, licenseId);
            if (curCached) {
              const cleared = {
                ...curCached,
                entitlement: { ...curCached.entitlement, computersHeld: 0, seatsHeld: 0 },
                activations: [],
              };
              await db.prepare(
                'UPDATE user_licenses SET cached_license_json = ?1 WHERE license_id = ?2 AND user_id = ?3 AND orphaned_at IS NULL',
              ).bind(JSON.stringify(cleared), licenseId, user.id).run();
            }
          } catch (cacheErr) {
            console.error('Could not update cached license after rekey.', cacheErr);
          }
        }
      }
      return json({
        licenseId, key: rotated.key, keyShownOnce: true, keyEmailSent: await emailLicenseKey?.(rotated.key),
        releasedActivations: Number(rotated.released_activations ?? 0),
      });
    } catch (error) {
      if (error instanceof AuthorityLimitError && error.status === 503) {
        await revertRekeySlot(db, user.id, rekeySlot.nowIso, rekeySlot.prevStamp);
      }
      throw error;
    }
  }

  const releaseSlot = await claimReleaseSlot(db, user.id, nowMs);
  if (!releaseSlot.allowed) {
    return json(
      { code: 'RATE_LIMITED', error: 'Too many licensing requests. Please try again later.' },
      429,
      { 'Retry-After': String(releaseSlot.retryAfterSeconds) },
    );
  }
  try {
    if (!cachedFresh || !isActive(cachedFresh, nowMs)) {
      try {
        const live = await syncRecordedLicense(db, client, user, row, nowIso);
        if (!live) return missing();
        if (!isActive(live.license, nowMs)) return licenseNotActive();
      } catch (syncError) {
        if (!isRateLimitError(syncError) || !cachedAny || !isActive(cachedAny, nowMs)) {
          throw syncError;
        }
      }
    }
    const released = await client.releaseActivation({
      license_id: licenseId,
      activation_id: activationId,
      expected_provider_refs: expectedProviderRefs,
      actor,
    });
    await updateCachedAfterRelease(db, user.id, licenseId, activationId, Boolean(released.already));
    return json({ licenseId, activationId, released: released.released, already: Boolean(released.already) });
  } catch (error) {
    if (error instanceof AuthorityLimitError && error.status === 503) {
      await revertReleaseSlot(db, user.id);
    }
    throw error;
  }
}

async function guardAuthorityCall(hook, fn) {
  if (typeof hook === 'function') {
    const blocked = await hook();
    if (blocked) {
      if (blocked instanceof Response) {
        throw new AuthorityLimitError(blocked.status, blocked);
      }
      throw new AuthorityLimitError(blocked.status, blocked.response);
    }
  }
  return fn();
}

export async function handleCustomerLicense({
  path, request, env, deps, auth, nowMs, body, beforeAuthorityRead, beforeAuthorityWrite, emailLicenseKey,
}) {
  const db = env.WAITLIST_DB;
  if (!db) return json({ error: 'Service temporarily unavailable.' }, 503);
  try {
    const baseClient = createLicensePortalClient({ baseUrl: env.LICENSE_AUTHORITY_URL, token: env.LICENSE_PORTAL_TOKEN, fetchFn: deps.portalFetch });
    const client = {
      getLicense: params => guardAuthorityCall(beforeAuthorityRead, () => baseClient.getLicense(params)),
      issueLicense: params => guardAuthorityCall(beforeAuthorityWrite, () => baseClient.issueLicense(params)),
      rekeyLicense: params => guardAuthorityCall(beforeAuthorityWrite, () => baseClient.rekeyLicense(params)),
      releaseActivation: params => guardAuthorityCall(beforeAuthorityWrite, () => baseClient.releaseActivation(params)),
    };
    const refreshParam = request ? new URL(request.url).searchParams.get('refresh') : null;
    const refresh = refreshParam === '1' || refreshParam === 'true';
    const context = {
      path, env, nowMs, db, client, emailLicenseKey, body: body ?? {}, user: auth.user, session: auth.session, refresh,
      install: buildInstallInstructions(env.LICENSE_AUTHORITY_URL),
    };
    if (path === '/api/portal/license') return await handleGetLicense(context);
    if (path === '/api/portal/license/claim') return await handleClaimLicense(context);
    if (path === '/api/portal/license/rekey' || path === '/api/portal/license/activations/release') {
      return await handleLicenseMutation(context);
    }
    return json({ error: 'Not found.' }, 404);
  } catch (error) {
    if (error instanceof AuthorityLimitError) return error.response;
    if (error instanceof PortalAuthorityError) return mapAuthorityError(error);
    throw error;
  }
}

import { DEFAULT_AUTHORITY_URL, normalizeAuthorityUrl } from './license_portal.mjs';
import { claimPolicy, handleCustomerLicense, json, sha256Hex } from './portal_licenses.mjs';
import { validTurnstileToken, verifyTurnstile } from './turnstile.mjs';

export { buildInstallInstructions, sha256Hex } from './portal_licenses.mjs';

export const SESSION_COOKIE_NAME = '__Host-db_session';
export const LOGIN_COOKIE_NAME = '__Host-dockingbird_login';
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
export const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;
export const LOGIN_CODE_TTL_MS = 15 * 60 * 1000;
export const LOGIN_CODE_DIGITS = 8;
export const MAX_LOGIN_CODE_ATTEMPTS = 5;
export const LOGIN_CODE_RATE_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_CODE_MAX_PER_WINDOW = 5;
const LOGIN_CODE_MAILBOX_MAX_PER_WINDOW = 10;
export const MAX_PORTAL_BODY_BYTES = 8192;
export const MAX_EMAIL_LENGTH = 254;
export const MAX_COOKIE_HEADER_BYTES = 4096;
export const MAX_SESSION_TOKEN_LENGTH = 128;
export const MAX_DISPLAY_NAME_LENGTH = 120;
export const MAIL_TIMEOUT_MS = 10_000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_HOURLY_FAILURES = 10;
const MAX_DAILY_FAILURES = 20;
const MAX_MAILBOX_DAILY_FAILURES = 100;
const DEFAULT_KNOWN_DAILY_CODE_CAP = 5000;
const MAX_KNOWN_DAILY_CODE_CAP = 10000;
const LIMITER_UNHEALTHY_TTL_MS = 60_000;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

let portalLimiterUnhealthyAtMs = null;
let authorityLimiterUnhealthyAtMs = null;

export function resetLimiterHealthState() {
  portalLimiterUnhealthyAtMs = null;
  authorityLimiterUnhealthyAtMs = null;
}

function isStampHealthy(unhealthyAtMs, nowMs) {
  if (unhealthyAtMs === null) return true;
  const elapsed = nowMs - unhealthyAtMs;
  return !(elapsed >= 0 && elapsed < LIMITER_UNHEALTHY_TTL_MS);
}

function isLimiterHealthy(nowMs) {
  let healthy = true;
  if (portalLimiterUnhealthyAtMs !== null) {
    if (isStampHealthy(portalLimiterUnhealthyAtMs, nowMs)) portalLimiterUnhealthyAtMs = null;
    else healthy = false;
  }
  if (authorityLimiterUnhealthyAtMs !== null) {
    if (isStampHealthy(authorityLimiterUnhealthyAtMs, nowMs)) authorityLimiterUnhealthyAtMs = null;
    else healthy = false;
  }
  return healthy;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidLoginCode(value) {
  if (typeof value !== 'string' || value.length !== LOGIN_CODE_DIGITS) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

export function normalizeEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  if (email.length > MAX_EMAIL_LENGTH) return null;
  const parts = email.split('@');
  if (parts.length !== 2 || parts[0].length > 64) return null;
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(parts[0])) return null;
  if (parts[0].startsWith('.') || parts[0].endsWith('.') || parts[0].includes('..')) return null;
  const labels = parts[1].split('.');
  if (labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
  return email;
}

export function canonicalizeEmail(value) {
  const email = normalizeEmail(value);
  if (!email) return null;
  const [local, domain] = email.split('@');
  const base = local.split('+', 1)[0];
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    return normalizeEmail(`${base.replaceAll('.', '')}@gmail.com`);
  }
  return normalizeEmail(`${base}@${domain}`);
}

function validPepper(pepper) {
  return typeof pepper === 'string' && TEXT_ENCODER.encode(pepper).byteLength >= 32;
}

async function pepperedHash(value, pepper) {
  if (!validPepper(pepper)) throw new Error('Sign-in code pepper is unavailable.');
  const key = await crypto.subtle.importKey(
    'raw', TEXT_ENCODER.encode(pepper), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, TEXT_ENCODER.encode(value));
  return Array.from(new Uint8Array(signature), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function hashLoginCode(canonicalEmail, code, pepper) {
  return pepperedHash(`login-code-v2\0${canonicalEmail}\0${code}`, pepper);
}

export async function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', TEXT_ENCODER.encode(a)),
    crypto.subtle.digest('SHA-256', TEXT_ENCODER.encode(b)),
  ]);
  const ba = new Uint8Array(ha);
  const bb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < ba.length; i += 1) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0 && a.length === b.length;
}

export async function hashSessionToken(rawToken) {
  return sha256Hex(rawToken);
}

function defaultGenerateCode() {
  const range = 10 ** LOGIN_CODE_DIGITS;
  const limit = 0x1_0000_0000 - (0x1_0000_0000 % range);
  const buf = new Uint32Array(1);
  let value;
  do {
    crypto.getRandomValues(buf);
    value = buf[0];
  } while (value >= limit);
  return String(value % range).padStart(LOGIN_CODE_DIGITS, '0');
}

function defaultGenerateToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function parseCookie(cookieHeader, name) {
  if (typeof cookieHeader !== 'string' || !cookieHeader || cookieHeader.length > MAX_COOKIE_HEADER_BYTES) {
    return null;
  }
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    if (eq === -1) continue;
    const key = pair.slice(0, eq).trim();
    if (key !== name) continue;
    const value = pair.slice(eq + 1).trim();
    if (!value || value.length > MAX_SESSION_TOKEN_LENGTH) return null;
    return value;
  }
  return null;
}

function buildSessionCookie(token, maxAgeSeconds = SESSION_TTL_SECONDS) {
  return `${SESSION_COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

function buildClearedSessionCookie() {
  return `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

function buildLoginCookie(nonce) {
  const age = nonce ? LOGIN_CODE_TTL_MS / 1000 : 0;
  return `${LOGIN_COOKIE_NAME}=${nonce}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
}

function clearLoginCookie(response) {
  response.headers.append('Set-Cookie', buildLoginCookie(''));
  return response;
}

async function readJsonBody(request, { optional = false } = {}) {
  const contentType = request.headers.get('Content-Type');
  if (contentType && !contentType.toLowerCase().startsWith('application/json')) {
    return { error: json({ error: 'Invalid request format.' }, 415) };
  }
  if (!optional && !contentType) {
    return { error: json({ error: 'Invalid request format.' }, 415) };
  }

  if (!request.body) {
    if (optional) return { data: {} };
    return { error: json({ error: 'Invalid request body.' }, 400) };
  }

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > MAX_PORTAL_BODY_BYTES) {
        await reader.cancel();
        return { error: json({ error: 'Request body too large.' }, 413) };
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    if (optional) return { data: {} };
    return { error: json({ error: 'Invalid request body.' }, 400) };
  }

  if (!contentType) {
    return { error: json({ error: 'Invalid request format.' }, 415) };
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let parsed;
  try {
    parsed = JSON.parse(TEXT_DECODER.decode(bytes));
  } catch {
    return { error: json({ error: 'Invalid JSON request body.' }, 400) };
  }
  if (!isPlainObject(parsed)) {
    return { error: json({ error: 'Request body must be a JSON object.' }, 400) };
  }
  return { data: parsed };
}

function checkSameOrigin(request, url) {
  if (request.headers.get('Origin') !== url.origin) {
    return json({ error: 'Cross-origin requests are not allowed.' }, 403);
  }
  return null;
}

function formatUser(row) {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name ?? null,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at ?? null,
  };
}

function bindingSender(from) {
  if (/[\r\n]/.test(from)) return null;
  if (normalizeEmail(from)) return from.trim();
  const named = /^(?:"([^"]+)"|([^<>"\n]+?))\s*<([^<>]+)>$/.exec(from.trim());
  if (!named || !normalizeEmail(named[3])) return null;
  const name = (named[1] ?? named[2]).trim();
  return name ? { name, email: named[3].trim() } : null;
}

async function defaultSendMail({ to, subject, text, env, mailFetch = fetch }) {
  if (typeof env.EMAIL?.send === 'function') {
    await env.EMAIL.send({ from: bindingSender(env.MAIL_FROM), to, subject, text });
    return;
  }
  const apiKey = env.MAIL_API_KEY.trim();
  const from = env.MAIL_FROM.trim();
  const response = await mailFetch('https://api.resend.com/emails', {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from, to: [to], subject, text }),
    signal: AbortSignal.timeout(MAIL_TIMEOUT_MS),
  });
  if (response.body?.cancel) {
    try { await response.body.cancel(); } catch { /* ignore */ }
  }
  if (!response.ok || (response.status >= 300 && response.status < 400)) {
    throw new Error('Mail delivery failed.');
  }
}

function mailConfigured(env, deps) {
  if (typeof deps.sendMail === 'function') return true;
  if (typeof env?.MAIL_FROM !== 'string' || !env.MAIL_FROM.trim()) return false;
  if (typeof env.EMAIL?.send === 'function') return Boolean(bindingSender(env.MAIL_FROM));
  return typeof env.MAIL_API_KEY === 'string' && Boolean(env.MAIL_API_KEY.trim());
}

export async function ensureUserByEmail(db, email, options = {}) {
  const normalizedEmail = normalizeEmail(email);
  const canonicalEmail = canonicalizeEmail(normalizedEmail);
  if (!canonicalEmail) throw new Error('Invalid email address.');
  const nowIso = options.nowIso ?? new Date().toISOString();
  if (!validDisplayName(options.displayName)) throw new Error('Invalid display name.');
  const displayName = options.displayName?.trim() || null;
  const markLogin = Boolean(options.markLogin);
  const newId = crypto.randomUUID();
  const lastLogin = markLogin ? nowIso : null;

  const upsert = await db.prepare(
    `INSERT INTO users (id, email, canonical_email, display_name, created_at, updated_at, last_login_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(canonical_email) DO UPDATE SET
       display_name = COALESCE(excluded.display_name, users.display_name),
       updated_at = excluded.updated_at,
       last_login_at = COALESCE(excluded.last_login_at, users.last_login_at)`,
  ).bind(newId, normalizedEmail, canonicalEmail, displayName, nowIso, nowIso, lastLogin).run();
  if (upsert.success !== true) {
    throw new Error('Failed to upsert user.');
  }

  const user = await db.prepare(
    `SELECT id, email, canonical_email, display_name, created_at, updated_at, last_login_at, last_provider_lookup_at
     FROM users WHERE canonical_email = ?`,
  ).bind(canonicalEmail).first();
  if (!user) {
    throw new Error('User record missing after upsert.');
  }
  return user;
}

export async function resolveCookieSession(request, env, db, nowMs = Date.now()) {
  if (!db) return null;
  const rawToken = parseCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
  if (!rawToken) return null;
  const tokenHash = await hashSessionToken(rawToken);
  const row = await db.prepare(
    `SELECT s.created_at AS session_created_at, s.expires_at, s.revoked_at,
            u.id, u.email, u.canonical_email, u.display_name, u.created_at, u.updated_at, u.last_login_at, u.last_provider_lookup_at
     FROM auth_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?
     LIMIT 1`,
  ).bind(tokenHash).first();
  if (!row) return null;
  if (row.revoked_at !== null) return null;
  const expiresMs = Date.parse(row.expires_at);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) return null;
  return {
    tokenHash,
    user: {
      id: row.id,
      email: row.email,
      canonical_email: row.canonical_email,
      display_name: row.display_name,
      created_at: row.created_at,
      updated_at: row.updated_at,
      last_login_at: row.last_login_at,
      last_provider_lookup_at: row.last_provider_lookup_at ?? null,
    },
    session: {
      createdAt: row.session_created_at,
      expiresAt: row.expires_at,
      authMethod: 'cookie',
    },
  };
}

async function authenticateRequest(request, env, deps, nowMs) {
  try {
    const db = env?.WAITLIST_DB;
    if (typeof deps.resolveSession !== 'function') return await resolveCookieSession(request, env, db, nowMs);
    const resolved = await deps.resolveSession(request, env, db);
    if (!isPlainObject(resolved?.user) || !resolved.user.id) return null;
    const { user, session = {} } = resolved;
    const canonicalEmail = canonicalizeEmail(user.email);
    if (!canonicalEmail || (user.canonical_email != null && user.canonical_email !== canonicalEmail)) return null;
    const verifiedEmail = normalizeEmail(session?.verifiedEmail ?? user.email);
    if (!verifiedEmail || canonicalizeEmail(verifiedEmail) !== canonicalEmail) return null;
    // Other providers may deliver a tagged address to a separate mailbox.
    if (verifiedEmail !== canonicalEmail && !/@(?:gmail|googlemail)\.com$/.test(verifiedEmail)) return null;
    const account = await db.prepare(
      `SELECT id, email, canonical_email, display_name, created_at, updated_at, last_login_at, last_provider_lookup_at
       FROM users WHERE id = ?1 AND canonical_email = ?2`,
    ).bind(user.id, canonicalEmail).first();
    if (!account) return null;
    return {
      user: account,
      session: {
        ...session,
        authMethod: session?.authMethod && session.authMethod !== 'cookie' ? session.authMethod : 'external',
      },
    };
  } catch {
    return { error: json({ error: 'Service temporarily unavailable.' }, 503) };
  }
}

function validDisplayName(value) {
  return value == null || (typeof value === 'string'
    && !/[\p{Cc}\p{Cf}]/u.test(value)
    && value.trim().length <= MAX_DISPLAY_NAME_LENGTH);
}

function emailCodeConfigured(env, deps) {
  return Boolean(env?.WAITLIST_DB && validPepper(env.LOGIN_CODE_PEPPER) && mailConfigured(env, deps)
    && typeof env.TURNSTILE_SITE_KEY === 'string' && env.TURNSTILE_SITE_KEY.trim()
    && typeof env.TURNSTILE_SECRET_KEY === 'string' && env.TURNSTILE_SECRET_KEY.trim());
}

function limiterConfigured(env) {
  return typeof env?.PORTAL_LIMITER?.limit === 'function'
    && typeof env?.PORTAL_AUTHORITY_LIMITER?.limit === 'function';
}

function handleConfig(env, deps, nowMs) {
  const limiterReady = limiterConfigured(env) && isLimiterHealthy(nowMs);
  const emailCode = emailCodeConfigured(env, deps);
  const external = typeof deps.resolveSession === 'function';
  let authorityUrl = DEFAULT_AUTHORITY_URL;
  let licensingReady = Boolean(env?.WAITLIST_DB && typeof env.LICENSE_PORTAL_TOKEN === 'string' && env.LICENSE_PORTAL_TOKEN.trim());
  try {
    authorityUrl = normalizeAuthorityUrl(env?.LICENSE_AUTHORITY_URL);
  } catch {
    licensingReady = false;
  }

  return json({
    ready: limiterReady && licensingReady && (emailCode || external),
    auth: { emailCode, provider: deps.authProviderName ?? (external ? 'external' : 'email-code') },
    ...(emailCode && { turnstileSiteKey: env.TURNSTILE_SITE_KEY.trim() }),
    ...claimPolicy(env),
    licensing: { ready: licensingReady, authorityUrl, product: 'dockingbird', defaultSeats: 1, defaultComputersPerSeat: 3 },
  });
}

export function clientBudgetKey(ip) {
  if (typeof ip !== 'string' || !/^[a-f0-9:.]{1,45}$/i.test(ip)) return 'unknown';
  if (!ip.includes(':')) {
    const octets = ip.split('.');
    const valid = octets.length === 4 && octets.every(n => /^(0|[1-9]\d{0,2})$/.test(n) && Number(n) <= 255);
    return valid ? ip : 'unknown';
  }

  // The URL parser validates the IPv6 literal and converts a dotted IPv4 tail to hex.
  let address;
  try {
    address = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return 'unknown';
  }
  const [left, right] = address.split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const groups = [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail];
  if (groups.slice(0, 6).join(':') === '0:0:0:0:0:ffff') {
    const high = parseInt(groups[6], 16);
    const low = parseInt(groups[7], 16);
    return [high >>> 8, high & 255, low >>> 8, low & 255].join('.');
  }
  return groups.slice(0, 4).map(group => group.padStart(4, '0')).join(':') + '::/64';
}

async function limitRequest(env, key, nowMs) {
  const limiter = env?.PORTAL_LIMITER;
  if (typeof limiter?.limit !== 'function') {
    return json({ error: 'Service temporarily unavailable.' }, 503);
  }
  let outcome;
  try {
    outcome = await limiter.limit({ key });
  } catch {
    portalLimiterUnhealthyAtMs = nowMs;
    return json({ error: 'Service temporarily unavailable.' }, 503);
  }
  if (typeof outcome?.success === 'boolean') {
    portalLimiterUnhealthyAtMs = null;
  }
  if (outcome?.success === true) return null;
  return json({ code: 'RATE_LIMITED', error: 'Too many requests. Please try again later.' }, 429);
}

async function limitAuthority(env, key, nowMs) {
  const limiter = env?.PORTAL_AUTHORITY_LIMITER;
  if (typeof limiter?.limit !== 'function') {
    return { status: 503, response: json({ error: 'Service temporarily unavailable.' }, 503) };
  }
  let outcome;
  try {
    outcome = await limiter.limit({ key });
  } catch {
    authorityLimiterUnhealthyAtMs = nowMs;
    return { status: 503, response: json({ error: 'Service temporarily unavailable.' }, 503) };
  }
  if (typeof outcome?.success === 'boolean') {
    authorityLimiterUnhealthyAtMs = null;
  }
  if (outcome?.success === true) return null;
  return {
    status: 429,
    response: json({ code: 'RATE_LIMITED', error: 'Too many licensing requests. Please try again later.' }, 429),
  };
}

function dailyCodeCap(setting, fallback) {
  const value = Number(setting);
  return Number.isSafeInteger(value) && value >= 1 ? value : fallback;
}

function hashClientKey(clientKey, pepper) {
  return clientKey === 'unknown' ? 'unknown' : pepperedHash(`client-ip-v1\0${clientKey}`, pepper);
}

function hashLoginNonce(nonce, pepper) {
  return pepperedHash(`login-nonce-v1\0${nonce}`, pepper);
}

async function handleRequestCode(request, env, deps, nowMs, body, email, canonicalEmail, clientKey) {
  if (!emailCodeConfigured(env, deps)) {
    return json({ error: 'Email sign-in is temporarily unavailable. Please try again soon.' }, 503);
  }
  if (!validTurnstileToken(body.token)) return json({ error: 'Please complete the verification.' }, 422);
  try {
    if (!await verifyTurnstile(request, env, body.token, 'portal-login', deps.verifyFetch)) {
      return json({ error: 'Verification expired or failed. Please try again.' }, 403);
    }
  } catch {
    return json({ error: 'Verification is unavailable. Please try again.' }, 503);
  }
  const mailboxLimited = await limitRequest(env, `mbox:${canonicalEmail}`, nowMs);
  if (mailboxLimited) return mailboxLimited;

  const code = String((deps.generateCode ?? defaultGenerateCode)());
  if (!isValidLoginCode(code)) throw new Error('Invalid generated sign-in code.');
  const id = crypto.randomUUID();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + LOGIN_CODE_TTL_MS).toISOString();
  const codeHash = await hashLoginCode(canonicalEmail, code, env.LOGIN_CODE_PEPPER);
  const nonce = defaultGenerateToken(16);
  const nonceHash = await hashLoginNonce(nonce, env.LOGIN_CODE_PEPPER);
  const clientHash = await hashClientKey(clientKey, env.LOGIN_CODE_PEPPER);
  const clientCap = dailyCodeCap(env.PORTAL_CLIENT_DAILY_CODE_CAP, 20);
  const globalCap = Math.min(dailyCodeCap(env.PORTAL_DAILY_CODE_CAP, 500), 2500);
  const knownGlobalCap = Math.min(
    dailyCodeCap(env.PORTAL_KNOWN_DAILY_CODE_CAP, DEFAULT_KNOWN_DAILY_CODE_CAP),
    MAX_KNOWN_DAILY_CODE_CAP,
  );
  const windowStart = new Date(nowMs - LOGIN_CODE_RATE_WINDOW_MS).toISOString();
  const dayStart = new Date(nowMs - DAY_MS).toISOString();
  // Every code has the same TTL, so this cutoff counts sends across the entire past day.
  const dailyExpiryCutoff = new Date(nowMs - DAY_MS + LOGIN_CODE_TTL_MS).toISOString();
  const db = env.WAITLIST_DB;
  const [insert, expire, dailyUsage] = await db.batch([
    db.prepare(
      `INSERT INTO login_codes (id, email, canonical_email, code_hash, created_at, expires_at, attempts, consumed_at, client_hash, nonce_hash, is_known_account)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, 0, NULL, ?7, ?8,
              CASE WHEN EXISTS (SELECT 1 FROM users WHERE canonical_email = ?3)
                     OR EXISTS (SELECT 1 FROM entitlements WHERE canonical_email = ?3 AND revoked_at IS NULL)
                   THEN 1 ELSE 0 END
       WHERE (SELECT COUNT(*) < ?10 AND COUNT(CASE WHEN client_hash = ?7 THEN 1 END) < ?11
              FROM login_codes WHERE canonical_email = ?3 AND created_at >= ?9)
         AND (SELECT COUNT(*) FROM login_codes WHERE client_hash = ?7 AND created_at >= ?12) < ?13
         AND (
           CASE WHEN EXISTS (SELECT 1 FROM users WHERE canonical_email = ?3)
                  OR EXISTS (SELECT 1 FROM entitlements WHERE canonical_email = ?3 AND revoked_at IS NULL)
                THEN (SELECT COUNT(*) FROM login_codes WHERE is_known_account = 1 AND expires_at >= ?14) < ?16
                ELSE (SELECT COUNT(*) FROM login_codes WHERE is_known_account = 0 AND expires_at >= ?14) < ?15
           END
         )`,
    ).bind(id, email, canonicalEmail, codeHash, createdAt, expiresAt, clientHash, nonceHash,
      windowStart, LOGIN_CODE_MAILBOX_MAX_PER_WINDOW, LOGIN_CODE_MAX_PER_WINDOW, dayStart, clientCap,
      dailyExpiryCutoff, globalCap, knownGlobalCap),
    // A successful resend supersedes only this client's challenge for this mailbox.
    db.prepare(
      `UPDATE login_codes SET consumed_at = ?1
       WHERE canonical_email = ?2 AND client_hash = ?3 AND consumed_at IS NULL AND id <> ?4
         AND EXISTS (SELECT 1 FROM login_codes WHERE id = ?4)`,
    ).bind(createdAt, canonicalEmail, clientHash, id),
    db.prepare(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM users WHERE canonical_email = ?5)
                     OR EXISTS (SELECT 1 FROM entitlements WHERE canonical_email = ?5 AND revoked_at IS NULL)
                   THEN 1 ELSE 0 END AS known_mailbox,
              CASE WHEN EXISTS (SELECT 1 FROM users WHERE canonical_email = ?5)
                     OR EXISTS (SELECT 1 FROM entitlements WHERE canonical_email = ?5 AND revoked_at IS NULL)
                   THEN (SELECT COUNT(*) FROM login_codes WHERE is_known_account = 1 AND expires_at >= ?1)
                   ELSE (SELECT COUNT(*) FROM login_codes WHERE is_known_account = 0 AND expires_at >= ?1)
              END AS sends,
              CASE WHEN NOT EXISTS (SELECT 1 FROM login_codes WHERE id = ?2) THEN
                (SELECT COUNT(*) FROM login_codes WHERE client_hash = ?3 AND created_at >= ?4)
              END AS rejected_client_sends`,
    ).bind(dailyExpiryCutoff, id, clientHash, dayStart, canonicalEmail),
  ]);
  if (insert?.success !== true || expire?.success !== true || dailyUsage?.success !== true) throw new Error('Unable to issue sign-in code.');
  const usage = dailyUsage.results[0];
  const isKnown = usage.known_mailbox === 1;
  const activeGlobalCap = isKnown ? knownGlobalCap : globalCap;
  if (insert.meta?.changes === 0) {
    if (usage.sends >= activeGlobalCap || usage.rejected_client_sends >= clientCap) {
      return json({ code: 'RATE_LIMITED', error: 'A daily sign-in code limit has been reached. Please try again later.' }, 429);
    }
    return json({ code: 'RATE_LIMITED', error: 'Too many sign-in codes requested. Please wait before trying again.' },
      429, { 'Retry-After': String(LOGIN_CODE_RATE_WINDOW_MS / 1000) });
  }
  if (insert.meta?.changes !== 1) throw new Error('Unconfirmed sign-in code insert.');

  const sends = usage.sends;
  if (!isKnown && sends === Math.ceil(globalCap * 0.8)) {
    console.warn({ event: 'portal_daily_code_cap_warning', sends, cap: globalCap });
  } else if (isKnown && sends === Math.ceil(knownGlobalCap * 0.8)) {
    console.warn({ event: 'portal_known_daily_code_cap_warning', sends, cap: knownGlobalCap });
  }

  try {
    const sendMail = deps.sendMail ?? defaultSendMail;
    await sendMail({
      to: canonicalEmail, code, expiresAt, request, env, mailFetch: deps.mailFetch,
      subject: 'Your Dockingbird sign-in code',
      text: `Your Dockingbird sign-in code is: ${code}\n\nThis code expires in 15 minutes. If you did not request this code, you can ignore this email.`,
    });
  } catch (error) {
    await db.prepare('UPDATE login_codes SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').bind(createdAt, id).run();
    if (error?.code === 'E_RECIPIENT_PLAN_RESTRICTED') {
      return json({ error: 'Email sign-in is unavailable for this address. Please contact support.' }, 503);
    }
    if (error?.code === 'E_DAILY_LIMIT_EXCEEDED') {
      return json({ error: 'Email delivery is temporarily paused. Please try again later.' }, 503);
    }
    return json({ error: 'Unable to send sign-in code. Please try again.' }, 503);
  }
  return json({ ok: true, expiresAt, destination: canonicalEmail }, 200, { 'Set-Cookie': buildLoginCookie(nonce) });
}

function invalidCode() {
  return json({ error: 'Invalid or expired sign-in code.' }, 401);
}

// Only a code issued before nonce binding can use the temporary cookie-free path.
async function findVerificationCode(db, canonicalEmail, nonceHash, nowIso) {
  if (nonceHash) {
    return db.prepare(
      `SELECT id, nonce_hash FROM login_codes WHERE nonce_hash = ?1
       AND canonical_email = ?2 AND consumed_at IS NULL AND expires_at > ?3
       ORDER BY created_at DESC LIMIT 1`,
    ).bind(nonceHash, canonicalEmail, nowIso).first();
  }
  return db.prepare(
    `SELECT id, nonce_hash FROM login_codes WHERE canonical_email = ?1 AND nonce_hash IS NULL
     AND consumed_at IS NULL AND expires_at > ?2 ORDER BY created_at DESC LIMIT 1`,
  ).bind(canonicalEmail, nowIso).first();
}

// Count reservations at verification time so switching networks charges the submitting client.
// Exempt a fresh nonce with zero recorded failures from the mailbox-wide backstop so distributed
// attacker guesses cannot lock out a customer verifying their own newly issued code.
const ATTEMPTS_WITHIN_LIMIT = `
  SELECT
    (SELECT COUNT(*) < ?7 AND COUNT(CASE WHEN created_at >= ?5 THEN 1 END) < ?6
     FROM login_failures WHERE canonical_email = ?1 AND client_hash = ?2 AND created_at >= ?4)
    AND (?3 IS NULL OR
      (SELECT COUNT(*) < ?7 AND COUNT(CASE WHEN created_at >= ?5 THEN 1 END) < ?6
       FROM login_failures WHERE canonical_email = ?1 AND nonce_hash = ?3 AND created_at >= ?4))
    AND (
      (?3 IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM login_failures
        WHERE canonical_email = ?1 AND nonce_hash = ?3 AND nonce_hash IS NOT NULL AND created_at >= ?4
      ))
      OR (SELECT COUNT(*) < ?8 FROM login_failures WHERE canonical_email = ?1 AND created_at >= ?4)
    ) AS allowed`;

const ATTEMPTS_LIMIT_STATUS = `
  SELECT
    (SELECT COUNT(*) < ?7 AND COUNT(CASE WHEN created_at >= ?5 THEN 1 END) < ?6
     FROM login_failures WHERE canonical_email = ?1 AND client_hash = ?2 AND created_at >= ?4) AS client_allowed,
    (?3 IS NULL OR
      (SELECT COUNT(*) < ?7 AND COUNT(CASE WHEN created_at >= ?5 THEN 1 END) < ?6
       FROM login_failures WHERE canonical_email = ?1 AND nonce_hash = ?3 AND created_at >= ?4)) AS nonce_allowed,
    (
      (?3 IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM login_failures
        WHERE canonical_email = ?1 AND nonce_hash = ?3 AND nonce_hash IS NOT NULL AND created_at >= ?4
      ))
      OR (SELECT COUNT(*) < ?8 FROM login_failures WHERE canonical_email = ?1 AND created_at >= ?4)
    ) AS mailbox_allowed,
    EXISTS (
      SELECT 1 FROM login_codes
      WHERE id = ?9 AND consumed_at IS NULL AND expires_at > ?10 AND attempts >= ?11
    ) AS code_exhausted`;

async function handleVerifyCode(request, env, deps, nowMs, body, canonicalEmail, clientKey) {
  const db = env?.WAITLIST_DB;
  if (!db || !validPepper(env.LOGIN_CODE_PEPPER)) {
    return json({ error: 'Sign-in is temporarily unavailable. Please try again soon.' }, 503);
  }
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!isValidLoginCode(code)) return json({ error: `Please enter the ${LOGIN_CODE_DIGITS}-digit sign-in code.` }, 422);
  const displayName = body.displayName ?? body.display_name;
  if (!validDisplayName(displayName)) return json({ error: 'Invalid display name.' }, 422);

  const nowIso = new Date(nowMs).toISOString();
  const dayStart = new Date(nowMs - DAY_MS).toISOString();
  const hourStart = new Date(nowMs - HOUR_MS).toISOString();
  const nonce = parseCookie(request.headers.get('Cookie'), LOGIN_COOKIE_NAME);
  const nonceHash = nonce ? await hashLoginNonce(nonce, env.LOGIN_CODE_PEPPER) : null;
  const candidate = await findVerificationCode(db, canonicalEmail, nonceHash, nowIso);
  if (!candidate) return invalidCode();

  const clientHash = await hashClientKey(clientKey, env.LOGIN_CODE_PEPPER);
  const limits = [canonicalEmail, clientHash, candidate.nonce_hash, dayStart, hourStart,
    MAX_HOURLY_FAILURES, MAX_DAILY_FAILURES, MAX_MAILBOX_DAILY_FAILURES];
  const attemptId = crypto.randomUUID();
  const [charge, reservation] = await db.batch([
    db.prepare(
      `INSERT INTO login_failures(id, canonical_email, client_hash, nonce_hash, created_at)
       SELECT ?9, ?1, ?2, ?3, ?10 WHERE EXISTS (
         SELECT 1 FROM login_codes WHERE id = ?11 AND consumed_at IS NULL AND expires_at > ?10 AND attempts < ?12
       ) AND (${ATTEMPTS_WITHIN_LIMIT})`,
    ).bind(...limits, attemptId, nowIso, candidate.id, MAX_LOGIN_CODE_ATTEMPTS),
    db.prepare(
      `UPDATE login_codes SET attempts = attempts + 1
       WHERE id = ?1 AND EXISTS (SELECT 1 FROM login_failures WHERE id = ?2) RETURNING id, code_hash`,
    ).bind(candidate.id, attemptId),
  ]);
  if (!charge.success || !reservation.success) throw new Error('Unable to reserve verification attempt.');
  if (charge.meta?.changes === 0) {
    const threshold = await db.prepare(ATTEMPTS_LIMIT_STATUS)
      .bind(...limits, candidate.id, nowIso, MAX_LOGIN_CODE_ATTEMPTS).first();
    if (threshold?.client_allowed === 0) {
      return json({ code: 'RATE_LIMITED', error: 'Too many failed verification attempts. Please try again later.' }, 429);
    }
    if (threshold?.nonce_allowed === 0 || threshold?.mailbox_allowed === 0 || threshold?.code_exhausted === 1) {
      return json({ code: 'CODE_LOCKED', error: 'This sign-in code can no longer be used. Request a new code to continue.' }, 429);
    }
    return invalidCode();
  }
  const row = reservation.results?.[0];
  if (charge.meta?.changes !== 1 || reservation.meta?.changes !== 1 || row?.id !== candidate.id) return invalidCode();
  const digest = await hashLoginCode(canonicalEmail, code, env.LOGIN_CODE_PEPPER);
  if (!await constantTimeEqual(row.code_hash, digest)) return invalidCode();
  const [consumed] = await db.batch([
    db.prepare(
      `UPDATE login_codes SET consumed_at = ?1, attempts = attempts - 1
       WHERE id = ?2 AND consumed_at IS NULL RETURNING id`,
    ).bind(nowIso, candidate.id),
    db.prepare('DELETE FROM login_failures WHERE id = ?').bind(attemptId),
  ]);
  if (consumed?.success !== true || consumed.meta?.changes !== 1 || consumed.results?.[0]?.id !== candidate.id) {
    return invalidCode();
  }

  const user = await ensureUserByEmail(db, canonicalEmail, { displayName, markLogin: true, nowIso });
  const rawToken = String((deps.generateToken ?? defaultGenerateToken)());
  const tokenHash = await hashSessionToken(rawToken);
  const expiresAt = new Date(nowMs + SESSION_TTL_MS).toISOString();
  const sessionInsert = await db.prepare(
    `INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at, revoked_at)
     VALUES (?, ?, ?, ?, NULL)`,
  ).bind(tokenHash, user.id, nowIso, expiresAt).run();
  if (sessionInsert?.success !== true || sessionInsert.meta?.changes !== 1) throw new Error('Unable to create session.');
  return clearLoginCookie(json({
    ok: true, user: formatUser(user), session: { createdAt: nowIso, expiresAt, authMethod: 'cookie' },
  }, 200, { 'Set-Cookie': buildSessionCookie(rawToken) }));
}

export async function pruneExpiredPortalRecords(db, nowMs = Date.now()) {
  return db.batch([
    db.prepare('DELETE FROM login_codes WHERE expires_at < ?').bind(new Date(nowMs - DAY_MS).toISOString()),
    db.prepare('DELETE FROM auth_sessions WHERE expires_at < ?').bind(new Date(nowMs).toISOString()),
    db.prepare('DELETE FROM login_failures WHERE created_at < ?').bind(new Date(nowMs - DAY_MS).toISOString()),
  ]);
}

async function handleLogout(request, env, nowMs) {
  const rawToken = parseCookie(request.headers.get('Cookie'), SESSION_COOKIE_NAME);
  const headers = { 'Set-Cookie': buildClearedSessionCookie() };
  if (rawToken) {
    try {
      const tokenHash = await hashSessionToken(rawToken);
      const result = await env.WAITLIST_DB.prepare(
        'UPDATE auth_sessions SET revoked_at = ?1, expires_at = ?1 WHERE token_hash = ?2 AND revoked_at IS NULL',
      ).bind(new Date(nowMs).toISOString(), tokenHash).run();
      if (result?.success !== true) throw new Error('Unable to revoke session.');
    } catch {
      return clearLoginCookie(json({ error: 'Unable to sign out right now. Please try again.' }, 503, headers));
    }
  }
  return clearLoginCookie(json({ ok: true }, 200, headers));
}

const ROUTES = new Map([
  ['/api/portal/config', 'GET'],
  ['/api/portal/auth/request-code', 'POST'],
  ['/api/portal/auth/verify', 'POST'],
  ['/api/portal/auth/verify-code', 'POST'],
  ['/api/portal/auth/logout', 'POST'],
  ['/api/portal/session', 'GET'],
  ['/api/portal/me', 'GET'],
  ['/api/portal/license', 'GET'],
  ['/api/portal/license/claim', 'POST'],
  ['/api/portal/license/rekey', 'POST'],
  ['/api/portal/license/activations/release', 'POST'],
]);

async function routePortalRequest(request, env, deps) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = ROUTES.get(path);
  if (!method) return json({ error: 'Not found.' }, 404);
  if (request.method !== method) return json({ error: 'Method not allowed.' }, 405, { Allow: method });
  const nowMs = deps.now ? deps.now() : Date.now();
  if (path === '/api/portal/config') return handleConfig(env, deps, nowMs);
  let body = {};
  let clientKey;
  if (method === 'POST') {
    const originError = checkSameOrigin(request, url);
    if (originError) return originError;
    if (path === '/api/portal/auth/logout') return handleLogout(request, env, nowMs);
    if (path.startsWith('/api/portal/auth/')) {
      clientKey = clientBudgetKey(request.headers.get('CF-Connecting-IP'));
      const limited = await limitRequest(env, `ip:${clientKey}`, nowMs);
      if (limited) return limited;
    }
    const optional = path === '/api/portal/license/claim' || path === '/api/portal/license/rekey';
    const parsed = await readJsonBody(request, { optional });
    if (parsed.error) return parsed.error;
    body = parsed.data;
  }
  if (path.startsWith('/api/portal/auth/')) {
    const email = normalizeEmail(body.email);
    const canonicalEmail = canonicalizeEmail(email);
    if (!canonicalEmail) return json({ error: 'Please enter a valid email address.' }, 422);
    if (path === '/api/portal/auth/request-code') return handleRequestCode(request, env, deps, nowMs, body, email, canonicalEmail, clientKey);
    return handleVerifyCode(request, env, deps, nowMs, body, canonicalEmail, clientKey);
  }
  const auth = await authenticateRequest(request, env, deps, nowMs);
  if (auth?.error) return auth.error;
  if (!auth) return json({ error: 'Authentication required.' }, 401);
  if (path === '/api/portal/me' || path === '/api/portal/session') {
    return json({
      user: formatUser(auth.user),
      session: {
        createdAt: auth.session?.createdAt ?? null,
        expiresAt: auth.session?.expiresAt ?? null,
        authMethod: auth.session.authMethod,
      },
    });
  }
  const limited = await limitRequest(env, `user:${auth.user.id}`, nowMs);
  if (limited) return limited;
  if (typeof env?.PORTAL_AUTHORITY_LIMITER?.limit !== 'function') {
    return json({ error: 'Service temporarily unavailable.' }, 503);
  }
  const beforeAuthorityRead = () => limitAuthority(env, 'authority:read', nowMs);
  const beforeAuthorityWrite = () => limitAuthority(env, 'authority:write', nowMs);
  async function emailLicenseKey(key) {
    try {
      const sendMail = deps.sendMail ?? defaultSendMail;
      await sendMail({
        to: auth.user.canonical_email, env, mailFetch: deps.mailFetch,
        subject: 'Your Dockingbird license key',
        text: `Your Dockingbird license key is\n\n${key}\n\nSave your key in a password manager. For installation instructions, open your Dockingbird account at https://dockingbird.zeus.fyi/account/.`,
      });
      return true;
    } catch {
      // Issuance has already succeeded. Preserve the one-time key for the browser.
      return false;
    }
  }
  return handleCustomerLicense({
    emailLicenseKey: body.emailKey === true ? emailLicenseKey : undefined,
    path, request, env, deps, auth, nowMs, body, beforeAuthorityRead, beforeAuthorityWrite,
  });
}

export async function handlePortalRequest(request, env, deps = {}) {
  try {
    return await routePortalRequest(request, env, deps);
  } catch {
    return json({ error: 'Service temporarily unavailable.' }, 503);
  }
}

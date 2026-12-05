import { handlePortalRequest, normalizeEmail, pruneExpiredPortalRecords } from './portal.mjs';
import { verifyTurnstile } from './turnstile.mjs';

export { normalizeEmail };

const MAX_REQUEST_BYTES = 4096;
const MAX_TOKEN_LENGTH = 2048;
const CONSENT_VERSION = 'early-access-v1';
const UNAVAILABLE = 'The waitlist is temporarily unavailable. Please try again soon.';
const PORTAL_CSP = [
  "default-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self' https://challenges.cloudflare.com",
  "frame-src https://challenges.cloudflare.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');
const ANALYTICS_SCRIPT_HASH = 'sha256-jYHg7tXSuuVUqjy+JeRT8vyG97+Spkw5IFHdQEBbmrw=';
const SECURITY_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': [
    "default-src 'self'",
    `script-src 'self' '${ANALYTICS_SCRIPT_HASH}' https://challenges.cloudflare.com https://www.googletagmanager.com`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https://www.googletagmanager.com https://*.google-analytics.com",
    "connect-src 'self' https://challenges.cloudflare.com https://www.googletagmanager.com https://*.google-analytics.com https://*.google.com",
    "frame-src https://challenges.cloudflare.com https://www.googletagmanager.com",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
};

function json(body, status = 200, extraHeaders = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...extraHeaders } });
}

function configured(env) {
  return Boolean(env.WAITLIST_DB && env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY);
}

function isPortalPath(pathname) {
  // Static Assets decodes path components and resolves directory-index aliases.
  let path = pathname;
  try { path = decodeURIComponent(path); } catch { /* Keep the original path on invalid encoding. */ }
  const canonical = new URL('https://site.invalid/' + path.replace(/[\\/]+/g, '/').replace(/^\/+/, '')).pathname;
  return /^\/(?:account(?:\.html)?|api\/portal)(?:\/|$)/i.test(canonical);
}

async function readBody(request) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  let length = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_REQUEST_BYTES) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { return null; }
}

async function signup(request, env, verifyFetch) {
  const url = new URL(request.url);
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405, { Allow: 'POST' });
  if (request.headers.get('Origin') !== url.origin) return json({ error: 'Please submit from the Dockingbird website.' }, 403);
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) return json({ error: 'Invalid request format.' }, 415);
  if (!configured(env)) return json({ error: UNAVAILABLE }, 503);
  const body = await readBody(request);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Invalid signup. Please try again.' }, 400);
  const email = normalizeEmail(body.email);
  if (!email) return json({ error: 'Please enter a valid email address.' }, 422);
  if (body.consent !== true || typeof body.website !== 'string' || body.website !== '') return json({ error: 'Invalid signup. Please try again.' }, 422);
  if (typeof body.token !== 'string' || !body.token || body.token.length > MAX_TOKEN_LENGTH) return json({ error: 'Please complete the verification.' }, 422);
  let verification;
  try {
    verification = await verifyTurnstile(request, env, body.token, 'waitlist', verifyFetch);
  } catch { return json({ error: 'Verification is unavailable. Please try again.' }, 503); }
  if (!verification) return json({ error: 'Verification expired or failed. Please try again.' }, 403);
  try {
    const result = await env.WAITLIST_DB.prepare('INSERT INTO waitlist (email, created_at, consent_version, source) VALUES (?, ?, ?, ?) ON CONFLICT(email) DO NOTHING')
      .bind(email, new Date().toISOString(), CONSENT_VERSION, 'dockingbird-product-page').run();
    if (result.success !== true) return json({ error: 'We couldn’t save your email. Please try again.' }, 503);
  } catch { return json({ error: 'We couldn’t save your email. Please try again.' }, 503); }
  return json({ ok: true });
}

async function routeRequest(pathname, request, env, deps) {
  if (pathname === '/api/waitlist/config') {
    if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405, { Allow: 'GET' });
    return json({ ready: configured(env), siteKey: configured(env) ? env.TURNSTILE_SITE_KEY : null });
  }
  if (pathname === '/api/waitlist') return signup(request, env, deps.verifyFetch);
  if (pathname === '/api/portal' || pathname.startsWith('/api/portal/')) return handlePortalRequest(request, env, deps);
  if (pathname.startsWith('/api/')) return json({ error: 'Not found.' }, 404);
  return env.ASSETS.fetch(request);
}

export async function handleRequest(request, env, depsOrVerifyFetch = fetch) {
  const deps = typeof depsOrVerifyFetch === 'function' ? { verifyFetch: depsOrVerifyFetch } : depsOrVerifyFetch || {};
  const { pathname } = new URL(request.url);
  let response;
  try {
    response = await routeRequest(pathname, request, env, deps);
  } catch {
    console.error('Dockingbird request failed.');
    response = json({ error: 'Service temporarily unavailable.' }, 503);
  }
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.set(key, value);
  if (isPortalPath(pathname)) headers.set('Content-Security-Policy', PORTAL_CSP);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export default {
  fetch: (request, env) => handleRequest(request, env),
  scheduled(event, env, ctx) {
    ctx.waitUntil(pruneExpiredPortalRecords(env.WAITLIST_DB, event.scheduledTime));
  },
};

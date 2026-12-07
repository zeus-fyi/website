import { handlePortalRequest, normalizeEmail, pruneExpiredPortalRecords } from './portal.mjs';

export { normalizeEmail };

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

function isPortalPath(pathname) {
  // Static Assets decodes path components and resolves directory-index aliases.
  let path = pathname;
  try { path = decodeURIComponent(path); } catch { /* Keep the original path on invalid encoding. */ }
  const canonical = new URL('https://site.invalid/' + path.replace(/[\\/]+/g, '/').replace(/^\/+/, '')).pathname;
  return /^\/(?:account(?:\.html)?|api\/portal)(?:\/|$)/i.test(canonical);
}

async function routeRequest(pathname, request, env, deps) {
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

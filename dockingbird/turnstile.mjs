const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const VERIFY_TIMEOUT_MS = 10_000;

export function validTurnstileToken(token) {
  return typeof token === 'string' && token.length > 0 && token.length <= 2048;
}

export async function verifyTurnstile(request, env, token, action, verifyFetch = fetch) {
  if (!validTurnstileToken(token)) return false;
  const response = await verifyFetch(SITEVERIFY_URL, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: env.TURNSTILE_SECRET_KEY,
      response: token,
      remoteip: request.headers.get('CF-Connecting-IP') || undefined,
    }),
    signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Turnstile verification unavailable.');
  }
  const result = await response.json();
  return result?.success === true && result.hostname === new URL(request.url).hostname && result.action === action;
}

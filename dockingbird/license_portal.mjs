export const DEFAULT_AUTHORITY_URL = 'https://license.zeus.fyi';
export const PORTAL_PATH = '/_portal';
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_RETRY_AFTER_SECONDS = 86_400;

function parseRetryAfterSeconds(headerValue) {
  if (typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  if (!/^[1-9]\d{0,5}$/.test(trimmed)) return null;
  const seconds = Number(trimmed);
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= MAX_RETRY_AFTER_SECONDS ? String(seconds) : null;
}

export class PortalAuthorityError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'PortalAuthorityError';
    this.code = code;
    this.status = status;
  }
}

export function normalizeAuthorityUrl(baseUrl) {
  const raw = typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : DEFAULT_AUTHORITY_URL;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new PortalAuthorityError('AUTHORITY_CONFIG_INVALID', 503, 'License authority URL is invalid.');
  }
  const isLocalHttp = parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new PortalAuthorityError('AUTHORITY_CONFIG_INVALID', 503, 'License authority URL must use HTTPS.');
  }
  if (parsed.username || parsed.password) {
    throw new PortalAuthorityError('AUTHORITY_CONFIG_INVALID', 503, 'License authority URL must not contain credentials.');
  }
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${basePath}`;
}

async function readBoundedResponseText(response, maxBytes) {
  const contentLength = response.headers?.get?.('content-length');
  if (contentLength !== null && contentLength !== undefined && contentLength !== '') {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      if (response.body?.cancel) {
        try { await response.body.cancel(); } catch { /* ignore cancel error */ }
      }
      throw new PortalAuthorityError(
        'AUTHORITY_RESPONSE_TOO_LARGE',
        502,
        'License authority response exceeded size limit.',
      );
    }
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    const encoded = new TextEncoder().encode(text);
    if (encoded.byteLength > maxBytes) {
      throw new PortalAuthorityError(
        'AUTHORITY_RESPONSE_TOO_LARGE',
        502,
        'License authority response exceeded size limit.',
      );
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new PortalAuthorityError(
          'AUTHORITY_RESPONSE_TOO_LARGE',
          502,
          'License authority response exceeded size limit.',
        );
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function callPortal(config, payload) {
  if (!isPlainObject(config)) {
    throw new PortalAuthorityError('AUTHORITY_CONFIG_MISSING', 503, 'License authority configuration is missing.');
  }
  const token = typeof config.token === 'string' ? config.token.trim() : '';
  if (!token) {
    throw new PortalAuthorityError('AUTHORITY_CONFIG_MISSING', 503, 'License authority token is not configured.');
  }
  const baseUrl = normalizeAuthorityUrl(config.baseUrl);
  const endpoint = `${baseUrl}${PORTAL_PATH}`;
  const fetchFn = typeof config.fetchFn === 'function' ? config.fetchFn : fetch;
  const timeoutMs = Number.isInteger(config.timeoutMs) && config.timeoutMs > 0
    ? config.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const maxResponseBytes = Number.isInteger(config.maxResponseBytes) && config.maxResponseBytes > 0
    ? config.maxResponseBytes
    : DEFAULT_MAX_RESPONSE_BYTES;

  let response;
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new PortalAuthorityError('AUTHORITY_TIMEOUT', 504, 'License authority request timed out.');
    }
    throw new PortalAuthorityError('AUTHORITY_UNAVAILABLE', 503, 'License authority is unavailable.');
  }

  if (response.status >= 300 && response.status < 400) {
    try { await response.body?.cancel(); } catch { /* The redirect is rejected even if cancellation fails. */ }
    throw new PortalAuthorityError('AUTHORITY_UNAVAILABLE', 503, 'License authority redirected the request.');
  }

  let rawText;
  try {
    rawText = await readBoundedResponseText(response, maxResponseBytes);
  } catch (error) {
    if (error instanceof PortalAuthorityError) throw error;
    throw new PortalAuthorityError('AUTHORITY_UNAVAILABLE', 503, 'Could not read license authority response.');
  }
  let data = null;
  if (rawText.length > 0) {
    try {
      data = JSON.parse(rawText);
    } catch {
      if (response.ok) {
        throw new PortalAuthorityError(
          'AUTHORITY_RESPONSE_INVALID',
          502,
          'License authority returned invalid JSON.',
        );
      }
    }
  }

  if (!response.ok) {
    const raw = data?.code;
    const code = typeof raw === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(raw) ? raw : 'AUTHORITY_ERROR';
    const error = new PortalAuthorityError(code, response.status, `License authority returned HTTP ${response.status}.`);
    const retryAfter = parseRetryAfterSeconds(response.headers?.get?.('retry-after'));
    if (retryAfter !== null) {
      error.retryAfter = retryAfter;
    }
    if (
      (code === 'REQUEST_KEY_CONFLICT' || (response.status === 409 && code === 'REQUEST_INVALID'))
      && typeof data?.license_id === 'string'
    ) {
      error.licenseId = data.license_id;
    }
    throw error;
  }

  if (!isPlainObject(data)) {
    throw new PortalAuthorityError(
      'AUTHORITY_RESPONSE_INVALID',
      502,
      'License authority returned an unexpected response shape.',
    );
  }

  return data;
}

export async function issueLicense(config, params) {
  if (!isPlainObject(params)) {
    throw new PortalAuthorityError('REQUEST_INVALID', 400, 'Issue parameters must be an object.');
  }
  const payload = {
    op: 'issue',
    product: params.product ?? 'dockingbird',
    customer: params.customer,
    plan: params.plan ?? 'standard',
    seats: params.seats ?? 1,
    computers_per_seat: params.computers_per_seat ?? 3,
    term_end: params.term_end ?? null,
    on_expiry: params.on_expiry ?? 'refuse_starts',
    features: params.features ?? [],
    limits: params.limits ?? {},
    provider: params.provider ?? 'website',
    provider_ref: params.provider_ref,
    request_key: params.request_key,
    actor: params.actor ?? 'website:portal',
  };
  const data = await callPortal(config, payload);
  if (data.already_issued === true && data.key === null && data.license_id == null && data.license == null) return data;
  const validKey = data.already_issued === true ? data.key === null : typeof data.key === 'string' && data.key.length > 0;
  if (typeof data.license_id !== 'string' || !data.license_id || !validKey) {
    throw new PortalAuthorityError(
      'AUTHORITY_RESPONSE_INVALID',
      502,
      'License authority issue response was incomplete.',
    );
  }
  return data;
}

export async function getLicense(config, params) {
  if (!isPlainObject(params)) {
    throw new PortalAuthorityError('REQUEST_INVALID', 400, 'License lookup parameters must be an object.');
  }
  const actor = params.actor ?? 'website:portal';
  let payload;
  if (typeof params.license_id === 'string' && params.license_id) {
    payload = { op: 'license-get', license_id: params.license_id, actor };
  } else if (typeof params.provider_ref === 'string' && params.provider_ref) {
    payload = {
      op: 'license-get',
      provider: params.provider ?? 'website',
      provider_ref: params.provider_ref,
      actor,
    };
    if (Number.isSafeInteger(params.offset) && params.offset >= 0) {
      payload.offset = params.offset;
    }
    if (Number.isSafeInteger(params.limit) && params.limit >= 1) {
      payload.limit = params.limit;
    }
  } else {
    throw new PortalAuthorityError('REQUEST_INVALID', 400, 'Either license_id or provider_ref is required.');
  }
  const data = await callPortal(config, payload);
  const emptyTailPage = Number.isSafeInteger(payload.offset) && payload.offset > 0
    && data.license == null && Array.isArray(data.licenses) && data.licenses.length === 0;
  if (!emptyTailPage && !isPlainObject(data.license)) {
    throw new PortalAuthorityError(
      'AUTHORITY_RESPONSE_INVALID',
      502,
      'License authority get response was missing license details.',
    );
  }
  if (
    data.licenses !== undefined
    && (!Array.isArray(data.licenses) || !data.licenses.every(item => isPlainObject(item) && isPlainObject(item.license)))
  ) {
    throw new PortalAuthorityError(
      'AUTHORITY_RESPONSE_INVALID',
      502,
      'License authority get response contained an invalid licenses list.',
    );
  }
  if (
    data.next_offset !== undefined
    && data.next_offset !== null
    && (!Number.isSafeInteger(data.next_offset) || data.next_offset < 0)
  ) {
    throw new PortalAuthorityError(
      'AUTHORITY_RESPONSE_INVALID',
      502,
      'License authority get response contained an invalid pagination offset.',
    );
  }
  return data;
}

export async function releaseActivation(config, params) {
  if (
    !isPlainObject(params)
    || typeof params.license_id !== 'string'
    || !params.license_id
    || typeof params.activation_id !== 'string'
    || !params.activation_id
  ) {
    throw new PortalAuthorityError(
      'REQUEST_INVALID',
      400,
      'license_id and activation_id are required to release an activation.',
    );
  }
  const payload = {
    op: 'activation-release',
    license_id: params.license_id,
    activation_id: params.activation_id,
    actor: params.actor ?? 'website:portal',
  };
  if (Array.isArray(params.expected_provider_refs) && params.expected_provider_refs.length > 0) {
    payload.expected_provider_refs = params.expected_provider_refs;
  }
  const data = await callPortal(config, payload);
  if (typeof data.released !== 'boolean') {
    throw new PortalAuthorityError(
      'AUTHORITY_RESPONSE_INVALID',
      502,
      'License authority activation release response was incomplete.',
    );
  }
  return data;
}

export async function rekeyLicense(config, params) {
  if (!isPlainObject(params) || typeof params.license_id !== 'string' || !params.license_id) {
    throw new PortalAuthorityError('REQUEST_INVALID', 400, 'license_id is required to rekey a license.');
  }
  const payload = {
    op: 'rekey',
    license_id: params.license_id,
    release_activations: Boolean(params.release_activations),
    request_key: params.request_key,
    actor: params.actor ?? 'website:portal',
  };
  if (Array.isArray(params.expected_provider_refs) && params.expected_provider_refs.length > 0) {
    payload.expected_provider_refs = params.expected_provider_refs;
  }
  const data = await callPortal(config, payload);
  if (data.license_id !== params.license_id || typeof data.key !== 'string' || !data.key) {
    throw new PortalAuthorityError(
      'AUTHORITY_RESPONSE_INVALID',
      502,
      'License authority rekey response was incomplete.',
    );
  }
  return data;
}

export function createLicensePortalClient(config) {
  return {
    issueLicense: params => issueLicense(config, params),
    getLicense: params => getLicense(config, params),
    releaseActivation: params => releaseActivation(config, params),
    rekeyLicense: params => rekeyLicense(config, params),
  };
}

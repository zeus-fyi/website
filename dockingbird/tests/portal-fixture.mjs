import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { handleRequest } from '../worker.mjs';
import { SESSION_COOKIE_NAME, resetLimiterHealthState } from '../portal.mjs';

export const ORIGIN = 'https://dockingbird.zeus.fyi';
export const AUTHORITY_URL = 'https://license.zeus.fyi';
export const PORTAL_TOKEN = 'test-authority-portal-secret-token-0123456789';

// Batch statements run in one SQLite transaction, including RETURNING result sets.
export function createD1Mock(db, { beforeQuery, onResult } = {}) {
  function prepare(sql, values = []) {
    function execute() {
      const stmt = db.prepare(sql);
      const hasResults = stmt.columns().length > 0;
      const results = hasResults ? stmt.all(...values) : [];
      if (!hasResults) stmt.run(...values);
      const meta = db.prepare('SELECT changes() AS changes, last_insert_rowid() AS last_row_id').get();
      const result = { success: true, results, meta: { ...meta } };
      return onResult ? onResult(sql, result, values) : result;
    }
    async function run() {
      await beforeQuery?.(sql);
      return execute();
    }
    return {
      bind: (...next) => prepare(sql, next),
      execute, run, all: run,
      async first(column) {
        const [row] = (await run()).results;
        if (!row) return null;
        return column ? row[column] : row;
      },
    };
  }
  return {
    prepare,
    async batch(statements) {
      await beforeQuery?.('batch');
      db.exec('BEGIN');
      try {
        const results = statements.map(statement => statement.execute());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

export function createMockAuthority(expectedToken = PORTAL_TOKEN) {
  let seq = 0;
  const licenses = new Map();
  const byRequestKey = new Map();
  const activations = new Map(); // license_id -> Array<activation>
  const calls = [];

  function mintKey() {
    seq += 1;
    const tag = String(seq).padStart(5, '0');
    return `ZF-AAAAA-BBBBB-CCCCC-DDDDD-${tag}`;
  }

  function addActivation(licenseId, info = {}) {
    const list = activations.get(licenseId) ?? [];
    const id = info.activation_id ?? `act_${licenseId}_${list.length + 1}`;
    const record = {
      activation_id: id,
      computer_id: info.computer_id ?? `${String(list.length + 1).padStart(32, 'a')}`,
      label: info.label ?? `Mac-${list.length + 1}`,
      activated_at: info.activated_at ?? '2026-12-01T08:00:00.000Z',
      ...(info.created_at && { created_at: info.created_at }),
      last_seen_at: info.last_seen_at ?? '2026-12-01T08:05:00.000Z',
      released_at: info.released_at ?? null,
      token_hash: 'secret-internal-hash-must-be-stripped',
    };
    list.push(record);
    activations.set(licenseId, list);
    return record;
  }

  function entitlementSummary(lic) {
    const all = activations.get(lic.license_id) ?? [];
    const active = all.filter(a => !a.released_at);
    const computersMax = lic.seats * lic.computers_per_seat;
    return {
      seats: lic.seats,
      seats_held: active.length > 0 ? Math.min(lic.seats, Math.ceil(active.length / lic.computers_per_seat)) : 0,
      computers_per_seat: lic.computers_per_seat,
      computers_held: active.length,
      computers_max: computersMax,
      activeActivations: active,
      allActivations: all,
    };
  }

  async function portalFetch(url, options = {}) {
    assert.equal(url, `${AUTHORITY_URL}/_portal`);
    assert.equal(options.method, 'POST');
    const auth = options.headers?.Authorization ?? options.headers?.authorization;
    if (auth !== `Bearer ${expectedToken}`) {
      return new Response(null, { status: 404 });
    }
    const body = JSON.parse(options.body);
    calls.push(body);

    if (body.op === 'issue') {
      const previous = byRequestKey.get(body.request_key);
      if (previous) {
        if (previous.payload !== JSON.stringify(body)) {
          return Response.json({ code: 'REQUEST_INVALID' }, { status: 409 });
        }
        return Response.json({ license_id: previous.id, license: licenses.get(previous.id), already_issued: true, key: null });
      }
      seq += 1;
      const licenseId = `lic_${String(seq).padStart(4, '0')}`;
      const key = mintKey();
      const now = '2026-12-01T08:10:00.000Z';
      const lic = {
        license_id: licenseId,
        key_hash: 'internal-key-hash-must-not-leak',
        product: body.product,
        customer: body.customer,
        plan: body.plan,
        seat_unit: 'computer',
        seats: body.seats,
        computers_per_seat: body.computers_per_seat,
        features: body.features ?? [],
        limits: body.limits ?? {},
        status: 'active',
        term_end: body.term_end ?? null,
        on_expiry: body.on_expiry ?? 'refuse_starts',
        provider: body.provider,
        provider_ref: body.provider_ref,
        created_at: now,
        updated_at: now,
      };
      licenses.set(licenseId, lic);
      activations.set(licenseId, []);
      const responsePayload = { license_id: licenseId, key, license: lic };
      byRequestKey.set(body.request_key, { id: licenseId, payload: JSON.stringify(body) });
      return Response.json(responsePayload);
    }

    if (body.op === 'license-get') {
      if (body.license_id) {
        const lic = licenses.get(body.license_id) ?? null;
        if (!lic) {
          return Response.json({ code: 'KEY_UNKNOWN', message: 'License not found.' }, { status: 404 });
        }
        const summary = entitlementSummary(lic);
        return Response.json({
          license: lic,
          activations: summary.activeActivations,
          seats: summary.seats,
          seats_held: summary.seats_held,
          computers_per_seat: summary.computers_per_seat,
          computers_held: summary.computers_held,
          computers_max: summary.computers_max,
        });
      }
      if (body.provider && body.provider_ref) {
        const allMatching = [...licenses.values()]
          .filter(item => item.provider === body.provider && item.provider_ref === body.provider_ref)
          .sort(
            (a, b) =>
              (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1)
              || String(b.created_at ?? '').localeCompare(String(a.created_at ?? ''))
              || String(b.license_id ?? '').localeCompare(String(a.license_id ?? '')),
          );
        if (!allMatching.length) {
          return Response.json({ code: 'KEY_UNKNOWN', message: 'License not found.' }, { status: 404 });
        }
        const offset = Number.isSafeInteger(body.offset) && body.offset >= 0 ? body.offset : 0;
        const limit = Number.isSafeInteger(body.limit) && body.limit >= 1 ? Math.min(body.limit, 20) : 20;
        const page = allMatching.slice(offset, offset + limit);
        const totalCount = allMatching.length;
        const nextOffset = offset + page.length < totalCount ? offset + page.length : null;
        if (!page.length) {
          return Response.json({ licenses: [], total_count: totalCount, next_offset: null });
        }
        const list = page.map(item => {
          const summary = entitlementSummary(item);
          return {
            license: item,
            activations: summary.activeActivations,
            seats: summary.seats,
            seats_held: summary.seats_held,
            computers_per_seat: summary.computers_per_seat,
            computers_held: summary.computers_held,
            computers_max: summary.computers_max,
          };
        });
        return Response.json({
          ...list[0],
          licenses: list,
          total_count: totalCount,
          next_offset: nextOffset,
        });
      }
      return Response.json({ code: 'KEY_UNKNOWN', message: 'License not found.' }, { status: 404 });
    }

    if (body.op === 'activation-release') {
      const lic = licenses.get(body.license_id);
      if (!lic || lic.provider !== 'website') {
        return Response.json({ code: 'KEY_UNKNOWN', message: 'License not found.' }, { status: 404 });
      }
      if (Array.isArray(body.expected_provider_refs) && !body.expected_provider_refs.includes(lic.provider_ref)) {
        return Response.json({ code: 'KEY_UNKNOWN', message: 'License not found.' }, { status: 404 });
      }
      if (lic.status !== 'active') {
        return Response.json({ code: 'LICENSE_ENDED', message: 'License is not active.' }, { status: 410 });
      }
      const list = activations.get(lic.license_id) ?? [];
      const found = list.find(a => a.activation_id === body.activation_id);
      if (!found) {
        return Response.json({ code: 'ACTIVATION_UNKNOWN', message: 'Activation not found for license.' }, { status: 404 });
      }
      const already = Boolean(found.released_at);
      if (!already) {
        found.released_at = '2026-12-01T08:20:00.000Z';
      }
      return Response.json({
        license_id: lic.license_id,
        activation_id: found.activation_id,
        released: true,
        already,
      });
    }

    if (body.op === 'rekey') {
      const lic = licenses.get(body.license_id);
      if (!lic || lic.provider !== 'website') {
        return Response.json({ code: 'KEY_UNKNOWN', message: 'License not found.' }, { status: 404 });
      }
      if (Array.isArray(body.expected_provider_refs) && !body.expected_provider_refs.includes(lic.provider_ref)) {
        return Response.json({ code: 'KEY_UNKNOWN', message: 'License not found.' }, { status: 404 });
      }
      if (lic.status !== 'active') {
        return Response.json({ code: 'LICENSE_ENDED', message: 'License is not active.' }, { status: 410 });
      }
      let releasedCount = 0;
      if (body.release_activations) {
        for (const act of activations.get(lic.license_id) ?? []) {
          if (!act.released_at) {
            act.released_at = '2026-12-01T08:25:00.000Z';
            releasedCount += 1;
          }
        }
      }
      const key = mintKey();
      const payload = { license_id: lic.license_id, key, released_activations: releasedCount };
      return Response.json(payload);
    }

    return Response.json({ code: 'REQUEST_INVALID', message: 'Unknown op' }, { status: 400 });
  }

  return { portalFetch, licenses, activations, calls, addActivation };
}

export function createPortalLimiter({ limit = 10, periodMs = 60_000, now = () => Date.now() } = {}) {
  const buckets = new Map();
  const calls = [];
  return {
    calls,
    async limit({ key }) {
      const windowId = Math.floor(now() / periodMs);
      const bucketKey = `${windowId}:${key}`;
      const count = (buckets.get(bucketKey) ?? 0) + 1;
      buckets.set(bucketKey, count);
      const success = count <= limit;
      calls.push({ key, count, windowId, success });
      return { success };
    },
  };
}

export function setupEnv(t, overrides = {}) {
  resetLimiterHealthState();
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  t.after(() => {
    resetLimiterHealthState();
    db.close();
  });

  const authority = createMockAuthority();
  const sentEmails = [];
  let nowMs = Date.parse('2026-12-01T08:10:00.000Z');
  let codeCounter = 10000000;

  const env = {
    WAITLIST_DB: createD1Mock(db),
    PORTAL_LIMITER: createPortalLimiter({ limit: 1000, periodMs: 60_000, now: () => nowMs }),
    PORTAL_AUTHORITY_LIMITER: createPortalLimiter({ limit: 1500, periodMs: 60_000, now: () => nowMs }),
    TURNSTILE_SITE_KEY: 'test-public-site-key',
    TURNSTILE_SECRET_KEY: 'test-server-only-secret',
    LICENSE_AUTHORITY_URL: AUTHORITY_URL,
    LICENSE_PORTAL_TOKEN: PORTAL_TOKEN,
    LOGIN_CODE_PEPPER: 'unit-test-only-authentication-pepper-00000',
    MAIL_API_KEY: 're_test_secret_api_key',
    MAIL_FROM: 'Dockingbird <no-reply@dockingbird.zeus.fyi>',
    ASSETS: { fetch: async () => new Response('<h1>Dockingbird</h1>', { headers: { 'Content-Type': 'text/html' } }) },
    ...overrides.env,
  };

  const deps = {
    portalFetch: authority.portalFetch,
    verifyFetch: async () => Response.json({ success: true, hostname: new URL(ORIGIN).hostname, action: 'portal-login' }),
    now: () => nowMs,
    generateCode: () => {
      codeCounter += 1;
      return String(codeCounter);
    },
    sendMail: async msg => {
      sentEmails.push(msg);
    },
    ...overrides.deps,
  };

  const advanceMs = ms => { nowMs += ms; };
  const setNowMs = ms => { nowMs = ms; };

  return { db, env, deps, authority, sentEmails, advanceMs, setNowMs };
}

export function portalRequest(path, { method = 'GET', body, cookie, origin = ORIGIN, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (origin !== null && method !== 'GET' && method !== 'HEAD') {
    reqHeaders.Origin = origin;
  }
  if (cookie) {
    reqHeaders.Cookie = cookie;
  }
  let encodedBody;
  if (body !== undefined) {
    if (!reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    encodedBody = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: reqHeaders,
    body: encodedBody,
  });
}

export function extractCookie(response, name) {
  const setCookie = response.headers.getSetCookie().find(value => value.startsWith(name + '='));
  assert.ok(setCookie, 'Expected Set-Cookie for ' + name);
  const pair = setCookie.split(';')[0];
  const token = pair.slice(name.length + 1);
  return { cookie: pair, token, raw: setCookie };
}

export function extractSessionCookie(response) {
  return extractCookie(response, SESSION_COOKIE_NAME);
}

export async function signInUser(env, deps, sentEmails, email, displayName) {
  const before = sentEmails.length;
  const reqRes = await handleRequest(
    portalRequest('/api/portal/auth/request-code', { method: 'POST', body: { email, token: 'test-turnstile' } }),
    env,
    deps,
  );
  assert.equal(reqRes.status, 200);
  assert.equal(sentEmails.length, before + 1);
  const { code } = sentEmails.at(-1);

  const verifyRes = await handleRequest(
    portalRequest('/api/portal/auth/verify-code', {
      method: 'POST',
      cookie: extractCookie(reqRes, '__Host-dockingbird_login').cookie,
      body: displayName ? { email, code, displayName } : { email, code },
    }),
    env,
    deps,
  );
  assert.equal(verifyRes.status, 200);
  const data = await verifyRes.json();
  const session = extractSessionCookie(verifyRes);
  return { data, code, ...session };
}

export function dumpEntireDatabaseText(db) {
  const tables = ['waitlist', 'users', 'auth_sessions', 'login_codes', 'login_failures', 'user_licenses', 'entitlements'];
  return tables.map(table => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all())).join('\n');
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import worker, { handleRequest } from '../worker.mjs';
import { canonicalizeEmail, clientBudgetKey, constantTimeEqual, ensureUserByEmail, hashSessionToken } from '../portal.mjs';
import { PortalAuthorityError, createLicensePortalClient, issueLicense, getLicense, releaseActivation, rekeyLicense } from '../license_portal.mjs';
import {
  ORIGIN, AUTHORITY_URL, PORTAL_TOKEN, createD1Mock, createMockAuthority, createPortalLimiter,
  setupEnv, portalRequest, extractCookie, extractSessionCookie, signInUser, dumpEntireDatabaseText,
} from './portal-fixture.mjs';

test('constantTimeEqual compares strings accurately across equal, unequal, and mismatched lengths', async () => {
  assert.equal(await constantTimeEqual('abc123', 'abc123'), true);
  assert.equal(await constantTimeEqual('abc123', 'abc124'), false);
  assert.equal(await constantTimeEqual('abc123', 'abc1234'), false);
  assert.equal(await constantTimeEqual('', ''), true);
  assert.equal(await constantTimeEqual('secret', null), false);
});

test('license_portal client supports the four self-service /_portal ops with exact payloads and bounded reads', async () => {
  const authority = createMockAuthority();
  const cfg = { baseUrl: AUTHORITY_URL, token: PORTAL_TOKEN, fetchFn: authority.portalFetch };

  const issued = await issueLicense(cfg, {
    customer: 'dev@example.com',
    provider_ref: 'user-1',
    request_key: 'claim_user-1',
    actor: 'website:user:user-1',
  });
  assert.ok(issued.key.startsWith('ZF-'));
  assert.equal(issued.license.seats, 1);
  assert.equal(issued.license.computers_per_seat, 3);

  authority.addActivation(issued.license_id, { activation_id: 'act_1', label: 'Studio Mac' });
  const fetchedById = await getLicense(cfg, { license_id: issued.license_id, actor: 'website:user:user-1' });
  assert.equal(fetchedById.license.license_id, issued.license_id);
  assert.equal(fetchedById.activations.length, 1);

  const fetchedByRef = await getLicense(cfg, { provider: 'website', provider_ref: 'user-1', actor: 'website:user:user-1' });
  assert.equal(fetchedByRef.license.license_id, issued.license_id);

  const rel = await releaseActivation(cfg, {
    license_id: issued.license_id,
    activation_id: 'act_1',
    actor: 'website:user:user-1',
  });
  assert.deepEqual(rel, {
    license_id: issued.license_id,
    activation_id: 'act_1',
    released: true,
    already: false,
  });

  const rekeyed = await rekeyLicense(cfg, {
    license_id: issued.license_id,
    release_activations: true,
    actor: 'website:user:user-1',
  });
  assert.ok(rekeyed.key.startsWith('ZF-'));
  assert.notEqual(rekeyed.key, issued.key);

  const client = createLicensePortalClient(cfg);
  assert.deepEqual(Object.keys(client).sort(), ['getLicense', 'issueLicense', 'rekeyLicense', 'releaseActivation']);
});

test('license_portal client enforces response size bounds, timeouts, HTTPS, and redacts secrets in errors', async () => {
  await assert.rejects(
    () => getLicense(
      { baseUrl: 'http://insecure.example', token: PORTAL_TOKEN, fetchFn: async () => assert.fail('must not fetch') },
      { license_id: 'lic_1' },
    ),
    err => err instanceof PortalAuthorityError && err.code === 'AUTHORITY_CONFIG_INVALID',
  );

  await assert.rejects(
    () => getLicense(
      {
        baseUrl: AUTHORITY_URL,
        token: PORTAL_TOKEN,
        maxResponseBytes: 32,
        fetchFn: async () => new Response(JSON.stringify({ license: { pad: 'x'.repeat(200) } }), { status: 200 }),
      },
      { license_id: 'lic_1' },
    ),
    err => err instanceof PortalAuthorityError && err.code === 'AUTHORITY_RESPONSE_TOO_LARGE' && err.status === 502,
  );

  await assert.rejects(
    () => getLicense(
      {
        baseUrl: AUTHORITY_URL,
        token: PORTAL_TOKEN,
        fetchFn: async () => {
          const timeoutErr = new Error('timed out');
          timeoutErr.name = 'TimeoutError';
          throw timeoutErr;
        },
      },
      { license_id: 'lic_1' },
    ),
    err => err instanceof PortalAuthorityError && err.code === 'AUTHORITY_TIMEOUT' && err.status === 504,
  );

  await assert.rejects(
    () => getLicense(
      {
        baseUrl: AUTHORITY_URL,
        token: PORTAL_TOKEN,
        fetchFn: async () => Response.json(
          {
            code: 'KEY_UNKNOWN',
            message: `Bad token ${PORTAL_TOKEN} and key ZF-11111-22222-33333-44444-55555`,
          },
          { status: 404 },
        ),
      },
      { license_id: 'lic_missing' },
    ),
    err => (
      err instanceof PortalAuthorityError
      && err.code === 'KEY_UNKNOWN'
      && err.status === 404
      && !err.message.includes(PORTAL_TOKEN)
      && !err.message.includes('ZF-11111')
    ),
  );
});

test('injected mail takes precedence over native and HTTP delivery', async t => {
  const { env, deps, sentEmails } = setupEnv(t, {
    env: { EMAIL: { send: () => assert.fail('Unexpected native send') }, MAIL_FROM: '' },
    deps: { mailFetch: () => assert.fail('Unexpected HTTP send') },
  });
  const config = await handleRequest(portalRequest('/api/portal/config'), env, deps);
  assert.equal((await config.json()).auth.emailCode, true);
  const email = 'override@example.com';
  const request = portalRequest('/api/portal/auth/request-code', { method: 'POST', body: { token: 'test-turnstile', email } });
  assert.equal((await handleRequest(request, env, deps)).status, 200);
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, email);
});

test('GET /api/portal/config exposes non-secret readiness flags only', async t => {
  const { env, deps } = setupEnv(t);
  const res = await handleRequest(portalRequest('/api/portal/config'), env, deps);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  const raw = await res.text();
  assert.ok(!raw.includes(PORTAL_TOKEN));
  assert.ok(!raw.includes(env.LOGIN_CODE_PEPPER));
  assert.ok(!raw.includes(env.TURNSTILE_SECRET_KEY));
  assert.ok(!raw.includes(env.MAIL_API_KEY));
  assert.deepEqual(JSON.parse(raw), {
    ready: true,
    auth: { emailCode: true, provider: 'email-code' },
    claimMode: 'entitlement',
    turnstileSiteKey: env.TURNSTILE_SITE_KEY,
    licensing: {
      ready: true,
      authorityUrl: AUTHORITY_URL,
      product: 'dockingbird',
      defaultSeats: 1,
      defaultComputersPerSeat: 3,
    },
  });

  const postMethod = await handleRequest(portalRequest('/api/portal/config', { method: 'POST', body: {} }), env, deps);
  assert.equal(postMethod.status, 405);
  assert.equal(postMethod.headers.get('Allow'), 'GET');

  delete env.LICENSE_PORTAL_TOKEN;
  const unready = await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json();
  assert.equal(unready.ready, false);
  assert.equal(unready.licensing.ready, false);
});

test('passwordless email login hashes codes and session tokens in D1, blocks replay/brute-force/expiry, and revokes on logout', async t => {
  const { db, env, deps, sentEmails, advanceMs } = setupEnv(t);

  // Request login code
  const reqRes = await handleRequest(
    portalRequest('/api/portal/auth/request-code', {
      method: 'POST',
      body: { token: 'test-turnstile', email: '  Alice@Example.COM  ' },
    }),
    env,
    deps,
  );
  assert.equal(reqRes.status, 200);
  const login = extractCookie(reqRes, '__Host-dockingbird_login');
  assert.match(login.token, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(login.raw, login.cookie + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=900');
  const reqBody = await reqRes.json();
  assert.equal(reqBody.ok, true);
  assert.equal(reqBody.code, undefined);
  assert.equal(sentEmails.length, 1);
  assert.equal(sentEmails[0].to, 'alice@example.com');
  const issuedCode = sentEmails[0].code;
  assert.match(issuedCode, /^\d{8}$/);

  // Verify raw login code is NEVER stored in D1, only its hash
  const codeRows = db.prepare('SELECT * FROM login_codes').all();
  assert.equal(codeRows.length, 1);
  assert.equal(codeRows[0].nonce_hash, createHmac('sha256', env.LOGIN_CODE_PEPPER).update('login-nonce-v1\0' + login.token).digest('hex'));
  assert.ok(!dumpEntireDatabaseText(db).includes(login.token));
  assert.equal(codeRows[0].code_hash, createHmac('sha256', env.LOGIN_CODE_PEPPER).update('login-code-v2\0alice@example.com\0' + issuedCode).digest('hex'));
  assert.ok(!dumpEntireDatabaseText(db).includes(JSON.stringify(issuedCode)));

  // Wrong code returns 401 and increments attempts
  const wrongRes = await handleRequest(
    portalRequest('/api/portal/auth/verify-code', {
      method: 'POST',
      cookie: login.cookie, body: { email: 'alice@example.com', code: '99999999' },
    }),
    env,
    deps,
  );
  assert.equal(wrongRes.status, 401);
  assert.deepEqual(wrongRes.headers.getSetCookie(), []);
  assert.equal(db.prepare('SELECT attempts FROM login_codes').get().attempts, 1);

  // Correct code signs in, sets __Host-db_session cookie, stores only SHA-256 hash
  const verifyRes = await handleRequest(
    portalRequest('/api/portal/auth/verify-code', {
      method: 'POST',
      cookie: login.cookie, body: { email: 'alice@example.com', code: issuedCode, displayName: 'Alice Dev' },
    }),
    env,
    deps,
  );
  assert.equal(verifyRes.status, 200);
  const verifyBody = await verifyRes.json();
  assert.equal(verifyBody.ok, true);
  assert.equal(verifyBody.user.email, 'alice@example.com');
  assert.equal(verifyBody.user.displayName, 'Alice Dev');

  assert.equal(verifyRes.headers.getSetCookie().length, 2);
  assert.match(extractCookie(verifyRes, '__Host-dockingbird_login').raw, /=; Path=\/;.*Max-Age=0$/);
  const session = extractSessionCookie(verifyRes);
  assert.ok(session.raw.includes('HttpOnly'));
  assert.ok(session.raw.includes('Secure'));
  assert.ok(session.raw.includes('SameSite=Lax'));
  assert.ok(session.raw.includes('Path=/'));

  const sessionRows = db.prepare('SELECT * FROM auth_sessions').all();
  assert.equal(sessionRows.length, 1);
  assert.equal(sessionRows[0].token_hash, await hashSessionToken(session.token));
  assert.ok(!dumpEntireDatabaseText(db).includes(session.token));

  // Replay of already-consumed code is rejected
  const replayRes = await handleRequest(
    portalRequest('/api/portal/auth/verify-code', {
      method: 'POST',
      cookie: login.cookie, body: { email: 'alice@example.com', code: issuedCode },
    }),
    env,
    deps,
  );
  assert.equal(replayRes.status, 401);

  // GET /api/portal/me succeeds with cookie, fails without
  const unauthMe = await handleRequest(portalRequest('/api/portal/me'), env, deps);
  assert.equal(unauthMe.status, 401);

  const meRes = await handleRequest(portalRequest('/api/portal/me', { cookie: session.cookie }), env, deps);
  assert.equal(meRes.status, 200);
  const meBody = await meRes.json();
  assert.equal(meBody.user.email, 'alice@example.com');
  assert.equal(meBody.session.authMethod, 'cookie');

  // Logout revokes session in D1 and clears cookie
  const logoutRes = await handleRequest(
    portalRequest('/api/portal/auth/logout', { method: 'POST', cookie: session.cookie }),
    env,
    deps,
  );
  assert.equal(logoutRes.status, 200);
  assert.equal(logoutRes.headers.getSetCookie().length, 2);
  for (const name of ['__Host-dockingbird_login','__Host-db_session']) {
    assert.match(extractCookie(logoutRes, name).raw, /=; Path=\/;.*Max-Age=0$/);
  }
  assert.ok(db.prepare('SELECT revoked_at FROM auth_sessions').get().revoked_at !== null);

  const afterLogoutMe = await handleRequest(portalRequest('/api/portal/me', { cookie: session.cookie }), env, deps);
  assert.equal(afterLogoutMe.status, 401);

  // Brute-force lockout after 5 wrong attempts
  const req2 = await handleRequest(
    portalRequest('/api/portal/auth/request-code', { method: 'POST', body: { token: 'test-turnstile', email: 'lockout@example.com' } }),
    env,
    deps,
  );
  assert.equal(req2.status, 200);
  const lockCookie = extractCookie(req2, '__Host-dockingbird_login').cookie;
  const realLockoutCode = sentEmails.at(-1).code;
  for (let i = 0; i < 5; i += 1) {
    const attempt = await handleRequest(
      portalRequest('/api/portal/auth/verify-code', {
        method: 'POST',
        cookie: lockCookie, body: { email: 'lockout@example.com', code: '00000000' },
      }),
      env,
      deps,
    );
    assert.equal(attempt.status, 401);
  }
  const lockedOut = await handleRequest(
    portalRequest('/api/portal/auth/verify-code', {
      method: 'POST',
      cookie: lockCookie, body: { email: 'lockout@example.com', code: realLockoutCode },
    }),
    env,
    deps,
  );
  assert.equal(lockedOut.status, 429);
  assert.deepEqual(await lockedOut.json(), {
    code: 'CODE_LOCKED',
    error: 'This sign-in code can no longer be used. Request a new code to continue.',
  });

  // Expiry after 15 minutes
  const req3 = await handleRequest(
    portalRequest('/api/portal/auth/request-code', { method: 'POST', body: { token: 'test-turnstile', email: 'expire@example.com' } }),
    env,
    deps,
  );
  assert.equal(req3.status, 200);
  const expiredCode = sentEmails.at(-1).code;
  advanceMs(16 * 60 * 1000);
  const expiredVerify = await handleRequest(
    portalRequest('/api/portal/auth/verify-code', {
      method: 'POST',
      cookie: extractCookie(req3, '__Host-dockingbird_login').cookie, body: { email: 'expire@example.com', code: expiredCode },
    }),
    env,
    deps,
  );
  assert.equal(expiredVerify.status, 401);
});

test('request-code enforces per-email rate limit and uses Resend when MAIL_API_KEY + MAIL_FROM are set', async t => {
  const resendCalls = [];
  const { db, env, deps } = setupEnv(t, {
    deps: {
      sendMail: undefined,
      mailFetch: async (url, options) => {
        resendCalls.push({ url, options });
        return Response.json({ id: 'email_123' }, { status: 200 });
      },
    },
  });

  for (let i = 0; i < 5; i += 1) {
    const res = await handleRequest(
      portalRequest('/api/portal/auth/request-code', { method: 'POST', body: { token: 'test-turnstile', email: 'burst@example.com' } }),
      env,
      deps,
    );
    assert.equal(res.status, 200);
  }
  assert.equal(resendCalls.length, 5);
  assert.equal(resendCalls[0].url, 'https://api.resend.com/emails');
  assert.equal(resendCalls[0].options.headers.Authorization, `Bearer ${env.MAIL_API_KEY}`);

  const sixth = await handleRequest(
    portalRequest('/api/portal/auth/request-code', { method: 'POST', body: { token: 'test-turnstile', email: 'burst@example.com' } }),
    env,
    deps,
  );
  assert.equal(sixth.status, 429);
  assert.equal(sixth.headers.get('Retry-After'), '900');

  // Mail provider outage fails closed and invalidates the pending login code row
  deps.mailFetch = async () => new Response('upstream error', { status: 500 });
  const failedMail = await handleRequest(
    portalRequest('/api/portal/auth/request-code', { method: 'POST', body: { token: 'test-turnstile', email: 'outage@example.com' } }),
    env,
    deps,
  );
  assert.equal(failedMail.status, 503);
  const outageRow = db.prepare('SELECT consumed_at FROM login_codes WHERE email = ?').get('outage@example.com');
  assert.ok(outageRow.consumed_at !== null);
});

test('native email binding advertises readiness and delivers verifiable codes with either sender format', async t => {
  const sent = [];
  const { env, deps } = setupEnv(t, {
    env: { EMAIL: { send: async message => sent.push(message) }, MAIL_API_KEY: undefined },
    deps: { sendMail: undefined, mailFetch: () => assert.fail('Unexpected Resend call') },
  });
  for (const [from, expectedFrom] of [
    ['login@zeus.fyi', 'login@zeus.fyi'],
    ['Dockingbird <login@zeus.fyi>', { name: 'Dockingbird', email: 'login@zeus.fyi' }],
    ['"Dockingbird Team" <login@zeus.fyi>', { name: 'Dockingbird Team', email: 'login@zeus.fyi' }],
  ]) {
    env.MAIL_FROM = from;
    const cfg = await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json();
    assert.equal(cfg.ready, true);
    assert.equal(cfg.auth.emailCode, true);
    const email = 'builder@example.com';
    const request = portalRequest('/api/portal/auth/request-code', { method: 'POST', body: { token: 'test-turnstile', email } });
    const issued = await handleRequest(request, env, deps);
    assert.equal(issued.status, 200);
    const message = sent.at(-1);
    assert.deepEqual(message.from, expectedFrom);
    assert.equal(message.to, email);
    assert.equal(message.subject, 'Your Dockingbird sign-in code');
    const code = message.text.match(/\b\d{8}\b/)[0];
    const verify = portalRequest('/api/portal/auth/verify', {
      method: 'POST', cookie: extractCookie(issued, '__Host-dockingbird_login').cookie, body: { email, code },
    });
    const verified = await handleRequest(verify, env, deps);
    assert.equal(verified.status, 200);
    const { cookie } = extractSessionCookie(verified);
    const session = await handleRequest(portalRequest('/api/portal/session', { cookie }), env, deps);
    assert.equal(session.status, 200);
    assert.equal((await session.json()).user.email, email);
    env.MAIL_API_KEY = 'configured-fallback'; // Native binding still takes precedence.
  }
  for (const from of ['', 'No mailbox', 'Dockingbird\r\nOther <login@zeus.fyi>']) {
    env.MAIL_FROM = from;
    const cfg = await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json();
    assert.equal(cfg.ready, false);
    assert.equal(cfg.auth.emailCode, false);
  }
});

test('native email failures consume undelivered codes and return public errors', async t => {
  const { env, deps, db } = setupEnv(t, {
    deps: { sendMail: undefined, mailFetch: () => assert.fail('Unexpected Resend fallback') },
  });
  for (const [code, message] of [
    ['E_RECIPIENT_PLAN_RESTRICTED', 'Email sign-in is unavailable for this address. Please contact support.'],
    ['E_DAILY_LIMIT_EXCEEDED', 'Email delivery is temporarily paused. Please try again later.'],
    ['E_INTERNAL_SERVER_ERROR', 'Unable to send sign-in code. Please try again.'],
  ]) {
    env.EMAIL = { async send() { throw Object.assign(new Error('private provider detail'), { code }); } };
    const request = portalRequest('/api/portal/auth/request-code', { method: 'POST', body: { token: 'test-turnstile', email: 'builder@example.com' } });
    const response = await handleRequest(request, env, deps);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: message });
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_codes WHERE consumed_at IS NOT NULL').get().n, 3);
});

test('customer license lifecycle: install commands, idempotent 1x3 claim, zero plaintext keys in D1, 3-computer release, IDOR defense, and rekey', async t => {
  const { db, env, deps, authority, sentEmails, advanceMs } = setupEnv(t, { env: { PORTAL_CLAIM_MODE: 'trial' } });
  const alice = await signInUser(env, deps, sentEmails, 'alice@example.com');
  const bob = await signInUser(env, deps, sentEmails, 'bob@example.com');

  // Unauthenticated access is blocked
  for (const [path, method, body] of [
    ['/api/portal/license', 'GET', undefined],
    ['/api/portal/license/claim', 'POST', {}],
    ['/api/portal/license/rekey', 'POST', {}],
    ['/api/portal/license/activations/release', 'POST', { activation_id: 'act_1' }],
  ]) {
    const res = await handleRequest(portalRequest(path, { method, body }), env, deps);
    assert.equal(res.status, 401);
  }

  // Before claim: GET /api/portal/license returns hasLicense=false and full copy-paste install commands
  const beforeRes = await handleRequest(portalRequest('/api/portal/license', { cookie: alice.cookie }), env, deps);
  assert.equal(beforeRes.status, 200);
  const beforeBody = await beforeRes.json();
  assert.equal(beforeBody.hasLicense, false);
  assert.equal(beforeBody.license, null);
  assert.ok(beforeBody.install.commands.uvInstallMacos.includes('uv tool install dockingbird --index zeusfyi=https://license.zeus.fyi/simple/'));
  assert.equal(beforeBody.install.commands.activate, 'dockingbird license activate');
  assert.equal(beforeBody.install.commands.installUi, 'dockingbird ui --install');
  assert.equal(beforeBody.install.commands.startAgy, 'dockingbird agy');

  // First claim issues 1-seat x 3-computer license and returns one-time ZF-... key
  const claim1Res = await handleRequest(
    portalRequest('/api/portal/license/claim', { method: 'POST', cookie: alice.cookie }),
    env,
    deps,
  );
  assert.equal(claim1Res.status, 200);
  assert.equal(claim1Res.headers.get('Cache-Control'), 'no-store');
  const claim1 = await claim1Res.json();
  assert.equal(claim1.alreadyIssued, false);
  assert.equal(claim1.keyShownOnce, true);
  assert.ok(claim1.key.startsWith('ZF-'));
  assert.equal(claim1.license.seats, 1);
  assert.equal(claim1.license.computers_per_seat, 3);
  assert.equal(claim1.license.key_hash, undefined);

  // Security invariant: ZERO plaintext keys, session tokens, or login codes anywhere in D1
  const dbDump = dumpEntireDatabaseText(db);
  assert.ok(!dbDump.includes('ZF-'));
  assert.ok(!dbDump.includes(claim1.key));
  assert.ok(!dbDump.includes(alice.token));
  assert.ok(!dbDump.includes(JSON.stringify(alice.code)));
  const licenseRow = db.prepare('SELECT * FROM user_licenses WHERE user_id = ?').get(alice.data.user.id);
  assert.equal(licenseRow.license_id, claim1.licenseId);
  assert.equal(licenseRow.request_key, `claim_${alice.data.user.id}`);

  // Second claim is idempotent: no duplicate license issued, plaintext key is NOT returned again
  const issueCallsBefore = authority.calls.filter(c => c.op === 'issue').length;
  const claim2Res = await handleRequest(
    portalRequest('/api/portal/license/claim', { method: 'POST', cookie: alice.cookie }),
    env,
    deps,
  );
  assert.equal(claim2Res.status, 200);
  const claim2 = await claim2Res.json();
  assert.equal(claim2.alreadyIssued, true);
  assert.equal(claim2.licenseId, claim1.licenseId);
  assert.equal(claim2.key, null);
  assert.equal(authority.calls.filter(c => c.op === 'issue').length, issueCallsBefore);

  // Simulate 3 activated computers on Alice's license + 1 on Bob's license
  const act1 = authority.addActivation(claim1.licenseId, { label: 'Alice Studio' });
  authority.addActivation(claim1.licenseId, { label: 'Alice MacBook' });
  authority.addActivation(claim1.licenseId, { label: 'Alice Mini' });

  const bobClaim = await (await handleRequest(
    portalRequest('/api/portal/license/claim', { method: 'POST', cookie: bob.cookie }),
    env,
    deps,
  )).json();
  const bobAct = authority.addActivation(bobClaim.licenseId, { label: 'Bob Mac' });

  // Advance past the 60s positive D1 snapshot TTL so GET syncs the newly activated computers.
  advanceMs(60 * 1000);

  // Live GET shows 3/3 computers and strips internal token_hash
  const live3 = await (await handleRequest(portalRequest('/api/portal/license', { cookie: alice.cookie }), env, deps)).json();
  assert.equal(live3.hasLicense, true);
  assert.equal(live3.entitlement.computersHeld, 3);
  assert.equal(live3.entitlement.computersMax, 3);
  assert.equal(live3.activations.length, 3);
  assert.equal(live3.activations[0].token_hash, undefined);

  // IDOR test: Alice tries to release Bob's activation (even passing Bob's license_id) -> 404, Bob untouched
  const idorRes = await handleRequest(
    portalRequest('/api/portal/license/activations/release', {
      method: 'POST',
      cookie: alice.cookie,
      body: { license_id: bobClaim.licenseId, activation_id: bobAct.activation_id },
    }),
    env,
    deps,
  );
  assert.equal(idorRes.status, 404);
  const bobLive = await (await handleRequest(portalRequest('/api/portal/license', { cookie: bob.cookie }), env, deps)).json();
  assert.equal(bobLive.entitlement.computersHeld, 1);

  // Alice releases one of her own 3 computers -> drops to 2/3
  const releaseRes = await handleRequest(
    portalRequest('/api/portal/license/activations/release', {
      method: 'POST',
      cookie: alice.cookie,
      body: { activation_id: act1.activation_id },
    }),
    env,
    deps,
  );
  assert.equal(releaseRes.status, 200);
  assert.deepEqual(await releaseRes.json(), {
    licenseId: claim1.licenseId,
    activationId: act1.activation_id,
    released: true,
    already: false,
  });

  // Idempotent repeat release returns already: true
  const releaseAgain = await handleRequest(
    portalRequest('/api/portal/license/activations/release', {
      method: 'POST',
      cookie: alice.cookie,
      body: { activation_id: act1.activation_id },
    }),
    env,
    deps,
  );
  assert.equal(releaseAgain.status, 200);
  assert.equal((await releaseAgain.json()).already, true);

  const callsBeforeCachedGet = authority.calls.length;
  const live2 = await (await handleRequest(portalRequest('/api/portal/license', { cookie: alice.cookie }), env, deps)).json();
  assert.equal(live2.entitlement.computersHeld, 2);
  assert.equal(authority.calls.length, callsBeforeCachedGet); // Updated in D1 cache on release with 0 extra authority calls.

  // Rekey without releasing activations, then after the 5-minute rekey cooldown with release_activations=true
  const rekey1Res = await handleRequest(
    portalRequest('/api/portal/license/rekey', {
      method: 'POST',
      cookie: alice.cookie,
      body: { release_activations: false },
    }),
    env,
    deps,
  );
  assert.equal(rekey1Res.status, 200);
  assert.equal(rekey1Res.headers.get('Cache-Control'), 'no-store');
  const rekey1 = await rekey1Res.json();
  assert.ok(rekey1.key.startsWith('ZF-'));
  assert.notEqual(rekey1.key, claim1.key);
  assert.equal(rekey1.releasedActivations, 0);

  advanceMs(5 * 60 * 1000);
  const rekey2Res = await handleRequest(
    portalRequest('/api/portal/license/rekey', {
      method: 'POST',
      cookie: alice.cookie,
      body: { release_activations: true },
    }),
    env,
    deps,
  );
  assert.equal(rekey2Res.status, 200);
  const rekey2 = await rekey2Res.json();
  assert.ok(rekey2.key.startsWith('ZF-'));
  assert.notEqual(rekey2.key, rekey1.key);
  assert.equal(rekey2.releasedActivations, 2);

  // Confirm rekeyed keys are still never stored in D1
  const dbDumpAfterRekey = dumpEntireDatabaseText(db);
  assert.ok(!dbDumpAfterRekey.includes('ZF-'));
  assert.ok(!dbDumpAfterRekey.includes(rekey1.key));
  assert.ok(!dbDumpAfterRekey.includes(rekey2.key));
});

test('pluggable resolveSession seam allows external auth provider without cookies or mail', async t => {
  const { env, deps } = setupEnv(t, {
    env: { MAIL_API_KEY: '', MAIL_FROM: '', PORTAL_CLAIM_MODE: 'trial' },
    deps: {
      sendMail: undefined,
      authProviderName: 'cloudflare-access',
      async resolveSession(request, _env, db) {
        const externalEmail = request.headers.get('X-Test-External-Email');
        if (!externalEmail) return null;
        const user = await ensureUserByEmail(db, externalEmail, { markLogin: true });
        return { user, session: { expiresAt: null, authMethod: 'cloudflare-access' } };
      },
    },
  });

  const cfg = await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json();
  assert.equal(cfg.ready, true);
  assert.equal(cfg.auth.provider, 'cloudflare-access');

  const claimRes = await handleRequest(
    portalRequest('/api/portal/license/claim', {
      method: 'POST',
      headers: { 'X-Test-External-Email': 'sso@example.com' },
    }),
    env,
    deps,
  );
  assert.equal(claimRes.status, 200);
  const claimed = await claimRes.json();
  assert.ok(claimed.key.startsWith('ZF-'));

  const meRes = await handleRequest(
    portalRequest('/api/portal/me', {
      headers: { 'X-Test-External-Email': 'sso@example.com' },
    }),
    env,
    deps,
  );
  assert.equal(meRes.status, 200);
  assert.equal((await meRes.json()).session.authMethod, 'cloudflare-access');
});

test('external authentication binds the verified mailbox and account ID to the stored D1 identity', async t => {
  const { env, deps, authority } = setupEnv(t);
  const account = await ensureUserByEmail(env.WAITLIST_DB, 'owner@example.com', { displayName: 'Owner' });
  const other = await ensureUserByEmail(env.WAITLIST_DB, 'reader@example.com');
  const user = { ...account, display_name: 'Adapter-supplied name' };
  for (const [candidate, verifiedEmail] of [
    [{ ...user, id: other.id }, account.email],
    [{ ...user, id: 'unrecorded' }, account.email],
    [user, other.email],
    [{ ...user, canonical_email: other.email }, account.email],
    [user, 'owner+work@example.com'],
  ]) {
    const resolver = async () => ({ user: candidate, session: { verifiedEmail } });
    const response = await handleRequest(portalRequest('/api/portal/license/claim', { method: 'POST' }),
      env, { ...deps, resolveSession: resolver });
    assert.equal(response.status, 401);
  }
  assert.deepEqual(authority.calls, []);
  const resolveSession = async () => ({ user, session: { authMethod: 'oidc', verifiedEmail: account.email } });
  const response = await handleRequest(portalRequest('/api/portal/session'), env, { ...deps, resolveSession });
  assert.equal(response.status, 200);
  const session = await response.json();
  assert.equal(session.user.displayName, 'Owner');
  assert.equal(session.session.authMethod, 'oidc');
});

test('operator routes are absent even with a bearer credential', async t => {
  const { env, deps, authority } = setupEnv(t);
  for (const op of ['grant', 'update', 'revoke']) {
    const req = portalRequest('/api/portal/admin/' + op, { method: 'POST', headers: { Authorization: 'Bearer test-only' }, body: {} });
    assert.equal((await handleRequest(req, env, deps)).status, 404);
  }
  assert.deepEqual(authority.calls, []);
});

test('CSRF Origin, Content-Type, body size limits, methods, and waitlist compatibility all hold', async t => {
  const { db, env, deps, sentEmails } = setupEnv(t);
  const user = await signInUser(env, deps, sentEmails, 'csrf@example.com');

  // Cross-origin and missing Origin are rejected with 403 across all customer/auth POST routes
  for (const path of [
    '/api/portal/auth/request-code',
    '/api/portal/auth/verify-code',
    '/api/portal/auth/logout',
    '/api/portal/license/claim',
    '/api/portal/license/rekey',
    '/api/portal/license/activations/release',
  ]) {
    const crossOrigin = await handleRequest(
      portalRequest(path, { method: 'POST', origin: 'https://evil.example', cookie: user.cookie, body: {} }),
      env,
      deps,
    );
    assert.equal(crossOrigin.status, 403, `Expected 403 cross-origin for ${path}`);

    const missingOrigin = await handleRequest(
      portalRequest(path, { method: 'POST', origin: null, cookie: user.cookie, body: {} }),
      env,
      deps,
    );
    assert.equal(missingOrigin.status, 403, `Expected 403 missing-origin for ${path}`);
  }

  // Oversized body returns 413, bad JSON returns 400, wrong Content-Type returns 415
  const huge = await handleRequest(
    portalRequest('/api/portal/auth/request-code', {
      method: 'POST',
      body: JSON.stringify({ email: 'a@example.com', pad: 'x'.repeat(9000) }),
    }),
    env,
    deps,
  );
  assert.equal(huge.status, 413);

  const badJson = await handleRequest(
    portalRequest('/api/portal/auth/request-code', { method: 'POST', body: '{broken' }),
    env,
    deps,
  );
  assert.equal(badJson.status, 400);

  const wrongType = await handleRequest(
    portalRequest('/api/portal/auth/request-code', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{"email":"a@example.com"}',
    }),
    env,
    deps,
  );
  assert.equal(wrongType.status, 415);

  // Unknown portal route returns 404
  const unknown = await handleRequest(portalRequest('/api/portal/nonexistent'), env, deps);
  assert.equal(unknown.status, 404);

  // Existing waitlist contract works identically with both function and deps-object third argument
  const verifyFetch = async () => Response.json({ success: true, hostname: 'dockingbird.zeus.fyi', action: 'waitlist' });
  const waitlistReq1 = new Request(`${ORIGIN}/api/waitlist`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'wait1@example.com', website: '', token: 'tok1', consent: true }),
  });
  const w1 = await handleRequest(waitlistReq1, env, verifyFetch);
  assert.equal(w1.status, 200);

  const waitlistReq2 = new Request(`${ORIGIN}/api/waitlist`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'wait2@example.com', website: '', token: 'tok2', consent: true }),
  });
  const w2 = await handleRequest(waitlistReq2, env, { verifyFetch });
  assert.equal(w2.status, 200);

  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM waitlist').get().count, 2);
});

test('expired sessions are rejected, upstream-only licenses backfill into D1, and session expiry is enforced', async t => {
  const { db, env, deps, authority, sentEmails, advanceMs } = setupEnv(t);
  const user = await signInUser(env, deps, sentEmails, 'edge@example.com');

  // Issue directly on authority with provider_ref = user.id (no local D1 user_licenses row)
  const upstream = await issueLicense(
    { baseUrl: AUTHORITY_URL, token: PORTAL_TOKEN, fetchFn: authority.portalFetch },
    {
      customer: 'edge@example.com',
      provider: 'website',
      provider_ref: user.data.user.id,
      request_key: `direct_${user.data.user.id}`,
      actor: 'operator:manual',
    },
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM user_licenses').get().count, 0);

  // GET /api/portal/license finds it via provider_ref and backfills user_licenses without the plaintext key
  const live = await (await handleRequest(portalRequest('/api/portal/license', { cookie: user.cookie }), env, deps)).json();
  assert.equal(live.hasLicense, true);
  assert.equal(live.license.license_id, upstream.license_id);
  const backfilled = db.prepare('SELECT * FROM user_licenses WHERE license_id = ?').get(upstream.license_id);
  assert.equal(backfilled.user_id, user.data.user.id);
  assert.ok(!dumpEntireDatabaseText(db).includes('ZF-'));

  // Session expires after 30 days
  advanceMs(31 * 24 * 60 * 60 * 1000);
  const expiredMe = await handleRequest(portalRequest('/api/portal/me', { cookie: user.cookie }), env, deps);
  assert.equal(expiredMe.status, 401);
  const expiredLic = await handleRequest(portalRequest('/api/portal/license', { cookie: user.cookie }), env, deps);
  assert.equal(expiredLic.status, 401);
});

function requestCode(env, deps, email, extra = {}, headers = {}) {
  return handleRequest(portalRequest('/api/portal/auth/request-code', {
    method: 'POST', headers, body: { email, token: 'test-turnstile', ...extra },
  }), env, deps);
}

function verifyCode(env, deps, email, code, { cookie, ip, ...extra } = {}) {
  return handleRequest(portalRequest('/api/portal/auth/verify', {
    method: 'POST', cookie, headers: ip ? { 'CF-Connecting-IP': ip } : {}, body: { email, code, ...extra },
  }), env, deps);
}

// Exercise interleavings between separate D1 operations. A D1 batch remains atomic.
function delayedD1(db, onResult) {
  return createD1Mock(db, {
    beforeQuery: () => Math.random() < 0.5 ? Promise.resolve() : delay(1),
    onResult,
  });
}

test('aliases share one account and sign-in proves the canonical mailbox', async t => {
  const { env, db, deps, sentEmails } = setupEnv(t);
  for (const [input, canonical] of [
    [' AL.Ice+team@GoogleMail.com ', 'alice@gmail.com'], ['al.ice@gmail.com', 'alice@gmail.com'],
    ['a.b+x@EXAMPLE.com', 'a.b@example.com'], ['+tag@example.com', null], ['a.+tag@example.com', null],
  ]) assert.equal(canonicalizeEmail(input), canonical);
  const accounts = await Promise.all(['joe+work@example.com', 'joe@example.com'].map(email => ensureUserByEmail(env.WAITLIST_DB, email)));
  assert.equal(accounts[0].id, accounts[1].id);
  const email = 'al.ice+work@googlemail.com';
  const issued = await requestCode(env, deps, email);
  assert.equal(issued.status, 200);
  assert.equal(sentEmails[0].to, 'alice@gmail.com');
  const signedIn = await verifyCode(env, deps, email, sentEmails[0].code, { cookie: extractCookie(issued, '__Host-dockingbird_login').cookie });
  assert.equal(signedIn.status, 200);
  assert.equal(db.prepare('SELECT count(*) AS n FROM users WHERE canonical_email=?').get('alice@gmail.com').n, 1);
});

test('sign-in requires a valid pepper and Turnstile readiness', async t => {
  const { env, deps, sentEmails } = setupEnv(t);
  for (const value of [undefined, '', 'p'.repeat(31)]) {
    env.LOGIN_CODE_PEPPER = value;
    const config = await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json();
    assert.equal(config.auth.emailCode, false);
    assert.equal(config.ready, false);
    assert.equal((await requestCode(env, deps, 'user@example.com')).status, 503);
    assert.equal((await verifyCode(env, deps, 'user@example.com', '00000000')).status, 503);
  }
  env.LOGIN_CODE_PEPPER = '界'.repeat(11);
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).auth.emailCode, true);
  for (const key of ['TURNSTILE_SITE_KEY','TURNSTILE_SECRET_KEY']) {
    const incomplete = { ...env, [key]: '' };
    const cfg = await (await handleRequest(portalRequest('/api/portal/config'), incomplete, deps)).json();
    assert.equal(cfg.auth.emailCode, false);
    assert.ok(!cfg.turnstileSiteKey);
    assert.equal((await requestCode(incomplete, deps, 'user@example.com')).status, 503);
  }
  assert.equal(sentEmails.length, 0);
});

test('request-code checks token, action and hostname before creating or sending a code', async t => {
  const { db, env, deps, sentEmails } = setupEnv(t);
  const email = 'trial@example.com';
  for (const token of ['', undefined, 'x'.repeat(2049)]) {
    assert.equal((await requestCode(env, deps, email, { token })).status, 422);
  }
  for (const verification of [
    { success: false, hostname: new URL(ORIGIN).hostname, action: 'portal-login' },
    { success: true, hostname: new URL(ORIGIN).hostname, action: 'waitlist' },
    { success: true, hostname: 'unrelated.example', action: 'portal-login' },
  ]) {
    const stub = { ...deps, verifyFetch: async () => Response.json(verification) };
    assert.equal((await requestCode(env, stub, email)).status, 403);
  }
  assert.equal((await requestCode(env, { ...deps, verifyFetch: async () => { throw new Error('private'); } }, email)).status, 503);
  assert.equal(db.prepare('SELECT count(*) AS n FROM login_codes').get().n, 0);
  assert.equal(sentEmails.length, 0);
});

test('same-client resends respect the five-code limit and one verification creates one session', async t => {
  const { db, env, deps, sentEmails } = setupEnv(t);
  env.WAITLIST_DB = delayedD1(db);
  const mailbox = 'person@example.com';
  const result = await Promise.all(Array.from({ length: 7 }, (_, i) => requestCode(env, deps, 'person+' + i + '@example.com')));
  assert.deepEqual(result.map(r => r.status).sort(), [200,200,200,200,200,429,429]);
  assert.equal(sentEmails.length, 5);
  const codes = db.prepare('SELECT code_hash, nonce_hash, consumed_at FROM login_codes').all();
  assert.equal(codes.filter(c => !c.consumed_at).length, 1);
  const liveRow = codes.find(c => !c.consumed_at);
  const live = liveRow.code_hash;
  const { cookie } = result.filter(r => r.status === 200).map(r => extractCookie(r, '__Host-dockingbird_login'))
    .find(r => createHmac('sha256', env.LOGIN_CODE_PEPPER).update('login-nonce-v1\0' + r.token).digest('hex') === liveRow.nonce_hash);
  const hash = code => createHmac('sha256', env.LOGIN_CODE_PEPPER).update('login-code-v2\0' + mailbox + '\0' + code).digest('hex');
  const latest = sentEmails.find(m => hash(m.code) === live);
  const prior = sentEmails.find(m => hash(m.code) !== live);
  assert.equal((await verifyCode(env, deps, mailbox, prior.code, { cookie })).status, 401);
  const verified = await Promise.all([verifyCode(env, deps, mailbox, latest.code, { cookie }), verifyCode(env, deps, mailbox, latest.code, { cookie })]);
  assert.deepEqual(verified.map(r => r.status).sort(), [200,401]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM auth_sessions').get().n, 1);
});

test('four resends from another client preserve the original code and the first client can resend', async t => {
  const { db, env, deps, sentEmails } = setupEnv(t);
  env.WAITLIST_DB = delayedD1(db);
  const mailbox = 'shared@example.com';
  const firstIp = '192.0.2.11';
  const secondIp = '192.0.2.12';
  const send = (email, ip) => requestCode(env, deps, email, {}, { 'CF-Connecting-IP': ip });
  const first = await send(mailbox, firstIp);
  assert.equal(first.status, 200);
  const { cookie } = extractCookie(first, '__Host-dockingbird_login');
  const original = sentEmails[0].code;
  for (let i = 0; i < 4; i++) {
    assert.equal((await send('shared+alias@example.com', secondIp)).status, 200);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_codes WHERE consumed_at IS NULL').get().n, 2);
  assert.equal((await verifyCode(env, deps, mailbox, original, { cookie, ip: firstIp })).status, 200);
  const resend = await send(mailbox, firstIp);
  assert.equal(resend.status, 200);
  const fresh = extractCookie(resend, '__Host-dockingbird_login');
  assert.equal((await verifyCode(env, deps, mailbox, sentEmails.at(-1).code, { cookie: fresh.cookie, ip: firstIp })).status, 200);
});

test('concurrent sends from different clients share the ten-code mailbox budget per 15 minutes', async t => {
  const { db, env, deps, sentEmails, advanceMs } = setupEnv(t);
  env.WAITLIST_DB = delayedD1(db);
  const send = i => requestCode(env, deps, 'shared+' + i + '@example.com', {}, { 'CF-Connecting-IP': '192.0.2.' + i });
  const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => send(i + 1)));
  assert.equal(responses.filter(r => r.status === 200).length, 10);
  const limited = responses.filter(r => r.status === 429);
  assert.equal(limited.length, 2);
  assert.ok(limited.every(r => r.headers.get('Retry-After') === '900'));
  assert.equal(sentEmails.length, 10);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_codes WHERE consumed_at IS NULL').get().n, 10);
  advanceMs(15 * 60000 + 1);
  assert.equal((await send(13)).status, 200);
});

test('attempt reservations enforce code, rolling client and nonce budgets and the mailbox backstop atomically', async t => {
  for (const [scope, count, minutesAgo] of [
    ['code', 4, 0], ['client', 9, 5], ['client', 19, 65], ['nonce', 9, 5], ['nonce', 19, 65], ['mailbox', 99, 5],
  ]) {
    const { db, env, deps, sentEmails } = setupEnv(t);
    env.WAITLIST_DB = delayedD1(db);
    const email = 'limits@example.com';
    const issued = await requestCode(env, deps, email);
    const { cookie } = extractCookie(issued, '__Host-dockingbird_login');
    if (scope === 'code') {
      db.exec('UPDATE login_codes SET attempts = 4');
    } else {
      const nonce = db.prepare('SELECT nonce_hash FROM login_codes').get().nonce_hash;
      const date = new Date(deps.now() - minutesAgo * 60000).toISOString();
      const insert = db.prepare('INSERT INTO login_failures(id,canonical_email,client_hash,nonce_hash,created_at) VALUES(?,?,?,?,?)');
      for (let i = 0; i < count; i++) {
        insert.run('old-' + i, email, scope === 'client' ? 'unknown' : 'client-' + i, scope === 'nonce' ? nonce : 'nonce-' + i, date);
      }
    }
    const guess = () => verifyCode(env, deps, email, '00000000', { cookie });
    const outcomes = await Promise.all([guess(), guess()]);
    assert.deepEqual(outcomes.map(r => r.status).sort(), [401, 429]);
    assert.equal(db.prepare('SELECT attempts FROM login_codes').get().attempts, scope === 'code' ? 5 : 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_failures').get().n, scope === 'code' ? 1 : count + 1);
    const denied = await verifyCode(env, deps, email, sentEmails[0].code, { cookie });
    assert.equal(denied.status, 429);
    const deniedBody = await denied.json();
    assert.equal(deniedBody.code, scope === 'client' ? 'RATE_LIMITED' : 'CODE_LOCKED', scope);
    if (scope !== 'client') {
      assert.equal(deniedBody.error, 'This sign-in code can no longer be used. Request a new code to continue.');
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM auth_sessions').get().n, 0);
  }
});

test('twenty failures by one client leave another client able to verify its own fresh code', async t => {
  const { env, db, deps, sentEmails, advanceMs } = setupEnv(t);
  const email = 'two-browsers@example.com';
  const first = '192.0.2.11';
  const second = '192.0.2.12';
  let cookie;
  for (let issuance = 0; issuance < 4; issuance++) {
    if (issuance === 2) advanceMs(61 * 60000);
    const issued = await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': first });
    assert.equal(issued.status, 200);
    cookie = extractCookie(issued, '__Host-dockingbird_login').cookie;
    for (let attempt = 0; attempt < 5; attempt++) {
      assert.equal((await verifyCode(env, deps, email, '00000000', { cookie, ip: first })).status, 401);
    }
  }
  advanceMs(61 * 60000); // Only the 24-hour limit remains.
  const renewed = await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': first });
  cookie = extractCookie(renewed, '__Host-dockingbird_login').cookie;
  assert.equal((await verifyCode(env, deps, email, sentEmails.at(-1).code, { cookie, ip: first })).status, 429);
  const fresh = await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': second });
  const { cookie: freshCookie, token: freshNonce } = extractCookie(fresh, '__Host-dockingbird_login');
  assert.notEqual(freshCookie, cookie);
  const code = sentEmails.at(-1).code;
  assert.equal((await verifyCode(env, deps, email, code, { ip: second })).status, 401);
  assert.equal((await verifyCode(env, deps, email, code, { cookie, ip: first })).status, 429);
  // Presenting the first challenge on a different network charges that challenge alone.
  assert.equal((await verifyCode(env, deps, email, code, { cookie, ip: second })).status, 401);
  const freshHash = createHmac('sha256', env.LOGIN_CODE_PEPPER).update('login-nonce-v1\0' + freshNonce).digest('hex');
  assert.equal(db.prepare('SELECT attempts FROM login_codes WHERE nonce_hash = ?').get(freshHash).attempts, 0);
  assert.equal((await verifyCode(env, deps, email, code, { cookie: freshCookie, ip: second })).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_failures').get().n, 21);
});

test('network changes charge the submitting client and pre-migration codes can finish without a nonce', async t => {
  const { db, env, deps, sentEmails } = setupEnv(t);
  const email = 'travel@example.com';
  const ip = '192.0.2.92';
  const issued = await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': '192.0.2.88' });
  const { cookie } = extractCookie(issued, '__Host-dockingbird_login');
  assert.equal((await verifyCode(env, deps, email, '00000000', { ip, cookie })).status, 401);
  const failure = db.prepare('SELECT client_hash, nonce_hash FROM login_failures').get();
  assert.equal(failure.client_hash, createHmac('sha256', env.LOGIN_CODE_PEPPER).update('client-ip-v1\0' + ip).digest('hex'));
  assert.equal(failure.nonce_hash, db.prepare('SELECT nonce_hash FROM login_codes').get().nonce_hash);
  assert.equal((await verifyCode(env, deps, email, sentEmails.at(-1).code, { ip, cookie })).status, 200);

  const legacy = await requestCode(env, deps, email);
  const legacyCode = sentEmails.at(-1).code;
  db.exec('UPDATE login_codes SET nonce_hash = NULL WHERE consumed_at IS NULL');
  assert.equal((await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': ip })).status, 200);
  const unrelatedCookie = extractCookie(legacy, '__Host-dockingbird_login').cookie;
  assert.equal((await verifyCode(env, deps, email, legacyCode, { cookie: unrelatedCookie })).status, 401);
  assert.equal(db.prepare('SELECT attempts FROM login_codes WHERE nonce_hash IS NULL').get().attempts, 0);
  assert.equal((await verifyCode(env, deps, email, legacyCode)).status, 200);
});

test('global daily send ceiling counts expired codes across addresses for the rolling 24 hours', async t => {
  const { db, env, deps, sentEmails, advanceMs } = setupEnv(t, { env: { PORTAL_DAILY_CODE_CAP: '2' } });
  env.WAITLIST_DB = delayedD1(db);
  await requestCode(env, deps, 'one@example.com');
  advanceMs(60 * 60000);
  const results = await Promise.all(['two@example.com','three@example.com'].map(email => requestCode(env, deps, email)));
  assert.deepEqual(results.map(r => r.status).sort(), [200,429]);
  assert.equal(results.find(r => r.status === 429).headers.get('Retry-After'), null);
  assert.equal(sentEmails.length, 2);
  advanceMs(23 * 60 * 60000 + 1);
  assert.equal((await requestCode(env, deps, 'four@example.com')).status, 200);
});

test('concurrent code requests across mailboxes share a daily client budget in D1', async t => {
  const { db, env, deps, sentEmails, advanceMs } = setupEnv(t);
  env.WAITLIST_DB = delayedD1(db);
  const ip = '192.0.2.8';
  const send = (email, address) => requestCode(env, deps, email, {}, { 'CF-Connecting-IP': address });
  const responses = await Promise.all(Array.from({ length: 24 }, (_, i) => send('mail' + i + '@example.com', ip)));
  assert.equal(responses.filter(res => res.status === 200).length, 20);
  assert.equal(responses.filter(res => res.status === 429).length, 4);
  assert.equal(sentEmails.length, 20);
  const expectedHash = createHmac('sha256', env.LOGIN_CODE_PEPPER).update('client-ip-v1\0' + ip).digest('hex');
  assert.deepEqual(db.prepare('SELECT DISTINCT client_hash FROM login_codes').all().map(r => r.client_hash), [expectedHash]);
  assert.ok(!dumpEntireDatabaseText(db).includes(ip));
  assert.equal((await send('independent@example.com', '192.0.2.9')).status, 200);
  advanceMs(23 * 3600000);
  assert.equal((await send('later@example.com', ip)).status, 429);
  advanceMs(3600000 + 1);
  assert.equal((await send('later@example.com', ip)).status, 200);
});

test('client budget keys normalize IPv4-mapped and compressed IPv6 addresses', () => {
  for (const ip of ['198.51.100.7', '::FFFF:198.51.100.7', '0:0:0:0:0:ffff:c633:6407']) {
    assert.equal(clientBudgetKey(ip), '198.51.100.7');
  }
  for (const ip of ['2001:DB8::1', '2001:db8:0:0:1:2:3:4', '2001:0db8::198.51.100.7']) {
    assert.equal(clientBudgetKey(ip), '2001:0db8:0000:0000::/64');
  }
  for (const ip of ['::', '::1', '::ffff:1:2:3']) {
    assert.equal(clientBudgetKey(ip), '0000:0000:0000:0000::/64');
  }
  for (const ip of [null, '', '198.51.100.999', '2001::db8::1', '::ffff:300.0.0.1', '::1]/other']) {
    assert.equal(clientBudgetKey(ip), 'unknown');
  }
});

test('21 distinct IPv6 addresses in one /64 share the D1 budget and edge limiter key', async t => {
  const { db, env, deps, sentEmails } = setupEnv(t);
  env.WAITLIST_DB = delayedD1(db);
  const edgeKeys = [];
  env.PORTAL_LIMITER = { async limit({ key }) { edgeKeys.push(key); return { success: true }; } };
  const send = (email, ip) => requestCode(env, deps, email, {}, { 'CF-Connecting-IP': ip });
  const prefix = '2001:0db8:abcd:0012::/64';
  let firstCookie;
  for (let i = 1; i <= 21; i++) {
    const host = i.toString(16);
    const ip = i % 2 ? '2001:DB8:ABCD:12::' + host : '2001:0db8:abcd:0012:0:0:0:' + host;
    const response = await send('v6-' + i + '@example.com', ip);
    assert.equal(response.status, i <= 20 ? 200 : 429);
    if (i === 1) firstCookie = extractCookie(response, '__Host-dockingbird_login').cookie;
    if (i === 21) assert.equal(response.headers.get('Retry-After'), null);
  }
  assert.equal(sentEmails.length, 20);
  const expected = createHmac('sha256', env.LOGIN_CODE_PEPPER).update('client-ip-v1\0' + prefix).digest('hex');
  assert.deepEqual(db.prepare('SELECT DISTINCT client_hash FROM login_codes').all().map(r => r.client_hash), [expected]);
  assert.deepEqual(edgeKeys.filter(key => key.startsWith('ip:')), Array(21).fill('ip:' + prefix));
  assert.equal((await send('v6-other@example.com', '2001:db8:abcd:13::1')).status, 200);
  assert.ok(edgeKeys.includes('ip:2001:0db8:abcd:0013::/64'));
  assert.equal(sentEmails.length, 21);

  const verify = portalRequest('/api/portal/auth/verify', {
    method: 'POST', cookie: firstCookie, headers: { 'CF-Connecting-IP': '2001:db8:abcd:12::ffff' },
    body: { email: 'v6-1@example.com', code: sentEmails[0].code },
  });
  const keysBeforeVerify = edgeKeys.length;
  assert.equal((await handleRequest(verify, env, deps)).status, 200);
  assert.deepEqual(edgeKeys.slice(keysBeforeVerify), ['ip:' + prefix]);
  assert.ok(edgeKeys.includes('mbox:v6-1@example.com'));
});

test('a daily limit takes precedence over the mailbox retry interval when both are full', async t => {
  for (const setting of ['PORTAL_CLIENT_DAILY_CODE_CAP', 'PORTAL_DAILY_CODE_CAP']) {
    const { env, deps } = setupEnv(t, { env: { [setting]: '5' } });
    for (let i = 0; i < 5; i++) assert.equal((await requestCode(env, deps, 'shared@example.com')).status, 200);
    const refused = await requestCode(env, deps, 'shared@example.com');
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get('Retry-After'), null);
    assert.match((await refused.json()).error, /daily/i);
  }
});

test('requests without the Cloudflare IP header share the configured unknown-client budget', async t => {
  const { db, env, deps, sentEmails } = setupEnv(t, { env: { PORTAL_CLIENT_DAILY_CODE_CAP: '1' } });
  const first = await requestCode(env, deps, 'one@example.com', {}, { 'X-Forwarded-For': '192.0.2.11' });
  const second = await requestCode(env, deps, 'two@example.com', {}, { 'X-Forwarded-For': '192.0.2.12' });
  assert.equal(first.status, 200);
  assert.equal(second.status, 429);
  assert.equal(db.prepare('SELECT client_hash FROM login_codes').get().client_hash, 'unknown');
  assert.equal(sentEmails.length, 1);
});

test('crossing the global warning threshold logs only aggregate counts once under concurrent sends', async t => {
  const { db, env, deps, sentEmails } = setupEnv(t, { env: { PORTAL_DAILY_CODE_CAP: '5' } });
  env.WAITLIST_DB = delayedD1(db);
  const warn = t.mock.method(console, 'warn', () => {});
  for (let i = 0; i < 3; i++) assert.equal((await requestCode(env, deps, 'before' + i + '@example.com')).status, 200);
  assert.equal(warn.mock.callCount(), 0);
  const results = await Promise.all([0,1,2].map(i => requestCode(env, deps, 'after' + i + '@example.com')));
  assert.deepEqual(results.map(res => res.status).sort(), [200,200,429]);
  assert.equal(sentEmails.length, 5);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [[{ event: 'portal_daily_code_cap_warning', sends: 4, cap: 5 }]]);
});

test('missing D1 change counts never authorize mail or a session', async t => {
  for (const operation of ['insert', 'consume']) {
    const { env, db, deps, sentEmails } = setupEnv(t);
    const email = 'meta@example.com';
    const removeMetadata = pattern => {
      env.WAITLIST_DB = delayedD1(db, (sql, result) => pattern.test(sql) ? { ...result, meta: {} } : result);
    };
    if (operation === 'insert') {
      removeMetadata(/INSERT INTO login_codes/i);
      assert.ok((await requestCode(env, deps, email)).status >= 400);
      assert.equal(sentEmails.length, 0);
    } else {
      const issued = await requestCode(env, deps, email);
      const { cookie } = extractCookie(issued, '__Host-dockingbird_login');
      removeMetadata(/UPDATE login_codes\s+SET consumed_at/i);
      const verified = await verifyCode(env, deps, email, sentEmails[0].code, { cookie });
      assert.ok(verified.status >= 400);
      assert.equal(verified.headers.get('Set-Cookie'), null);
      assert.equal(db.prepare('SELECT count(*) AS n FROM auth_sessions').get().n, 0);
    }
  }
});

test('control and bidi characters are rejected in display names before trimming', async t => {
  const { env, deps, sentEmails } = setupEnv(t);
  const email = 'name@example.com';
  const { cookie } = extractCookie(await requestCode(env, deps, email), '__Host-dockingbird_login');
  for (const displayName of ['Alice\n', 'A\x00B', 'A\u202eB']) {
    assert.equal((await verifyCode(env, deps, email, sentEmails[0].code, { cookie, displayName })).status, 422);
  }
});

test('required limiter uses IP/mailbox and per-user identity and fails closed on refusal', async t => {
  const { env, deps, sentEmails, authority } = setupEnv(t);
  const user = await signInUser(env, deps, sentEmails, 'ali@example.com');
  const keys = [];
  let rejectKey;
  env.PORTAL_LIMITER = { async limit({ key }) { keys.push(key); return { success: key !== rejectKey }; } };
  const ip = '192.0.2.3';
  const headers = { 'CF-Connecting-IP': ip };
  for (rejectKey of ['ip:' + ip, 'mbox:ali@example.com']) {
    keys.length = 0;
    const req = portalRequest('/api/portal/auth/request-code', { method: 'POST', headers, body: { email: 'ali+team@example.com', token: 'token' } });
    assert.equal((await handleRequest(req, env, deps)).status, 429);
    assert.ok(keys.includes(rejectKey));
  }
  // Verify enforces ip:<clientKey> and never consumes mbox:<canonicalEmail>.
  rejectKey = 'ip:' + ip;
  keys.length = 0;
  assert.equal(
    (await handleRequest(portalRequest('/api/portal/auth/verify', { method: 'POST', headers, body: { email: 'ali+team@example.com', code: '99999999' } }), env, deps)).status,
    429,
  );
  assert.deepEqual(keys, ['ip:' + ip]);
  rejectKey = 'mbox:ali@example.com';
  keys.length = 0;
  assert.equal(
    (await handleRequest(portalRequest('/api/portal/auth/verify', { method: 'POST', headers, body: { email: 'ali+team@example.com', code: '99999999' } }), env, deps)).status,
    401,
  );
  assert.deepEqual(keys, ['ip:' + ip]);

  env.PORTAL_LIMITER.limit = async ({ key }) => { keys.push(key); return {}; };
  for (const [path, body] of [['license',undefined],['license/claim',{}],['license/rekey',{}],['license/activations/release',{ activation_id: 'example' }]]) {
    const req = portalRequest('/api/portal/' + path, { method: body ? 'POST' : 'GET', body, cookie: user.cookie });
    const response = await handleRequest(req, env, deps);
    assert.equal(response.status, 429);
    assert.equal(keys.at(-1), 'user:' + user.data.user.id);
  }
  assert.deepEqual(authority.calls, []);
});

test('Resend redirects are canceled and report a public delivery failure', async t => {
  let canceled = false;
  let calls = 0;
  let redirect;
  const { env, deps } = setupEnv(t, { deps: { sendMail: undefined, mailFetch: async (_url, options) => {
    calls++;
    redirect = options.redirect;
    return new Response(new ReadableStream({ cancel() { canceled = true; } }), { status: 307, headers: { Location: 'https://unused.invalid/' } });
  } } });
  const res = await requestCode(env, deps, 'mail@example.com');
  assert.equal(res.status, 503);
  assert.equal(calls, 1);
  assert.equal(redirect, 'manual');
  assert.equal(canceled, true);
});

test('unavailable D1 returns fixed no-store JSON with security headers', async t => {
  const { env, deps, sentEmails } = setupEnv(t);
  const user = await signInUser(env, deps, sentEmails, 'outage@example.com');
  env.WAITLIST_DB = { prepare() { throw new Error('private missing table detail'); } };
  for (const path of ['session', 'license']) {
    const res = await handleRequest(portalRequest('/api/portal/' + path, { cookie: user.cookie }), env, deps);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'Service temporarily unavailable.' });
    assert.equal(res.headers.get('Cache-Control'), 'no-store');
    assert.ok(res.headers.has('Content-Security-Policy'));
    assert.ok(res.headers.has('Strict-Transport-Security'));
  }
});

test('scheduled pruning deletes retired sessions and preserves the rolling code history', async t => {
  const { env, db, deps, sentEmails } = setupEnv(t);
  const user = await signInUser(env, deps, sentEmails, 'cron@example.com');
  await signInUser(env, deps, sentEmails, 'live@example.com');
  const logout = await handleRequest(portalRequest('/api/portal/auth/logout', { method: 'POST', cookie: user.cookie }), env, deps);
  assert.equal(logout.status, 200);
  const retired = db.prepare('SELECT expires_at, revoked_at FROM auth_sessions WHERE token_hash=?').get(await hashSessionToken(user.token));
  assert.equal(retired.expires_at, retired.revoked_at);
  const now = deps.now() + 1;
  const old = new Date(now - 24 * 3600000 - 1).toISOString();
  db.prepare('UPDATE login_codes SET expires_at=? WHERE email=?').run(old, 'cron@example.com');
  const keep = new Date(now - 24 * 3600000).toISOString();
  const event = db.prepare('INSERT INTO login_failures(id,canonical_email,client_hash,created_at) VALUES(?,?,?,?)');
  event.run('pruned', 'cron@example.com', 'unknown', old);
  event.run('retained', 'cron@example.com', 'unknown', keep);
  let pending;
  await worker.scheduled({ scheduledTime: now }, env, { waitUntil(result) { pending = result; } });
  await pending;
  assert.deepEqual(db.prepare('SELECT email FROM login_codes').all().map(r => r.email), ['live@example.com']);
  assert.deepEqual(db.prepare('SELECT id FROM login_failures').all().map(r => r.id), ['retained']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM auth_sessions').get().n, 1);
});

test('EXPLAIN QUERY PLAN uses indexes for portal mailbox, ownership, entitlement, session and pruning queries', async t => {
  const { db, env, deps, authority, sentEmails, advanceMs } = setupEnv(t);
  const statements = new Map();
  env.WAITLIST_DB = createD1Mock(db, { onResult(sql, result, values) {
    statements.set(sql, values);
    return result;
  } });
  const email = 'planner@example.com';
  db.prepare('INSERT INTO entitlements(canonical_email,granted_at) VALUES(?,?)').run(email, new Date(deps.now()).toISOString());
  await requestCode(env, deps, 'unknown-planner@example.com'); // Exercises unknown-mailbox daily cap SQL.
  await verifyCode(env, deps, email, '12345678'); // Exercises the transitional cookie-free lookup.
  const { cookie } = await signInUser(env, deps, sentEmails, email);
  async function api(path, body) {
    const res = await handleRequest(portalRequest('/api/portal/' + path, { method: body ? 'POST' : 'GET', body, cookie }), env, deps);
    assert.equal(res.status, 200);
    return res.json();
  }
  await api('license'); // Unlicensed GET writes last_provider_lookup_at.
  advanceMs(60 * 1000);
  await api('license?refresh=1'); // Refresh past 60s floor re-checks and updates last_provider_lookup_at.
  await api('license?refresh=1'); // Suppressed refresh exercises retryAfter lookup query.
  const { licenseId } = await api('license/claim', {});
  const { activation_id } = authority.addActivation(licenseId);
  await api('license'); // Cached positive GET.
  advanceMs(60 * 1000);
  await api('license'); // Stale positive GET exercises per-license cached_at CAS.
  await api('license/activations/release', { licenseId, activation_id });
  await api('license/activations/release', { licenseId, activation_id });
  await api('license/activations/release', { licenseId, activation_id });
  const fourthRelease = await handleRequest(
    portalRequest('/api/portal/license/activations/release', { method: 'POST', body: { licenseId, activation_id }, cookie }),
    env,
    deps,
  );
  assert.equal(fourthRelease.status, 429);
  await api('license/rekey', { requestId: 'queryplan_01' });
  const secondRekey = await handleRequest(
    portalRequest('/api/portal/license/rekey', { method: 'POST', body: { requestId: 'queryplan_02' }, cookie }),
    env,
    deps,
  );
  assert.equal(secondRekey.status, 429);
  await api('auth/logout', {});
  // Exercise ATTEMPTS_LIMIT_STATUS diagnostic query via nonce lockout.
  const issuedForPlan = await requestCode(env, deps, 'plan-lock@example.com');
  const planLockCookie = extractCookie(issuedForPlan, '__Host-dockingbird_login').cookie;
  const planNonceHash = db.prepare('SELECT nonce_hash FROM login_codes WHERE canonical_email = ?').get('plan-lock@example.com').nonce_hash;
  const failInsert = db.prepare('INSERT INTO login_failures(id,canonical_email,client_hash,nonce_hash,created_at) VALUES(?,?,?,?,?)');
  for (let i = 0; i < 10; i += 1) {
    failInsert.run(`plan-fail-${i}`, 'plan-lock@example.com', `other-client-${i}`, planNonceHash, new Date(deps.now()).toISOString());
  }
  assert.equal((await verifyCode(env, deps, 'plan-lock@example.com', '00000000', { cookie: planLockCookie })).status, 429);
  let pruning;
  worker.scheduled({ scheduledTime: deps.now() }, env, { waitUntil(promise) { pruning = promise; } });
  await pruning;
  // The FK index also supports account deletion without a full child-table scan.
  statements.set('DELETE FROM users WHERE canonical_email = ?', [email]);
  const used = new Set();
  for (const [sql, values] of statements) {
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...values).map(row => row.detail);
    if (sql.includes('INSERT INTO login_codes')) {
      assert.ok(plan.some(step => step.includes('idx_login_codes_client_created (client_hash=? AND created_at>?)')), plan.join('\n'));
      assert.ok(plan.some(step => step.includes('idx_login_codes_mailbox_created (canonical_email=? AND created_at>?)')), plan.join('\n'));
      assert.ok(plan.some(step => step.includes('idx_login_codes_known_expires (is_known_account=? AND expires_at>?)')), plan.join('\n'));
    }
    for (const step of plan) {
      assert.doesNotMatch(step, /SCAN (?:TABLE )?(?:login_codes|login_failures|users|auth_sessions|user_licenses|entitlements)\b/i, sql + '\n' + step);
      const name = /USING (?:COVERING )?INDEX (\w+)/.exec(step)?.[1];
      if (name) used.add(name);
    }
  }
  for (const name of [
    'idx_users_canonical_email','idx_login_codes_live','idx_login_codes_mailbox_created','idx_login_codes_expires_at','idx_login_codes_client_created',
    'idx_login_codes_nonce_created','idx_login_codes_known_expires','idx_login_failures_mailbox_client_created','idx_login_failures_mailbox_nonce_created',
    'idx_login_failures_mailbox_created','idx_login_failures_created',
    'idx_auth_sessions_expires_at','idx_auth_sessions_user_id','idx_user_licenses_user_created',
  ]) assert.ok(used.has(name), name + ' was not used: ' + [...used].join(', '));
  t.diagnostic('Indexed runtime SQL: ' + [...used].sort().join(', '));
});

test('default sign-in code generator emits 8-digit codes and rejects 6-digit codes with 422', async t => {
  const { env, deps, sentEmails } = setupEnv(t, { deps: { generateCode: undefined } });
  const email = 'eight-digit@example.com';
  const issued = await requestCode(env, deps, email);
  assert.equal(issued.status, 200);
  const { cookie } = extractCookie(issued, '__Host-dockingbird_login');
  const code = sentEmails[0].code;
  assert.match(code, /^\d{8}$/);

  const sixDigit = await verifyCode(env, deps, email, '123456', { cookie });
  assert.equal(sixDigit.status, 422);
  assert.match((await sixDigit.json()).error, /8-digit/);

  const ok = await verifyCode(env, deps, email, code, { cookie });
  assert.equal(ok.status, 200);
});

test('100 failures across 10 attacker IPs still allow a victim fresh zero-failure nonce to verify cleanly', async t => {
  const { db, env, deps, sentEmails, advanceMs } = setupEnv(t);
  const email = 'victim@example.com';

  // 10 distinct attacker IPs accumulate 100 failed verifications across 20 Turnstile-backed codes (5 guesses each).
  for (let wave = 0; wave < 2; wave += 1) {
    if (wave === 1) advanceMs(16 * 60 * 1000);
    for (let i = 1; i <= 10; i += 1) {
      const ip = `198.51.100.${i}`;
      const issued = await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': ip });
      assert.equal(issued.status, 200);
      const { cookie } = extractCookie(issued, '__Host-dockingbird_login');
      for (let g = 0; g < 5; g += 1) {
        const res = await verifyCode(env, deps, email, '00000000', { cookie, ip });
        assert.equal(res.status, 401);
      }
    }
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE canonical_email = ?').get(email).n, 100);

  // Advance past the 15-minute mailbox send window while staying inside the 24-hour lockout window.
  advanceMs(16 * 60 * 1000);

  // Victim requests a fresh code in their own browser (zero failures on this nonce) and verifies cleanly.
  const victimIp = '203.0.113.50';
  const victimReq = await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': victimIp });
  assert.equal(victimReq.status, 200);
  const victimCookie = extractCookie(victimReq, '__Host-dockingbird_login').cookie;
  const victimCode = sentEmails.at(-1).code;
  const victimVerify = await verifyCode(env, deps, email, victimCode, { cookie: victimCookie, ip: victimIp });
  assert.equal(victimVerify.status, 200);
  assert.ok(extractSessionCookie(victimVerify).token);

  // A fresh attacker IP still gets at most 1 wrong guess per fresh nonce once the 100-failure backstop is full.
  const attacker11 = '198.51.100.99';
  const attackerReq = await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': attacker11 });
  assert.equal(attackerReq.status, 200);
  const attackerCookie = extractCookie(attackerReq, '__Host-dockingbird_login').cookie;
  assert.equal((await verifyCode(env, deps, email, '00000000', { cookie: attackerCookie, ip: attacker11 })).status, 401);
  const secondGuess = await verifyCode(env, deps, email, '00000001', { cookie: attackerCookie, ip: attacker11 });
  assert.equal(secondGuess.status, 429);
  const secondBody = await secondGuess.json();
  assert.equal(secondBody.code, 'CODE_LOCKED');
  assert.equal(secondBody.error, 'This sign-in code can no longer be used. Request a new code to continue.');
});

test('missing or throwing PORTAL_LIMITER fails closed with 503 and marks config unready', async t => {
  const { env, deps, sentEmails, authority, advanceMs } = setupEnv(t);
  const user = await signInUser(env, deps, sentEmails, 'failclosed@example.com');
  const sentBefore = sentEmails.length;

  for (const [label, brokenLimiter, expectReadyBefore] of [
    ['missing', undefined, false],
    ['throwing', { async limit() { throw new Error('limiter outage'); } }, true],
  ]) {
    env.PORTAL_LIMITER = brokenLimiter;
    const cfgBefore = await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json();
    assert.equal(cfgBefore.ready, expectReadyBefore, `${label}: before`);

    for (const [path, method, body, cookie] of [
      ['/api/portal/auth/request-code', 'POST', { email: 'failclosed@example.com', token: 'test-turnstile' }, undefined],
      ['/api/portal/auth/verify', 'POST', { email: 'failclosed@example.com', code: '12345678' }, undefined],
      ['/api/portal/license', 'GET', undefined, user.cookie],
      ['/api/portal/license/claim', 'POST', {}, user.cookie],
      ['/api/portal/license/rekey', 'POST', {}, user.cookie],
      ['/api/portal/license/activations/release', 'POST', { activation_id: 'act_1' }, user.cookie],
    ]) {
      const res = await handleRequest(portalRequest(path, { method, body, cookie }), env, deps);
      assert.equal(res.status, 503, `${label}: ${path}`);
      assert.deepEqual(await res.json(), { error: 'Service temporarily unavailable.' }, `${label}: ${path}`);
    }

    const cfgAfter = await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json();
    assert.equal(cfgAfter.ready, false, `${label}: after throw`);
  }

  // After a throwing limiter, config stays ready: false for 60s and recovers when the window expires.
  advanceMs(59_999);
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).ready, false);
  advanceMs(1);
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).ready, true);

  // Trigger another throw and confirm a subsequent healthy limiter call clears unhealthy state immediately.
  assert.equal((await handleRequest(portalRequest('/api/portal/license', { cookie: user.cookie }), env, deps)).status, 503);
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).ready, false);
  env.PORTAL_LIMITER = createPortalLimiter({ limit: 100, periodMs: 60_000, now: () => deps.now() });
  assert.equal((await handleRequest(portalRequest('/api/portal/license', { cookie: user.cookie }), env, deps)).status, 200);
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).ready, true);

  assert.equal(sentEmails.length, sentBefore);
  assert.equal(authority.calls.filter(c => c.op !== 'license-get').length, 0);
});

test('per-user license rate limit enforces 10/min across multiple sessions without affecting other users', async t => {
  const { env, deps, sentEmails, authority, advanceMs } = setupEnv(t, { env: { PORTAL_CLAIM_MODE: 'trial' } });
  const alice1 = await signInUser(env, deps, sentEmails, 'alice-nb2@example.com');
  const alice2 = await signInUser(env, deps, sentEmails, 'alice-nb2@example.com');
  assert.equal(alice1.data.user.id, alice2.data.user.id);
  assert.notEqual(alice1.token, alice2.token);
  const bob = await signInUser(env, deps, sentEmails, 'bob-nb2@example.com');

  env.PORTAL_LIMITER = createPortalLimiter({ limit: 10, periodMs: 60_000, now: () => deps.now() });

  // Alice spends 6 calls on session 1 and 4 calls on session 2 -> reaches 10/min user cap.
  for (let i = 0; i < 6; i += 1) {
    assert.equal((await handleRequest(portalRequest('/api/portal/license', { cookie: alice1.cookie }), env, deps)).status, 200);
  }
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await handleRequest(portalRequest('/api/portal/license', { cookie: alice2.cookie }), env, deps)).status, 200);
  }

  // 11th call on either session across any license route returns 429 with zero additional authority calls.
  const callsAtCap = authority.calls.length;
  for (const [path, method, body, cookie] of [
    ['/api/portal/license', 'GET', undefined, alice1.cookie],
    ['/api/portal/license', 'GET', undefined, alice2.cookie],
    ['/api/portal/license/claim', 'POST', {}, alice1.cookie],
    ['/api/portal/license/rekey', 'POST', {}, alice2.cookie],
    ['/api/portal/license/activations/release', 'POST', { activation_id: 'act_1' }, alice1.cookie],
  ]) {
    const blocked = await handleRequest(portalRequest(path, { method, body, cookie }), env, deps);
    assert.equal(blocked.status, 429, path);
    assert.equal((await blocked.json()).code, 'RATE_LIMITED', path);
  }
  assert.equal(authority.calls.length, callsAtCap);

  // Bob is unaffected and can still view and claim his license.
  assert.equal((await handleRequest(portalRequest('/api/portal/license', { cookie: bob.cookie }), env, deps)).status, 200);
  assert.equal((await handleRequest(portalRequest('/api/portal/license/claim', { method: 'POST', body: {}, cookie: bob.cookie }), env, deps)).status, 200);

  // After the 60-second window rolls over, Alice can load her dashboard again.
  advanceMs(60_000);
  assert.equal((await handleRequest(portalRequest('/api/portal/license', { cookie: alice1.cookie }), env, deps)).status, 200);
});

test('W1: unauthenticated junk verify and failed-Turnstile request-code spam cannot lock out a victim mailbox', async t => {
  const { env, deps, sentEmails } = setupEnv(t);
  const limiter = createPortalLimiter({ limit: 10, periodMs: 60_000, now: () => deps.now() });
  env.PORTAL_LIMITER = limiter;
  const victim = 'victim@example.com';

  // 15 unauthenticated junk verify requests across 3 attacker IPs (missing cookie and bogus cookie).
  for (let i = 0; i < 15; i += 1) {
    const ip = `198.51.100.${Math.floor(i / 5) + 1}`;
    const cookie = i % 2 === 0 ? undefined : '__Host-dockingbird_login=bogus-nonce-value';
    const res = await verifyCode(env, deps, i % 3 === 0 ? 'victim+junk@example.com' : victim, '00000000', { ip, cookie });
    assert.equal(res.status, 401);
  }

  // 15 failed-Turnstile request-code attempts across 3 attacker IPs.
  const failingTurnstile = {
    ...deps,
    verifyFetch: async () => Response.json({ success: false, hostname: new URL(ORIGIN).hostname, action: 'portal-login' }),
  };
  for (let i = 0; i < 15; i += 1) {
    const ip = `198.51.100.${Math.floor(i / 5) + 10}`;
    const res = await requestCode(env, failingTurnstile, i % 2 === 0 ? 'victim+spam@example.com' : victim, {}, { 'CF-Connecting-IP': ip });
    assert.equal(res.status, 403);
  }

  // Neither attack path may touch mbox:victim@example.com.
  assert.equal(limiter.calls.filter(c => c.key === `mbox:${victim}`).length, 0);

  // Victim completes Turnstile from their own IP and signs in cleanly with 200.
  const victimIp = '203.0.113.42';
  const reqRes = await requestCode(env, deps, victim, {}, { 'CF-Connecting-IP': victimIp });
  assert.equal(reqRes.status, 200);
  const { cookie } = extractCookie(reqRes, '__Host-dockingbird_login');
  const code = sentEmails.at(-1).code;
  const verifyRes = await verifyCode(env, deps, victim, code, { cookie, ip: victimIp });
  assert.equal(verifyRes.status, 200);
  assert.ok(extractSessionCookie(verifyRes).token);
  assert.equal(limiter.calls.filter(c => c.key === `mbox:${victim}`).length, 1);
});

test('M19: exhausting default 500 PORTAL_DAILY_CODE_CAP with throwaway mailboxes blocks new addresses but not existing or entitled accounts', async t => {
  const { db, env, deps, sentEmails } = setupEnv(t);
  const nowIso = new Date(deps.now()).toISOString();
  await ensureUserByEmail(env.WAITLIST_DB, 'existing-user@example.com', { nowIso });
  db.prepare(
    `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at)
     VALUES ('entitled-user@example.com', 'pro', 1, 3, 30, ?)`,
  ).run(nowIso);
  db.prepare(
    `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at, revoked_at)
     VALUES ('revoked-entitled@example.com', 'pro', 1, 3, 30, ?, ?)`,
  ).run(nowIso, nowIso);

  // Fill the rolling 24h default PORTAL_DAILY_CODE_CAP (500) with 500 new throwaway mailboxes across 25 IPs.
  const warn = t.mock.method(console, 'warn', () => {});
  const expiresAt = new Date(deps.now() + 15 * 60 * 1000).toISOString();
  const seed = db.prepare(
    `INSERT INTO login_codes (id, email, canonical_email, code_hash, created_at, expires_at, attempts, consumed_at, client_hash, nonce_hash)
     VALUES (?, ?, ?, 'seedhash', ?, ?, 0, NULL, ?, ?)`,
  );
  for (let i = 0; i < 499; i += 1) {
    const addr = `throwaway-${i}@example.com`;
    seed.run(`seed-${i}`, addr, addr, nowIso, expiresAt, `seed-client-${Math.floor(i / 20)}`, `seed-nonce-${i}`);
  }
  const req500 = await requestCode(env, deps, 'throwaway-499@example.com', {}, { 'CF-Connecting-IP': '198.51.100.50' });
  assert.equal(req500.status, 200);
  assert.equal(warn.mock.callCount(), 0); // Warning fired at 400; 500 does not duplicate it.

  // 501st new throwaway mailbox (and a revoked-entitlement unknown mailbox) are blocked with 429.
  const req501 = await requestCode(env, deps, 'throwaway-500@example.com', {}, { 'CF-Connecting-IP': '198.51.100.51' });
  assert.equal(req501.status, 429);
  assert.equal(req501.headers.get('Retry-After'), null);
  const reqRevokedEnt = await requestCode(env, deps, 'revoked-entitled@example.com', {}, { 'CF-Connecting-IP': '198.51.100.52' });
  assert.equal(reqRevokedEnt.status, 429);

  // Existing account (including alias) and currently entitled mailbox STILL get 200 and sign in cleanly!
  for (const [email, ip] of [
    ['existing-user+login@example.com', '203.0.113.10'],
    ['entitled-user@example.com', '203.0.113.11'],
  ]) {
    const req = await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': ip });
    assert.equal(req.status, 200, email);
    const { cookie } = extractCookie(req, '__Host-dockingbird_login');
    const code = sentEmails.at(-1).code;
    const verified = await verifyCode(env, deps, email, code, { cookie, ip });
    assert.equal(verified.status, 200, email);
    assert.ok(extractSessionCookie(verified).token, email);
  }
});

test('Minor 2: locked-out challenge nonce returns CODE_LOCKED guidance and requesting a fresh code immediately succeeds', async t => {
  const { db, env, deps, sentEmails } = setupEnv(t);
  const email = 'minor2@example.com';
  const nowIso = new Date(deps.now()).toISOString();
  const insert = db.prepare('INSERT INTO login_failures(id,canonical_email,client_hash,nonce_hash,created_at) VALUES(?,?,?,?,?)');
  for (let i = 0; i < 100; i += 1) {
    insert.run(`attack-${i}`, email, `attacker-client-${i}`, `attacker-nonce-${i}`, nowIso);
  }

  const userIp = '203.0.113.77';
  const req1 = await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': userIp });
  assert.equal(req1.status, 200);
  const cookie1 = extractCookie(req1, '__Host-dockingbird_login').cookie;

  // One typo on challenge 1 consumes its fresh-nonce exemption; second try gets CODE_LOCKED.
  assert.equal((await verifyCode(env, deps, email, '00000000', { cookie: cookie1, ip: userIp })).status, 401);
  const locked = await verifyCode(env, deps, email, sentEmails.at(-1).code, { cookie: cookie1, ip: userIp });
  assert.equal(locked.status, 429);
  assert.deepEqual(await locked.json(), {
    code: 'CODE_LOCKED',
    error: 'This sign-in code can no longer be used. Request a new code to continue.',
  });

  // Requesting a fresh code works immediately and verifies with 200!
  const req2 = await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': userIp });
  assert.equal(req2.status, 200);
  const cookie2 = extractCookie(req2, '__Host-dockingbird_login').cookie;
  const verified = await verifyCode(env, deps, email, sentEmails.at(-1).code, { cookie: cookie2, ip: userIp });
  assert.equal(verified.status, 200);
  assert.ok(extractSessionCookie(verified).token);
});

test('M1: known-account and unknown-mailbox 24h sign-in budgets are strictly isolated in both directions', async t => {
  // Direction (a): 500 sign-ins by existing customers leave unknown-mailbox count at 0, so a brand-new Stripe buyer still gets 200.
  {
    const { db, env, deps, sentEmails } = setupEnv(t);
    const nowIso = new Date(deps.now()).toISOString();
    const expiresAt = new Date(deps.now() + 15 * 60 * 1000).toISOString();
    const seed = db.prepare(
      `INSERT INTO login_codes (id, email, canonical_email, code_hash, created_at, expires_at, attempts, consumed_at, client_hash, nonce_hash, is_known_account)
       VALUES (?, ?, ?, 'seedhash', ?, ?, 0, NULL, ?, ?, 1)`,
    );
    for (let i = 0; i < 500; i += 1) {
      const addr = `customer-${i}@example.com`;
      seed.run(`known-${i}`, addr, addr, nowIso, expiresAt, `known-client-${Math.floor(i / 20)}`, `known-nonce-${i}`);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_codes WHERE is_known_account = 1').get().n, 500);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_codes WHERE is_known_account = 0').get().n, 0);

    // Brand-new Stripe buyer (not yet in users or entitlements) STILL gets 200 and signs in cleanly!
    const buyerEmail = 'new-stripe-buyer@example.com';
    const buyerIp = '203.0.113.201';
    const buyerReq = await requestCode(env, deps, buyerEmail, {}, { 'CF-Connecting-IP': buyerIp });
    assert.equal(buyerReq.status, 200);
    assert.equal(
      db.prepare('SELECT is_known_account FROM login_codes WHERE canonical_email = ?').get(buyerEmail).is_known_account,
      0,
    );
    const buyerCookie = extractCookie(buyerReq, '__Host-dockingbird_login').cookie;
    const buyerVerify = await verifyCode(env, deps, buyerEmail, sentEmails.at(-1).code, { cookie: buyerCookie, ip: buyerIp });
    assert.equal(buyerVerify.status, 200);
    assert.ok(extractSessionCookie(buyerVerify).token);
  }

  // Direction (b): 500 unknown sign-ins leave known-account count at 0, so existing customers still get 200,
  // and exhausting PORTAL_KNOWN_DAILY_CODE_CAP does not block unknown mailboxes either.
  {
    const { db, env, deps, sentEmails } = setupEnv(t, { env: { PORTAL_KNOWN_DAILY_CODE_CAP: '2' } });
    const nowIso = new Date(deps.now()).toISOString();
    const expiresAt = new Date(deps.now() + 15 * 60 * 1000).toISOString();
    await ensureUserByEmail(env.WAITLIST_DB, 'existing-1@example.com', { nowIso });
    await ensureUserByEmail(env.WAITLIST_DB, 'existing-2@example.com', { nowIso });
    db.prepare(
      `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at)
       VALUES ('entitled-3@example.com', 'pro', 1, 3, 30, ?)`,
    ).run(nowIso);

    const seed = db.prepare(
      `INSERT INTO login_codes (id, email, canonical_email, code_hash, created_at, expires_at, attempts, consumed_at, client_hash, nonce_hash, is_known_account)
       VALUES (?, ?, ?, 'seedhash', ?, ?, 0, NULL, ?, ?, 0)`,
    );
    for (let i = 0; i < 499; i += 1) {
      const addr = `anon-${i}@example.com`;
      seed.run(`anon-${i}`, addr, addr, nowIso, expiresAt, `anon-client-${Math.floor(i / 20)}`, `anon-nonce-${i}`);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_codes WHERE is_known_account = 1').get().n, 0);

    // 2 known-account sign-ins fill PORTAL_KNOWN_DAILY_CODE_CAP=2 (leaving unknown count at 499).
    const k1 = await requestCode(env, deps, 'existing-1@example.com', {}, { 'CF-Connecting-IP': '203.0.113.1' });
    const k2 = await requestCode(env, deps, 'existing-2@example.com', {}, { 'CF-Connecting-IP': '203.0.113.2' });
    assert.equal(k1.status, 200);
    assert.equal(k2.status, 200);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_codes WHERE is_known_account = 1').get().n, 2);

    // 3rd known account hits PORTAL_KNOWN_DAILY_CODE_CAP -> 429, while the 500th unknown mailbox STILL gets 200!
    const k3 = await requestCode(env, deps, 'entitled-3@example.com', {}, { 'CF-Connecting-IP': '203.0.113.3' });
    assert.equal(k3.status, 429);
    const anon500 = await requestCode(env, deps, 'anon-499@example.com', {}, { 'CF-Connecting-IP': '203.0.113.4' });
    assert.equal(anon500.status, 200);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM login_codes WHERE is_known_account = 0').get().n, 500);

    // 501st unknown mailbox is now blocked with 429.
    const anon501 = await requestCode(env, deps, 'anon-500@example.com', {}, { 'CF-Connecting-IP': '203.0.113.5' });
    assert.equal(anon501.status, 429);
    assert.equal(sentEmails.length, 3);
  }
});

test('B2: missing or throwing PORTAL_AUTHORITY_LIMITER fails closed with 503 on all 4 license routes and marks config unready', async t => {
  const { env, deps, sentEmails, authority, advanceMs } = setupEnv(t, { env: { PORTAL_CLAIM_MODE: 'trial' } });
  const freshUser = await signInUser(env, deps, sentEmails, 'auth-limiter@example.com');
  const licensedUser = await signInUser(env, deps, sentEmails, 'auth-limiter-owned@example.com');

  // Give licensedUser a recorded license + activation while the limiter is healthy.
  const seedClaim = await handleRequest(
    portalRequest('/api/portal/license/claim', { method: 'POST', body: {}, cookie: licensedUser.cookie }),
    env,
    deps,
  );
  assert.equal(seedClaim.status, 200);
  const { licenseId } = await seedClaim.json();
  const act = authority.addActivation(licenseId, { activation_id: 'act-limiter-1', label: 'Limiter Mac' });

  // Advance past the 60s snapshot TTL so GET on licensedUser must also consult the authority.
  advanceMs(60 * 1000);

  const original = env.PORTAL_AUTHORITY_LIMITER;
  const callsBeforeBroken = authority.calls.length;

  // Missing PORTAL_AUTHORITY_LIMITER -> config.ready = false and ALL 4 routes return 503 with 0 authority calls.
  env.PORTAL_AUTHORITY_LIMITER = undefined;
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).ready, false);
  for (const [label, path, method, body, cookie] of [
    ['GET fresh', '/api/portal/license', 'GET', undefined, freshUser.cookie],
    ['GET licensed', '/api/portal/license', 'GET', undefined, licensedUser.cookie],
    ['POST claim', '/api/portal/license/claim', 'POST', {}, freshUser.cookie],
    ['POST rekey', '/api/portal/license/rekey', 'POST', { licenseId }, licensedUser.cookie],
    ['POST release', '/api/portal/license/activations/release', 'POST', { licenseId, activation_id: act.activation_id }, licensedUser.cookie],
  ]) {
    const res = await handleRequest(portalRequest(path, { method, body, cookie }), env, deps);
    assert.equal(res.status, 503, `missing: ${label}`);
    assert.deepEqual(await res.json(), { error: 'Service temporarily unavailable.' }, `missing: ${label}`);
  }
  assert.equal(authority.calls.length, callsBeforeBroken);

  // Throwing PORTAL_AUTHORITY_LIMITER -> ALL 4 routes fail closed 503 with 0 authority calls (never hiding behind cache)
  // and mark config unready for 60s.
  env.PORTAL_AUTHORITY_LIMITER = { async limit() { throw new Error('authority limiter outage'); } };
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).ready, true);
  for (const [label, path, method, body, cookie] of [
    ['GET fresh', '/api/portal/license', 'GET', undefined, freshUser.cookie],
    ['GET licensed stale', '/api/portal/license', 'GET', undefined, licensedUser.cookie],
    ['POST claim', '/api/portal/license/claim', 'POST', {}, freshUser.cookie],
    ['POST rekey', '/api/portal/license/rekey', 'POST', { licenseId }, licensedUser.cookie],
    ['POST release', '/api/portal/license/activations/release', 'POST', { licenseId, activation_id: act.activation_id }, licensedUser.cookie],
  ]) {
    const res = await handleRequest(portalRequest(path, { method, body, cookie }), env, deps);
    assert.equal(res.status, 503, `throwing: ${label}`);
    assert.deepEqual(await res.json(), { error: 'Service temporarily unavailable.' }, `throwing: ${label}`);
  }
  assert.equal(authority.calls.length, callsBeforeBroken);
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).ready, false);

  // Config recovers after 60s or immediately after a healthy PORTAL_AUTHORITY_LIMITER call.
  advanceMs(59_999);
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).ready, false);
  advanceMs(1);
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).ready, true);

  // Trigger unhealthy again and verify healthy PORTAL_LIMITER call does not prematurely clear authority limiter unhealthy state.
  assert.equal((await handleRequest(portalRequest('/api/portal/license', { cookie: freshUser.cookie }), env, deps)).status, 503);
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).ready, false);
  assert.equal((await requestCode(env, deps, 'other@example.com')).status, 200);
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).ready, false);

  env.PORTAL_AUTHORITY_LIMITER = original;
  assert.equal((await handleRequest(portalRequest('/api/portal/license', { cookie: freshUser.cookie }), env, deps)).status, 200);
  assert.equal((await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json()).ready, true);
});

test('m9: exhausting all 5 attempts on a live sign-in code returns 429 CODE_LOCKED even for the right code', async t => {
  const { db, env, deps, sentEmails } = setupEnv(t);
  const email = 'm9-exhausted@example.com';
  const ip = '203.0.113.88';
  const req1 = await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': ip });
  assert.equal(req1.status, 200);
  const cookie1 = extractCookie(req1, '__Host-dockingbird_login').cookie;
  const rightCode = sentEmails.at(-1).code;

  for (let i = 0; i < 5; i += 1) {
    const bad = await verifyCode(env, deps, email, '00000000', { cookie: cookie1, ip });
    assert.equal(bad.status, 401);
  }

  // 6th submission with the exact RIGHT code must return 429 CODE_LOCKED, never 401 or 200.
  const sixth = await verifyCode(env, deps, email, rightCode, { cookie: cookie1, ip });
  assert.equal(sixth.status, 429);
  assert.deepEqual(await sixth.json(), {
    code: 'CODE_LOCKED',
    error: 'This sign-in code can no longer be used. Request a new code to continue.',
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get().n, 0);

  // Requesting a fresh code works immediately and signs in cleanly.
  const req2 = await requestCode(env, deps, email, {}, { 'CF-Connecting-IP': ip });
  assert.equal(req2.status, 200);
  const cookie2 = extractCookie(req2, '__Host-dockingbird_login').cookie;
  const ok = await verifyCode(env, deps, email, sentEmails.at(-1).code, { cookie: cookie2, ip });
  assert.equal(ok.status, 200);
  assert.ok(extractSessionCookie(ok).token);
});

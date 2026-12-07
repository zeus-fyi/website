import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import worker, { handleRequest } from '../worker.mjs';
import { accountAccess, claimPresentation, licenseSummary, mountPortal, portalRequest } from '../public/assets/account.js';
import { setImmediate as settle } from 'node:timers/promises';

const root = new URL('../public/', import.meta.url);
const origin = 'https://dockingbird.zeus.fyi';
const files = {
  '/account/': ['account/index.html', 'text/html'],
  '/assets/account.css': ['assets/account.css', 'text/css'],
  '/assets/account.js': ['assets/account.js', 'text/javascript'],
};

test('the Worker serves the account entry page and both assets under the site CSP', async () => {
  const env = { ASSETS: { async fetch(request) {
    const [file, type] = files[new URL(request.url).pathname];
    return new Response(await readFile(new URL(file, root)), { headers: { 'Content-Type': type } });
  } } };
  for (const [path, [, type]] of Object.entries(files)) {
    const response = await handleRequest(new Request(origin + path), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), type);
    const source = await response.text();
    assert.doesNotMatch(source, /[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\uFE0E\u200D]/u);
    if (type !== 'text/html') continue;
    const policy = response.headers.get('Content-Security-Policy');
    const inline = [...source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(([, attrs]) => !/\bsrc=/.test(attrs));
    assert.equal(inline.length, 0);
    assert.doesNotMatch(policy, /'unsafe-inline'|'sha256-|googletagmanager/);
    assert.doesNotMatch(source, /\son\w+=/i);
    assert.match(source, /<script type="module" src="\/assets\/account\.js"><\/script>/);
    assert.match(source, /href="\/assets\/account\.css"/);
    assert.match(source, /inputmode="numeric" autocomplete="one-time-code" minlength="8" maxlength="8" pattern="\[0-9\]\{8\}"/);
  }
});

test('access states use readiness, session and email sign-in capability', async () => {
  let sessionCalls = 0;
  let config = { ready: false, auth: { emailCode: false } };
  let status = 401;
  const user = { email: 'user@example.com' };
  const request = async path => {
    if (path === 'config') return config;
    assert.equal(path, 'session');
    sessionCalls++;
    if (status !== 200) throw Object.assign(new Error(), { status });
    return { user };
  };
  assert.deepEqual(await accountAccess(request), { view: 'unavailable', config });
  assert.equal(sessionCalls, 0);
  config = { ready: true, auth: { emailCode: true }, turnstileSiteKey: 'public-key', claimMode: 'trial', trialDays: 14 };
  assert.deepEqual(await accountAccess(request), { view: 'sign-in', config });
  config.auth.emailCode = false;
  assert.deepEqual(await accountAccess(request), { view: 'unavailable', config });
  status = 200;
  assert.deepEqual(await accountAccess(request), { view: 'account', user, config });
  status = 503;
  await assert.rejects(accountAccess(request), { status: 503 });
});

test('account requests use the cookie session, bypass caches, and send JSON only for mutations', async () => {
  const post = { activation_id: 'act_1' };
  const sent = [];
  const fetcher = async (url, options) => {
    sent.push({ url, options });
    return Response.json({ ok: true });
  };
  await portalRequest('license', undefined, fetcher);
  assert.deepEqual(await portalRequest('license/activations/release', post, fetcher), { ok: true });
  assert.equal(sent[0].url, '/api/portal/license');
  assert.equal(sent[0].options.method, 'GET');
  assert.equal(sent[0].options.body, undefined);
  assert.equal(sent[1].url, '/api/portal/license/activations/release');
  assert.equal(sent[1].options.method, 'POST');
  assert.equal(sent[1].options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(sent[1].options.body), post);
  for (const { options } of sent) {
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.cache, 'no-store');
  }
});

test('account requests preserve expired-code and delivery feedback and handle rate limits and non-JSON outages', async () => {
  for (const code of ['NO_ENTITLEMENT', 'REAUTH_REQUIRED']) {
    const response = Response.json({ code, error: 'Customer-facing message' }, { status: 403 });
    await assert.rejects(portalRequest('license/rekey', {}, async () => response), { status: 403, code, message: 'Customer-facing message' });
  }
  for (const [response, message] of [
    [Response.json({ error: 'Invalid or expired sign-in code.' }, { status: 401 }), /invalid or expired/i],
    [Response.json({ error: 'Email delivery is temporarily paused.' }, { status: 503 }), /temporarily paused/],
    [Response.json({}, { status: 429, headers: { 'Retry-After': '900' } }), /15 minutes/],
    [
      Response.json(
        { code: 'CODE_LOCKED', error: 'This sign-in code can no longer be used. Request a new code to continue.' },
        { status: 429 },
      ),
      /^This sign-in code can no longer be used\. Request a new code to continue\.$/,
    ],
    [new Response('upstream outage', { status: 503 }), /temporarily unavailable/],
  ]) {
    await assert.rejects(portalRequest('auth/verify', {}, async () => response), error => {
      assert.equal(error.status, response.status);
      assert.match(error.message, message);
      return true;
    });
  }
});

test('the account offers only assigned licenses or authorized bounded trials', () => {
  const entitlement = { claimMode: 'entitlement' };
  const trial = { claimMode: 'trial', trialDays: 8 };
  assert.equal(claimPresentation(entitlement, {}).canClaim, false);
  assert.equal(claimPresentation(entitlement, { canClaim: true }).canClaim, true);
  assert.match(claimPresentation(trial, { canClaim: true }).description, /8-day trial/);
  for (const config of [entitlement, trial]) {
    for (const [claimBlockCode, title] of [
      ['NO_ENTITLEMENT', /no license assigned/i],
      ['LICENSE_REVOKED', /revoked/i],
      ['LICENSE_ORPHANED', /needs review/i],
      ['ENTITLEMENT_INVALID', /needs review/i],
    ]) {
      const state = claimPresentation(config, { canClaim: false, claimBlockCode });
      assert.equal(state.canClaim, false);
      assert.match(state.title, title);
    }
  }
});

test('Worker failures return fixed no-store JSON with portal security headers', async () => {
  const response = await handleRequest(new Request(origin + '/account/'), {
    ASSETS: { fetch: () => { throw new Error('private detail'); } },
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'Service temporarily unavailable.' });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('Strict-Transport-Security'), 'max-age=31536000; includeSubDomains');
  assert.doesNotMatch(response.headers.get('Content-Security-Policy'), /google|unsafe-inline/);
});

test('the deployed Worker schedules indexed retention cleanup with alternate hosts disabled', async () => {
  const config = JSON.parse(await readFile(new URL('../wrangler.json', import.meta.url), 'utf8'));
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.deepEqual(config.triggers.crons, ['*/30 * * * *']);
  assert.deepEqual(config.ratelimits, [
    { name: 'PORTAL_LIMITER', namespace_id: '1001', simple: { limit: 10, period: 60 } },
    { name: 'PORTAL_AUTHORITY_LIMITER', namespace_id: '1002', simple: { limit: 1500, period: 60 } },
  ]);
  let batch;
  const db = {
    prepare(sql) { return { bind: value => ({ sql, value }) }; },
    async batch(statements) { batch = statements; },
  };
  const scheduledTime = Date.parse('2026-01-02T00:30:00.000Z');
  let task;
  worker.scheduled({ scheduledTime }, { WAITLIST_DB: db }, { waitUntil(promise) { task = promise; } });
  assert.ok(task instanceof Promise);
  await task;
  assert.equal(batch.length, 3);
  assert.match(batch[0].sql, /DELETE FROM login_codes WHERE expires_at </i);
  assert.equal(batch[0].value, '2026-01-01T00:30:00.000Z');
  assert.match(batch[1].sql, /DELETE FROM auth_sessions WHERE expires_at </i);
  assert.equal(batch[1].value, '2026-01-02T00:30:00.000Z');
  assert.match(batch[2].sql, /DELETE FROM login_failures WHERE created_at </i);
  assert.equal(batch[2].value, '2026-01-01T00:30:00.000Z');
});

test('license overview follows live capacity, ignores released computers and respects license status and term', () => {
  const input = {
    license: { status: 'active', term_end: null, seats: 1, computers_per_seat: 3 },
    entitlement: { computersHeld: 1, computersMax: 3 },
    activations: [{ activation_id: 'current' }, { activation_id: 'old', released_at: '2026-01-02T00:00:00Z' }],
  };
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.deepEqual(licenseSummary(input, now), { machines: [input.activations[0]], held: 1, max: 3, status: 'active' });
  input.entitlement = { computersHeld: 6, computersMax: 6 };
  assert.equal(licenseSummary(input, now).max, 6);
  assert.equal(licenseSummary(input, now).held, 6);
  input.license.term_end = '2026-02-01T00:00:00Z';
  assert.equal(licenseSummary(input, now).status, 'active');
  input.license.term_end = '2025-12-31T00:00:00Z';
  assert.equal(licenseSummary(input, now).status, 'expired');
  for (const status of ['suspended', 'revoked', 'expired']) {
    input.license.status = status;
    assert.equal(licenseSummary(input, now).status, status);
  }
});

// Use the real page IDs, initial visibility, events and API client. The small DOM
// double keeps these interaction regressions runnable with the site's Node-only tests.
async function accountPage(t, respond) {
  class Control extends EventTarget {
    children = [];
    classList = { toggle() {} };
    dataset = {};
    textContent = '';
    value = '';
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren() { this.children = []; }
    setAttribute(name, value) { this[name] = value; }
    reset() {}
    focus() {}
    select() {}
    scrollIntoView() {}
  }
  const html = await readFile(new URL('account/index.html', root), 'utf8');
  const nodes = {};
  for (const [tag, name] of html.matchAll(/<[^<>]*?\bid="([^"]+)"[^<>]*>/g)) {
    const control = new Control();
    control.id = name;
    control.hidden = /\shidden\b/.test(tag);
    control.disabled = /\sdisabled\b/.test(tag);
    nodes[name] = control;
  }
  const window = new EventTarget();
  let challenge;
  let widgetCount = 0;
  let resets = 0;
  window.turnstile = {
    render(container, options) {
      challenge = { container, options };
      return String(++widgetCount);
    },
    remove() { challenge = undefined; },
    reset() { ++resets; },
  };
  globalThis.document = { getElementById: name => nodes[name], createElement: () => new Control() };
  globalThis.window = window;
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = url.replace('/api/portal/', '');
    const body = options.body && JSON.parse(options.body);
    calls.push({ path, body });
    const data = await respond(path, body);
    return data instanceof Response ? data : Response.json(data);
  });
  await mountPortal();
  return {
    nodes, calls, challenge: () => challenge, resets: () => resets,
    async dispatch(name, type = 'click', submitter) {
      const control = typeof name === 'string' ? nodes[name] : name;
      if (control.disabled) assert.fail('Attempt to use a disabled control: ' + (control.id || control.textContent));
      control.dispatchEvent(Object.assign(new Event(type), { submitter }));
      await settle();
    },
  };
}

const loginConfig = { ready: true, auth: { emailCode: true }, turnstileSiteKey: 'public-key', claimMode: 'entitlement' };
const accountUser = { email: 'member@example.com' };
const install = { steps: [] };

test('send and resend consume fresh Turnstile tokens, and a resend outage still permits code verification', async t => {
  const page = await accountPage(t, (path, body) => {
    if (path === 'config') return loginConfig;
    if (path === 'session') return Response.json({}, { status: 401 });
    if (path === 'auth/request-code') {
      if (body.token === 'first-token') return Response.json({ error: 'Verification expired.' }, { status: 403 });
      return { destination: accountUser.email };
    }
    if (path === 'auth/verify') return { user: accountUser };
    if (path === 'license') return { licenses: [], canClaim: false, claimBlockCode: 'NO_ENTITLEMENT', install };
    assert.fail('Unexpected request: ' + path);
  });
  const { nodes } = page;
  assert.equal(nodes['send-code'].disabled, true);
  assert.equal(page.challenge().container.id, 'email-challenge');
  assert.equal(page.challenge().options.action, 'portal-login');
  assert.equal(page.challenge().options.sitekey, 'public-key');
  nodes.email.value = 'member+tag@example.com';
  page.challenge().options.callback('first-token');
  await page.dispatch('email-form', 'submit', nodes['send-code']);
  assert.equal(page.resets(), 1);
  assert.equal(nodes['send-code'].disabled, true);
  page.challenge().options.callback('second-token');
  await page.dispatch('email-form', 'submit', nodes['send-code']);
  assert.equal(nodes['code-email'].textContent, accountUser.email);
  assert.equal(page.challenge().container.id, 'resend-challenge');
  assert.equal(nodes.resend.disabled, true);
  page.challenge().options.callback('resend-token');
  await page.dispatch('resend');
  assert.equal(page.resets(), 2);
  assert.deepEqual(page.calls.filter(call => call.path === 'auth/request-code').map(call => call.body.token),
    ['first-token', 'second-token', 'resend-token']);
  page.challenge().options['error-callback']();
  assert.equal(nodes.resend.disabled, true);
  assert.equal(nodes['retry-challenge'].hidden, false);
  assert.equal(nodes['code-form'].hidden, false);
  nodes.code.value = '01234567';
  await page.dispatch('code-form', 'submit', new EventTarget());
  assert.deepEqual(page.calls.find(call => call.path === 'auth/verify').body, { email: accountUser.email, code: '01234567' });
  assert.equal(nodes.unassigned.hidden, false);
  assert.equal(nodes.claim.hidden, true);
});

test('a newly issued key survives an unrecorded issuance until the user saves it', async t => {
  let licenseReads = 0;
  const page = await accountPage(t, path => {
    if (path === 'config') return loginConfig;
    if (path === 'session') return { user: accountUser };
    if (path === 'license/claim') return { key: 'one-time-test-key', recorded: false, keyEmailSent: false };
    if (path === 'license') {
      if (++licenseReads === 1) return { licenses: [], canClaim: true, install };
      return Response.json({}, { status: 503 });
    }
    assert.fail('Unexpected request: ' + path);
  });
  await page.dispatch('claim');
  assert.deepEqual(page.calls.find(call => call.path === 'license/claim').body, { emailKey: true });
  assert.match(page.nodes['delivery-note'].textContent, /Copy your key/);
  assert.equal(page.nodes.key.textContent, 'one-time-test-key');
  assert.equal(page.nodes.reveal.hidden, false);
  assert.equal(page.nodes['recording-note'].hidden, false);
  assert.equal(licenseReads, 1);
  await page.dispatch('saved');
  assert.equal(licenseReads, 2);
  assert.equal(page.nodes.key.textContent, '');
  assert.equal(page.nodes['retry-license'].hidden, false);
});

test('a replayed claim with a null key selects the existing license without revealing a key', async t => {
  let licenseReads = 0;
  const licenses = ['first-license', 'existing-license'].map(license_id => ({
    license_id, plan: 'pro', status: 'active', entitlement: { computersHeld: 0, computersMax: 3 }, activations: [],
  }));
  const page = await accountPage(t, path => {
    if (path === 'config') return loginConfig;
    if (path === 'session') return { user: accountUser };
    if (path === 'license/claim') return { licenseId: 'existing-license', alreadyIssued: true, key: null };
    if (path === 'license') {
      if (++licenseReads === 1) return { licenses: [], canClaim: true, install };
      return { licenses, install };
    }
    assert.fail('Unexpected request: ' + path);
  });
  await page.dispatch('claim');
  const { nodes } = page;
  assert.equal(licenseReads, 2);
  assert.equal(nodes['license-select'].value, 'existing-license');
  assert.equal(nodes['claim-panel'].hidden, true);
  assert.equal(nodes.overview.hidden, false);
  assert.equal(nodes.reveal.hidden, true);
  assert.equal(nodes.key.textContent, '');
  assert.match(nodes['account-feedback'].textContent, /already been issued/i);
});

test('linked computer rows show the activation date and fall back to the legacy creation date', async t => {
  const activated = '2026-07-19T12:00:00Z';
  const created = '2023-03-10T12:00:00Z';
  const page = await accountPage(t, path => {
    if (path === 'config') return loginConfig;
    if (path === 'session') return { user: accountUser };
    if (path === 'license') return { licenses: [{
      license_id: 'office-license', status: 'active', plan: 'pro', entitlement: { computersHeld: 2, computersMax: 3 },
      activations: [
        { activation_id: 'a', label: 'Workstation', activated_at: activated, created_at: created },
        { activation_id: 'b', label: 'Laptop', created_at: created },
      ],
    }], install };
    assert.fail('Unexpected request: ' + path);
  });
  const dateText = value => new Date(value).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const machineInfo = page.nodes['machine-list'].children.map(item => item.children[0].children[0].children.map(node => node.textContent));
  assert.deepEqual(machineInfo, [['Workstation', 'Linked ' + dateText(activated)], ['Laptop', 'Linked ' + dateText(created)]]);
});

test('license selection scopes mutations and an uncertain rekey requires a fresh confirmation', async t => {
  const licenses = ['revoked', 'active', 'active'].map((status, i) => ({
    license_id: 'license-' + i, plan: 'pro', status,
    entitlement: { computersHeld: 1, computersMax: 3 }, activations: [{ label: 'Office', activation_id: 'machine-' + i }],
  }));
  const attempts = [];
  const page = await accountPage(t, (path, body) => {
    if (path === 'config') return loginConfig;
    if (path === 'session') return { user: accountUser };
    if (path === 'license') return { licenses, install };
    if (path === 'license/rekey') {
      attempts.push(body);
      if (attempts.length === 1) throw new TypeError('Connection lost');
      if (attempts.length === 2) return Response.json({}, { status: 503 });
      if (attempts.length === 3) return { key: null };
      if (attempts.length === 4) return { key: 'new-test-key' };
      return Response.json({ code: 'REAUTH_REQUIRED', error: 'Sign in again to rotate your key.' }, { status: 403 });
    }
    if (path === 'license/activations/release' || path === 'auth/logout') return { ok: true };
    assert.fail('Unexpected request: ' + path);
  });
  const { nodes } = page;
  assert.equal(nodes['license-picker'].hidden, false);
  assert.equal(nodes.security.hidden, true);
  assert.equal(nodes['machine-list'].children[0].children.length, 1);
  nodes['license-select'].value = 'license-2';
  await page.dispatch('license-select', 'change');
  assert.equal(nodes.security.hidden, false);
  const [row, confirmation] = nodes['machine-list'].children[0].children;
  await page.dispatch(row.children.find(control => control.textContent === 'Unlink'));
  const release = confirmation.children[1].children.find(control => control.textContent === 'Confirm unlink');
  await page.dispatch(release);
  assert.deepEqual(page.calls.find(call => call.path.endsWith('/release')).body, { licenseId: 'license-2', activation_id: 'machine-2' });
  assert.equal(nodes['license-select'].value, 'license-2');
  for (let i = 1; i <= 3; i++) {
    await page.dispatch('rotate');
    assert.equal(nodes['rotate-confirm'].hidden, false);
    await page.dispatch('confirm-rotate');
    assert.equal(attempts.length, i);
    assert.equal(nodes['rotate-confirm'].hidden, true);
    assert.equal(nodes['confirm-rotate'].disabled, true);
    assert.equal(nodes.reveal.hidden, true);
    assert.match(nodes['security-feedback'].textContent, /may already have rotated/i);
  }
  await page.dispatch('rotate');
  await page.dispatch('confirm-rotate');
  assert.equal(nodes.reveal.hidden, false);
  assert.equal(nodes.key.textContent, 'new-test-key');
  await page.dispatch('saved');
  await page.dispatch('rotate');
  await page.dispatch('confirm-rotate');
  assert.equal(attempts.length, 5);
  assert.equal(new Set(attempts.map(attempt => attempt.requestId)).size, 5);
  for (const attempt of attempts) {
    assert.match(attempt.requestId, /^[\w-]{8,64}$/);
    assert.equal(attempt.licenseId, 'license-2');
    assert.equal(attempt.emailKey, true);
    assert.equal(attempt.release_activations, false);
  }
  assert.equal(nodes.reauth.hidden, false);
  await page.dispatch('reauth');
  assert.equal(nodes['email-form'].hidden, false);
  assert.equal(nodes.email.value, accountUser.email);
});

test('M4: Refresh licenses button fetches ?refresh=1, handles refreshed vs cached/cooldown feedback, and preserves dashboard on error', async t => {
  const pro = {
    license_id: 'lic-pro', plan: 'pro', status: 'active',
    entitlement: { computersHeld: 0, computersMax: 3 }, activations: [],
  };
  const team = {
    license_id: 'lic-team', plan: 'team', status: 'active',
    entitlement: { computersHeld: 1, computersMax: 15 }, activations: [{ activation_id: 'a1', label: 'Mac Studio' }],
  };
  let refreshCalls = 0;
  const page = await accountPage(t, path => {
    if (path === 'config') return loginConfig;
    if (path === 'session') return { user: accountUser };
    if (path === 'license') return { licenses: [pro], refreshed: true, install };
    if (path === 'license?refresh=1') {
      refreshCalls += 1;
      if (refreshCalls === 1) return { licenses: [team, pro], refreshed: true, install };
      if (refreshCalls === 2) return { licenses: [team, pro], refreshed: false, retryAfterSeconds: 42, install };
      if (refreshCalls === 3) return { licenses: [team, pro], refreshed: false, stale: true, install };
      return Response.json({ code: 'RATE_LIMITED', error: 'Too many licensing requests.' }, { status: 429 });
    }
    if (path === 'license/rekey') return { key: 'one-time-rotated-key' };
    assert.fail('Unexpected request: ' + path);
  });
  const { nodes } = page;
  assert.equal(nodes['refresh-licenses'].hidden, false);
  assert.equal(nodes['license-picker'].hidden, true);
  assert.equal(nodes['license-select'].children.length, 1);

  await page.dispatch('refresh-licenses');
  assert.equal(refreshCalls, 1);
  assert.equal(nodes['license-picker'].hidden, false);
  assert.equal(nodes['license-select'].children.length, 2);
  assert.equal(nodes['account-feedback'].textContent, 'Licenses refreshed.');

  // Suppressed refresh (within 60s floor) must NOT claim "Licenses refreshed."; it shows retry countdown.
  await page.dispatch('refresh-licenses');
  assert.equal(refreshCalls, 2);
  assert.equal(nodes['account-feedback'].textContent, 'Already checked recently. Try again in 42s.');

  // Degraded cached refresh without retryAfterSeconds shows cached-status notice.
  await page.dispatch('refresh-licenses');
  assert.equal(refreshCalls, 3);
  assert.equal(nodes['account-feedback'].textContent, 'Showing cached license status.');

  // Transient refresh error keeps the current dashboard visible while showing feedback.
  await page.dispatch('refresh-licenses');
  assert.equal(refreshCalls, 4);
  assert.equal(nodes.dashboard.hidden, false);
  assert.equal(nodes['refresh-licenses'].hidden, false);
  assert.match(nodes['account-feedback'].textContent, /too many requests/i);

  // Refresh button hides during key reveal so a freshly minted key can never be discarded.
  await page.dispatch('rotate');
  await page.dispatch('confirm-rotate');
  assert.equal(nodes.reveal.hidden, false);
  assert.equal(nodes['refresh-licenses'].hidden, true);
});

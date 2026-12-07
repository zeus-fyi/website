import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { getLicense, createLicensePortalClient } from '../license_portal.mjs';
import { handleRequest } from '../worker.mjs';
import { claimPolicy } from '../portal_licenses.mjs';
import { createD1Mock, createPortalLimiter, setupEnv, portalRequest, signInUser } from './portal-fixture.mjs';

const BASE = '/api/portal/license';
const GENERIC = 'Licensing service is temporarily unavailable. Please try again.';

async function account(t, { email = 'account@example.com', env = {} } = {}) {
  const setup = setupEnv(t, { env });
  const session = await signInUser(setup.env, setup.deps, setup.sentEmails, email);
  return { ...setup, request: requestsFor(setup, session), userId: session.data.user.id };
}

function requestsFor({ env, deps }, session) {
  return async function request(suffix = '', body) {
    const req = portalRequest(BASE + suffix, { method: body === undefined ? 'GET' : 'POST', body, cookie: session.cookie });
    const response = await handleRequest(req, env, deps);
    return { status: response.status, data: await response.json() };
  };
}

function upstreamGrant(
  authority,
  ref,
  id,
  { status = 'active', created = '2026-11-29', plan = 'operator grant', seats = 2, computers_per_seat = 4 } = {},
) {
  const license = {
    license_id: id, product: 'dockingbird', plan, status, seats, computers_per_seat,
    provider: 'website', provider_ref: ref, created_at: new Date(created).toISOString(),
  };
  authority.licenses.set(id, license);
  return license;
}

function grantEntitlement(db, email) {
  db.prepare(
    `INSERT INTO entitlements(canonical_email, plan, seats, computers_per_seat, term_days, granted_at)
     VALUES (?, 'workgroup', 4, 5, 30, '2026-11-30')`,
  ).run(email);
}

test('default claims require a current canonical-mailbox grant and use all its terms', async t => {
  const email = 'account@example.com';
  const { db, deps, env, authority, request } = await account(t, { email });
  for (const mode of [undefined, 'TRIAL', 'unknown']) {
    env.PORTAL_CLAIM_MODE = mode;
    const config = await handleRequest(portalRequest('/api/portal/config'), env, deps);
    assert.equal((await config.json()).claimMode, 'entitlement');
    assert.equal((await request()).data.canClaim, false);
    const callsBeforeNoEnt = authority.calls.length;
    assert.deepEqual(await request('/claim', {}), {
      status: 403, data: { code: 'NO_ENTITLEMENT', error: 'Your account does not have a Dockingbird license assigned yet.' },
    });
    assert.equal(authority.calls.length, callsBeforeNoEnt);
  }
  grantEntitlement(db, email);
  db.prepare('UPDATE entitlements SET revoked_at = granted_at').run();
  const callsBeforeRevoked = authority.calls.length;
  assert.equal((await request('/claim', {})).data.code, 'NO_ENTITLEMENT');
  assert.equal(authority.calls.length, callsBeforeRevoked);
  db.prepare('UPDATE entitlements SET revoked_at = NULL').run();
  assert.equal((await request()).data.canClaim, true);
  const [first, second] = await Promise.all([request('/claim', {}), request('/claim', {})]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.data.licenseId, second.data.licenseId);
  assert.equal(authority.licenses.size, 1);
  assert.equal(authority.calls.filter(c => c.op === 'issue').length, 1);
  const { plan, seats, computers_per_seat, term_end, on_expiry } = first.data.license;
  assert.deepEqual({ plan, seats, computers_per_seat, term_end, on_expiry }, {
    plan: 'workgroup', seats: 4, computers_per_seat: 5,
    term_end: '2027-01-01T00:00:00.000Z', on_expiry: 'refuse_starts',
  });
  const replay = await request('/claim', {});
  assert.equal(replay.status, 200);
  assert.equal(replay.data.alreadyIssued, true);
  assert.equal(replay.data.licenseId, first.data.licenseId);
  assert.equal(replay.data.key, null);
});

test('key emails go only to the verified account on fresh claims and rotations', async t => {
  const { db, env, deps, request } = await account(t, { email: 'member+signup@example.com' });
  const messages = [];
  deps.sendMail = undefined;
  env.EMAIL = { send: async message => messages.push(message) };
  const options = { emailKey: true, to: 'different@example.com' };
  assert.equal((await request('/claim', options)).status, 403);
  assert.equal(messages.length, 0);
  grantEntitlement(db, 'member@example.com');
  const claim = await request('/claim', options);
  const replay = await request('/claim', options);
  assert.equal(replay.data.key, null);
  assert.equal(messages.length, 1);
  const rotation = await request('/rekey', { ...options, licenseId: claim.data.licenseId });
  assert.equal(messages.length, 2);
  for (const [index, result] of [claim, rotation].entries()) {
    assert.equal(result.status, 200);
    assert.equal(result.data.keyEmailSent, true);
    assert.equal(messages[index].to, 'member@example.com');
    assert.equal(messages[index].subject, 'Your Dockingbird license key');
    assert.ok(messages[index].text.includes(result.data.key));
  }
});

test('a mail failure preserves the issued key without repeating issuance or sending again', async t => {
  const { request, db, deps } = await account(t);
  grantEntitlement(db, 'account@example.com');
  let sends = 0;
  deps.sendMail = async () => { sends++; throw new Error('Provider unavailable'); };
  const result = await request('/claim', { emailKey: true });
  assert.equal(result.status, 200);
  assert.equal(result.data.keyEmailSent, false);
  assert.match(result.data.key, /^ZF-/);
  assert.equal((await request('/claim', { emailKey: true })).data.key, null);
  assert.equal(sends, 1);
});

test('a one-day trial claimed at 23:50 UTC includes the next full UTC day', async t => {
  const { request, setNowMs } = await account(t, { env: { PORTAL_CLAIM_MODE: 'trial', PORTAL_TRIAL_DAYS: '1' } });
  const claimedAt = Date.parse('2026-12-01T23:50:00Z');
  setNowMs(claimedAt);
  const claim = await request('/claim', {});
  assert.equal(claim.status, 200);
  assert.equal(claim.data.license.term_end, '2026-12-03T00:00:00.000Z');
  assert.ok(Date.parse(claim.data.license.term_end) - claimedAt >= 24 * 60 * 60 * 1000);
});

for (const mode of ['trial', 'entitlement']) {
  test(`two simultaneous ${mode} claim tabs enforce atomic claim CAS and produce identical same-day terms on replay`, async t => {
    const { request, env, deps, db, authority } = await account(t, { env: { PORTAL_CLAIM_MODE: mode } });
    if (mode === 'entitlement') grantEntitlement(db, 'account@example.com');
    env.WAITLIST_DB = createD1Mock(db, {
      beforeQuery: () => new Promise(resolve => setImmediate(resolve)),
    });
    let clock = deps.now();
    deps.now = () => clock++;
    const payloads = [];
    deps.portalFetch = async (url, options) => {
      await new Promise(resolve => setTimeout(resolve, 10));
      if (JSON.parse(options.body).op === 'issue') {
        payloads.push(JSON.parse(options.body));
      }
      return authority.portalFetch(url, options);
    };
    const tabs = await Promise.all([request('/claim', {}), request('/claim', {})]);
    assert.equal(payloads.length, 1);
    assert.match(payloads[0].term_end, /T00:00:00\.000Z$/);
    assert.deepEqual(tabs.map(tab => tab.status).sort(), [200, 429]);
    const winner = tabs.find(tab => tab.status === 200);
    assert.equal(winner.data.alreadyIssued, false);
    assert.match(winner.data.key, /^ZF-/);
    assert.equal(authority.licenses.size, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_licenses').get().n, 1);

    // Immediate subsequent claim hits fresh D1 local cache and returns keyless replay with 0 extra issue calls.
    const replay = await request('/claim', {});
    assert.equal(replay.status, 200);
    assert.equal(replay.data.alreadyIssued, true);
    assert.equal(replay.data.key, null);
    assert.equal(replay.data.licenseId, winner.data.licenseId);
    assert.equal(payloads.length, 1);

    // Verify authority-level same-day idempotency despite clock skew when a first issue fails to record in D1.
    const second = await account(t, { email: `${mode}-replay@example.com`, env: { PORTAL_CLAIM_MODE: mode } });
    if (mode === 'entitlement') grantEntitlement(second.db, `${mode}-replay@example.com`);
    const replayPayloads = [];
    second.deps.portalFetch = async (url, options) => {
      const parsed = JSON.parse(options.body);
      if (parsed.op === 'issue') replayPayloads.push(parsed);
      if (parsed.op === 'license-get' && replayPayloads.length === 1) {
        return Response.json({ code: 'KEY_UNKNOWN' }, { status: 404 });
      }
      return second.authority.portalFetch(url, options);
    };
    second.db.exec("CREATE TRIGGER fail_rec BEFORE INSERT ON user_licenses BEGIN SELECT RAISE(ABORT, 'D1 fail'); END");
    const unrecorded = await second.request('/claim', {});
    assert.equal(unrecorded.status, 200);
    assert.equal(unrecorded.data.recorded, false);
    second.db.exec('DROP TRIGGER fail_rec');

    second.advanceMs(60 * 1000 + 1234); // Past 60s claim cooldown, still same UTC day.
    const recovered = await second.request('/claim', {});
    assert.equal(recovered.status, 200);
    assert.equal(recovered.data.alreadyIssued, true);
    assert.equal(recovered.data.key, null);
    assert.equal(recovered.data.licenseId, unrecorded.data.licenseId);
    assert.equal(replayPayloads.length, 2);
    assert.deepEqual(replayPayloads[0], replayPayloads[1]);
    assert.equal(second.authority.licenses.size, 1);
  });
}

test('a conflict recovers only the matching issued license and never substitutes a concurrent operator grant', async t => {
  const { request, deps, authority, db } = await account(t, { env: { PORTAL_CLAIM_MODE: 'trial' } });
  deps.portalFetch = async (url, options) => {
    const response = await authority.portalFetch(url, options);
    if (JSON.parse(options.body).op === 'issue') {
      upstreamGrant(authority, 'account@example.com', 'operator-grant');
      return Response.json({ code: 'REQUEST_KEY_CONFLICT' }, { status: 409 });
    }
    return response;
  };
  const recovered = await request('/claim', {});
  assert.equal(recovered.status, 200);
  assert.equal(recovered.data.alreadyIssued, true);
  assert.equal(recovered.data.key, null);
  assert.notEqual(recovered.data.licenseId, 'operator-grant');
  assert.equal(db.prepare('SELECT license_id FROM user_licenses').get().license_id, recovered.data.licenseId);
});

test('a keyless authority replay without an identifier looks up the issued website assignment', async t => {
  const { request, deps, authority } = await account(t, { env: { PORTAL_CLAIM_MODE: 'trial' } });
  deps.portalFetch = async (url, options) => {
    const response = await authority.portalFetch(url, options);
    if (JSON.parse(options.body).op === 'issue') return Response.json({ already_issued: true, key: null });
    return response;
  };
  const recovered = await request('/claim', {});
  assert.equal(recovered.status, 200);
  assert.equal(recovered.data.alreadyIssued, true);
  assert.equal(recovered.data.key, null);
  assert.equal(authority.licenses.has(recovered.data.licenseId), true);
});

test('a conflict can recover an owned assignment with operator-updated terms or no customer field', async t => {
  for (const customer of [undefined, 'previous-billing-address@example.com']) {
    const { request, deps, authority, db, userId } = await account(t, { env: { PORTAL_CLAIM_MODE: 'trial' } });
    deps.portalFetch = (url, options) => {
      if (JSON.parse(options.body).op !== 'issue') return authority.portalFetch(url, options);
      const license = upstreamGrant(authority, userId, 'updated');
      license.customer = customer;
      return Response.json({ code: 'REQUEST_KEY_CONFLICT' }, { status: 409 });
    };
    const result = await request('/claim', {});
    assert.equal(result.status, 200);
    assert.equal(result.data.alreadyIssued, true);
    assert.equal(result.data.key, null);
    assert.equal(result.data.licenseId, 'updated');
    assert.match(db.prepare('SELECT request_key FROM user_licenses').get().request_key, /^sync_/);
  }
});

test('conflicting issue responses, including keyless replays, cannot reveal a former or unrelated grant', async t => {
  for (const outcome of ['new-key', 'keyless-replay', 'conflict-with-id', 'conflict-without-id']) {
    const { request, deps, authority, db } = await account(t, { env: { PORTAL_CLAIM_MODE: 'trial' } });
    deps.portalFetch = (url, options) => {
      const payload = JSON.parse(options.body);
      if (payload.op !== 'issue') return authority.portalFetch(url, options);
      const license = upstreamGrant(authority, 'other@example.com', 'unrelated');
      if (outcome === 'new-key') return Response.json({ license_id: 'unrelated', license, key: 'private-key' });
      if (outcome === 'keyless-replay') return Response.json({ license_id: 'unrelated', already_issued: true, key: null });
      return Response.json({ code: 'REQUEST_KEY_CONFLICT', ...(outcome === 'conflict-with-id' && { license_id: 'unrelated' }) }, { status: 409 });
    };
    const result = await request('/claim', {});
    assert.notEqual(result.status, 200, outcome);
    assert.equal(result.data.license, undefined);
    assert.equal(result.data.key, undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_licenses').get().n, 0);
  }
});

test('explicit trials always have a bounded expiration and revoked aliases cannot issue a new license', async t => {
  for (const [raw, expected] of [[undefined, 14], ['', 14], ['n/a', 14], ['1.5', 14], ['-8', 1], ['999', 90], ['7', 7]]) {
    assert.deepEqual(claimPolicy({ PORTAL_CLAIM_MODE: 'trial', PORTAL_TRIAL_DAYS: raw }), { claimMode: 'trial', trialDays: expected });
  }
  const ctx = await account(t, { email: 'a.c.c.o.u.n.t+first@googlemail.com', env: { PORTAL_CLAIM_MODE: 'trial', PORTAL_TRIAL_DAYS: '999' } });
  const { env, deps, db, sentEmails, authority, request, userId } = ctx;
  const config = await (await handleRequest(portalRequest('/api/portal/config'), env, deps)).json();
  assert.equal(config.claimMode, 'trial');
  assert.equal(config.trialDays, 90);
  const { data: issued } = await request('/claim', {});
  assert.equal(issued.license.plan, 'trial');
  assert.equal(issued.license.seats, 1);
  assert.equal(issued.license.computers_per_seat, 3);
  assert.equal(issued.license.term_end, '2027-03-02T00:00:00.000Z');
  assert.equal(issued.license.on_expiry, 'refuse_starts');
  db.prepare('UPDATE user_licenses SET revoked_at = created_at').run();
  const alias = await signInUser(env, deps, sentEmails, 'account+new@gmail.com');
  assert.equal(alias.data.user.id, userId);
  const calls = authority.calls.length;
  const denied = await handleRequest(portalRequest(BASE + '/claim', { method: 'POST', body: {}, cookie: alias.cookie }), env, deps);
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, 'LICENSE_REVOKED');
  assert.equal(authority.calls.length, calls);
});

test('provider references discover both operator and website grants, with active/newest ordering and safe activations', async t => {
  const { authority, deps, userId, db, request, advanceMs } = await account(t, { email: 't.e.a.m+dev@googlemail.com' });
  upstreamGrant(authority, userId, 'older', { created: '2026-11-20' });
  const newest = upstreamGrant(authority, 'team@gmail.com', 'newest', { created: '2026-12-01' });
  const machine = authority.addActivation('newest', { activation_id: 'slot1' });
  machine.internal_password = 'private-record';
  machine.activated_at = '2026-11-24T11:42:00Z';
  machine.created_at = '2026-11-23T09:15:00Z';
  deps.portalFetch = async (url, options) => {
    const response = await authority.portalFetch(url, options);
    if (!response.ok) return response;
    const data = await response.json();
    data.activations.push({ activation_id: 'retired', released_at: '2026-11-30' });
    return Response.json(data);
  };
  let { data } = await request();
  assert.deepEqual(data.licenses.map(l => l.license_id), ['newest', 'older']);
  assert.equal(data.license.license_id, 'newest');
  assert.deepEqual(data.entitlement, data.licenses[0].entitlement);
  assert.deepEqual(data.activations, data.licenses[0].activations);
  assert.deepEqual(Object.keys(data.activations[0]).sort(), ['activated_at', 'activation_id', 'created_at', 'label', 'last_seen_at']);
  assert.equal(data.activations[0].activated_at, '2026-11-24T11:42:00Z');
  assert.deepEqual(data.activations.map(a => a.activation_id), ['slot1']);
  assert.equal(data.entitlement.computersMax, 8);
  assert.equal(JSON.stringify(data).includes('private-record'), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_licenses WHERE user_id = ?').get(userId).n, 2);
  newest.status = 'suspended';
  advanceMs(60 * 1000);
  ({ data } = await request());
  assert.deepEqual(data.licenses.map(l => l.license_id), ['older', 'newest']);
  assert.equal(data.license.license_id, 'older');
  assert.deepEqual(Object.keys(createLicensePortalClient({})).sort(), ['getLicense', 'issueLicense', 'rekeyLicense', 'releaseActivation']);
});

for (const firstReader of ['Alice', 'Bob']) {
  test(`transferred license follows the authority when ${firstReader} opens the portal first`, async t => {
    const setup = await account(t, { email: 'alice@example.com', env: { PORTAL_CLAIM_MODE: 'trial' } });
    const alice = setup.request;
    const { db, env, deps, sentEmails, authority } = setup;
    const bobSession = await signInUser(env, deps, sentEmails, 'bob@example.com');
    const bob = requestsFor(setup, bobSession);
    const { data: issued } = await alice('/claim', {});
    const licenseId = issued.licenseId;
    const live = authority.licenses.get(licenseId);
    live.provider_ref = firstReader === 'Alice' ? bobSession.data.user.id : 'bob@example.com';
    live.plan = 'transferred plan';
    authority.addActivation(licenseId, { activation_id: 'mac', label: 'Private Bob computer' });
    const release = { licenseId, activationId: 'mac' };
    // Bob can acquire a previously orphaned/revoked local binding even before Alice makes a request.
    if (firstReader === 'Bob') db.prepare('UPDATE user_licenses SET orphaned_at = created_at, revoked_at = created_at').run();
    else assert.equal((await alice('/rekey', { licenseId })).status, 404);

    const seen = await bob();
    assert.equal(seen.status, 200);
    assert.equal(seen.data.license.license_id, licenseId);
    assert.equal(seen.data.license.plan, 'transferred plan');
    const local = db.prepare('SELECT user_id, orphaned_at, revoked_at, plan FROM user_licenses WHERE license_id = ?').get(licenseId);
    assert.deepEqual({ ...local }, { user_id: bobSession.data.user.id, orphaned_at: null, revoked_at: null, plan: live.plan });
    const hidden = await alice();
    assert.equal(hidden.status, 200);
    assert.deepEqual(hidden.data.licenses, []);
    assert.equal(hidden.data.canClaim, false);
    const calls = authority.calls.length;
    assert.equal((await alice('/activations/release', release)).status, 404);
    assert.equal((await alice('/rekey', { licenseId })).status, 404);
    assert.equal((await alice('/claim', {})).data.code, 'LICENSE_ORPHANED');
    assert.equal(authority.calls.length, calls);
    assert.equal((await bob('/rekey', { licenseId })).status, 200);
    assert.equal((await bob('/activations/release', release)).data.released, true);
  });
}

test('a former owner gets 404 even when the local row still carries a revocation', async t => {
  const { authority, db, request, userId } = await account(t);
  const lic = upstreamGrant(authority, userId, 'revoked-then-transferred');
  lic.status = 'revoked';
  await request();
  lic.provider_ref = 'new-owner@example.com';
  lic.status = 'active';
  const response = await request('/activations/release', { activationId: 'machine' });
  assert.equal(response.status, 404);
  assert.equal((await request('/rekey', { licenseId: lic.license_id })).status, 404);
  assert.ok(db.prepare('SELECT orphaned_at FROM user_licenses WHERE license_id = ?').get(lic.license_id).orphaned_at);
  assert.equal(authority.calls.some(call => call.op === 'rekey' || call.op === 'activation-release'), false);
});

test('a stale provider lookup cannot take a license back after another upstream transfer', async t => {
  const setup = await account(t);
  const { request, db, authority, deps, userId } = setup;
  const license = upstreamGrant(authority, userId, 'stale');
  db.prepare("INSERT INTO users(id, email, canonical_email, created_at, updated_at) VALUES ('other','other@example.com','other@example.com','2026-11-29','2026-11-29')").run();
  db.prepare("INSERT INTO user_licenses(license_id,user_id,request_key,created_at) VALUES ('stale','other','other-grant','2026-11-29')").run();
  deps.portalFetch = async (url, options) => {
    const response = await authority.portalFetch(url, options);
    if (JSON.parse(options.body).provider_ref === userId) license.provider_ref = 'other@example.com';
    return response;
  };
  assert.deepEqual((await request()).data.licenses, []);
  assert.equal(db.prepare("SELECT user_id FROM user_licenses WHERE license_id = 'stale'").get().user_id, 'other');
  assert.equal((await request('/rekey', { licenseId: 'stale' })).status, 404);
});

test('a delayed backfill cannot replace a newer owner committed while its D1 write was pending', async t => {
  const { request, env, db, authority, userId } = await account(t);
  const lic = upstreamGrant(authority, userId, 'two-transfers');
  const addUser = db.prepare('INSERT INTO users(id, email, canonical_email, created_at, updated_at) VALUES (?,?,?, ?,?)');
  for (const id of ['old', 'new']) addUser.run(id, id + '@example.com', id + '@example.com', '2026-11-25', '2026-11-25');
  db.prepare("INSERT INTO user_licenses(license_id,user_id,request_key,created_at) VALUES ('two-transfers','old','old-key','2026-11-25')").run();
  env.WAITLIST_DB = createD1Mock(db, { beforeQuery(sql) {
    if (!sql.includes('INSERT INTO user_licenses')) return;
    lic.provider_ref = 'new@example.com';
    db.prepare("UPDATE user_licenses SET user_id='new' WHERE license_id='two-transfers'").run();
  } });
  assert.deepEqual((await request()).data.licenses, []);
  assert.equal(db.prepare("SELECT user_id FROM user_licenses WHERE license_id='two-transfers'").get().user_id, 'new');
});

test('a license moved outside the website provider is hidden even if its provider_ref still matches', async t => {
  const { authority, userId, request, advanceMs } = await account(t);
  const live = upstreamGrant(authority, userId, 'moved-provider');
  assert.equal((await request()).data.hasLicense, true);
  live.provider = 'another-provider';
  advanceMs(60 * 1000);
  const released = await request('/activations/release', { licenseId: live.license_id, activationId: 'mac' });
  assert.equal(released.status, 404);
  assert.equal(authority.calls.filter(c => c.op === 'activation-release').length, 0);
  assert.deepEqual((await request()).data.licenses, []);
});

test('a transfer during rotation prevents disclosure of the rotated plaintext key', async t => {
  const { request, authority, deps, userId, sentEmails } = await account(t);
  const previousMessages = sentEmails.length;
  const lic = upstreamGrant(authority, userId, 'during-rotation');
  await request();
  deps.portalFetch = async (url, options) => {
    const response = await authority.portalFetch(url, options);
    if (JSON.parse(options.body).op === 'rekey') lic.provider_ref = 'transferred@example.com';
    return response;
  };
  const rotated = await request('/rekey', { licenseId: 'during-rotation', emailKey: true });
  assert.equal(sentEmails.length, previousMessages);
  assert.equal(rotated.status, 404);
  assert.equal(rotated.data.key, undefined);
  assert.deepEqual((await request()).data.licenses, []);
});

test('newly issued key survives a D1 recording failure and the next read backfills without minting again', async t => {
  const { db, authority, request } = await account(t, { env: { PORTAL_CLAIM_MODE: 'trial' } });
  db.exec("CREATE TRIGGER write_failure BEFORE INSERT ON user_licenses BEGIN SELECT RAISE(ABORT, 'D1 unavailable'); END");
  const issued = await request('/claim', {});
  assert.equal(issued.status, 200);
  assert.equal(issued.data.alreadyIssued, false);
  assert.equal(issued.data.recorded, false);
  assert.match(issued.data.key, /^ZF-/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_licenses').get().n, 0);
  db.exec('DROP TRIGGER write_failure');
  const { data } = await request();
  assert.equal(data.license.license_id, issued.data.licenseId);
  assert.ok(!JSON.stringify(data).includes(issued.data.key));
  assert.equal((await request('/claim', {})).data.alreadyIssued, true);
  assert.equal(authority.calls.filter(call => call.op === 'issue').length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_licenses').get().n, 1);
});

test('missing licenses become terminal orphans while replacements remain visible and independent revocations synchronize both ways', async t => {
  const { db, userId, request, authority, advanceMs } = await account(t, { env: { PORTAL_CLAIM_MODE: 'trial' } });
  const { data: issued } = await request('/claim', {});
  const requestKey = db.prepare('SELECT request_key FROM user_licenses').get().request_key;
  authority.licenses.delete(issued.licenseId);
  advanceMs(60 * 1000);
  const orphan = await request('/claim', {});
  assert.equal(orphan.status, 403);
  assert.equal(orphan.data.code, 'LICENSE_ORPHANED');
  const callsBeforeCachedEmpty = authority.calls.length;
  const empty = await request();
  assert.equal(empty.data.canClaim, false);
  assert.equal(empty.data.claimBlockCode, 'LICENSE_ORPHANED');
  assert.deepEqual(empty.data.licenses, []);
  assert.equal(authority.calls.length, callsBeforeCachedEmpty);
  const row = db.prepare('SELECT orphaned_at, request_key FROM user_licenses').get();
  assert.ok(row.orphaned_at);
  assert.equal(row.request_key, requestKey);
  const replacement = upstreamGrant(authority, userId, 'replacement', { status: 'revoked' });
  upstreamGrant(authority, 'account@example.com', 'additional');
  // Already-orphaned account stays negatively cached until TTL expires (m8), then discovers replacements.
  advanceMs(5 * 60 * 1000);
  const replacementRead = await request();
  assert.deepEqual(replacementRead.data.licenses.map(l => l.license_id), ['additional', 'replacement']);
  assert.equal((await request('/claim', {})).data.code, 'LICENSE_REVOKED');
  const replacementRow = db.prepare("SELECT revoked_at FROM user_licenses WHERE license_id = 'replacement'");
  assert.ok(replacementRow.get().revoked_at);
  replacement.status = 'active';
  advanceMs(60 * 1000);
  await request();
  assert.equal(replacementRow.get().revoked_at, null);
  assert.equal((await request('/claim', {})).data.code, 'LICENSE_ORPHANED');
  assert.equal(authority.calls.filter(call => call.op === 'issue').length, 1);
});

test('a failed orphan-status write stops a claim before a second issue', async t => {
  const { db, request, authority, advanceMs } = await account(t, { env: { PORTAL_CLAIM_MODE: 'trial' } });
  const { data: issued } = await request('/claim', {});
  authority.licenses.delete(issued.licenseId);
  advanceMs(60 * 1000);
  db.exec("CREATE TRIGGER fail_orphan BEFORE UPDATE OF orphaned_at ON user_licenses BEGIN SELECT RAISE(ABORT, 'D1 unavailable'); END");
  const pending = await request('/claim', {});
  assert.equal(pending.status, 503);
  assert.equal(authority.calls.filter(call => call.op === 'issue').length, 1);
});

test('self-service mutations disambiguate multiple licenses and reject unowned ids before the authority receives a request', async t => {
  const { authority, userId, request } = await account(t);
  upstreamGrant(authority, userId, 'by-id');
  upstreamGrant(authority, 'account@example.com', 'by-email');
  const beforeDiscovery = authority.calls.length;
  assert.equal((await request('/rekey', {})).status, 404);
  assert.equal(authority.calls.length, beforeDiscovery);
  await request();
  for (const [suffix, fields] of [['/rekey', {}], ['/activations/release', { activation_id: 'machine' }]]) {
    const calls = authority.calls.length;
    const omitted = await request(suffix, fields);
    assert.equal(omitted.status, 409);
    assert.equal(omitted.data.code, 'LICENSE_ID_REQUIRED');
    assert.equal(authority.calls.length, calls);
    assert.equal((await request(suffix, { ...fields, licenseId: 'foreign' })).status, 404);
    assert.equal(authority.calls.length, calls);
  }
  authority.addActivation('by-email', { activation_id: 'machine' });
  const one = await request('/activations/release', { licenseId: 'by-email', activationId: 'machine' });
  assert.equal(one.data.licenseId, 'by-email');
  assert.equal(one.data.released, true);
});

test('inactive and past-term licenses cannot rotate keys or release machines', async t => {
  for (const [status, end] of [['suspended', null], ['expired', null], ['active', '2026-10-01'], ['revoked', null]]) {
    const { authority, request, userId, advanceMs } = await account(t, { email: `inactive-${status}-${end ?? 'none'}@example.com` });
    const lic = upstreamGrant(authority, userId, 'licensed');
    await request();
    lic.status = status;
    lic.term_end = end;
    advanceMs(60 * 1000);
    for (const [suffix, fields] of [['/rekey', {}], ['/activations/release', { activation_id: 'machine' }]]) {
      const blocked = await request(suffix, { licenseId: 'licensed', ...fields });
      assert.equal(blocked.status, 403, `${status}:${suffix}`);
      assert.equal(blocked.data.code, 'LICENSE_NOT_ACTIVE', `${status}:${suffix}`);
    }
    assert.equal(authority.calls.filter(c => c.op === 'rekey' || c.op === 'activation-release').length, 0);
  }
});

test('rekey requires recent trusted authentication and each call rotates the key even with the same request id', async t => {
  const { authority, deps, request, userId, advanceMs } = await account(t);
  upstreamGrant(authority, userId, 'rotate');
  await request();
  const body = { licenseId: 'rotate', requestId: crypto.randomUUID() };
  assert.equal((await request('/rekey', { ...body, requestId: [] })).status, 422);
  assert.equal((await request('/rekey', { ...body, requestId: '123' })).status, 422);
  const first = await request('/rekey', body);
  // Immediate repeat within 5-minute rekey cooldown returns 429 with Retry-After and 0 extra rekey calls.
  const cooled = await request('/rekey', body);
  assert.equal(cooled.status, 429);
  assert.equal(cooled.data.code, 'RATE_LIMITED');
  advanceMs(5 * 60 * 1000);
  const again = await request('/rekey', body);
  assert.equal(first.status, 200);
  assert.equal(again.status, 200);
  assert.match(again.data.key, /^ZF-/);
  assert.notEqual(again.data.key, first.data.key);
  const keys = authority.calls.filter(c => c.op === 'rekey').map(c => c.request_key);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  advanceMs(10 * 60 * 1000 + 1);
  const calls = authority.calls.length;
  const stale = await request('/rekey', body);
  assert.equal(stale.status, 403);
  assert.equal(stale.data.code, 'REAUTH_REQUIRED');
  const session = { authMethod: 'external', createdAt: new Date(deps.now()).toISOString() };
  deps.resolveSession = async () => ({ user: { id: userId, email: 'account@example.com' }, session });
  assert.equal((await request('/rekey', body)).data.code, 'REAUTH_REQUIRED');
  session.verifiedAt = new Date(deps.now() + 60000).toISOString();
  assert.equal((await request('/rekey', body)).data.code, 'REAUTH_REQUIRED');
  assert.equal(authority.calls.length, calls);
  session.verifiedAt = new Date(deps.now() - 15 * 60 * 1000).toISOString();
  assert.equal((await request('/rekey', body)).status, 200);
});

test('maximum length license and request IDs produce a stable 54-character authority rekey key', async t => {
  const { authority, request, userId, advanceMs } = await account(t);
  const licenseId = 'A:'.repeat(64);
  const requestId = 'X-9_'.repeat(16);
  upstreamGrant(authority, userId, licenseId);
  assert.equal((await request()).status, 200);
  const expected = 'rekey_' + createHash('sha256').update(licenseId + ':' + requestId).digest('hex').slice(0, 48);
  for (let i = 0; i < 2; i++) {
    if (i > 0) advanceMs(5 * 60 * 1000);
    assert.equal((await request('/rekey', { licenseId, requestId })).status, 200);
    const key = authority.calls.findLast(call => call.op === 'rekey').request_key;
    assert.match(key, /^[A-Za-z0-9_-]{1,64}$/);
    assert.equal(key.length, 54);
    assert.equal(key, expected);
  }
});

test('only recognized authority code/status pairs reach customers with fixed messages', async t => {
  const { authority, deps, request, userId, advanceMs } = await account(t);
  upstreamGrant(authority, userId, 'errors');
  await request();
  let response;
  deps.portalFetch = (url, options) => JSON.parse(options.body).op === 'activation-release'
    ? response : authority.portalFetch(url, options);
  const cases = [
    [404, 'KEY_UNKNOWN', 404, 'License not found.'],
    [404, 'ACTIVATION_UNKNOWN', 404, 'Computer activation not found.'],
    [409, 'SEATS_FULL', 409, 'All computer slots for this license are in use. Unlink a computer first.'],
    [429, 'RATE_LIMITED', 429, 'Too many licensing requests. Please try again later.'],
    [409, 'LICENSE_ENDED', 409, 'This license has ended and cannot be changed.'],
    [410, 'LICENSE_ENDED', 410, 'This license has ended and cannot be changed.'],
    [404, undefined, 503, GENERIC],
    [404, 'KEY_UNKNOWN\nORIGIN', 503, GENERIC],
    [404, 'UNKNOWN_AUTHORITY_VALUE', 503, GENERIC],
    [403, 'KEY_UNKNOWN', 503, GENERIC],
    [401, 'RATE_LIMITED', 503, GENERIC],
    [500, 'SEATS_FULL', 503, GENERIC],
    [502, undefined, 503, GENERIC],
    [400, 'ACTIVATION_UNKNOWN', 503, GENERIC],
    [418, 'LICENSE_ENDED', 503, GENERIC],
  ];
  for (const [upstream, raw, status, message] of cases) {
    advanceMs(5 * 60 * 1000);
    response = Response.json({ code: raw, error: 'KEY_UNKNOWN', message: 'private detail', next_step: 'private step' }, { status: upstream });
    const result = await request('/activations/release', { activation_id: 'machine', licenseId: 'errors' });
    assert.equal(result.status, status);
    assert.deepEqual(result.data, { code: status === 503 ? 'AUTHORITY_UNAVAILABLE' : raw, error: message });
  }
  advanceMs(5 * 60 * 1000);
  response = new Response(null, { status: 404 });
  assert.equal((await request('/activations/release', { activationId: 'machine', licenseId: 'errors' })).data.error, GENERIC);
});

test('credentialed authority fetches disable redirects and cancel redirect bodies', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    let cancelled = false;
    const config = {
      baseUrl: 'https://authority.example', token: 'unit-test-token',
      fetchFn: async (url, options) => {
        assert.equal(url, 'https://authority.example/_portal');
        assert.equal(options.redirect, 'manual');
        return new Response(new ReadableStream({ cancel() { cancelled = true; } }), {
          status, headers: { Location: 'https://redirect.example' },
        });
      },
    };
    await assert.rejects(getLicense(config, { license_id: 'lic1' }), { code: 'AUTHORITY_UNAVAILABLE', status: 503 });
    assert.equal(cancelled, true);
  }
});

test('out-of-bounds entitlements return 422 ENTITLEMENT_INVALID without calling authority, and boundary 90/400 terms succeed', async t => {
  for (const [label, plan, seats, cps, days] of [
    ['seats=11', 'pro', 11, 3, 30],
    ['computers=6', 'pro', 1, 6, 30],
    ['term_days=401', 'pro', 1, 3, 401],
    ['trial null term', 'trial', 1, 3, null],
    ['trial 91 days', 'trial', 1, 3, 91],
    ['control plan', 'pro\n1', 1, 3, 30],
  ]) {
    const email = 'bounds@example.com';
    const { db, authority, request } = await account(t, { email });
    // Simulate a pre-0004 entitlements table lacking bounds CHECK constraints.
    db.exec(`
      DROP TABLE entitlements;
      CREATE TABLE entitlements (
        canonical_email TEXT PRIMARY KEY NOT NULL,
        plan TEXT NOT NULL DEFAULT 'pro',
        seats INTEGER NOT NULL DEFAULT 1,
        computers_per_seat INTEGER NOT NULL DEFAULT 3,
        term_days INTEGER,
        granted_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `);
    db.prepare(
      `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at)
       VALUES (?, ?, ?, ?, ?, '2026-12-01T00:00:00.000Z')`,
    ).run(email, plan, seats, cps, days);
    const getRes = await request();
    assert.equal(getRes.status, 200, label);
    assert.equal(getRes.data.canClaim, false, label);
    assert.equal(getRes.data.claimBlockCode, 'ENTITLEMENT_INVALID', label);
    const callsBeforeInvalidClaim = authority.calls.length;
    const claimRes = await request('/claim', {});
    assert.equal(claimRes.status, 422, label);
    assert.equal(claimRes.data.code, 'ENTITLEMENT_INVALID', label);
    assert.equal(authority.calls.length, callsBeforeInvalidClaim, label);
  }

  // Max valid entitlement (10 seats x 5 computers x 400 days) succeeds with UTC midnight N+1 term_end.
  const ok = await account(t, { email: 'maxvalid@example.com' });
  ok.db.prepare(
    `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at)
     VALUES ('maxvalid@example.com', 'pro', 10, 5, 400, '2026-12-01T00:00:00.000Z')`,
  ).run();
  const maxClaim = await ok.request('/claim', {});
  assert.equal(maxClaim.status, 200);
  assert.equal(maxClaim.data.license.seats, 10);
  assert.equal(maxClaim.data.license.computers_per_seat, 5);
  assert.equal(maxClaim.data.license.term_end, '2028-01-06T00:00:00.000Z');
});

test('upstream claim-time 400 REQUEST_INVALID maps to final 422 ENTITLEMENT_INVALID instead of retryable 503', async t => {
  const { db, deps, authority, request } = await account(t, { email: 'upstream400@example.com' });
  grantEntitlement(db, 'upstream400@example.com');
  deps.portalFetch = (url, options) => {
    if (JSON.parse(options.body).op === 'issue') {
      return Response.json({ code: 'REQUEST_INVALID', message: 'private authority rejection detail' }, { status: 400 });
    }
    return authority.portalFetch(url, options);
  };
  const claimed = await request('/claim', {});
  assert.equal(claimed.status, 422);
  assert.equal(claimed.data.code, 'ENTITLEMENT_INVALID');
  assert.ok(!JSON.stringify(claimed.data).includes('private authority rejection detail'));
});

test('409 REQUEST_INVALID on claim recovers an existing upstream license cleanly across a UTC day boundary', async t => {
  const { db, deps, authority, request, advanceMs } = await account(t, {
    email: 'n1@example.com',
    env: { PORTAL_CLAIM_MODE: 'trial', PORTAL_TRIAL_DAYS: '14' },
  });
  // First claim issues upstream on day 1, but D1 recording fails.
  db.exec("CREATE TRIGGER fail_d1 BEFORE INSERT ON user_licenses BEGIN SELECT RAISE(ABORT, 'D1 unavailable'); END");
  const first = await request('/claim', {});
  assert.equal(first.status, 200);
  assert.equal(first.data.recorded, false);
  db.exec('DROP TRIGGER fail_d1');

  // Next UTC day: term_end changes, so the authority's request_key check emits 409 REQUEST_INVALID.
  // Simulate pre-issue lookup missing the grant (e.g., concurrent race) so the 409 recovery path executes directly.
  advanceMs(24 * 60 * 60 * 1000);
  let sawConflict = false;
  let preIssueMiss = true;
  deps.portalFetch = async (url, options) => {
    const payload = JSON.parse(options.body);
    if (payload.op === 'license-get' && preIssueMiss) {
      return Response.json({ code: 'KEY_UNKNOWN' }, { status: 404 });
    }
    if (payload.op === 'issue') {
      preIssueMiss = false;
      const res = await authority.portalFetch(url, options);
      assert.equal(res.status, 409);
      const clone = await res.clone().json();
      assert.equal(clone.code, 'REQUEST_INVALID');
      sawConflict = true;
      return res;
    }
    return authority.portalFetch(url, options);
  };
  const recovered = await request('/claim', {});
  assert.equal(sawConflict, true);
  assert.equal(recovered.status, 200);
  assert.equal(recovered.data.alreadyIssued, true);
  assert.equal(recovered.data.key, null);
  assert.equal(recovered.data.licenseId, first.data.licenseId);
  assert.equal(db.prepare('SELECT license_id FROM user_licenses').get().license_id, first.data.licenseId);

  // Unowned 409 REQUEST_INVALID must still refuse with LICENSE_ORPHANED and reveal nothing.
  const other = await account(t, { email: 'n1-unowned@example.com', env: { PORTAL_CLAIM_MODE: 'trial' } });
  other.deps.portalFetch = (url, options) => {
    if (JSON.parse(options.body).op === 'issue') {
      return Response.json({ code: 'REQUEST_INVALID' }, { status: 409 });
    }
    return other.authority.portalFetch(url, options);
  };
  const refused = await other.request('/claim', {});
  assert.equal(refused.status, 403);
  assert.equal(refused.data.code, 'LICENSE_ORPHANED');
});

test('GET /api/portal/license caches positive snapshots for 60s, enforces 60s floor on ?refresh=1, and passes per-user actor', async t => {
  const { authority, request, userId, advanceMs } = await account(t, {
    email: 'nb2-calls@example.com',
    env: { PORTAL_CLAIM_MODE: 'trial' },
  });
  const claimed = await request('/claim', {});
  assert.equal(claimed.status, 200);

  // Routine dashboard load within 60s snapshot TTL: 0 authority calls, served from D1 cache.
  const beforeRoutine = authority.calls.length;
  const routine = await request();
  assert.equal(routine.status, 200);
  assert.equal(routine.data.hasLicense, true);
  assert.equal(routine.data.refreshed, false);
  assert.equal(authority.calls.length, beforeRoutine);

  // Add an operator grant by canonical email; routine load skips backfill, and ?refresh=1 within 60s respects the cooldown floor with 0 authority calls.
  upstreamGrant(authority, 'nb2-calls@example.com', 'operator-extra', { created: '2026-12-02' });
  const beforeSkip = authority.calls.length;
  const skipped = await request();
  assert.equal(authority.calls.length, beforeSkip);
  assert.deepEqual(skipped.data.licenses.map(l => l.license_id), [claimed.data.licenseId]);

  const beforeCooledRefresh = authority.calls.length;
  const cooledRefresh = await request('?refresh=1');
  assert.equal(cooledRefresh.status, 200);
  assert.equal(cooledRefresh.data.refreshed, false);
  assert.equal(cooledRefresh.data.retryAfterSeconds, 60);
  assert.equal(authority.calls.length, beforeCooledRefresh);
  assert.deepEqual(cooledRefresh.data.licenses.map(l => l.license_id), [claimed.data.licenseId]);

  // After 60s, ?refresh=1 runs provider_ref lookups (2 calls), discovers operator-extra, and updates the 60s cooldown marker.
  advanceMs(60 * 1000);
  const beforeRefresh = authority.calls.length;
  const refreshed = await request('?refresh=1');
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.data.refreshed, true);
  assert.equal(refreshed.data.retryAfterSeconds, undefined);
  const refreshCalls = authority.calls.slice(beforeRefresh);
  assert.equal(refreshCalls.length, 2);
  assert.ok(refreshCalls.every(call => call.op === 'license-get' && call.actor === `website:user:${userId}`));
  assert.deepEqual(refreshed.data.licenses.map(l => l.license_id), ['operator-extra', claimed.data.licenseId]);

  // A repeat ?refresh=1 within 60s of the refresh serves cached D1 rows with 0 authority calls.
  const beforeImmediateRepeatRefresh = authority.calls.length;
  const repeatRefresh = await request('?refresh=1');
  assert.equal(repeatRefresh.status, 200);
  assert.equal(repeatRefresh.data.refreshed, false);
  assert.equal(repeatRefresh.data.retryAfterSeconds, 60);
  assert.equal(authority.calls.length, beforeImmediateRepeatRefresh);

  // If all local licenses are transferred away, routine GET after 60s cache TTL detects loss of ownership and backfills cleanly.
  authority.licenses.get(claimed.data.licenseId).provider_ref = 'someone-else@example.com';
  authority.licenses.get('operator-extra').provider_ref = 'someone-else@example.com';
  advanceMs(60 * 1000);
  const afterTransfer = await request();
  assert.equal(afterTransfer.status, 200);
  assert.deepEqual(afterTransfer.data.licenses, []);
});

test('W2: open-ended null term_days entitlements are restricted to lowercase pro and team', async t => {
  for (const [label, plan] of [
    ['enterprise null', 'enterprise'],
    ['standard null', 'standard'],
    ['Pro null', 'Pro'],
    ['TEAM null', 'TEAM'],
    ['workgroup null', 'workgroup'],
  ]) {
    const email = 'w2-invalid@example.com';
    const { db, authority, request } = await account(t, { email });
    // Simulate a pre-0005 entitlements table lacking the ongoing-plan CHECK constraint.
    db.exec(`
      DROP TABLE entitlements;
      CREATE TABLE entitlements (
        canonical_email TEXT PRIMARY KEY NOT NULL,
        plan TEXT NOT NULL DEFAULT 'pro',
        seats INTEGER NOT NULL DEFAULT 1,
        computers_per_seat INTEGER NOT NULL DEFAULT 3,
        term_days INTEGER,
        granted_at TEXT NOT NULL,
        revoked_at TEXT
      );
    `);
    db.prepare(
      `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at)
       VALUES (?, ?, 1, 3, NULL, '2026-12-01T00:00:00.000Z')`,
    ).run(email, plan);

    const getRes = await request();
    assert.equal(getRes.status, 200, label);
    assert.equal(getRes.data.canClaim, false, label);
    assert.equal(getRes.data.claimBlockCode, 'ENTITLEMENT_INVALID', label);

    const callsBeforeInvalidClaim = authority.calls.length;
    const claimRes = await request('/claim', {});
    assert.equal(claimRes.status, 422, label);
    assert.equal(claimRes.data.code, 'ENTITLEMENT_INVALID', label);
    assert.equal(authority.calls.length, callsBeforeInvalidClaim, label);
  }

  // Open-ended pro and team succeed with term_end = null; bounded enterprise/standard also succeed.
  for (const [email, plan, days] of [
    ['open-pro@example.com', 'pro', null],
    ['open-team@example.com', 'team', null],
    ['bounded-ent@example.com', 'enterprise', 30],
    ['bounded-std@example.com', 'standard', 30],
  ]) {
    const { db, request } = await account(t, { email });
    db.prepare(
      `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at)
       VALUES (?, ?, 2, 3, ?, '2026-12-01T00:00:00.000Z')`,
    ).run(email, plan, days);
    const getRes = await request();
    assert.equal(getRes.data.canClaim, true, email);
    const claimRes = await request('/claim', {});
    assert.equal(claimRes.status, 200, email);
    assert.equal(claimRes.data.license.plan, plan, email);
    assert.equal(claimRes.data.license.term_end, days === null ? null : '2027-01-01T00:00:00.000Z', email);
  }
});

test('NB2: negative provider_ref lookups for unlicensed accounts are cached for 5 minutes and respect 60s ?refresh=1 cooldown', async t => {
  const email = 'nb2-unlicensed@example.com';
  const { db, authority, deps, request, userId, advanceMs } = await account(t, { email, env: { PORTAL_CLAIM_MODE: 'trial' } });

  // First load: 0 local rows, no cached marker -> runs 2 provider_ref calls and records last_provider_lookup_at.
  assert.equal(db.prepare('SELECT last_provider_lookup_at FROM users WHERE id = ?').get(userId).last_provider_lookup_at, null);
  const first = await request();
  assert.equal(first.status, 200);
  assert.equal(first.data.hasLicense, false);
  assert.equal(authority.calls.length, 2);
  const recordedAt = db.prepare('SELECT last_provider_lookup_at FROM users WHERE id = ?').get(userId).last_provider_lookup_at;
  assert.ok(recordedAt);

  // ?refresh=1 within 60s cooldown makes ZERO upstream authority calls and does NOT clear the marker.
  advanceMs(30 * 1000);
  const earlyRefresh = await request('?refresh=1');
  assert.equal(earlyRefresh.status, 200);
  assert.equal(earlyRefresh.data.hasLicense, false);
  assert.equal(authority.calls.length, 2);
  assert.equal(db.prepare('SELECT last_provider_lookup_at FROM users WHERE id = ?').get(userId).last_provider_lookup_at, recordedAt);

  // Repeat dashboard loads within the 5-minute TTL make ZERO upstream authority calls.
  advanceMs(3.5 * 60 * 1000);
  const callsBeforeRepeat = authority.calls.length;
  for (let i = 0; i < 3; i += 1) {
    const repeat = await request();
    assert.equal(repeat.status, 200);
    assert.equal(repeat.data.hasLicense, false);
  }
  assert.equal(authority.calls.length, callsBeforeRepeat);

  // Add an out-of-band operator grant; routine reload still skips within TTL, ?refresh=1 past 60s discovers it & stamps marker.
  upstreamGrant(authority, email, 'operator-discovered');
  const stillCached = await request();
  assert.equal(stillCached.data.hasLicense, false);
  assert.equal(authority.calls.length, callsBeforeRepeat);

  const refreshed = await request('?refresh=1');
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.data.hasLicense, true);
  assert.equal(refreshed.data.license.license_id, 'operator-discovered');
  assert.equal(authority.calls.length, callsBeforeRepeat + 2);
  assert.equal(
    db.prepare('SELECT last_provider_lookup_at FROM users WHERE id = ?').get(userId).last_provider_lookup_at,
    new Date(deps.now()).toISOString(),
  );

  // Separate unlicensed user: TTL expiry (>= 5 min) also triggers fresh lookup, discovers grant, and stamps marker.
  const second = await account(t, { email: 'nb2-ttl@example.com' });
  await second.request();
  assert.equal(second.authority.calls.length, 2);
  upstreamGrant(second.authority, 'nb2-ttl@example.com', 'after-ttl');
  second.advanceMs(5 * 60 * 1000);
  const afterTtl = await second.request();
  assert.equal(afterTtl.data.hasLicense, true);
  assert.equal(afterTtl.data.license.license_id, 'after-ttl');
  assert.equal(
    second.db.prepare('SELECT last_provider_lookup_at FROM users WHERE id = ?').get(second.userId).last_provider_lookup_at,
    new Date(second.deps.now()).toISOString(),
  );

  // Claim clears last_provider_lookup_at if D1 user_licenses insert fails so the next GET backfills cleanly.
  const third = await account(t, { email: 'nb2-claim-clear@example.com', env: { PORTAL_CLAIM_MODE: 'trial' } });
  await third.request();
  assert.ok(third.db.prepare('SELECT last_provider_lookup_at FROM users WHERE id = ?').get(third.userId).last_provider_lookup_at);
  third.db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON user_licenses BEGIN SELECT RAISE(ABORT, 'D1 unavailable'); END");
  const claimed = await third.request('/claim', {});
  assert.equal(claimed.status, 200);
  assert.equal(claimed.data.recorded, false);
  assert.equal(third.db.prepare('SELECT last_provider_lookup_at FROM users WHERE id = ?').get(third.userId).last_provider_lookup_at, null);
  third.db.exec('DROP TRIGGER fail_insert');
  const recovered = await third.request();
  assert.equal(recovered.data.hasLicense, true);
  assert.equal(recovered.data.license.license_id, claimed.data.licenseId);
});

test('Minor 3: authority Retry-After forwards safely on 429/503 and rekey maps 410/409 LICENSE_ENDED', async t => {
  const { authority, env, deps, sentEmails, advanceMs } = setupEnv(t);
  const session = await signInUser(env, deps, sentEmails, 'minor3@example.com');
  const userId = session.data.user.id;
  upstreamGrant(authority, userId, 'lic-minor3');
  const load = await handleRequest(portalRequest(BASE, { cookie: session.cookie }), env, deps);
  assert.equal(load.status, 200);

  let upstreamResponse;
  deps.portalFetch = (url, options) => {
    const payload = JSON.parse(options.body);
    if (payload.op === 'rekey' || payload.op === 'activation-release') return upstreamResponse;
    return authority.portalFetch(url, options);
  };

  // Rekey on an ended license returning 410 or 409 LICENSE_ENDED maps cleanly instead of 503.
  for (const [index, status] of [409, 410].entries()) {
    if (index > 0) advanceMs(5 * 60 * 1000);
    upstreamResponse = Response.json({ code: 'LICENSE_ENDED', reason: 'suspended' }, { status, headers: { 'Retry-After': '120' } });
    const res = await handleRequest(
      portalRequest(BASE + '/rekey', { method: 'POST', body: { licenseId: 'lic-minor3' }, cookie: session.cookie }),
      env,
      deps,
    );
    assert.equal(res.status, status);
    assert.deepEqual(await res.json(), { code: 'LICENSE_ENDED', error: 'This license has ended and cannot be changed.' });
    assert.equal(res.headers.get('Retry-After'), null); // Not forwarded on 409/410.
  }

  // Forward safe positive integer Retry-After on 429 and 503.
  advanceMs(5 * 60 * 1000);
  upstreamResponse = Response.json({ code: 'RATE_LIMITED' }, { status: 429, headers: { 'Retry-After': '45' } });
  const rateRes = await handleRequest(
    portalRequest(BASE + '/activations/release', { method: 'POST', body: { licenseId: 'lic-minor3', activation_id: 'a1' }, cookie: session.cookie }),
    env,
    deps,
  );
  assert.equal(rateRes.status, 429);
  assert.equal(rateRes.headers.get('Retry-After'), '45');
  assert.equal((await rateRes.json()).code, 'RATE_LIMITED');

  advanceMs(5 * 60 * 1000);
  upstreamResponse = new Response('maintenance', { status: 503, headers: { 'Retry-After': '30' } });
  const outageRes = await handleRequest(
    portalRequest(BASE + '/activations/release', { method: 'POST', body: { licenseId: 'lic-minor3', activation_id: 'a1' }, cookie: session.cookie }),
    env,
    deps,
  );
  assert.equal(outageRes.status, 503);
  assert.equal(outageRes.headers.get('Retry-After'), '30');
  assert.equal((await outageRes.json()).code, 'AUTHORITY_UNAVAILABLE');

  // Unsafe / invalid Retry-After headers (0, negative, non-numeric, oversized) are never forwarded.
  for (const badHeader of ['0', '-5', 'Wed, 21 Oct 2026 07:28:00 GMT', '999999', '12abc']) {
    advanceMs(5 * 60 * 1000);
    upstreamResponse = Response.json({ code: 'RATE_LIMITED' }, { status: 429, headers: { 'Retry-After': badHeader } });
    const badRes = await handleRequest(
      portalRequest(BASE + '/activations/release', { method: 'POST', body: { licenseId: 'lic-minor3', activation_id: 'a1' }, cookie: session.cookie }),
      env,
      deps,
    );
    assert.equal(badRes.status, 429, badHeader);
    assert.equal(badRes.headers.get('Retry-After'), null, badHeader);
  }
});

test('trial account automatically discovers a subsequent Stripe/operator paid license on canonical_email while caching negative checks', async t => {
  let nowMs = Date.parse('2026-12-02T00:00:00.000Z');
  const { authority, env, deps, sentEmails } = setupEnv(t, {
    env: { PORTAL_CLAIM_MODE: 'trial' },
    deps: { now: () => nowMs },
  });
  const session = await signInUser(env, deps, sentEmails, 'buyer.stripe@example.com');
  const claimRes = await handleRequest(
    portalRequest(BASE + '/claim', { method: 'POST', body: {}, cookie: session.cookie }),
    env,
    deps,
  );
  assert.equal(claimRes.status, 200);
  const trialId = (await claimRes.json()).licenseId;

  // Immediate reload after trial claim is served straight from fresh D1 cache (0 authority calls).
  const callsBefore1 = authority.calls.length;
  const load1 = await handleRequest(portalRequest(BASE, { cookie: session.cookie }), env, deps);
  assert.equal(load1.status, 200);
  assert.equal(authority.calls.length - callsBefore1, 0);

  // Reload after 60s snapshot TTL (still within 5-minute negative-cache TTL) syncs only the recorded trial (1 call, 0 provider_ref lookups)
  // and does NOT extend last_provider_lookup_at.
  nowMs += 60 * 1000;
  const callsBefore2 = authority.calls.length;
  const load2 = await handleRequest(portalRequest(BASE, { cookie: session.cookie }), env, deps);
  assert.equal(load2.status, 200);
  assert.equal(authority.calls.length - callsBefore2, 1);

  // Customer purchases a paid license via Stripe (provider="website", provider_ref=canonical_email).
  upstreamGrant(authority, 'buyer.stripe@example.com', 'lic-stripe-pro', { plan: 'pro', seats: 2 });

  // Once 5 minutes have elapsed since claim, routine GET /api/portal/license discovers the paid license automatically (no ?refresh=1)
  // and ranks the active paid license ahead of the active trial.
  nowMs += 4 * 60 * 1000;
  const load3 = await handleRequest(portalRequest(BASE, { cookie: session.cookie }), env, deps);
  assert.equal(load3.status, 200);
  const data3 = await load3.json();
  assert.equal(data3.license.license_id, 'lic-stripe-pro');
  assert.deepEqual(data3.licenses.map((l) => l.license_id), ['lic-stripe-pro', trialId]);

  // Now that an active paid license exists, repeat reloads never do provider_ref lookups even after 10 minutes.
  nowMs += 10 * 60 * 1000;
  const callsBefore4 = authority.calls.length;
  const load4 = await handleRequest(portalRequest(BASE, { cookie: session.cookie }), env, deps);
  assert.equal(load4.status, 200);
  assert.equal(authority.calls.length - callsBefore4, 2); // Only the 2 recorded licenses by license_id.
});

test('B2: 100 free accounts hammering ?refresh=1 and /claim in 1 minute stay far below authority caps and never block a victim', async t => {
  const { db, env, deps, authority, sentEmails, advanceMs } = setupEnv(t);
  // Real production-like limiters: 10/min per user on PORTAL_LIMITER and 1500/min global reads on PORTAL_AUTHORITY_LIMITER.
  env.PORTAL_LIMITER = createPortalLimiter({ limit: 10, periodMs: 60_000, now: () => deps.now() });
  env.PORTAL_AUTHORITY_LIMITER = createPortalLimiter({ limit: 1500, periodMs: 60_000, now: () => deps.now() });

  // Provision a paying victim with an active license and activation.
  const victim = await signInUser(env, deps, sentEmails, 'victim-paid@example.com');
  upstreamGrant(authority, 'victim-paid@example.com', 'lic-victim-pro', { plan: 'pro', seats: 1, computers_per_seat: 3 });
  const victimAct = authority.addActivation('lic-victim-pro', { activation_id: 'act-victim-1', label: 'Victim Mac' });
  const victimInit = await handleRequest(portalRequest(BASE, { cookie: victim.cookie }), env, deps);
  assert.equal(victimInit.status, 200);

  // Seed 100 free attacker accounts directly with active sessions (simulating an account farm).
  const nowIso = new Date(deps.now()).toISOString();
  const expiresAt = new Date(deps.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const insertUser = db.prepare(
    'INSERT INTO users (id, email, canonical_email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  );
  const insertSession = db.prepare(
    'INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
  );
  const attackers = [];
  for (let i = 0; i < 100; i += 1) {
    const id = `farm-user-${i}`;
    const email = `farm-${i}@example.com`;
    const token = `farm-session-token-${i}`;
    const tokenHash = createHash('sha256').update(token).digest('hex');
    insertUser.run(id, email, email, nowIso, nowIso);
    insertSession.run(tokenHash, id, nowIso, expiresAt);
    attackers.push({ id, cookie: `__Host-db_session=${token}` });
  }

  // Advance to a fresh 60s window for the attack burst.
  advanceMs(60_000);
  const callsBeforeAttack = authority.calls.length;

  // All 100 free accounts hammer GET ?refresh=1 (5x each) and POST /claim (5x each) = 1,000 requests in 1 minute.
  for (const attacker of attackers) {
    for (let r = 0; r < 5; r += 1) {
      const refreshRes = await handleRequest(portalRequest(BASE + '?refresh=1', { cookie: attacker.cookie }), env, deps);
      assert.equal(refreshRes.status, 200);
    }
    for (let c = 0; c < 5; c += 1) {
      const claimRes = await handleRequest(portalRequest(BASE + '/claim', { method: 'POST', body: {}, cookie: attacker.cookie }), env, deps);
      assert.equal(claimRes.status, 403);
      assert.equal((await claimRes.json()).code, 'NO_ENTITLEMENT');
    }
  }

  // Only 200 total upstream calls (2 per account on first refresh; 0 on repeat ?refresh=1 within 60s; 0 on all 500 /claim calls)!
  const attackAuthorityCalls = authority.calls.length - callsBeforeAttack;
  assert.equal(attackAuthorityCalls, 200);
  assert.ok(attackAuthorityCalls < 1500);

  // Victim's GET, rekey, and activations/release ALL succeed with 200.
  const victimGet = await handleRequest(portalRequest(BASE, { cookie: victim.cookie }), env, deps);
  assert.equal(victimGet.status, 200);
  assert.equal((await victimGet.json()).license.license_id, 'lic-victim-pro');

  const victimRekey = await handleRequest(
    portalRequest(BASE + '/rekey', { method: 'POST', body: { licenseId: 'lic-victim-pro', requestId: 'victim_rekey_1' }, cookie: victim.cookie }),
    env,
    deps,
  );
  assert.equal(victimRekey.status, 200);
  assert.match((await victimRekey.json()).key, /^ZF-/);

  const victimRelease = await handleRequest(
    portalRequest(BASE + '/activations/release', {
      method: 'POST',
      body: { licenseId: 'lic-victim-pro', activation_id: victimAct.activation_id },
      cookie: victim.cookie,
    }),
    env,
    deps,
  );
  assert.equal(victimRelease.status, 200);
  assert.equal((await victimRelease.json()).released, true);

  // Even if a massive burst completely saturates PORTAL_AUTHORITY_LIMITER on authority:read,
  // uncached reads stop strictly at the binding's cap while a cached victim's GET degrades gracefully to 200
  // and cached victim's activation-release STILL succeeds with 200 via the independent authority:write bucket!
  advanceMs(60_000);
  // Refresh victim's cached snapshot right before saturating authority:read.
  assert.equal((await handleRequest(portalRequest(BASE, { cookie: victim.cookie }), env, deps)).status, 200);
  env.PORTAL_AUTHORITY_LIMITER = createPortalLimiter({ limit: 4, periodMs: 60_000, now: () => deps.now() });
  const callsBeforeCap = authority.calls.length;
  // 2 attackers consume 4 authority:read tokens (2 each); 3rd uncached attacker is blocked at 429 with 0 upstream calls.
  assert.equal((await handleRequest(portalRequest(BASE + '?refresh=1', { cookie: attackers[0].cookie }), env, deps)).status, 200);
  assert.equal((await handleRequest(portalRequest(BASE + '?refresh=1', { cookie: attackers[1].cookie }), env, deps)).status, 200);
  const blockedRead = await handleRequest(portalRequest(BASE + '?refresh=1', { cookie: attackers[2].cookie }), env, deps);
  assert.equal(blockedRead.status, 429);
  assert.equal((await blockedRead.json()).code, 'RATE_LIMITED');
  assert.equal(authority.calls.length - callsBeforeCap, 4);

  // Victim's ?refresh=1 degrades gracefully to cached D1 state (200, stale: true, refreshed: false)
  // and victim's activation-release STILL succeeds with 200 via authority:write!
  const victimDegradedGet = await handleRequest(portalRequest(BASE + '?refresh=1', { cookie: victim.cookie }), env, deps);
  assert.equal(victimDegradedGet.status, 200);
  const victimDegradedBody = await victimDegradedGet.json();
  assert.equal(victimDegradedBody.license.license_id, 'lic-victim-pro');
  assert.equal(victimDegradedBody.refreshed, false);
  assert.equal(victimDegradedBody.stale, true);

  const victimAct2 = authority.addActivation('lic-victim-pro', { activation_id: 'act-victim-2', label: 'Victim Book' });
  const victimRelease2 = await handleRequest(
    portalRequest(BASE + '/activations/release', {
      method: 'POST',
      body: { licenseId: 'lic-victim-pro', activation_id: victimAct2.activation_id },
      cookie: victim.cookie,
    }),
    env,
    deps,
  );
  assert.equal(victimRelease2.status, 200);
});

test('M4: multiple Stripe/operator licenses on the same provider_ref (pro + team) are all discovered and independently managed', async t => {
  const email = 'multi-buyer@example.com';
  const { db, deps, authority, request, userId, advanceMs } = await account(t, { email });

  // Customer purchases both a Pro and a Team license via Stripe under the same canonical_email.
  upstreamGrant(authority, email, 'lic-stripe-pro', { plan: 'pro', seats: 1, computers_per_seat: 3, created: '2026-12-01T01:00:00Z' });
  upstreamGrant(authority, email, 'lic-stripe-team', { plan: 'team', seats: 5, computers_per_seat: 3, created: '2026-12-01T02:00:00Z' });
  const proAct = authority.addActivation('lic-stripe-pro', { activation_id: 'act-pro-1', label: 'Pro MacBook' });
  const teamAct = authority.addActivation('lic-stripe-team', { activation_id: 'act-team-1', label: 'Team Studio' });

  // Single GET discovers and records BOTH licenses cleanly from res.licenses.
  const first = await request();
  assert.equal(first.status, 200);
  assert.equal(first.data.hasLicense, true);
  assert.deepEqual(first.data.licenses.map(l => l.license_id), ['lic-stripe-team', 'lic-stripe-pro']);
  assert.equal(first.data.licenses[0].plan, 'team');
  assert.equal(first.data.licenses[0].entitlement.computersMax, 15);
  assert.equal(first.data.licenses[1].plan, 'pro');
  assert.equal(first.data.licenses[1].entitlement.computersMax, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_licenses WHERE user_id = ?').get(userId).n, 2);

  // Ambiguous mutation requires explicit licenseId; targeted mutations manage both independently.
  assert.equal((await request('/rekey', {})).status, 409);
  assert.equal((await request('/rekey', { licenseId: 'lic-stripe-pro', requestId: 'rekey_pro_01' })).status, 200);
  advanceMs(5 * 60 * 1000);
  assert.equal((await request('/rekey', { licenseId: 'lic-stripe-team', requestId: 'rekey_team_01' })).status, 200);
  assert.equal((await request('/activations/release', { licenseId: 'lic-stripe-pro', activation_id: proAct.activation_id })).data.released, true);
  assert.equal((await request('/activations/release', { licenseId: 'lic-stripe-team', activation_id: teamAct.activation_id })).data.released, true);

  // Buying a 3rd license later can be pulled immediately after 60s via ?refresh=1 even while already holding active paid licenses.
  upstreamGrant(authority, email, 'lic-stripe-team-2', { plan: 'team', seats: 10, computers_per_seat: 3, created: '2026-12-01T03:00:00Z' });
  advanceMs(60 * 1000);
  const refreshed = await request('?refresh=1');
  assert.equal(refreshed.status, 200);
  assert.deepEqual(refreshed.data.licenses.map(l => l.license_id), ['lic-stripe-team-2', 'lic-stripe-team', 'lic-stripe-pro']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_licenses WHERE user_id = ?').get(userId).n, 3);

  // Backward compatibility: legacy authority response without res.licenses falls back to top-level license,
  // and any foreign entry injected into res.licenses is ignored.
  const legacy = await account(t, { email: 'legacy-single@example.com' });
  upstreamGrant(legacy.authority, 'legacy-single@example.com', 'lic-legacy-only', { plan: 'pro' });
  const foreign = upstreamGrant(legacy.authority, 'other@example.com', 'lic-foreign', { plan: 'team' });
  legacy.deps.portalFetch = async (url, options) => {
    const res = await legacy.authority.portalFetch(url, options);
    if (!res.ok) return res;
    const data = await res.json();
    delete data.licenses;
    return Response.json(data);
  };
  const legacyRes = await legacy.request();
  assert.deepEqual(legacyRes.data.licenses.map(l => l.license_id), ['lic-legacy-only']);

  const injected = await account(t, { email: 'injected@example.com' });
  upstreamGrant(injected.authority, 'injected@example.com', 'lic-owned', { plan: 'pro' });
  injected.deps.portalFetch = async (url, options) => {
    const res = await injected.authority.portalFetch(url, options);
    if (!res.ok) return res;
    const data = await res.json();
    if (Array.isArray(data.licenses)) {
      data.licenses.push({ license: foreign, activations: [], computers_held: 0, computers_max: 8, seats_held: 0 });
    }
    return Response.json(data);
  };
  const safeRes = await injected.request();
  assert.deepEqual(safeRes.data.licenses.map(l => l.license_id), ['lic-owned']);
  assert.equal(injected.db.prepare("SELECT COUNT(*) AS n FROM user_licenses WHERE license_id = 'lic-foreign'").get().n, 0);
});

test('m8: provider lookup marker D1 failure never breaks GET or flips recorded claim, and previously orphaned accounts stay cached', async t => {
  // Part 1: Failing UPDATE users SET last_provider_lookup_at must NEVER turn GET into 503 or recorded claim into recorded: false.
  const errMock = t.mock.method(console, 'error', () => {});
  const { db, request, userId } = await account(t, {
    email: 'm8-marker-fail@example.com',
    env: { PORTAL_CLAIM_MODE: 'trial' },
  });
  db.exec(
    "CREATE TRIGGER fail_marker BEFORE UPDATE OF last_provider_lookup_at ON users BEGIN SELECT RAISE(ABORT, 'D1 marker write failed'); END",
  );
  const getRes = await request();
  assert.equal(getRes.status, 200);
  assert.equal(getRes.data.hasLicense, false);
  assert.equal(getRes.data.canClaim, true);

  const claimRes = await request('/claim', {});
  assert.equal(claimRes.status, 200);
  assert.equal(claimRes.data.alreadyIssued, false);
  assert.equal(claimRes.data.recorded, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_licenses WHERE user_id = ?').get(userId).n, 1);
  assert.ok(errMock.mock.callCount() >= 2);
  db.exec('DROP TRIGGER fail_marker');

  // Part 2: An account whose local license was already orphaned in an earlier request caches negative lookups for 5 minutes.
  const orphaned = await account(t, { email: 'm8-orphan-cache@example.com' });
  upstreamGrant(orphaned.authority, orphaned.userId, 'lic-to-orphan', { plan: 'pro' });
  assert.equal((await orphaned.request()).data.hasLicense, true);

  // License disappears upstream: once 60s cache TTL expires, the request that orphans it immediately backfills (orphanedInThisRequest = true) and stamps marker.
  orphaned.authority.licenses.delete('lic-to-orphan');
  orphaned.advanceMs(60 * 1000);
  const callsBeforeOrphan = orphaned.authority.calls.length;
  const orphanGet = await orphaned.request();
  assert.equal(orphanGet.status, 200);
  assert.deepEqual(orphanGet.data.licenses, []);
  assert.equal(orphanGet.data.claimBlockCode, 'LICENSE_ORPHANED');
  assert.equal(orphaned.authority.calls.length - callsBeforeOrphan, 3); // 1 license_id check + 2 provider_ref backfill

  // Subsequent GETs within 5 minutes make ZERO upstream authority calls (orphanedInThisRequest = false)!
  orphaned.advanceMs(2 * 60 * 1000);
  const callsAfterOrphan = orphaned.authority.calls.length;
  for (let i = 0; i < 3; i += 1) {
    const repeat = await orphaned.request();
    assert.equal(repeat.status, 200);
    assert.equal(repeat.data.claimBlockCode, 'LICENSE_ORPHANED');
  }
  assert.equal(orphaned.authority.calls.length, callsAfterOrphan);
});

test('B2 race5: 10 concurrent ?refresh=1 over an async per-query-yielding D1 mock make <= 2 authority calls', async t => {
  // Case A: Unlicensed account firing 10 concurrent ?refresh=1 requests.
  {
    const { db, env, authority, request } = await account(t, { email: 'race5-empty@example.com' });
    env.WAITLIST_DB = createD1Mock(db, {
      beforeQuery: () => new Promise(resolve => setImmediate(resolve)),
    });
    const results = await Promise.all(Array.from({ length: 10 }, () => request('?refresh=1')));
    assert.ok(results.every(r => r.status === 200));
    assert.equal(results.filter(r => r.data.refreshed === true).length, 1);
    assert.equal(results.filter(r => r.data.refreshed === false && r.data.retryAfterSeconds === 60).length, 9);
    assert.ok(authority.calls.length <= 2, `expected <= 2 authority calls, got ${authority.calls.length}`);
  }

  // Case B: Licensed account firing 10 concurrent ?refresh=1 after 60s floor, plus 10 concurrent stale routine GETs.
  {
    const { db, env, authority, request, userId, advanceMs } = await account(t, { email: 'race5-owned@example.com' });
    upstreamGrant(authority, userId, 'lic-race5', { plan: 'pro' });
    assert.equal((await request()).status, 200);

    env.WAITLIST_DB = createD1Mock(db, {
      beforeQuery: () => new Promise(resolve => setImmediate(resolve)),
    });

    advanceMs(60 * 1000);
    const beforeRefresh = authority.calls.length;
    const refreshes = await Promise.all(Array.from({ length: 10 }, () => request('?refresh=1')));
    assert.ok(refreshes.every(r => r.status === 200 && r.data.license.license_id === 'lic-race5'));
    assert.equal(refreshes.filter(r => r.data.refreshed === true).length, 1);
    assert.equal(refreshes.filter(r => r.data.refreshed === false && r.data.retryAfterSeconds === 60).length, 9);
    assert.ok(authority.calls.length - beforeRefresh <= 2, `expected <= 2 refresh calls, got ${authority.calls.length - beforeRefresh}`);

    advanceMs(60 * 1000);
    const beforeStale = authority.calls.length;
    const staleGets = await Promise.all(Array.from({ length: 10 }, () => request()));
    assert.ok(staleGets.every(r => r.status === 200 && r.data.license.license_id === 'lic-race5'));
    assert.equal(authority.calls.length - beforeStale, 1);

    // Stale local row under 10 concurrent POST /claim also makes <= 1 authority call.
    advanceMs(60 * 1000);
    grantEntitlement(db, 'race5-owned@example.com');
    const beforeStaleClaim = authority.calls.length;
    const staleClaims = await Promise.all(Array.from({ length: 10 }, () => request('/claim', {})));
    assert.ok(staleClaims.every(r => r.status === 200 && r.data.alreadyIssued === true && r.data.licenseId === 'lic-race5'));
    assert.equal(authority.calls.length - beforeStaleClaim, 1);
  }
});

test('B2 farm5: multi-location (K=2) 120-account read burst and trial mutation burst stay strictly bounded and never block a victim', async t => {
  // Part A (farm5-burst): 120 licensed accounts across K=2 independent edge limiters hammering GET + ?refresh=1.
  {
    const { db, env, deps, authority, sentEmails, advanceMs } = setupEnv(t);
    const popLimiters = [
      createPortalLimiter({ limit: 1500, periodMs: 60_000, now: () => deps.now() }),
      createPortalLimiter({ limit: 1500, periodMs: 60_000, now: () => deps.now() }),
    ];
    const victim = await signInUser(env, deps, sentEmails, 'farm5-victim@example.com');
    upstreamGrant(authority, 'farm5-victim@example.com', 'lic-farm5-victim', { plan: 'pro' });
    const victimAct = authority.addActivation('lic-farm5-victim', { activation_id: 'act-farm5-v1', label: 'Victim Studio' });
    assert.equal((await handleRequest(portalRequest(BASE, { cookie: victim.cookie }), env, deps)).status, 200);

    const nowIso = new Date(deps.now()).toISOString();
    const expiresAt = new Date(deps.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const insertUser = db.prepare('INSERT INTO users (id, email, canonical_email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
    const insertSession = db.prepare('INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)');
    const attackers = [];
    for (let i = 0; i < 120; i += 1) {
      const id = `farm5-read-${i}`;
      const email = `farm5-read-${i}@example.com`;
      const token = `farm5-read-tok-${i}`;
      insertUser.run(id, email, email, nowIso, nowIso);
      insertSession.run(createHash('sha256').update(token).digest('hex'), id, nowIso, expiresAt);
      upstreamGrant(authority, id, `lic-farm5-att-${i}`, { plan: 'pro' });
      attackers.push({ id, cookie: `__Host-db_session=${token}`, pop: i % 2 });
    }

    // Initial seed load populates D1 snapshots, then advance 60s for the coordinated burst across K=2 locations.
    for (const a of attackers) {
      const popEnv = { ...env, PORTAL_AUTHORITY_LIMITER: popLimiters[a.pop] };
      assert.equal((await handleRequest(portalRequest(BASE, { cookie: a.cookie }), popEnv, deps)).status, 200);
    }
    advanceMs(60 * 1000);
    const callsBeforeBurst = authority.calls.length;

    for (const a of attackers) {
      const popEnv = { ...env, PORTAL_AUTHORITY_LIMITER: popLimiters[a.pop] };
      for (let r = 0; r < 5; r += 1) {
        const res = await handleRequest(portalRequest(BASE + '?refresh=1', { cookie: a.cookie }), popEnv, deps);
        assert.equal(res.status, 200);
      }
      for (let g = 0; g < 5; g += 1) {
        const res = await handleRequest(portalRequest(BASE, { cookie: a.cookie }), popEnv, deps);
        assert.equal(res.status, 200);
      }
    }

    // Global D1 atomic CAS bounds 1,200 requests across K=2 locations to <= 240 authority calls (2/user/60s << 1500/min)!
    const burstCalls = authority.calls.length - callsBeforeBurst;
    assert.ok(burstCalls <= 240, `expected <= 240 authority calls, got ${burstCalls}`);

    // Victim GET, rekey, and activation release all succeed with 200.
    const victimEnv = { ...env, PORTAL_AUTHORITY_LIMITER: popLimiters[0] };
    assert.equal((await handleRequest(portalRequest(BASE, { cookie: victim.cookie }), victimEnv, deps)).status, 200);
    assert.equal(
      (await handleRequest(portalRequest(BASE + '/rekey', { method: 'POST', body: { licenseId: 'lic-farm5-victim', requestId: 'farm5_rekey_1' }, cookie: victim.cookie }), victimEnv, deps)).status,
      200,
    );
    assert.equal(
      (await handleRequest(portalRequest(BASE + '/activations/release', { method: 'POST', body: { licenseId: 'lic-farm5-victim', activation_id: victimAct.activation_id }, cookie: victim.cookie }), victimEnv, deps)).status,
      200,
    );
  }

  // Part B (farm5-unguarded): 120 free trial accounts across K=2 locations hammering /claim, /rekey, and /activations/release.
  {
    const { db, env, deps, authority, sentEmails } = setupEnv(t, { env: { PORTAL_CLAIM_MODE: 'trial' } });
    const popLimiters = [
      createPortalLimiter({ limit: 1500, periodMs: 60_000, now: () => deps.now() }),
      createPortalLimiter({ limit: 1500, periodMs: 60_000, now: () => deps.now() }),
    ];
    const victim = await signInUser(env, deps, sentEmails, 'farm5-trial-victim@example.com');
    upstreamGrant(authority, 'farm5-trial-victim@example.com', 'lic-farm5-v2', { plan: 'pro' });
    const victimAct = authority.addActivation('lic-farm5-v2', { activation_id: 'act-farm5-v2', label: 'Victim Book' });
    assert.equal((await handleRequest(portalRequest(BASE, { cookie: victim.cookie }), env, deps)).status, 200);

    const nowIso = new Date(deps.now()).toISOString();
    const expiresAt = new Date(deps.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const insertUser = db.prepare('INSERT INTO users (id, email, canonical_email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
    const insertSession = db.prepare('INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, NULL)');
    const attackers = [];
    for (let i = 0; i < 120; i += 1) {
      const id = `farm5-mut-${i}`;
      const email = `farm5-mut-${i}@example.com`;
      const token = `farm5-mut-tok-${i}`;
      insertUser.run(id, email, email, nowIso, nowIso);
      insertSession.run(createHash('sha256').update(token).digest('hex'), id, nowIso, expiresAt);
      attackers.push({ id, cookie: `__Host-db_session=${token}`, pop: i % 2 });
    }

    const callsBeforeMut = authority.calls.length;
    const basePortalFetch = deps.portalFetch;
    deps.portalFetch = async (url, options) => {
      await new Promise(resolve => setImmediate(resolve));
      return basePortalFetch(url, options);
    };
    for (const a of attackers) {
      const popEnv = { ...env, PORTAL_AUTHORITY_LIMITER: popLimiters[a.pop] };
      // 3 concurrent /claim attempts while the first is in flight -> 1 wins (200), 2 blocked by atomic last_claim_at CAS (429).
      const claims = await Promise.all([
        handleRequest(portalRequest(BASE + '/claim', { method: 'POST', body: {}, cookie: a.cookie }), popEnv, deps),
        handleRequest(portalRequest(BASE + '/claim', { method: 'POST', body: {}, cookie: a.cookie }), popEnv, deps),
        handleRequest(portalRequest(BASE + '/claim', { method: 'POST', body: {}, cookie: a.cookie }), popEnv, deps),
      ]);
      assert.deepEqual(claims.map(r => r.status).sort(), [200, 429, 429]);
      const claimed = await claims.find(r => r.status === 200).json();
      // Subsequent /claim after recording returns 200 alreadyIssued: true from D1 cache with 0 authority calls.
      const cachedClaim = await handleRequest(portalRequest(BASE + '/claim', { method: 'POST', body: {}, cookie: a.cookie }), popEnv, deps);
      assert.equal(cachedClaim.status, 200);
      assert.equal((await cachedClaim.json()).alreadyIssued, true);

      // 5 /rekey attempts -> 1 succeeds (200), 4 blocked by 5m D1 cooldown (429 with Retry-After).
      const rekeyStatuses = [];
      for (let r = 0; r < 5; r += 1) {
        const res = await handleRequest(
          portalRequest(BASE + '/rekey', { method: 'POST', body: { licenseId: claimed.licenseId, requestId: `mut_rk_${a.id}_${r}` }, cookie: a.cookie }),
          popEnv,
          deps,
        );
        rekeyStatuses.push(res.status);
        if (res.status === 429) assert.ok(Number(res.headers.get('Retry-After')) >= 1);
      }
      assert.deepEqual(rekeyStatuses, [200, 429, 429, 429, 429]);

      // 5 /activations/release attempts -> 3 reach authority (404 ACTIVATION_UNKNOWN), 2 blocked by 3/5m D1 window (429).
      const releaseStatuses = [];
      for (let rel = 0; rel < 5; rel += 1) {
        const res = await handleRequest(
          portalRequest(BASE + '/activations/release', { method: 'POST', body: { licenseId: claimed.licenseId, activation_id: `bogus-${rel}` }, cookie: a.cookie }),
          popEnv,
          deps,
        );
        releaseStatuses.push(res.status);
        if (res.status === 429) assert.ok(Number(res.headers.get('Retry-After')) >= 1);
      }
      assert.deepEqual(releaseStatuses, [404, 404, 404, 429, 429]);
    }

    const mutCalls = authority.calls.slice(callsBeforeMut);
    const issueOps = mutCalls.filter(c => c.op === 'issue').length;
    const rekeyOps = mutCalls.filter(c => c.op === 'rekey').length;
    const releaseOps = mutCalls.filter(c => c.op === 'activation-release').length;
    const readOps = mutCalls.filter(c => c.op === 'license-get').length;
    assert.equal(issueOps, 120);
    assert.equal(rekeyOps, 120);
    assert.equal(releaseOps, 360);
    assert.equal(issueOps + rekeyOps + releaseOps, 600); // Strictly <= 600 writes << 1500/min!
    assert.ok(readOps <= 480, `expected <= 480 reads, got ${readOps}`); // 2/claim + 2/rekey + 0/fresh-release = 480 << 1500/min!

    // Victim GET, rekey, and activation release all succeed with 200.
    const victimEnv = { ...env, PORTAL_AUTHORITY_LIMITER: popLimiters[1] };
    assert.equal((await handleRequest(portalRequest(BASE, { cookie: victim.cookie }), victimEnv, deps)).status, 200);
    assert.equal(
      (await handleRequest(portalRequest(BASE + '/rekey', { method: 'POST', body: { licenseId: 'lic-farm5-v2', requestId: 'farm5_v2_rekey' }, cookie: victim.cookie }), victimEnv, deps)).status,
      200,
    );
    assert.equal(
      (await handleRequest(portalRequest(BASE + '/activations/release', { method: 'POST', body: { licenseId: 'lic-farm5-v2', activation_id: victimAct.activation_id }, cookie: victim.cookie }), victimEnv, deps)).status,
      200,
    );
  }
});

test('B2 graceful read degradation: 429 from limiter or authority serves cached D1 license with 200 stale=true refreshed=false', async t => {
  const { env, deps, authority, sentEmails, advanceMs } = setupEnv(t);
  const user = await signInUser(env, deps, sentEmails, 'degrade-read@example.com');
  upstreamGrant(authority, user.data.user.id, 'lic-cached-pro', { plan: 'pro' });
  authority.addActivation('lic-cached-pro', { activation_id: 'act-deg-1', label: 'Cached Studio' });

  // Prime D1 snapshot cache.
  const initial = await handleRequest(portalRequest(BASE, { cookie: user.cookie }), env, deps);
  assert.equal(initial.status, 200);

  // Case 1: PORTAL_AUTHORITY_LIMITER returns 429 (success: false) on stale routine GET -> 200 stale: true, refreshed: false.
  advanceMs(60 * 1000);
  const healthyLimiter = env.PORTAL_AUTHORITY_LIMITER;
  env.PORTAL_AUTHORITY_LIMITER = { async limit() { return { success: false }; } };
  const fromLimiter429 = await handleRequest(portalRequest(BASE, { cookie: user.cookie }), env, deps);
  assert.equal(fromLimiter429.status, 200);
  const body1 = await fromLimiter429.json();
  assert.equal(body1.hasLicense, true);
  assert.equal(body1.license.license_id, 'lic-cached-pro');
  assert.equal(body1.activations.length, 1);
  assert.equal(body1.refreshed, false);
  assert.equal(body1.stale, true);

  // Case 2: Upstream authority returns 429 RATE_LIMITED with Retry-After during ?refresh=1 -> 200 stale: true, refreshed: false, Retry-After forwarded.
  env.PORTAL_AUTHORITY_LIMITER = healthyLimiter;
  advanceMs(60 * 1000);
  deps.portalFetch = async () => Response.json({ code: 'RATE_LIMITED' }, { status: 429, headers: { 'Retry-After': '30' } });
  const fromAuthority429 = await handleRequest(portalRequest(BASE + '?refresh=1', { cookie: user.cookie }), env, deps);
  assert.equal(fromAuthority429.status, 200);
  assert.equal(fromAuthority429.headers.get('Retry-After'), '30');
  const body2 = await fromAuthority429.json();
  assert.equal(body2.hasLicense, true);
  assert.equal(body2.license.license_id, 'lic-cached-pro');
  assert.equal(body2.refreshed, false);
  assert.equal(body2.stale, true);
});

test('claimdup5 regression: negative GET followed by Stripe/operator pro grant within 2 minutes never issues a duplicate on POST /claim', async t => {
  for (const mode of ['trial', 'entitlement']) {
    const email = `claimdup-${mode}@example.com`;
    const { db, authority, request, advanceMs } = await account(t, { email, env: { PORTAL_CLAIM_MODE: mode } });
    if (mode === 'entitlement') grantEntitlement(db, email);

    // Step 1: Negative GET caches last_provider_lookup_at for 5 minutes.
    const negGet = await request();
    assert.equal(negGet.status, 200, mode);
    assert.equal(negGet.data.hasLicense, false, mode);
    assert.equal(negGet.data.refreshed, true, mode);

    // Step 2: 1 minute later, Stripe/operator grants a paid pro license under canonical_email.
    advanceMs(60 * 1000);
    upstreamGrant(authority, email, `lic-stripe-pro-${mode}`, { plan: 'pro', seats: 2, computers_per_seat: 3 });

    // Step 3: 1 minute later (2 minutes total, still well inside 5m negative cache!), user clicks Claim.
    // MUST run an uncached live lookup, discover the pro grant, return alreadyIssued: true, and make 0 issue calls!
    advanceMs(60 * 1000);
    const claimRes = await request('/claim', {});
    assert.equal(claimRes.status, 200, mode);
    assert.equal(claimRes.data.alreadyIssued, true, mode);
    assert.equal(claimRes.data.key, null, mode);
    assert.equal(claimRes.data.licenseId, `lic-stripe-pro-${mode}`, mode);
    assert.equal(claimRes.data.license.plan, 'pro', mode);
    assert.equal(authority.calls.filter(c => c.op === 'issue').length, 0, mode);
    assert.equal(authority.licenses.size, 1, mode);
    assert.equal(db.prepare('SELECT license_id FROM user_licenses').get().license_id, `lic-stripe-pro-${mode}`, mode);
  }
});

test('refreshux5: ?refresh=1 within 60s returns refreshed=false with remaining retryAfterSeconds and 0 authority calls', async t => {
  const { authority, request, userId, advanceMs } = await account(t, { email: 'refreshux5@example.com' });
  upstreamGrant(authority, userId, 'lic-ux5', { plan: 'pro' });
  const init = await request();
  assert.equal(init.status, 200);
  assert.equal(init.data.refreshed, true);

  advanceMs(17 * 1000);
  const callsBefore = authority.calls.length;
  const suppressed = await request('?refresh=1');
  assert.equal(suppressed.status, 200);
  assert.equal(suppressed.data.refreshed, false);
  assert.equal(suppressed.data.retryAfterSeconds, 43);
  assert.equal(suppressed.data.license.license_id, 'lic-ux5');
  assert.equal(authority.calls.length, callsBefore);

  advanceMs(43 * 1000);
  const refreshed = await request('?refresh=1');
  assert.equal(refreshed.status, 200);
  assert.equal(refreshed.data.refreshed, true);
  assert.equal(refreshed.data.retryAfterSeconds, undefined);
});

test('m4x5: getOwnedLicensesByRef follows next_offset pagination across 2 pages (22 licenses) and caps runaway pagination', async t => {
  const email = 'paginated-buyer@example.com';
  const { db, authority, request, userId } = await account(t, { email });
  for (let i = 1; i <= 22; i += 1) {
    const id = `lic-page-${String(i).padStart(2, '0')}`;
    const day = String(i).padStart(2, '0');
    upstreamGrant(authority, email, id, { plan: 'pro', created: `2026-11-${day}T00:00:00Z` });
  }

  const res = await request();
  assert.equal(res.status, 200);
  assert.equal(res.data.hasLicense, true);
  assert.equal(res.data.licenses.length, 22);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_licenses WHERE user_id = ?').get(userId).n, 22);

  const emailGets = authority.calls.filter(c => c.op === 'license-get' && c.provider_ref === email);
  assert.equal(emailGets.length, 2);
  assert.equal(emailGets[0].offset, undefined);
  assert.equal(emailGets[1].offset, 20);
  assert.equal(emailGets[1].limit, 20);

  // Runaway / non-advancing next_offset is strictly capped at 5 pages (never infinite loops).
  const runaway = await account(t, { email: 'runaway-pages@example.com' });
  let emailPageCalls = 0;
  runaway.deps.portalFetch = async (_url, options) => {
    const payload = JSON.parse(options.body);
    if (payload.provider_ref === 'runaway-pages@example.com') {
      emailPageCalls += 1;
      const offset = payload.offset ?? 0;
      const lic = {
        license_id: `lic-run-${emailPageCalls}`,
        product: 'dockingbird',
        plan: 'pro',
        status: 'active',
        seats: 1,
        computers_per_seat: 3,
        provider: 'website',
        provider_ref: 'runaway-pages@example.com',
        created_at: '2026-12-01T00:00:00.000Z',
      };
      return Response.json({
        license: lic,
        activations: [],
        licenses: [{ license: lic, activations: [] }],
        total_count: 999,
        next_offset: offset + 20,
      });
    }
    return Response.json({ code: 'KEY_UNKNOWN' }, { status: 404 });
  };
  const capped = await runaway.request();
  assert.equal(capped.status, 200);
  assert.equal(emailPageCalls, 5);
  assert.equal(capped.data.licenses.length, 5);
});

test('atomic expected_provider_refs prevents stale-cache activation release and rekey after an operator transfer within 60s', async t => {
  const { authority, request, userId } = await account(t, { email: 'alice-transfer@example.com' });
  const lic = upstreamGrant(authority, userId, 'lic-transfer-fast');
  const act = authority.addActivation('lic-transfer-fast', { activation_id: 'act-fast-1', label: 'Studio' });
  assert.equal((await request()).status, 200);

  // Operator transfers license within the 60s snapshot TTL (0ms elapsed).
  lic.provider_ref = 'bob-new-owner@example.com';

  const relRes = await request('/activations/release', { licenseId: 'lic-transfer-fast', activation_id: act.activation_id });
  assert.equal(relRes.status, 404);
  assert.equal(relRes.data.code, 'KEY_UNKNOWN');
  assert.equal(authority.activations.get('lic-transfer-fast')[0].released_at, null);

  const rekeyRes = await request('/rekey', { licenseId: 'lic-transfer-fast' });
  assert.equal(rekeyRes.status, 404);
  assert.equal(rekeyRes.data.code, 'KEY_UNKNOWN');
  assert.equal(rekeyRes.data.key, undefined);
});

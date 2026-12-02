import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { handleRequest } from '../worker.mjs';
import { hashLoginCode } from '../portal.mjs';
import { createD1Mock, setupEnv, signInUser, portalRequest } from './portal-fixture.mjs';

const snapshot = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../migrations/0001_portal.sql', import.meta.url), 'utf8');
const clientBudget = readFileSync(new URL('../migrations/0002_portal_client_budget.sql', import.meta.url), 'utf8');
const loginNonce = readFileSync(new URL('../migrations/0003_portal_login_nonce.sql', import.meta.url), 'utf8');
const entitlementBounds = readFileSync(new URL('../migrations/0004_portal_entitlement_bounds.sql', import.meta.url), 'utf8');
const ongoingPlans = readFileSync(new URL('../migrations/0005_portal_ongoing_plans.sql', import.meta.url), 'utf8');
const budgetAndCache = readFileSync(new URL('../migrations/0006_portal_budget_and_cache.sql', import.meta.url), 'utf8');

function structure(db) {
  return db.prepare("SELECT type,name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name").all()
    .map(row => ({ ...row, sql: row.sql.replace(/\s+/g, ' ').replace(/\s*([(),])\s*/g, '$1') }));
}
function database(t) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  t.after(() => db.close());
  return db;
}
function migrate(db, sql = migration) {
  db.exec('BEGIN');
  try {
    db.exec(sql);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
function legacyDatabase(t) {
  const db = database(t);
  db.exec(`
    CREATE TABLE waitlist(email TEXT PRIMARY KEY NOT NULL, created_at TEXT NOT NULL, consent_version TEXT NOT NULL, source TEXT NOT NULL);
    INSERT INTO waitlist VALUES ('wait@example.com', '2026-01-01', 'consent', 'source');
    CREATE TABLE users(id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, display_name TEXT, created_at TEXT, updated_at TEXT, last_login_at TEXT);
    CREATE INDEX idx_users_email ON users(email);
    CREATE TABLE auth_sessions(token_hash TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id) ON DELETE CASCADE, created_at TEXT, expires_at TEXT, revoked_at TEXT);
    CREATE TABLE user_licenses(license_id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id) ON DELETE CASCADE, product TEXT, plan TEXT, request_key TEXT UNIQUE, created_at TEXT, revoked_at TEXT);
    CREATE TABLE login_codes(id TEXT PRIMARY KEY, email TEXT, code_hash TEXT, created_at TEXT, expires_at TEXT, consumed_at TEXT, attempts INTEGER);
    INSERT INTO users VALUES ('u1', 'al.ice+work@googlemail.com', 'Alice', '2026-01-01','2026-01-01',NULL);
    INSERT INTO users VALUES ('u2', 'jo@example.com', NULL, '2026-01-01','2026-01-01',NULL);
    INSERT INTO auth_sessions VALUES ('hash1', 'u1', '2026-01-01','2099-01-01',NULL);
    INSERT INTO auth_sessions VALUES ('hash2', 'u2', '2026-01-01','2099-01-01',NULL);
    INSERT INTO user_licenses VALUES ('lic_1','u1','dockingbird','team','old-claim','2026-01-01','2026-01-02');
    INSERT INTO login_codes VALUES ('code1','al.ice+work@googlemail.com','v1-hash','2026-01-01','2026-01-02',NULL,3);
  `);
  return db;
}

test('0001_portal preserves waitlist, account IDs, license revocations and failure history during upgrade', t => {
  const db = legacyDatabase(t);
  db.exec("INSERT INTO login_codes VALUES ('junk','+tag@example.com','v1-hash','2026-01-01','2026-01-02',NULL,2)");
  migrate(db);
  assert.equal(db.prepare('SELECT email FROM waitlist').get().email, 'wait@example.com');
  assert.equal(db.prepare('SELECT canonical_email FROM users WHERE id = ?').get('u1').canonical_email, 'alice@gmail.com');
  assert.deepEqual({ ...db.prepare('SELECT user_id, revoked_at, orphaned_at FROM user_licenses').get() },
    { user_id: 'u1', revoked_at: '2026-01-02', orphaned_at: null });
  const code = db.prepare('SELECT * FROM login_codes').get();
  assert.equal(code.canonical_email, 'alice@gmail.com');
  assert.equal(code.attempts, 3);
  assert.equal(code.code_hash, '');
  assert.ok(code.consumed_at);
  assert.equal(db.prepare("SELECT id FROM login_codes WHERE id = 'junk'").get(), undefined);
  assert.ok(db.prepare("SELECT revoked_at FROM auth_sessions WHERE token_hash = 'hash1'").get().revoked_at);
  assert.equal(db.prepare("SELECT revoked_at FROM auth_sessions WHERE token_hash = 'hash2'").get().revoked_at, null);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('0001_portal rolls back on ambiguous legacy account ownership', t => {
  const db = legacyDatabase(t);
  db.exec("INSERT INTO users VALUES ('u3','alice@gmail.com',NULL,'2026-01-01','2026-01-01',NULL)");
  assert.throws(() => migrate(db), /UNIQUE constraint failed: users.canonical_email/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n, 3);
  assert.equal(db.prepare('SELECT license_id FROM user_licenses').get().license_id, 'lic_1');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'portal_v0_%'").get().n, 0);
});

test('0001_portal preserves ownership when a tagged address could be an independent mailbox', t => {
  const db = legacyDatabase(t);
  db.exec("UPDATE users SET email = 'jo+work@example.com' WHERE id = 'u2'");
  assert.throws(() => migrate(db), /verify_legacy_tagged_mailbox_ownership/);
  assert.equal(db.prepare("SELECT email FROM users WHERE id = 'u2'").get().email, 'jo+work@example.com');
  assert.equal(db.prepare('SELECT license_id FROM user_licenses').get().license_id, 'lic_1');
});

test('empty migration and schema snapshot agree, with no redundant indexes', t => {
  const db = database(t);
  const expected = database(t);
  expected.exec(snapshot);
  migrate(db);
  migrate(db, clientBudget);
  migrate(db, loginNonce);
  migrate(db, entitlementBounds);
  migrate(db, ongoingPlans);
  migrate(db, budgetAndCache);
  assert.deepEqual(structure(db), structure(expected));
  for (const table of ['users','user_licenses','entitlements','login_codes','login_failures','auth_sessions']) {
    const indexes = db.prepare('SELECT name, partial FROM pragma_index_list(?)').all(table).map(index => ({
      ...index, columns: db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index.name).map(c => c.name),
    }));
    for (const a of indexes) for (const b of indexes) {
      if (a.name === b.name || a.partial !== b.partial) continue;
      assert.ok(!a.columns.every((col, i) => col === b.columns[i]), a.name + ' duplicates an indexed prefix of ' + b.name);
    }
  }
  for (const table of ['users', 'login_codes']) {
    assert.equal(db.prepare("SELECT [notnull] AS required FROM pragma_table_info(?) WHERE name='canonical_email'").get(table).required, 1);
  }
});

test('a populated snapshot followed by 0001 to 0006 retains indexes, markers, failure history and working sign-in', async t => {
  const { db, env, deps, sentEmails } = setupEnv(t); // Starts with schema.sql.
  db.exec('PRAGMA foreign_keys=ON');
  const expected = structure(db);
  const email = 'existing@example.com';
  const { data } = await signInUser(env, deps, sentEmails, email);
  const stamp = new Date(deps.now()).toISOString();
  const clientHash = 'a'.repeat(64);
  db.prepare('UPDATE login_codes SET client_hash = ?').run(clientHash);
  db.prepare('UPDATE login_codes SET attempts = 1').run();
  db.prepare('INSERT INTO login_failures(id,canonical_email,client_hash,nonce_hash,created_at) VALUES(?,?,?,?,?)')
    .run('prior-failed-guess', email, clientHash, 'test-digest', stamp);
  db.prepare('INSERT INTO user_licenses(license_id, user_id, request_key, created_at, orphaned_at) VALUES (?, ?, ?, ?, ?)')
    .run('orphan', data.user.id, 'original-claim', stamp, stamp);
  db.prepare('INSERT INTO entitlements(canonical_email, granted_at) VALUES (?, ?)').run(email, stamp);

  migrate(db);
  const firstIndexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map(row => row.name);
  for (const name of ['idx_users_canonical_email', 'idx_login_codes_mailbox_created', 'idx_login_codes_live', 'idx_user_licenses_user_created']) {
    assert.ok(firstIndexes.includes(name), '0001 lost ' + name);
  }
  migrate(db, clientBudget);
  migrate(db, loginNonce);
  migrate(db, entitlementBounds);
  migrate(db, ongoingPlans);
  migrate(db, budgetAndCache);
  assert.deepEqual(structure(db), expected);
  assert.equal(db.prepare('SELECT orphaned_at FROM user_licenses').get().orphaned_at, stamp);
  assert.equal(db.prepare('SELECT client_hash FROM login_codes').get().client_hash, clientHash);
  assert.deepEqual(db.prepare('SELECT id FROM login_failures').all().map(row => row.id), ['prior-failed-guess']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM login_codes WHERE consumed_at IS NULL').get().n, 0);
  assert.equal(db.prepare('SELECT granted_at FROM entitlements').get().granted_at, stamp);
  assert.equal((await signInUser(env, deps, sentEmails, email)).data.user.id, data.user.id);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('0002 to 0006 repair an earlier installation and preserve pre-nonce sign-in and failure history', async t => {
  const { db, env, deps } = setupEnv(t);
  const expected = structure(db);
  const email = 'upgrade@example.com';
  db.exec(`
    DROP TABLE entitlements;
    CREATE TABLE entitlements (
      canonical_email TEXT PRIMARY KEY NOT NULL,
      plan TEXT NOT NULL DEFAULT 'pro',
      seats INTEGER NOT NULL DEFAULT 1 CHECK (typeof(seats) = 'integer' AND seats > 0),
      computers_per_seat INTEGER NOT NULL DEFAULT 3 CHECK (typeof(computers_per_seat) = 'integer' AND computers_per_seat > 0),
      term_days INTEGER CHECK (term_days IS NULL OR (typeof(term_days) = 'integer' AND term_days > 0)),
      granted_at TEXT NOT NULL,
      revoked_at TEXT
    );
    ALTER TABLE users DROP COLUMN release_window_count;
    ALTER TABLE users DROP COLUMN release_window_started_at;
    ALTER TABLE users DROP COLUMN last_rekey_at;
    ALTER TABLE users DROP COLUMN last_claim_at;
    ALTER TABLE users DROP COLUMN last_provider_lookup_at;
    ALTER TABLE user_licenses DROP COLUMN cached_at;
    ALTER TABLE user_licenses DROP COLUMN cached_license_json;
    DROP INDEX idx_login_codes_known_expires;
    ALTER TABLE login_codes DROP COLUMN is_known_account;
    DROP TABLE login_failures;
    DROP INDEX idx_login_codes_nonce_created;
    ALTER TABLE login_codes DROP COLUMN nonce_hash;
    DROP INDEX idx_login_codes_client_created;
    ALTER TABLE login_codes DROP COLUMN client_hash;
    DROP INDEX idx_users_canonical_email;
    DROP INDEX idx_login_codes_mailbox_created;
    DROP INDEX idx_login_codes_live;
    DROP INDEX idx_user_licenses_user_created;
  `);
  const now = Date.now();
  deps.now = () => now;
  const code = '01928374';
  db.prepare('INSERT INTO login_codes(id,email,canonical_email,code_hash,created_at,expires_at,attempts) VALUES(?,?,?,?,?,?,?)')
    .run('old-code', email, email, await hashLoginCode(email, code, env.LOGIN_CODE_PEPPER),
      new Date(now).toISOString(), new Date(now + 900000).toISOString(), 2);

  migrate(db, clientBudget);
  migrate(db, loginNonce);
  migrate(db, entitlementBounds);
  migrate(db, ongoingPlans);
  migrate(db, budgetAndCache);
  assert.deepEqual(structure(db), expected);
  assert.equal(db.prepare('SELECT client_hash FROM login_codes').get().client_hash, 'unknown');
  assert.equal(db.prepare('SELECT is_known_account FROM login_codes').get().is_known_account, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM login_failures WHERE nonce_hash IS NULL').get().n, 2);
  const verified = await handleRequest(portalRequest('/api/portal/auth/verify', {
    method: 'POST', body: { email, code },
  }), env, deps);
  assert.equal(verified.status, 200);
  assert.ok(verified.headers.get('Set-Cookie'));
});

test('a legacy database completes 0001 to 0006 and can start a nonce-bound session', async t => {
  const { db: snapshotDb, env, deps, sentEmails } = setupEnv(t);
  const db = legacyDatabase(t);
  for (const sql of [migration, clientBudget, loginNonce, entitlementBounds, ongoingPlans, budgetAndCache]) migrate(db, sql);
  assert.deepEqual(structure(db), structure(snapshotDb));
  env.WAITLIST_DB = createD1Mock(db);
  assert.equal((await signInUser(env, deps, sentEmails, 'alice@gmail.com')).data.user.id, 'u1');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

test('0004_portal_entitlement_bounds preserves valid entitlements and enforces seat, computer, term and trial bounds', t => {
  const db = database(t);
  for (const sql of [migration, clientBudget, loginNonce]) migrate(db, sql);
  const insert = db.prepare(
    `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, '2026-12-01T00:00:00.000Z', ?)`,
  );
  insert.run('max@example.com', 'pro', 10, 5, 400, null);
  insert.run('open@example.com', 'pro', 1, 1, null, null);
  insert.run('trial90@example.com', 'trial', 1, 3, 90, null);
  insert.run('revoked@example.com', 'team', 2, 3, 30, '2026-12-02T00:00:00.000Z');

  migrate(db, entitlementBounds);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entitlements').get().n, 4);
  assert.deepEqual(
    { ...db.prepare('SELECT plan, seats, computers_per_seat, term_days FROM entitlements WHERE canonical_email = ?').get('max@example.com') },
    { plan: 'pro', seats: 10, computers_per_seat: 5, term_days: 400 },
  );
  assert.deepEqual(
    { ...db.prepare('SELECT plan, seats, computers_per_seat, term_days FROM entitlements WHERE canonical_email = ?').get('trial90@example.com') },
    { plan: 'trial', seats: 1, computers_per_seat: 3, term_days: 90 },
  );

  const checkInsert = db.prepare(
    `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at)
     VALUES (?, ?, ?, ?, ?, '2026-12-01T00:00:00.000Z')`,
  );
  for (const [label, plan, seats, cps, days] of [
    ['seats=0', 'pro', 0, 3, 30],
    ['seats=11', 'pro', 11, 3, 30],
    ['seats=1.5', 'pro', 1.5, 3, 30],
    ['computers=0', 'pro', 1, 0, 30],
    ['computers=6', 'pro', 1, 6, 30],
    ['term_days=0', 'pro', 1, 3, 0],
    ['term_days=401', 'pro', 1, 3, 401],
    ['trial null term', 'trial', 1, 3, null],
    ['trial 91 days', 'trial', 1, 3, 91],
    ['empty plan', '', 1, 3, 30],
    ['long plan', 'p'.repeat(65), 1, 3, 30],
  ]) {
    assert.throws(() => checkInsert.run(`bad-${label}@example.com`, plan, seats, cps, days), /CHECK constraint failed/, label);
  }
});

test('0004_portal_entitlement_bounds rolls back cleanly when an existing entitlement violates bounds', t => {
  for (const [label, plan, seats, cps, days] of [
    ['seats=11', 'pro', 11, 3, 30],
    ['computers=6', 'pro', 1, 6, 30],
    ['term_days=401', 'pro', 1, 3, 401],
    ['trial null term', 'trial', 1, 3, null],
    ['trial 91 days', 'trial', 1, 3, 91],
  ]) {
    const db = database(t);
    for (const sql of [migration, clientBudget, loginNonce]) migrate(db, sql);
    const insert = db.prepare(
      `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at)
       VALUES (?, ?, ?, ?, ?, '2026-12-01T00:00:00.000Z')`,
    );
    insert.run('good@example.com', 'pro', 1, 3, 30);
    insert.run('bad@example.com', plan, seats, cps, days);
    assert.throws(() => migrate(db, entitlementBounds), /CHECK constraint failed/, label);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entitlements').get().n, 2, label);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'portal_v3_entitlements'").get().n, 0, label);
  }
});

test('0005_portal_ongoing_plans restricts active null term_days to pro/team while preserving revoked legacy rows', t => {
  const db = database(t);
  for (const sql of [migration, clientBudget, loginNonce, entitlementBounds]) migrate(db, sql);
  const insert = db.prepare(
    `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, '2026-12-01T00:00:00.000Z', ?)`,
  );
  insert.run('open-pro@example.com', 'pro', 1, 3, null, null);
  insert.run('open-team@example.com', 'team', 5, 3, null, null);
  insert.run('bounded-ent@example.com', 'enterprise', 10, 5, 365, null);
  insert.run('bounded-std@example.com', 'standard', 2, 3, 30, null);
  insert.run('trial90@example.com', 'trial', 1, 3, 90, null);
  // Already-revoked historical open-ended rows must survive 0005 without aborting deployment (m7).
  insert.run('revoked-legacy-ent@example.com', 'enterprise', 4, 3, null, '2026-11-15T00:00:00.000Z');
  insert.run('revoked-legacy-std@example.com', 'standard', 1, 3, null, '2026-11-16T00:00:00.000Z');

  migrate(db, ongoingPlans);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entitlements').get().n, 7);
  assert.equal(
    db.prepare("SELECT revoked_at FROM entitlements WHERE canonical_email = 'revoked-legacy-ent@example.com'").get().revoked_at,
    '2026-11-15T00:00:00.000Z',
  );
  // 0005 stays strictly scoped to entitlements; users.last_provider_lookup_at is added by 0006.
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('users') WHERE name = 'last_provider_lookup_at'").get().n,
    0,
  );
  // Attempting to un-revoke an invalid open-ended legacy row must fail CHECK.
  assert.throws(
    () => db.prepare("UPDATE entitlements SET revoked_at = NULL WHERE canonical_email = 'revoked-legacy-ent@example.com'").run(),
    /CHECK constraint failed/,
  );

  const checkInsert = db.prepare(
    `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at)
     VALUES (?, ?, ?, ?, ?, '2026-12-01T00:00:00.000Z')`,
  );
  for (const [label, plan, days] of [
    ['enterprise null', 'enterprise', null],
    ['standard null', 'standard', null],
    ['Pro null', 'Pro', null],
    ['TEAM null', 'TEAM', null],
    ['workgroup null', 'workgroup', null],
    ['trial null', 'trial', null],
  ]) {
    assert.throws(() => checkInsert.run(`bad-${label}@example.com`, plan, 1, 3, days), /CHECK constraint failed/, label);
  }
});

test('0005_portal_ongoing_plans rolls back cleanly when an active existing row has an invalid open-ended plan', t => {
  for (const plan of ['enterprise', 'standard', 'Pro', 'TEAM']) {
    const db = database(t);
    for (const sql of [migration, clientBudget, loginNonce, entitlementBounds]) migrate(db, sql);
    const insert = db.prepare(
      `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at)
       VALUES (?, ?, 1, 3, ?, '2026-12-01T00:00:00.000Z')`,
    );
    insert.run('good@example.com', 'pro', null);
    insert.run('bad@example.com', plan, null);
    assert.throws(() => migrate(db, ongoingPlans), /CHECK constraint failed/, plan);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entitlements').get().n, 2, plan);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'portal_v4_entitlements'").get().n, 0, plan);
  }
});

test('0006_portal_budget_and_cache adds cooldown/cache columns, backfills is_known_account, and indexes login_codes', t => {
  const db = database(t);
  for (const sql of [migration, clientBudget, loginNonce, entitlementBounds, ongoingPlans]) migrate(db, sql);
  db.prepare(
    `INSERT INTO users (id, email, canonical_email, created_at, updated_at)
     VALUES ('u1', 'user@example.com', 'user@example.com', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
  ).run();
  db.prepare(
    `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at, revoked_at)
     VALUES ('entitled@example.com', 'pro', 1, 3, 30, '2026-12-01T00:00:00.000Z', NULL),
            ('revoked-ent@example.com', 'pro', 1, 3, 30, '2026-12-01T00:00:00.000Z', '2026-12-01T01:00:00.000Z')`,
  ).run();
  const insertCode = db.prepare(
    `INSERT INTO login_codes (id, email, canonical_email, code_hash, created_at, expires_at, attempts, client_hash)
     VALUES (?, ?, ?, 'h', '2026-12-01T00:00:00.000Z', '2026-12-01T00:15:00.000Z', 0, 'unknown')`,
  );
  insertCode.run('c-unknown', 'legacy@example.com', 'legacy@example.com');
  insertCode.run('c-user', 'user@example.com', 'user@example.com');
  insertCode.run('c-entitled', 'entitled@example.com', 'entitled@example.com');
  insertCode.run('c-revoked', 'revoked-ent@example.com', 'revoked-ent@example.com');

  migrate(db, budgetAndCache);
  const userRow = db.prepare(
    `SELECT last_provider_lookup_at, last_claim_at, last_rekey_at, release_window_started_at, release_window_count
     FROM users WHERE id = 'u1'`,
  ).get();
  assert.deepEqual({ ...userRow }, {
    last_provider_lookup_at: null,
    last_claim_at: null,
    last_rekey_at: null,
    release_window_started_at: null,
    release_window_count: 0,
  });
  db.prepare("UPDATE users SET last_provider_lookup_at = '2026-12-01T08:10:00.000Z' WHERE id = 'u1'").run();
  assert.equal(
    db.prepare("SELECT last_provider_lookup_at FROM users WHERE id = 'u1'").get().last_provider_lookup_at,
    '2026-12-01T08:10:00.000Z',
  );
  assert.equal(db.prepare("SELECT is_known_account FROM login_codes WHERE id = 'c-unknown'").get().is_known_account, 0);
  assert.equal(db.prepare("SELECT is_known_account FROM login_codes WHERE id = 'c-user'").get().is_known_account, 1);
  assert.equal(db.prepare("SELECT is_known_account FROM login_codes WHERE id = 'c-entitled'").get().is_known_account, 1);
  assert.equal(db.prepare("SELECT is_known_account FROM login_codes WHERE id = 'c-revoked'").get().is_known_account, 0);

  const licCols = db.prepare("SELECT name FROM pragma_table_info('user_licenses')").all().map(r => r.name);
  assert.ok(licCols.includes('cached_license_json'));
  assert.ok(licCols.includes('cached_at'));

  const plan = db.prepare(
    `EXPLAIN QUERY PLAN SELECT COUNT(*) FROM login_codes WHERE is_known_account = 1 AND expires_at >= '2026-12-01T00:00:00.000Z'`,
  ).all().map(r => r.detail);
  assert.ok(plan.some(step => step.includes('idx_login_codes_known_expires (is_known_account=? AND expires_at>?)')), plan.join('\n'));
});

test('m7: full 0001..0006 migration chain preserves revoked legacy open-ended entitlements and backfills known login_codes without full scans', t => {
  const { db: snapshotDb } = setupEnv(t);
  const db = legacyDatabase(t);
  migrate(db, migration);
  migrate(db, clientBudget);
  migrate(db, loginNonce);
  migrate(db, entitlementBounds);

  // Seed a revoked legacy open-ended 'enterprise' entitlement (tests 0005 exemption), an active entitlement,
  // and in-flight login_codes for both known and unknown addresses before running 0005 and 0006.
  db.prepare(
    `INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at, revoked_at)
     VALUES ('legacy-revoked@example.com', 'enterprise', 2, 3, NULL, '2026-11-01T00:00:00.000Z', '2026-11-15T00:00:00.000Z'),
            ('active-buyer@example.com', 'pro', 1, 3, NULL, '2026-12-01T00:00:00.000Z', NULL)`,
  ).run();
  db.prepare(
    `INSERT INTO login_codes (id, email, canonical_email, code_hash, created_at, expires_at, attempts, client_hash, nonce_hash)
     VALUES ('inflight-u1', 'alice@gmail.com', 'alice@gmail.com', 'h1', '2026-12-01T08:00:00.000Z', '2026-12-01T08:15:00.000Z', 0, 'ch1', 'nh1'),
            ('inflight-buyer', 'active-buyer@example.com', 'active-buyer@example.com', 'h2', '2026-12-01T08:00:00.000Z', '2026-12-01T08:15:00.000Z', 0, 'ch2', 'nh2'),
            ('inflight-anon', 'anon@example.com', 'anon@example.com', 'h3', '2026-12-01T08:00:00.000Z', '2026-12-01T08:15:00.000Z', 0, 'ch3', 'nh3')`,
  ).run();

  migrate(db, ongoingPlans);
  migrate(db, budgetAndCache);

  assert.deepEqual(structure(db), structure(snapshotDb));
  assert.equal(
    db.prepare("SELECT revoked_at FROM entitlements WHERE canonical_email = 'legacy-revoked@example.com'").get().revoked_at,
    '2026-11-15T00:00:00.000Z',
  );
  // Pre-existing legacy code ('code1' for alice@gmail.com) + inflight known codes are backfilled to 1; unknown stays 0.
  assert.equal(db.prepare("SELECT is_known_account FROM login_codes WHERE id = 'code1'").get().is_known_account, 1);
  assert.equal(db.prepare("SELECT is_known_account FROM login_codes WHERE id = 'inflight-u1'").get().is_known_account, 1);
  assert.equal(db.prepare("SELECT is_known_account FROM login_codes WHERE id = 'inflight-buyer'").get().is_known_account, 1);
  assert.equal(db.prepare("SELECT is_known_account FROM login_codes WHERE id = 'inflight-anon'").get().is_known_account, 0);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  // Verify zero full table scans on every cooldown/cache/budget query after full migration chain.
  for (const [sql, params] of [
    ['SELECT COUNT(*) FROM login_codes WHERE is_known_account = 1 AND expires_at >= ?', ['2026-12-01T00:00:00.000Z']],
    ['UPDATE users SET last_provider_lookup_at = ? WHERE id = ? AND (last_provider_lookup_at IS NULL OR last_provider_lookup_at <= ?)', ['2026-12-01T08:10:00.000Z', 'u1', '2026-12-01T08:09:00.000Z']],
    ['UPDATE users SET last_claim_at = ? WHERE id = ? AND (last_claim_at IS NULL OR last_claim_at <= ?)', ['2026-12-01T08:10:00.000Z', 'u1', '2026-12-01T08:09:00.000Z']],
    ['UPDATE users SET last_rekey_at = ? WHERE id = ? AND (last_rekey_at IS NULL OR last_rekey_at <= ?)', ['2026-12-01T08:10:00.000Z', 'u1', '2026-12-01T08:05:00.000Z']],
    ['UPDATE user_licenses SET cached_at = ? WHERE license_id = ? AND user_id = ? AND orphaned_at IS NULL', ['2026-12-01T08:10:00.000Z', 'lic_1', 'u1']],
  ]) {
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(r => r.detail);
    for (const step of plan) {
      assert.doesNotMatch(step, /SCAN (?:TABLE )?(?:login_codes|users|user_licenses|entitlements)\b/i, sql + '\n' + step);
    }
  }
});

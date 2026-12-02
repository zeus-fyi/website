-- Wrangler applies this file once, in a transaction. Some installations have only the
-- waitlist, others ran the unversioned portal schema. Establish the latter baseline.
CREATE TABLE IF NOT EXISTS waitlist (
  email TEXT PRIMARY KEY NOT NULL,
  created_at TEXT NOT NULL,
  consent_version TEXT NOT NULL,
  source TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS login_codes (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_licenses (
  license_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product TEXT NOT NULL DEFAULT 'dockingbird',
  plan TEXT NOT NULL DEFAULT 'standard',
  request_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

ALTER TABLE users RENAME TO portal_v0_users;
ALTER TABLE auth_sessions RENAME TO portal_v0_sessions;
ALTER TABLE user_licenses RENAME TO portal_v0_licenses;
ALTER TABLE login_codes RENAME TO portal_v0_codes;
-- SQLite keeps index names on renamed tables. Free them before indexing the replacements.
DROP INDEX IF EXISTS idx_users_canonical_email;
DROP INDEX IF EXISTS idx_login_codes_mailbox_created;
DROP INDEX IF EXISTS idx_login_codes_live;
DROP INDEX IF EXISTS idx_user_licenses_user_created;
DROP INDEX IF EXISTS idx_users_email;
DROP INDEX IF EXISTS idx_auth_sessions_user_id;
DROP INDEX IF EXISTS idx_auth_sessions_expires_at;
DROP INDEX IF EXISTS idx_login_codes_email;
DROP INDEX IF EXISTS idx_login_codes_expires_at;
DROP INDEX IF EXISTS idx_login_codes_email_created;
DROP INDEX IF EXISTS idx_user_licenses_user_id;
DROP INDEX IF EXISTS idx_user_licenses_user_active;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  canonical_email TEXT NOT NULL,
  display_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_canonical_email ON users (canonical_email);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_id ON auth_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires_at ON auth_sessions (expires_at);

CREATE TABLE IF NOT EXISTS login_codes (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  canonical_email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  client_hash TEXT NOT NULL DEFAULT 'unknown'
);

CREATE INDEX IF NOT EXISTS idx_login_codes_mailbox_created ON login_codes (canonical_email, created_at);
CREATE INDEX IF NOT EXISTS idx_login_codes_live ON login_codes (canonical_email, created_at) WHERE consumed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_login_codes_expires_at ON login_codes (expires_at);

CREATE TABLE IF NOT EXISTS user_licenses (
  license_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product TEXT NOT NULL DEFAULT 'dockingbird',
  plan TEXT NOT NULL DEFAULT 'standard',
  request_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  orphaned_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_user_licenses_user_created ON user_licenses (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS entitlements (
  canonical_email TEXT PRIMARY KEY NOT NULL,
  plan TEXT NOT NULL DEFAULT 'pro',
  seats INTEGER NOT NULL DEFAULT 1 CHECK (typeof(seats) = 'integer' AND seats > 0),
  computers_per_seat INTEGER NOT NULL DEFAULT 3 CHECK (typeof(computers_per_seat) = 'integer' AND computers_per_seat > 0),
  term_days INTEGER CHECK (term_days IS NULL OR (typeof(term_days) = 'integer' AND term_days > 0)),
  granted_at TEXT NOT NULL,
  revoked_at TEXT
);

-- Compute the same identity as canonicalizeEmail using the normalized legacy values.
-- A collision aborts the migration through idx_users_canonical_email. Ownership of two
-- previously distinct accounts must be reconciled before assigning either's licenses.
CREATE TABLE portal_mailbox_map (
  email TEXT PRIMARY KEY NOT NULL,
  canonical_email TEXT NOT NULL CHECK (
    instr(canonical_email, '@') > 1 AND canonical_email NOT LIKE '%.@%'
  ),
  requires_ownership_review INTEGER NOT NULL
    CONSTRAINT verify_legacy_tagged_mailbox_ownership CHECK (requires_ownership_review = 0)
);
WITH emails(email) AS (
  SELECT email FROM portal_v0_users UNION SELECT email FROM portal_v0_codes
), parts AS (
  SELECT email, lower(substr(trim(email), 1, instr(trim(email), '@') - 1)) AS local,
         lower(substr(trim(email), instr(trim(email), '@') + 1)) AS domain
  FROM emails
), mailboxes AS (
  SELECT email, substr(local, 1, instr(local || '+', '+') - 1) AS mailbox, domain,
         instr(local, '+') > 0 AND domain NOT IN ('gmail.com','googlemail.com') AS independent_alias
  FROM parts
), identities AS (
  SELECT email, CASE WHEN domain IN ('gmail.com','googlemail.com')
                     THEN replace(mailbox, '.', '') || '@gmail.com'
                     ELSE mailbox || '@' || domain END AS canonical_email,
         independent_alias, EXISTS (SELECT 1 FROM portal_v0_users u WHERE u.email = mailboxes.email) AS has_account
  FROM mailboxes
)
INSERT INTO portal_mailbox_map(email, canonical_email, requires_ownership_review)
SELECT email, canonical_email, independent_alias AND has_account FROM identities
WHERE has_account OR (instr(canonical_email, '@') > 1 AND canonical_email NOT LIKE '%.@%');

INSERT INTO users(id, email, canonical_email, display_name, created_at, updated_at, last_login_at)
SELECT u.id, u.email, m.canonical_email, u.display_name, u.created_at, u.updated_at, u.last_login_at
FROM portal_v0_users u JOIN portal_mailbox_map m ON u.email = m.email;

-- A legacy session authenticated via an alias must prove ownership of the canonical
-- address before using the shared account. Canonical-address sessions retain their TTL.
INSERT INTO auth_sessions(token_hash, user_id, created_at, expires_at, revoked_at)
SELECT s.token_hash, s.user_id, s.created_at,
       CASE WHEN u.email = u.canonical_email THEN s.expires_at ELSE strftime('%Y-%m-%dT%H:%M:%fZ','now') END,
       CASE WHEN u.email = u.canonical_email THEN s.revoked_at ELSE coalesce(s.revoked_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')) END
FROM portal_v0_sessions s JOIN users u ON s.user_id = u.id;

-- Keep recent rate-limit history. All pre-pepper codes expire at cutover.
-- A one-column NATURAL LEFT JOIN supplies a fallback when the old table lacks that
-- column. SQLite retains the left table's value when the column already exists.
INSERT INTO login_codes(id, email, canonical_email, code_hash, created_at, expires_at, consumed_at, attempts, client_hash)
SELECT c.id, c.email, m.canonical_email, '', c.created_at, c.expires_at,
       coalesce(c.consumed_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')), c.attempts, coalesce(client_hash, 'unknown')
FROM portal_v0_codes c NATURAL LEFT JOIN (SELECT 'unknown' AS client_hash)
JOIN portal_mailbox_map m ON c.email = m.email;

INSERT INTO user_licenses(license_id, user_id, product, plan, request_key, created_at, revoked_at, orphaned_at)
SELECT license_id, user_id, product, plan, request_key, created_at, revoked_at, orphaned_at
FROM portal_v0_licenses NATURAL LEFT JOIN (SELECT NULL AS orphaned_at);

DROP TABLE portal_v0_codes;
DROP TABLE portal_v0_licenses;
DROP TABLE portal_v0_sessions;
DROP TABLE portal_v0_users;
DROP TABLE portal_mailbox_map;

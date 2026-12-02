CREATE TABLE IF NOT EXISTS waitlist (
  email TEXT PRIMARY KEY NOT NULL,
  created_at TEXT NOT NULL,
  consent_version TEXT NOT NULL,
  source TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  canonical_email TEXT NOT NULL,
  display_name TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_login_at TEXT,
  last_provider_lookup_at TEXT,
  last_claim_at TEXT,
  last_rekey_at TEXT,
  release_window_started_at TEXT,
  release_window_count INTEGER NOT NULL DEFAULT 0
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
  client_hash TEXT NOT NULL DEFAULT 'unknown',
  nonce_hash TEXT,
  is_known_account INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_login_codes_mailbox_created ON login_codes (canonical_email, created_at);
CREATE INDEX IF NOT EXISTS idx_login_codes_live ON login_codes (canonical_email, created_at) WHERE consumed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_login_codes_expires_at ON login_codes (expires_at);
CREATE INDEX IF NOT EXISTS idx_login_codes_client_created ON login_codes (client_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_login_codes_nonce_created ON login_codes (nonce_hash, created_at) WHERE nonce_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_login_codes_known_expires ON login_codes (is_known_account, expires_at);

CREATE TABLE IF NOT EXISTS login_failures (
  id TEXT PRIMARY KEY NOT NULL,
  canonical_email TEXT NOT NULL,
  client_hash TEXT NOT NULL,
  nonce_hash TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_login_failures_mailbox_client_created ON login_failures (canonical_email, client_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_login_failures_mailbox_nonce_created ON login_failures (canonical_email, nonce_hash, created_at) WHERE nonce_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_login_failures_mailbox_created ON login_failures (canonical_email, created_at);
CREATE INDEX IF NOT EXISTS idx_login_failures_created ON login_failures (created_at);

CREATE TABLE IF NOT EXISTS user_licenses (
  license_id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product TEXT NOT NULL DEFAULT 'dockingbird',
  plan TEXT NOT NULL DEFAULT 'standard',
  request_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  orphaned_at TEXT,
  cached_license_json TEXT,
  cached_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_user_licenses_user_created ON user_licenses (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS entitlements (
  canonical_email TEXT PRIMARY KEY NOT NULL,
  plan TEXT NOT NULL DEFAULT 'pro' CHECK (typeof(plan) = 'text' AND length(plan) BETWEEN 1 AND 64),
  seats INTEGER NOT NULL DEFAULT 1 CHECK (typeof(seats) = 'integer' AND seats BETWEEN 1 AND 10),
  computers_per_seat INTEGER NOT NULL DEFAULT 3 CHECK (typeof(computers_per_seat) = 'integer' AND computers_per_seat BETWEEN 1 AND 5),
  term_days INTEGER CHECK (term_days IS NULL OR (typeof(term_days) = 'integer' AND term_days BETWEEN 1 AND 400)),
  granted_at TEXT NOT NULL,
  revoked_at TEXT,
  CHECK (plan != 'trial' OR (term_days IS NOT NULL AND term_days BETWEEN 1 AND 90)),
  CHECK (revoked_at IS NOT NULL OR term_days IS NOT NULL OR plan IN ('pro', 'team'))
);

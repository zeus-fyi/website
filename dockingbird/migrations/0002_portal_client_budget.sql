-- Existing 0001 installations lack client_hash. A snapshot-based installation
-- may already have it. Rebuild this short-lived table to preserve both histories.
ALTER TABLE login_codes RENAME TO portal_v1_codes;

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

INSERT INTO login_codes(id, email, canonical_email, code_hash, created_at, expires_at, consumed_at, attempts, client_hash)
SELECT id, email, canonical_email, code_hash, created_at, expires_at, consumed_at, attempts, coalesce(client_hash, 'unknown')
FROM portal_v1_codes NATURAL LEFT JOIN (SELECT 'unknown' AS client_hash);
DROP TABLE portal_v1_codes;

CREATE INDEX IF NOT EXISTS idx_login_codes_mailbox_created ON login_codes (canonical_email, created_at);
CREATE INDEX IF NOT EXISTS idx_login_codes_live ON login_codes (canonical_email, created_at) WHERE consumed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_login_codes_expires_at ON login_codes (expires_at);
CREATE INDEX IF NOT EXISTS idx_login_codes_client_created ON login_codes (client_hash, created_at);

-- Also repair installations that already ran the original 0001 over a snapshot.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_canonical_email ON users (canonical_email);
CREATE INDEX IF NOT EXISTS idx_user_licenses_user_created ON user_licenses (user_id, created_at DESC);

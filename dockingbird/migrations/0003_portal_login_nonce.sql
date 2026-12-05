ALTER TABLE login_codes ADD COLUMN nonce_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_login_codes_nonce_created ON login_codes (nonce_hash, created_at) WHERE nonce_hash IS NOT NULL;

-- Earlier Workers recorded counts on each code, without individual failure times.
-- Carry the still-relevant counts forward once. Snapshot installs already have the
-- individual events, including the client that actually submitted each attempt.
CREATE TABLE portal_v2_failed_codes AS
SELECT id, canonical_email, client_hash, attempts, created_at FROM login_codes
WHERE attempts > 0 AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')
  AND NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'login_failures');

CREATE TABLE IF NOT EXISTS login_failures (
  id TEXT PRIMARY KEY NOT NULL,
  canonical_email TEXT NOT NULL,
  client_hash TEXT NOT NULL,
  nonce_hash TEXT,
  created_at TEXT NOT NULL
);

WITH attempts(n) AS (VALUES (1), (2), (3), (4), (5))
INSERT INTO login_failures(id, canonical_email, client_hash, nonce_hash, created_at)
SELECT 'legacy:' || c.id || ':' || n, c.canonical_email, c.client_hash, NULL, c.created_at
FROM portal_v2_failed_codes c JOIN attempts ON n <= c.attempts;
DROP TABLE portal_v2_failed_codes;

CREATE INDEX IF NOT EXISTS idx_login_failures_mailbox_client_created ON login_failures (canonical_email, client_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_login_failures_mailbox_nonce_created ON login_failures (canonical_email, nonce_hash, created_at) WHERE nonce_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_login_failures_mailbox_created ON login_failures (canonical_email, created_at);
CREATE INDEX IF NOT EXISTS idx_login_failures_created ON login_failures (created_at);

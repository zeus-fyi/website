-- Separate known/entitled vs unknown mailbox 24h sign-in budgets, backfill in-flight known codes,
-- add atomic per-user authority cooldown columns, and cache positive license snapshots in D1.
ALTER TABLE users ADD COLUMN last_provider_lookup_at TEXT;
ALTER TABLE users ADD COLUMN last_claim_at TEXT;
ALTER TABLE users ADD COLUMN last_rekey_at TEXT;
ALTER TABLE users ADD COLUMN release_window_started_at TEXT;
ALTER TABLE users ADD COLUMN release_window_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_licenses ADD COLUMN cached_license_json TEXT;
ALTER TABLE user_licenses ADD COLUMN cached_at TEXT;
ALTER TABLE login_codes ADD COLUMN is_known_account INTEGER NOT NULL DEFAULT 0;

UPDATE login_codes
SET is_known_account = 1
WHERE EXISTS (SELECT 1 FROM users WHERE users.canonical_email = login_codes.canonical_email)
   OR EXISTS (
     SELECT 1 FROM entitlements
     WHERE entitlements.canonical_email = login_codes.canonical_email
       AND entitlements.revoked_at IS NULL
   );

CREATE INDEX IF NOT EXISTS idx_login_codes_known_expires ON login_codes (is_known_account, expires_at);

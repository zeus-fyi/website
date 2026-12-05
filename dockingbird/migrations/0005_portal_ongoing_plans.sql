-- Restrict active open-ended (null term_days) entitlements to authority-supported ongoing plans
-- ('pro', 'team'), exempting already-revoked historical rows so deployment never aborts on them.
-- Rebuild entitlements to preserve valid rows; any active invalid open-ended row rolls back for operator review.
ALTER TABLE entitlements RENAME TO portal_v4_entitlements;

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

INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at, revoked_at)
SELECT canonical_email, plan, seats, computers_per_seat, term_days, granted_at, revoked_at
FROM portal_v4_entitlements;

DROP TABLE portal_v4_entitlements;

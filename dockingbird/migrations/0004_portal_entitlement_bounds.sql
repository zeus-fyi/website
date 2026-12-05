-- Enforce authority portal issue bounds on entitlements. Rebuild the table to preserve
-- existing rows; any out-of-bounds row rolls back the migration for operator review.
ALTER TABLE entitlements RENAME TO portal_v3_entitlements;

CREATE TABLE IF NOT EXISTS entitlements (
  canonical_email TEXT PRIMARY KEY NOT NULL,
  plan TEXT NOT NULL DEFAULT 'pro' CHECK (typeof(plan) = 'text' AND length(plan) BETWEEN 1 AND 64),
  seats INTEGER NOT NULL DEFAULT 1 CHECK (typeof(seats) = 'integer' AND seats BETWEEN 1 AND 10),
  computers_per_seat INTEGER NOT NULL DEFAULT 3 CHECK (typeof(computers_per_seat) = 'integer' AND computers_per_seat BETWEEN 1 AND 5),
  term_days INTEGER CHECK (term_days IS NULL OR (typeof(term_days) = 'integer' AND term_days BETWEEN 1 AND 400)),
  granted_at TEXT NOT NULL,
  revoked_at TEXT,
  CHECK (plan != 'trial' OR (term_days IS NOT NULL AND term_days BETWEEN 1 AND 90))
);

INSERT INTO entitlements (canonical_email, plan, seats, computers_per_seat, term_days, granted_at, revoked_at)
SELECT canonical_email, plan, seats, computers_per_seat, term_days, granted_at, revoked_at
FROM portal_v3_entitlements;

DROP TABLE portal_v3_entitlements;

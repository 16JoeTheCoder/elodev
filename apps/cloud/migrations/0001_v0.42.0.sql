-- One-time upgrade of a database created before v0.42.0. Run it once, BEFORE deploying the v0.42.0 Worker:
--   npx wrangler d1 execute elodev --remote --file migrations/0001_v0.42.0.sql
-- A new database needs only src/schema.sql.

CREATE INDEX IF NOT EXISTS idx_users_leaderboard
  ON users (visible_elo DESC, total_solves DESC, created_at ASC)
  WHERE provisional = 0;

ALTER TABLE verified_solves ADD COLUMN assisted INTEGER NOT NULL DEFAULT 0;

-- Keep only the newest pending request per version, or the unique index cannot be built.
UPDATE publish_requests SET status = 'rejected', resolved_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE status = 'pending'
   AND EXISTS (SELECT 1 FROM publish_requests AS newer
                WHERE newer.version = publish_requests.version AND newer.status = 'pending'
                  AND (newer.created_at > publish_requests.created_at
                       OR (newer.created_at = publish_requests.created_at AND newer.id > publish_requests.id)));
CREATE UNIQUE INDEX IF NOT EXISTS idx_publish_requests_pending
  ON publish_requests (version)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket    TEXT PRIMARY KEY,
  count     INTEGER NOT NULL,
  reset_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits (reset_at);

-- SQLite cannot alter a CHECK constraint, so staging_queue is rebuilt with the 'publishing' status.
CREATE TABLE staging_queue_new (
  id                  TEXT PRIMARY KEY,
  problem_id          TEXT NOT NULL,
  payload_json        TEXT NOT NULL,
  verify_passed       INTEGER NOT NULL DEFAULT 0,
  verify_report_json  TEXT,
  status              TEXT NOT NULL DEFAULT 'pending_review'
                      CHECK (status IN ('pending_review','approved','publishing','rejected','published')),
  submitted_by        TEXT NOT NULL,
  reject_reason       TEXT,
  created_at          INTEGER NOT NULL,
  reviewed_at         INTEGER,
  reviewed_by         TEXT,
  published_version   TEXT
);
INSERT INTO staging_queue_new
  (id, problem_id, payload_json, verify_passed, verify_report_json, status, submitted_by, reject_reason, created_at, reviewed_at, reviewed_by, published_version)
SELECT id, problem_id, payload_json, verify_passed, verify_report_json, status, submitted_by, reject_reason, created_at, reviewed_at, reviewed_by, published_version
  FROM staging_queue;
DROP TABLE staging_queue;
ALTER TABLE staging_queue_new RENAME TO staging_queue;
CREATE INDEX IF NOT EXISTS idx_staging_status ON staging_queue (status, created_at DESC);

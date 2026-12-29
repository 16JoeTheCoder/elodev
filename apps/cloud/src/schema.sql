-- ELODEV D1 SCHEMA (frozen). Raw SQL only. Timestamps are INTEGER unix epoch milliseconds.
-- Apply: wrangler d1 execute elodev --remote --file apps/cloud/src/schema.sql
-- A database created before v0.42.0 needs migrations/0001_v0.42.0.sql first (once).

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id              TEXT PRIMARY KEY,                 -- UUID v4
  handle          TEXT NOT NULL UNIQUE,             -- ^[a-z0-9_-]{3,24}$
  display_name    TEXT NOT NULL,
  avatar_url      TEXT,
  auth_provider   TEXT NOT NULL,                    -- 'google' | 'github'
  auth_subject    TEXT NOT NULL UNIQUE,             -- '<provider>:<provider_user_id>' of the first sign-in
  placement_elo   INTEGER,
  visible_elo     INTEGER NOT NULL DEFAULT 400,     -- monotonic, recomputed via computeRating()
  peak_elo        INTEGER NOT NULL DEFAULT 400,
  provisional     INTEGER NOT NULL DEFAULT 1,
  title           TEXT NOT NULL DEFAULT 'Novice',
  total_solves    INTEGER NOT NULL DEFAULT 0,
  mastered_count  INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_elo ON users (visible_elo DESC, total_solves DESC);
CREATE INDEX IF NOT EXISTS idx_users_leaderboard
  ON users (visible_elo DESC, total_solves DESC, created_at ASC)
  WHERE provisional = 0;

-- No longer written: user_sessions replaced it. Kept so existing databases still match this file.
CREATE TABLE IF NOT EXISTS device_sessions (
  id                  TEXT PRIMARY KEY,             -- UUID v4
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_token_hash  TEXT NOT NULL UNIQUE,         -- hex SHA-256 of opaque refresh token
  rotated_from        TEXT,                         -- previous device_sessions.id
  revoked             INTEGER NOT NULL DEFAULT 0,
  created_at          INTEGER NOT NULL,
  expires_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_sessions_user ON device_sessions (user_id);

CREATE TABLE IF NOT EXISTS verified_solves (
  id            TEXT PRIMARY KEY,                   -- UUID v4
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_id      TEXT NOT NULL,                      -- ClaimSolveItem.localId (idempotency)
  device_id     TEXT NOT NULL,
  problem_id    TEXT NOT NULL,
  problem_elo   INTEGER NOT NULL,
  mode          TEXT NOT NULL CHECK (mode IN ('build','debug','extend')),
  pack_version  TEXT NOT NULL,
  grade         TEXT NOT NULL CHECK (grade IN ('easy','hard')),
  skip_attempt  INTEGER NOT NULL DEFAULT 0,
  skill_id      TEXT,                               -- skill a skip attempt targeted
  elapsed_ms    INTEGER NOT NULL,
  code_sha256   TEXT NOT NULL,
  solved_at     INTEGER NOT NULL,
  verified_at   INTEGER NOT NULL,
  assisted      INTEGER NOT NULL DEFAULT 0,         -- 1: counts as a solve, earns no Elo or provisional credit
  UNIQUE (user_id, local_id)
);
CREATE INDEX IF NOT EXISTS idx_verified_solves_user ON verified_solves (user_id, solved_at DESC);
CREATE INDEX IF NOT EXISTS idx_verified_solves_problem ON verified_solves (problem_id);

CREATE TABLE IF NOT EXISTS user_skills (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  skill_id      TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('locked','unlocked','practiced','mastered')),
  solved_count  INTEGER NOT NULL DEFAULT 0,
  skipped       INTEGER NOT NULL DEFAULT 0,         -- 1 if a skill-skip attempt was verified
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, skill_id)
);

CREATE TABLE IF NOT EXISTS user_badges (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  badge_id   TEXT NOT NULL,
  earned_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, badge_id)
);

CREATE TABLE IF NOT EXISTS problems_live (
  id                  TEXT PRIMARY KEY,             -- elo_XXX
  slug                TEXT NOT NULL,
  title               TEXT NOT NULL,
  elo                 INTEGER NOT NULL,
  mode                TEXT NOT NULL CHECK (mode IN ('build','debug','extend')),
  estimated_minutes   INTEGER NOT NULL,
  skills_json         TEXT NOT NULL,                -- JSON string[]
  prompt_md           TEXT NOT NULL,
  starter_code        TEXT NOT NULL,
  reference_solution  TEXT NOT NULL,
  tests_py            TEXT NOT NULL,
  hints_json          TEXT NOT NULL,                -- JSON string[3]
  pack_version        TEXT NOT NULL,                -- version that introduced/last changed it
  sha256              TEXT NOT NULL,                -- hex sha256 of canonical snake_case JSON file bytes
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_problems_live_elo ON problems_live (elo);

CREATE TABLE IF NOT EXISTS staging_queue (
  id                  TEXT PRIMARY KEY,             -- UUID v4
  problem_id          TEXT NOT NULL,
  payload_json        TEXT NOT NULL,                -- RawProblemFile (snake_case) JSON
  verify_passed       INTEGER NOT NULL DEFAULT 0,
  verify_report_json  TEXT,                         -- BatchVerifyResult JSON
  status              TEXT NOT NULL DEFAULT 'pending_review'
                      CHECK (status IN ('pending_review','approved','publishing','rejected','published')),
  submitted_by        TEXT NOT NULL,                -- 'mcp' | CF Access email
  reject_reason       TEXT,
  created_at          INTEGER NOT NULL,
  reviewed_at         INTEGER,
  reviewed_by         TEXT,
  published_version   TEXT
);
CREATE INDEX IF NOT EXISTS idx_staging_status ON staging_queue (status, created_at DESC);

CREATE TABLE IF NOT EXISTS skills_tree (
  id            TEXT PRIMARY KEY,
  label         TEXT NOT NULL,
  prereqs_json  TEXT NOT NULL,                      -- JSON string[]; must stay acyclic
  tier          INTEGER NOT NULL,
  min_elo       INTEGER NOT NULL,
  problem_count INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pack_releases (
  version        TEXT PRIMARY KEY,
  sha256         TEXT NOT NULL,
  r2_key         TEXT NOT NULL,                     -- packs/elodev-core-<version>.zip
  size_bytes     INTEGER NOT NULL DEFAULT 0,
  problem_count  INTEGER NOT NULL,
  release_notes  TEXT NOT NULL DEFAULT '',
  is_active      INTEGER NOT NULL DEFAULT 0,
  published_at   INTEGER NOT NULL,
  published_by   TEXT NOT NULL DEFAULT 'seed'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pack_releases_single_active ON pack_releases (is_active) WHERE is_active = 1;

CREATE TABLE IF NOT EXISTS publish_requests (
  id             TEXT PRIMARY KEY,                  -- UUID v4
  version        TEXT NOT NULL,
  release_notes  TEXT NOT NULL DEFAULT '',
  requested_by   TEXT NOT NULL,                     -- 'mcp'
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','published','rejected')),
  created_at     INTEGER NOT NULL,
  resolved_at    INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_publish_requests_pending
  ON publish_requests (version)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS admin_settings (
  key         TEXT PRIMARY KEY,                     -- 'mcp_pin'
  pin_hash    TEXT,                                 -- hex PBKDF2-SHA256(100k, 32 bytes)
  pin_salt    TEXT,                                 -- hex 16 bytes
  pin_enabled INTEGER NOT NULL DEFAULT 1,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pin_attempts (
  ip_hash       TEXT PRIMARY KEY,                   -- hex SHA-256(ip + PIN_ATTEMPT_PEPPER) or 'mcp:<token-hash>'
  failures      INTEGER NOT NULL DEFAULT 0,
  locked_until  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS oauth_exchange_codes (
  code_hash       TEXT PRIMARY KEY,                 -- hex SHA-256 of one-time code
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_challenge  TEXT NOT NULL,                    -- desktop's base64url(SHA-256(verifier)), S256 only
  state           TEXT NOT NULL,
  port            INTEGER NOT NULL,
  used            INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL                  -- created_at + 60000
);

-- Direct Google / GitHub sign-in. user_sessions.created_at and oauth_accounts.created_at are ISO 8601 text.
CREATE TABLE IF NOT EXISTS oauth_accounts (
  provider          TEXT NOT NULL,                  -- 'google' | 'github'
  provider_user_id  TEXT NOT NULL,                  -- Google sub | GitHub numeric id
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email             TEXT,                           -- lower case; NULL unless the provider vouches for it
  created_at        TEXT NOT NULL,
  PRIMARY KEY (provider, provider_user_id)
);
CREATE INDEX IF NOT EXISTS idx_oauth_accounts_user ON oauth_accounts (user_id);
CREATE INDEX IF NOT EXISTS idx_oauth_accounts_email ON oauth_accounts (email);

CREATE TABLE IF NOT EXISTS oauth_states (
  state              TEXT PRIMARY KEY,              -- also in the elodev_oauth_state cookie; deleted on first use
  code_verifier      TEXT NOT NULL,                 -- PKCE verifier for the provider leg
  desktop_port       INTEGER,                       -- 1024-65535, NULL for a web sign-in
  desktop_state      TEXT,
  desktop_challenge  TEXT,                          -- becomes oauth_exchange_codes.code_challenge
  provider           TEXT NOT NULL,
  expires_at         INTEGER NOT NULL               -- created + 600000
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expiry ON oauth_states (expires_at);

CREATE TABLE IF NOT EXISTS user_sessions (
  token_hash  TEXT PRIMARY KEY,                     -- hex SHA-256 of the opaque session token
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL,                     -- sliding, 90 days
  revoked     INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_expiry ON user_sessions (expires_at);

-- Fixed-window rate limiter; expired rows are removed by purgeExpired().
CREATE TABLE IF NOT EXISTS rate_limits (
  bucket    TEXT PRIMARY KEY,                       -- 'sync:<user_id>' | 'oauth:<ip_hash>' | 'xchg:<code_hash>'
  count     INTEGER NOT NULL,
  reset_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_reset ON rate_limits (reset_at);

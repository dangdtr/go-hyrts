-- One row per hyrts run, collect or verify (event schema v1, internal/stats/stats.go).
CREATE TABLE events (
  id               TEXT PRIMARY KEY,           -- random 128-bit hex from the client; duplicates are ignored
  time             INTEGER NOT NULL,           -- unix ms, when the command ran
  received         INTEGER NOT NULL,           -- unix ms, when the collector stored it
  token            TEXT NOT NULL,              -- name of the ingest token that sent it
  kind             TEXT NOT NULL CHECK (kind IN ('run', 'collect', 'collect-update', 'verify')),
  project          TEXT NOT NULL,
  repo             TEXT,
  branch           TEXT,
  default_branch   TEXT,
  commit_sha       TEXT,
  source           TEXT NOT NULL CHECK (source IN ('ci', 'local')),
  host             TEXT,
  hyrts            TEXT,
  go               TEXT,
  tests_total      INTEGER NOT NULL DEFAULT 0,
  tests_selected   INTEGER NOT NULL DEFAULT 0,
  packages         INTEGER NOT NULL DEFAULT 0,
  changed_files    INTEGER NOT NULL DEFAULT 0,
  unused_files     INTEGER NOT NULL DEFAULT 0,
  all_run          INTEGER NOT NULL DEFAULT 0, -- 1: every test ran (fallback)
  all_kind         TEXT,
  all_reason       TEXT,
  db_age_sec       REAL NOT NULL DEFAULT 0,
  est_full_sec     REAL NOT NULL DEFAULT 0,
  est_selected_sec REAL NOT NULL DEFAULT 0,
  select_sec       REAL NOT NULL DEFAULT 0,
  test_sec         REAL NOT NULL DEFAULT 0,
  update_sec       REAL NOT NULL DEFAULT 0,
  wall_sec         REAL NOT NULL DEFAULT 0,
  exit_code        INTEGER NOT NULL DEFAULT 0,
  pass             INTEGER NOT NULL DEFAULT 0,
  fail             INTEGER NOT NULL DEFAULT 0,
  skip             INTEGER NOT NULL DEFAULT 0,
  missed           INTEGER NOT NULL DEFAULT 0,
  outcome_changed  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX events_time ON events (time);
CREATE INDEX events_project_branch_time ON events (project, branch, time);

-- Ingest tokens. Only the SHA-256 of a token is stored; `projects` limits
-- which project names it may report (comma-separated, `*` and `prefix*`).
CREATE TABLE tokens (
  hash     TEXT PRIMARY KEY,
  name     TEXT NOT NULL UNIQUE,
  projects TEXT NOT NULL,
  created  INTEGER NOT NULL,
  revoked  INTEGER
);

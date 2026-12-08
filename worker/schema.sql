-- Remote Worldwide — database schema (Cloudflare D1 / SQLite)

-- Every company we know how to read, with which job platform serves its board.
CREATE TABLE IF NOT EXISTS companies (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  platform        TEXT    NOT NULL,            -- greenhouse | lever | ashby | workable | smartrecruiters
  slug            TEXT    NOT NULL,            -- the company's identifier on that platform
  name            TEXT,                        -- display name
  domain          TEXT,                        -- the company website we discovered it from
  status          TEXT    NOT NULL DEFAULT 'active',  -- active | paused | dead
  failures        INTEGER NOT NULL DEFAULT 0,
  roles           INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT,
  next_check_at   TEXT,
  created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
  UNIQUE (platform, slug)
);
CREATE INDEX IF NOT EXISTS companies_due ON companies (status, next_check_at);

-- One row per live role. Only title-level facts are stored; the link always
-- points at the company's own posting.
CREATE TABLE IF NOT EXISTS jobs (
  id            TEXT    PRIMARY KEY,           -- platform:slug:external-id
  company_id    INTEGER NOT NULL REFERENCES companies (id),
  title         TEXT    NOT NULL,
  location      TEXT    NOT NULL DEFAULT '',
  reach         TEXT    NOT NULL,              -- worldwide | remote_open
  reach_rank    INTEGER NOT NULL DEFAULT 2,    -- 1 worldwide, 2 remote w/o region
  salary        TEXT,
  summary       TEXT,
  url           TEXT    NOT NULL,
  department    TEXT,
  posted_at     TEXT,
  first_seen_at TEXT    NOT NULL,
  closed_at     TEXT
);
CREATE INDEX IF NOT EXISTS jobs_feed    ON jobs (closed_at, reach_rank, posted_at DESC);
CREATE INDEX IF NOT EXISTS jobs_company ON jobs (company_id, closed_at);

-- The crawl frontier: company websites waiting to be checked for a job board.
CREATE TABLE IF NOT EXISTS discovery (
  domain        TEXT PRIMARY KEY,
  source        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'new',   -- new | done | none | error
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_tried_at TEXT,
  note          TEXT
);
CREATE INDEX IF NOT EXISTS discovery_next  ON discovery (status, attempts);
CREATE INDEX IF NOT EXISTS discovery_tried ON discovery (status, last_tried_at);

-- Tunables live in the database, not in the code.
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT OR IGNORE INTO settings (key, value) VALUES
  ('daily_refresh_budget', '864'),
  ('daily_discovery_budget', '2592'),
  ('max_failures', '10');

-- Small audit trail so the page can honestly say when it last ran.
CREATE TABLE IF NOT EXISTS runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ok         INTEGER NOT NULL DEFAULT 0,
  detail     TEXT
);
CREATE INDEX IF NOT EXISTS runs_recent ON runs (started_at DESC);

-- Cached headline numbers, recomputed a few times a day so the page never
-- runs an expensive COUNT over every role.
CREATE TABLE IF NOT EXISTS stats (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  json       TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

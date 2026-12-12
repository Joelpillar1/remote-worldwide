-- Remote Worldwide: database schema.
-- Safe to run again: every statement checks for an existing object.

CREATE TABLE IF NOT EXISTS companies (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  source          TEXT NOT NULL,
  slug            TEXT NOT NULL,
  domain          TEXT,
  logo            TEXT,
  accent          TEXT,
  active          INTEGER NOT NULL DEFAULT 1,
  job_count       INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT,
  last_error      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS companies_source_slug
  ON companies (source, slug);

CREATE INDEX IF NOT EXISTS companies_active_jobs
  ON companies (active, job_count DESC, name);

CREATE TABLE IF NOT EXISTS jobs (
  id              TEXT PRIMARY KEY,
  company_id      TEXT NOT NULL REFERENCES companies (id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  location        TEXT,
  url             TEXT NOT NULL,
  department      TEXT,
  employment_type TEXT,
  salary          TEXT,
  posted_at       TEXT,
  first_seen_at   TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at    TEXT NOT NULL DEFAULT (datetime('now')),
  is_active       INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS jobs_company ON jobs (company_id, is_active);
CREATE INDEX IF NOT EXISTS jobs_active_posted
  ON jobs (is_active, posted_at DESC);
CREATE INDEX IF NOT EXISTS jobs_last_seen ON jobs (company_id, last_seen_at);

CREATE TABLE IF NOT EXISTS discovery (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  name      TEXT,
  source    TEXT,
  slug      TEXT,
  url       TEXT,
  status    TEXT NOT NULL DEFAULT 'pending',
  note      TEXT,
  found_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS discovery_source_slug
  ON discovery (source, slug);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Memberships that Whop marked invalid. A revoked membership loses access at
-- once, even while its cookie is still signed and in date.
CREATE TABLE IF NOT EXISTS revoked_memberships (
  membership_id TEXT PRIMARY KEY,
  revoked_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- People who finished the five questions. One row per email, so a repeat
-- visit updates the answers instead of adding a second row.
CREATE TABLE IF NOT EXISTS signups (
  email      TEXT PRIMARY KEY,
  name       TEXT,
  picture    TEXT,
  answers    TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS signups_created ON signups (created_at DESC);

CREATE TABLE IF NOT EXISTS runs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at     TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at    TEXT,
  companies_read INTEGER NOT NULL DEFAULT 0,
  companies_ok   INTEGER NOT NULL DEFAULT 0,
  jobs_seen      INTEGER NOT NULL DEFAULT 0,
  jobs_kept      INTEGER NOT NULL DEFAULT 0,
  jobs_added     INTEGER NOT NULL DEFAULT 0,
  jobs_closed    INTEGER NOT NULL DEFAULT 0,
  note           TEXT
);

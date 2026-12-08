#!/usr/bin/env node
/**
 * On-demand fetch. Nothing here runs on Cloudflare: you start it, it does a
 * round of work, it writes to the database, it stops. The live site therefore
 * costs almost nothing and can never exhaust the free plan on its own.
 *
 *   node scripts/fetch.mjs                     # default round
 *   node scripts/fetch.mjs --boards 400 --domains 800
 *   node scripts/fetch.mjs --domains 0          # boards only
 *
 * Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, optional D1_DATABASE_ID.
 *
 * Add LOCAL_DB=./copy.db to point it at a local SQLite copy of the same schema
 * instead of the live database (useful for trying things out safely).
 */

import { classify, discoverDomain, fetchBoard, HttpError } from "./boards.mjs";

const API = "https://api.cloudflare.com/client/v4";
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const DB = process.env.D1_DATABASE_ID || "1ad50dc8-a5b9-4033-b3a0-9cbd0532791f";

if (!process.env.LOCAL_DB && (!TOKEN || !ACCOUNT)) {
  console.error("Missing CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID.");
  process.exit(1);
}

// ---------------------------------------------------------------- backend

const LOCAL = process.env.LOCAL_DB;
let local = null;
if (LOCAL) {
  const { DatabaseSync } = await import("node:sqlite");
  local = new DatabaseSync(LOCAL);
}

// ---------------------------------------------------------------- flags

const flags = {};
for (let i = 2; i < process.argv.length; i += 2) {
  const key = (process.argv[i] || "").replace(/^--/, "");
  if (key) flags[key] = Number(process.argv[i + 1]);
}
const BOARDS = flags.boards ?? 400;
const DOMAINS = flags.domains ?? 600;
const CONCURRENCY = flags.concurrency ?? 16;

// ---------------------------------------------------------------- dates

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const NOW = Date.now();
const STARTED = iso(NOW);
const MAX_AGE_DAYS = 60;
const CUTOFF = iso(NOW - MAX_AGE_DAYS * 86_400_000);

// ---------------------------------------------------------------- d1 over http

const q = (value) =>
  value === null || value === undefined
    ? "NULL"
    : `'${String(value).replace(/'/g, "''")}'`;

async function sql(text) {
  if (local) return local.prepare(text).all();
  const res = await fetch(`${API}/accounts/${ACCOUNT}/d1/database/${DB}/query`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ sql: text }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    const err = data.errors?.[0];
    throw new Error(err?.message || `D1 request failed (HTTP ${res.status})`);
  }
  return (data.result || []).flatMap((r) => r.results || []);
}

/** Run many statements in as few round trips as possible. */
async function write(statements) {
  if (!statements.length) return;
  if (local) {
    local.exec(statements.join(";\n"));
    return;
  }
  const CHUNK = 60;
  for (let i = 0; i < statements.length; i += CHUNK) {
    await sql(statements.slice(i, i + CHUNK).join(";\n"));
  }
}

// ---------------------------------------------------------------- helpers

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

const label = (name, slug) =>
  name
    ? name.replace(/\b\w/g, (c) => c.toUpperCase())
    : slug.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

// ---------------------------------------------------------------- boards

async function refreshBoards(count) {
  if (count <= 0) return { checked: 0, added: 0, closed: 0, errors: 0, failed: [] };

  // Walks the (status, next_check_at) index, so it reads only the rows it uses.
  const due = await sql(
    `SELECT id, platform, slug, name, domain, failures FROM companies
      WHERE status = 'active' AND (next_check_at IS NULL OR next_check_at <= '${STARTED}')
      ORDER BY next_check_at ASC
      LIMIT ${count}`,
  );
  if (!due.length) {
    console.log("boards: nothing due");
    return { checked: 0, added: 0, closed: 0, errors: 0, failed: [] };
  }

  const settings = await sql("SELECT key, value FROM settings");
  const setting = (key, fallback) =>
    settings.find((s) => s.key === key)?.value ?? fallback;

  const maxFailures = Number(setting("max_failures", "10"));

  // Read every stored live role for these companies in one go.
  const ids = due.map((c) => c.id).join(",");
  const liveRows = await sql(
    `SELECT id, company_id FROM jobs WHERE company_id IN (${ids}) AND closed_at IS NULL`,
  );
  const liveByCompany = new Map();
  for (const row of liveRows) {
    if (!liveByCompany.has(row.company_id)) liveByCompany.set(row.company_id, new Set());
    liveByCompany.get(row.company_id).add(row.id);
  }

  const results = await mapLimit(due, CONCURRENCY, async (company) => {
    try {
      const raw = await fetchBoard(company.platform, company.slug);
      const keep = [];
      for (const job of raw) {
        if (job.posted_at && job.posted_at < CUTOFF) continue;
        const reach = classify(job);
        if (reach === "worldwide" || reach === "remote_open") {
          keep.push({ ...job, reach });
        }
      }
      return { company, keep };
    } catch (err) {
      return { company, error: err instanceof HttpError ? err.status : String(err) };
    }
  });

  const statements = [];
  let added = 0;
  let closed = 0;
  let errors = 0;

  for (const result of results) {
    const { company } = result;
    if (result.error !== undefined) {
      errors++;
      const gone = [400, 404, 410].includes(result.error);
      const failures = company.failures + (gone ? 3 : 1);
      const dead = failures >= maxFailures;
      statements.push(
        `UPDATE companies SET failures = ${failures}, status = ${q(
          dead ? "dead" : "active",
        )}, last_checked_at = ${q(STARTED)}, next_check_at = ${
          dead ? "NULL" : q(iso(NOW + (gone ? 72 : 6) * 3_600_000))
        } WHERE id = ${company.id}`,
      );
      statements.push(
        `INSERT INTO runs (kind, started_at, ok, detail) VALUES ('refresh', ${q(
          STARTED,
        )}, 0, ${q(`${company.platform}/${company.slug}: ${result.error}`)})`,
      );
      continue;
    }

    const keep = result.keep;
    const live = liveByCompany.get(company.id) || new Set();
    const fresh = keep.filter((j) => !live.has(j.id) && j.url);
    const seen = new Set(keep.map((j) => j.id));
    const gone = [...live].filter((id) => !seen.has(id));

    for (let i = 0; i < fresh.length; i += 40) {
      const values = fresh
        .slice(i, i + 40)
        .map(
          (j) =>
            `(${q(j.id)}, ${company.id}, ${q(j.title.slice(0, 300))}, ${q(
              (j.location || "").slice(0, 200),
            )}, ${q(j.reach)}, ${j.reach === "worldwide" ? 1 : 2}, ${q(
              (j.salary || "").slice(0, 120) || null,
            )}, ${q((j.summary || "").slice(0, 300) || null)}, ${q(j.url)}, ${q(
              (j.department || "").slice(0, 120) || null,
            )}, ${q(j.posted_at || null)}, ${q(STARTED)}, NULL)`,
        )
        .join(",\n");
      statements.push(
        `INSERT OR IGNORE INTO jobs (id, company_id, title, location, reach, reach_rank, salary, summary, url, department, posted_at, first_seen_at, closed_at) VALUES ${values}`,
      );
      added += fresh.slice(i, i + 40).length;
    }

    for (let i = 0; i < gone.length; i += 100) {
      statements.push(
        `UPDATE jobs SET closed_at = ${q(STARTED)} WHERE closed_at IS NULL AND id IN (${gone
          .slice(i, i + 100)
          .map(q)
          .join(",")})`,
      );
      closed += Math.min(100, gone.length - i);
    }

    // Boards with roles are looked at daily; empty ones are not worth more.
    const nextAt = iso(NOW + (keep.length ? 24 : 72) * 3_600_000);
    statements.push(
      `UPDATE companies SET roles = ${keep.length}, failures = 0, status = 'active', last_checked_at = ${q(
        STARTED,
      )}, next_check_at = ${q(nextAt)} WHERE id = ${company.id}`,
    );
  }

  await write(statements);
  return { checked: due.length, added, closed, errors, failed: results.filter((r) => r.error !== undefined).map((r) => `${r.company.platform}/${r.company.slug} (${r.error})`) };
}

// ---------------------------------------------------------------- discovery

async function discover(count) {
  if (count <= 0) return { checked: 0, found: 0 };

  // Walk the list in domain order from where the last round stopped. That way
  // each round reads only the websites it is about to visit instead of sorting
  // the entire waiting list (which is what blew the daily row-read allowance).
  const cursorRow = await sql(
    "SELECT value FROM settings WHERE key = 'discovery_cursor'",
  );
  let cursor = cursorRow[0]?.value || "";

  let rows = await sql(
    `SELECT domain, attempts FROM discovery
      WHERE domain > ${q(cursor)} AND status = 'new' AND attempts < 3
      ORDER BY domain ASC LIMIT ${count}`,
  );
  if (!rows.length && cursor) {
    await write([
      "UPDATE settings SET value = '' WHERE key = 'discovery_cursor'",
    ]);
    cursor = "";
    rows = await sql(
      `SELECT domain, attempts FROM discovery
        WHERE domain > ${q(cursor)} AND status = 'new' AND attempts < 3
        ORDER BY domain ASC LIMIT ${count}`,
    );
  }
  if (!rows.length) {
    console.log("websites: nothing waiting");
    return { checked: 0, found: 0 };
  }

  const hits = await mapLimit(rows, CONCURRENCY, async (row) => ({
    row,
    hit: await discoverDomain(row.domain).catch(() => null),
  }));

  const statements = [];
  let found = 0;

  for (const { row, hit } of hits) {
    const attempted = row.attempts + 1;
    if (!hit) {
      statements.push(
        `UPDATE discovery SET status = ${q(
          attempted >= 3 ? "none" : "new",
        )}, attempts = ${attempted}, last_tried_at = ${q(STARTED)}, note = 'no public board' WHERE domain = ${q(
          row.domain,
        )}`,
      );
      continue;
    }
    found++;
    const name = row.domain.replace(/^www\./, "").split(".")[0];
    statements.push(
      `INSERT INTO companies (platform, slug, name, domain, next_check_at) VALUES (${q(
        hit.platform,
      )}, ${q(hit.slug)}, ${q(name)}, ${q(row.domain)}, ${q(STARTED)}) ON CONFLICT (platform, slug) DO UPDATE SET domain = COALESCE(companies.domain, excluded.domain)`,
    );
    statements.push(
      `UPDATE discovery SET status = 'done', attempts = ${attempted}, last_tried_at = ${q(
        STARTED,
      )}, note = ${q(`${hit.platform}/${hit.slug}`)} WHERE domain = ${q(row.domain)}`,
    );
  }

  statements.push(
    `INSERT INTO settings (key, value) VALUES ('discovery_cursor', ${q(
      rows[rows.length - 1].domain,
    )}) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  );

  await write(statements);
  return { checked: rows.length, found };
}

// ---------------------------------------------------------------- housekeeping

async function tidy() {
  await write([
    `UPDATE jobs SET closed_at = ${q(STARTED)}
      WHERE closed_at IS NULL AND posted_at IS NOT NULL AND posted_at < ${q(CUTOFF)}`,
    `DELETE FROM jobs WHERE closed_at IS NOT NULL AND closed_at < ${q(
      iso(NOW - 90 * 86_400_000),
    )}`,
    `DELETE FROM runs WHERE started_at < ${q(iso(NOW - 90 * 86_400_000))}`,
  ]);
}

async function refreshStats() {
  const counts = await sql(
    `SELECT COUNT(*) AS roles,
            SUM(CASE WHEN reach = 'worldwide' THEN 1 ELSE 0 END) AS worldwide,
            COUNT(DISTINCT company_id) AS companies
       FROM jobs WHERE closed_at IS NULL AND (posted_at IS NULL OR posted_at >= ${q(CUTOFF)})`,
  );
  const watching = await sql("SELECT COUNT(*) AS n FROM companies WHERE status = 'active'");
  const stats = {
    roles: counts[0]?.roles ?? 0,
    worldwide: counts[0]?.worldwide ?? 0,
    companies: counts[0]?.companies ?? 0,
    watching: watching[0]?.n ?? 0,
    last_run: STARTED,
  };
  await write([
    `INSERT INTO stats (id, json, updated_at) VALUES (1, ${q(
      JSON.stringify(stats),
    )}, ${q(STARTED)}) ON CONFLICT (id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
  ]);
  return stats;
}

// ---------------------------------------------------------------- main

try {
  // Websites first: any board found now is read again in this same round.
  const sites = await discover(DOMAINS);
  const boards = await refreshBoards(BOARDS);
  await tidy();
  const stats = await refreshStats();

  console.log(
    [
      `boards: ${boards.checked} checked, ${boards.added} new roles, ${boards.closed} closed, ${boards.errors} failed`,
      `websites: ${sites.checked} checked, ${sites.found} job boards found`,
      ...(boards.failed.length ? [`failed boards: ${boards.failed.slice(0, 5).join(", ")}`] : []),
      `site now shows ${stats.roles} roles from ${stats.companies} companies (${stats.worldwide} worldwide)`,
    ].join("\n"),
  );
} catch (err) {
  console.error(`fetch failed: ${err.message}`);
  process.exit(1);
}

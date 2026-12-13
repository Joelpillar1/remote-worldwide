/**
 * Reads each company's own career page and keeps roles that are open
 * worldwide, plus remote roles that name one place. Runs on your machine,
 * not on Cloudflare.
 *
 *   node scripts/crawl.mjs              # remote database
 *   node scripts/crawl.mjs --local      # local database
 *   node scripts/crawl.mjs --add-only   # add new roles, change no old role
 *   node scripts/crawl.mjs --company=linear
 */
import { connect, sql } from './lib/d1.mjs';
import { getSource } from './sources/index.mjs';
import { isRemoteRole, isWorldwide, locationLabel, titleNamesPlace } from './lib/locations.mjs';
import { hasFullCard, isLiveLink, mapLimit, roleKey } from './lib/rules.mjs';

const args = process.argv.slice(2);
const target = args.includes('--local') ? '--local' : '--remote';
// One name, or a comma list: --company=render,hopper,nex
const onlyCompanies = (args.find((arg) => arg.startsWith('--company='))?.split('=')[1] ?? '')
  .split(',')
  .map((name) => name.trim())
  .filter(Boolean);
// Add only: new roles go in, and no old role is closed or changed.
const addOnly = args.includes('--add-only');

// Fetching is parallel. Database writes take turns, so no two CLI calls collide.
const CONCURRENCY = 3;
const db = connect(target);

let dbLock = Promise.resolve();
function withDatabase(task) {
  const next = dbLock.then(task, task);
  dbLock = next.then(
    () => {},
    () => {},
  );
  return next;
}

const runStart = (await db.query("SELECT datetime('now') AS t"))[0].t;
const runId = (
  await db.query(`INSERT INTO runs (started_at) VALUES (${sql(runStart)}) RETURNING id`)
)[0].id;

const companies = await db.query(
  `SELECT id, name, source, slug FROM companies WHERE active = 1${
    onlyCompanies.length > 0
      ? ` AND id IN (${onlyCompanies.map((name) => sql(name)).join(', ')})`
      : ''
  } ORDER BY id`,
);

if (companies.length === 0) {
  console.log('No active companies. Run "npm run seed" first.');
  process.exit(0);
}

console.log(`Checking ${companies.length} career pages on the ${target.replace('--', '')} database...\n`);

const totals = { seen: 0, kept: 0, added: 0, closed: 0, ok: 0 };
let cursor = 0;

async function save(company, jobs, kept) {
  const rows = await withDatabase(() =>
    db.query(`SELECT id, title, is_active FROM jobs WHERE company_id = ${sql(company.id)}`),
  );
  const existing = new Set(rows.map((row) => row.id));
  // Rule 1: one role per company and title. The set holds the roles this run
  // has picked, so two copies of a role never go in together.
  const keys = new Set(
    rows.filter((row) => Number(row.is_active) === 1).map((row) => roleKey(company.id, row.title)),
  );

  const planned = [];
  for (const job of kept) {
    if (addOnly && existing.has(job.id)) continue;
    const key = roleKey(company.id, job.title);
    if (!existing.has(job.id) && keys.has(key)) continue;
    keys.add(key);
    planned.push(job);
  }

  // Rule 2: a new role goes in only when its apply page answers. Checks run
  // outside the database lock, 8 at a time.
  const fresh = planned.filter((job) => !existing.has(job.id));
  const live = new Set(
    (
      await mapLimit(fresh, 5, async (job) => ((await isLiveLink(job.url)) ? job.id : null))
    ).filter(Boolean),
  );
  const write = planned.filter((job) => existing.has(job.id) || live.has(job.id));
  const added = write.filter((job) => !existing.has(job.id)).length;

  return withDatabase(async () => {
    const statements = [];

    for (const job of write) {
      statements.push(`INSERT INTO jobs
  (id, company_id, title, location, url, department, employment_type, salary, posted_at, first_seen_at, last_seen_at, is_active)
VALUES (${[
        job.id,
        company.id,
        job.title,
        locationLabel(job.locations),
        job.url,
        job.department,
        job.employmentType,
        job.salary ?? null,
        job.postedAt,
        runStart,
        runStart,
        1,
      ]
        .map(sql)
        .join(', ')})
ON CONFLICT (id) DO UPDATE SET
  title = excluded.title,
  location = excluded.location,
  url = excluded.url,
  department = excluded.department,
  employment_type = excluded.employment_type,
  salary = coalesce(excluded.salary, jobs.salary),
  posted_at = excluded.posted_at,
  last_seen_at = excluded.last_seen_at,
  is_active = 1;`);
    }

    // Write the fresh roles first, so the close check only sees the leftovers.
    if (statements.length > 0) await db.run(statements.join('\n'));

    if (addOnly) {
      await db.run(
        `UPDATE companies SET
           job_count = (SELECT count(*) FROM jobs WHERE company_id = ${sql(company.id)} AND is_active = 1),
           last_checked_at = ${sql(runStart)},
           last_error = NULL
         WHERE id = ${sql(company.id)};`,
      );
      return { added, closed: 0, seen: jobs.length, kept: kept.length };
    }

    const closed = (
      await db.query(
        `SELECT count(*) AS n FROM jobs
         WHERE company_id = ${sql(company.id)} AND is_active = 1 AND last_seen_at < ${sql(runStart)}`,
      )
    )[0].n;

    const updates = [
      `UPDATE jobs SET is_active = 0
       WHERE company_id = ${sql(company.id)} AND is_active = 1 AND last_seen_at < ${sql(runStart)};`,
      `UPDATE companies SET
         job_count = (SELECT count(*) FROM jobs WHERE company_id = ${sql(company.id)} AND is_active = 1),
         last_checked_at = ${sql(runStart)},
         last_error = NULL
       WHERE id = ${sql(company.id)};`,
      `DELETE FROM discovery WHERE source = ${sql(company.source)} AND slug = ${sql(company.slug)} AND status = 'error';`,
    ];

    await db.run(updates.join('\n'));
    return { added, closed, seen: jobs.length, kept: kept.length };
  });
}

async function checkOne(company) {
  try {
    const adapter = getSource(company.source);
    const jobs = await adapter.fetchJobs(company.slug);

    // Keep worldwide roles, and remote roles that name one place. A role with
    // no place but a place in its title, such as "Marketing - India", is not
    // world­wide, so it needs a remote label to get in.
    // Rule 3: a role needs a posted date, a remote place and a pay range.
    const kept = jobs.filter((job) => {
      if (!hasFullCard(job)) return false;
      if (isWorldwide(job.locations)) return !titleNamesPlace(job.title);
      return isRemoteRole(job.locations);
    });

    const result = await save(company, jobs, kept);

    totals.seen += result.seen;
    totals.kept += result.kept;
    totals.added += result.added;
    totals.closed += result.closed;
    totals.ok += 1;

    console.log(
      `  ok   ${company.name.padEnd(14)} ${String(result.seen).padStart(4)} roles, ${String(result.kept).padStart(3)} remote (+${result.added} new, -${result.closed} closed)`,
    );
  } catch (error) {
    const message = String(error.message ?? error).replace(/\s+/g, ' ').slice(0, 300);
    await withDatabase(() =>
      db.run(
        `UPDATE companies SET last_checked_at = ${sql(runStart)}, last_error = ${sql(message)}
         WHERE id = ${sql(company.id)};
         INSERT INTO discovery (name, source, slug, url, status, note)
         VALUES (${[company.name, company.source, company.slug, null, 'error', message].map(sql).join(', ')})
         ON CONFLICT (source, slug) DO UPDATE SET
           status = 'error', note = excluded.note, found_at = datetime('now');`,
      ),
    ).catch(() => {});
    console.log(`  fail ${company.name.padEnd(14)} ${message}`);
  }
}

async function worker() {
  while (cursor < companies.length) {
    const company = companies[cursor];
    cursor += 1;
    await checkOne(company);
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));

await withDatabase(() =>
  db.run(
    `UPDATE runs SET
       finished_at = datetime('now'),
       companies_read = ${companies.length},
       companies_ok = ${totals.ok},
       jobs_seen = ${totals.seen},
       jobs_kept = ${totals.kept},
       jobs_added = ${totals.added},
       jobs_closed = ${totals.closed}
     WHERE id = ${runId};
     INSERT INTO settings (key, value, updated_at) VALUES
       ('last_crawled_at', ${sql(runStart)}, datetime('now')),
       ('last_run_id', ${sql(String(runId))}, datetime('now'))
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = datetime('now');`,
  ),
);

console.log(
  `\nDone. ${totals.ok}/${companies.length} pages read, ${totals.kept} remote roles, ${totals.added} new, ${totals.closed} closed.`,
);

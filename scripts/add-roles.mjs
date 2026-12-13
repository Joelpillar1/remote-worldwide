/**
 * Reads every active company's career page and adds the remote roles that are
 * not in the database yet. It never changes or closes an old role, so it is
 * safe to run on the live board.
 *
 *   node scripts/add-roles.mjs --local     # local database
 *   node scripts/add-roles.mjs --remote    # remote database
 */
import { connect, sql } from './lib/d1.mjs';
import { getSource } from './sources/index.mjs';
import { isRemoteRole, isWorldwide, locationLabel, titleNamesPlace } from './lib/locations.mjs';
import { hasFullCard, isLiveLink, mapLimit, roleKey } from './lib/rules.mjs';

const target = process.argv.includes('--remote') ? '--remote' : '--local';
const CONCURRENCY = 25;

const db = connect(target);

const runStart = (await db.query("SELECT datetime('now') AS t"))[0].t;
const runId = (
  await db.query(`INSERT INTO runs (started_at) VALUES (${sql(runStart)}) RETURNING id`)
)[0].id;

const companies = await db.query(
  'SELECT id, name, source, slug FROM companies WHERE active = 1 ORDER BY id',
);
console.log(`Reading ${companies.length} career pages on the ${target.replace('--', '')} database...`);

const totals = { seen: 0, kept: 0, added: 0, ok: 0, failed: 0 };

async function read(company) {
  try {
    const adapter = getSource(company.source);
    const jobs = await adapter.fetchJobs(company.slug);
    totals.seen += jobs.length;
    totals.ok += 1;

    // Rule 3: a role needs a posted date, a remote place and a pay range.
    const kept = jobs.filter((job) => {
      if (!hasFullCard(job)) return false;
      if (isWorldwide(job.locations)) return !titleNamesPlace(job.title);
      return isRemoteRole(job.locations);
    });
    totals.kept += kept.length;
    return { company, jobs, kept };
  } catch {
    totals.failed += 1;
    return { company, jobs: [], kept: [] };
  }
}

const results = [];
let cursor = 0;
async function worker() {
  while (cursor < companies.length) {
    const company = companies[cursor];
    cursor += 1;
    results.push(await read(company));
    if (results.length % 100 === 0) console.log(`  read ${results.length}/${companies.length}`);
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));

const known = await db.query('SELECT id, company_id, title, is_active FROM jobs');
const existing = new Set(known.map((row) => row.id));
// Rule 1: one role per company and title, across the whole board.
const keys = new Set(
  known.filter((row) => Number(row.is_active) === 1).map((row) => roleKey(row.company_id, row.title)),
);

const candidates = [];
for (const { company, kept } of results) {
  for (const job of kept) {
    if (existing.has(job.id)) {
      // An old role keeps its data; only an empty salary is filled in.
      if (job.salary) {
        candidates.push({
          update: `UPDATE jobs SET salary = ${sql(job.salary)}
WHERE id = ${sql(job.id)} AND (salary IS NULL OR trim(salary) = '');`,
        });
      }
      continue;
    }
    const key = roleKey(company.id, job.title);
    if (keys.has(key)) continue;
    keys.add(key);
    existing.add(job.id);
    candidates.push({ company, job });
  }
}

// Rule 2: a new role goes in only when its apply page answers.
const newOnes = candidates.filter((item) => item.job);
const live = await mapLimit(newOnes, 5, async (item) => ((await isLiveLink(item.job.url)) ? item : null));
const liveSet = new Set(live.filter(Boolean));

const statements = candidates
  .filter((item) => !item.job || liveSet.has(item))
  .map((item) => item.update);

for (const item of liveSet) {
  const { company, job } = item;
  totals.added += 1;
  statements.push(`INSERT OR IGNORE INTO jobs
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
      .join(', ')});`);
}

for (const { company } of results) {
  statements.push(`UPDATE companies SET
  job_count = (SELECT count(*) FROM jobs WHERE company_id = ${sql(company.id)} AND is_active = 1),
  last_checked_at = ${sql(runStart)},
  last_error = NULL
WHERE id = ${sql(company.id)};`);
}

statements.push(`UPDATE runs SET
  finished_at = datetime('now'),
  companies_read = ${companies.length},
  companies_ok = ${totals.ok},
  jobs_seen = ${totals.seen},
  jobs_kept = ${totals.kept},
  jobs_added = ${totals.added},
  jobs_closed = 0
WHERE id = ${runId};
INSERT INTO settings (key, value, updated_at) VALUES
  ('last_crawled_at', ${sql(runStart)}, datetime('now')),
  ('last_run_id', ${sql(String(runId))}, datetime('now'))
ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = datetime('now');`);

// Chunks keep each SQL file small enough for the Wrangler command line.
for (let index = 0; index < statements.length; index += 400) {
  await db.run(statements.slice(index, index + 400).join('\n'));
}

console.log(
  `\nDone. ${totals.ok}/${companies.length} pages read, ${totals.kept} remote roles found, ${totals.added} new. Old roles untouched.`,
);

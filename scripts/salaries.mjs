/**
 * Reads the pay of every active role from its company career page and fills
 * the salary column of jobs that have none. It only fills an empty salary: no
 * role is closed, moved or changed in any other way.
 *
 *   node scripts/salaries.mjs --local     # local database
 *   node scripts/salaries.mjs --remote    # remote database
 *   node scripts/salaries.mjs --local --company=gitlab
 */
import { connect, sql } from './lib/d1.mjs';
import { getSource } from './sources/index.mjs';

const target = process.argv.includes('--remote') ? '--remote' : '--local';
const onlyCompany = process.argv.find((arg) => arg.startsWith('--company='))?.split('=')[1];
const CONCURRENCY = 6;
const FLUSH_AT = 500;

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

const companies = await db.query(
  `SELECT c.id, c.name, c.source, c.slug
   FROM companies c
   WHERE c.active = 1
     AND EXISTS (SELECT 1 FROM jobs j WHERE j.company_id = c.id AND j.is_active = 1)
     ${onlyCompany ? `AND c.id = ${sql(onlyCompany)}` : ''}
   ORDER BY c.id`,
);

// One read for the whole run: only roles that still have no pay.
const missingRows = await db.query(
  `SELECT id, company_id FROM jobs
   WHERE is_active = 1 AND (salary IS NULL OR trim(salary) = '')`,
);

const missingByCompany = new Map();
for (const row of missingRows) {
  if (!missingByCompany.has(row.company_id)) missingByCompany.set(row.company_id, []);
  missingByCompany.get(row.company_id).push(row.id);
}

console.log(
  `${companies.length} companies, ${missingRows.length} roles without pay on the ${target.replace('--', '')} database...\n`,
);

const totals = { companies: 0, filled: 0, failed: 0, skipped: 0 };
const queue = [];

async function flush(force = false) {
  if (queue.length === 0 || (!force && queue.length < FLUSH_AT)) return;
  const statements = queue.splice(0, queue.length);
  await withDatabase(async () => {
    for (let index = 0; index < statements.length; index += 400) {
      await db.run(statements.slice(index, index + 400).join('\n'));
    }
  });
}

async function fillCompany(company) {
  const missing = missingByCompany.get(company.id) ?? [];
  if (missing.length === 0) {
    totals.skipped += 1;
    return;
  }

  const adapter = getSource(company.source);
  const jobs = await adapter.fetchJobs(company.slug);
  const byId = new Map(jobs.map((job) => [job.id, job]));

  const found = [];
  const needPage = [];
  for (const id of missing) {
    const job = byId.get(id);
    if (!job) continue;
    if (job.salary) found.push([id, job.salary]);
    else if (adapter.fetchSalary) needPage.push(job);
  }

  // A source that sends pay only on the job page, such as SmartRecruiters.
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, needPage.length) }, async () => {
      while (cursor < needPage.length) {
        const job = needPage[cursor];
        cursor += 1;
        try {
          const salary = await adapter.fetchSalary(company.slug, job);
          if (salary) found.push([job.id, salary]);
        } catch {
          // One job page that fails should not stop the company.
        }
      }
    }),
  );

  for (const [id, salary] of found) {
    queue.push(
      `UPDATE jobs SET salary = ${sql(salary)}
       WHERE id = ${sql(id)} AND (salary IS NULL OR trim(salary) = '');`,
    );
  }

  if (found.length > 0) {
    totals.companies += 1;
    totals.filled += found.length;
    console.log(
      `  ok   ${company.name.padEnd(20).slice(0, 20)} +${String(found.length).padStart(4)} pay (${missing.length} had none)`,
    );
  }
  await flush();
}

let index = 0;
async function worker() {
  while (index < companies.length) {
    const company = companies[index];
    index += 1;
    try {
      await fillCompany(company);
    } catch (error) {
      totals.failed += 1;
      console.log(`  fail ${company.name.padEnd(20).slice(0, 20)} ${String(error.message).slice(0, 100)}`);
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));
await flush(true);

const [paid, all] = await Promise.all([
  db.query('SELECT count(*) AS n FROM jobs WHERE is_active = 1 AND salary IS NOT NULL'),
  db.query('SELECT count(*) AS n FROM jobs WHERE is_active = 1'),
]);

console.log(
  `\nDone. ${totals.companies} companies gave pay, ${totals.failed} failed, ${totals.skipped} had nothing to fill.`,
);
console.log(`Roles with pay: ${paid[0].n} of ${all[0].n}.`);

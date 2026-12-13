/**
 * Rule 2: every role on the board must open.
 *
 * Reads the apply page of each active role and closes the roles whose page
 * answers "not found" (404) or "gone" (410). A 403 or a 429 means the company
 * blocks bots, so those roles stay.
 *
 *   node scripts/verify-links.mjs --local
 *   node scripts/verify-links.mjs --remote
 *   node scripts/verify-links.mjs --local --company=gitlab
 */
import { connect, sql } from './lib/d1.mjs';
import { isLiveLink, mapLimit } from './lib/rules.mjs';

const args = process.argv.slice(2);
const target = args.includes('--remote') ? '--remote' : '--local';
const onlyCompany = args.find((arg) => arg.startsWith('--company='))?.split('=')[1];
const CONCURRENCY = 6;

const db = connect(target);

const jobs = await db.query(
  `SELECT id, company_id, title, url FROM jobs
   WHERE is_active = 1${onlyCompany ? ` AND company_id = ${sql(onlyCompany)}` : ''}
   ORDER BY id`,
);

console.log(`Checking ${jobs.length} apply pages on the ${target.replace('--', '')} database...`);

const dead = [];
let done = 0;
await mapLimit(jobs, CONCURRENCY, async (job) => {
  if (!(await isLiveLink(job.url))) dead.push(job);
  done += 1;
  if (done % 250 === 0) console.log(`  checked ${done}/${jobs.length}, ${dead.length} dead`);
});

console.log(`\n${dead.length} roles no longer open.`);

if (dead.length > 0) {
  const statements = dead.map(
    (job) => `UPDATE jobs SET is_active = 0 WHERE id = ${sql(job.id)};`,
  );
  const companies = [...new Set(dead.map((job) => job.company_id))];
  for (const id of companies) {
    statements.push(`UPDATE companies SET job_count = (
      SELECT count(*) FROM jobs WHERE company_id = ${sql(id)} AND is_active = 1
    ) WHERE id = ${sql(id)};`);
  }
  for (let index = 0; index < statements.length; index += 400) {
    await db.run(statements.slice(index, index + 400).join('\n'));
  }
  for (const job of dead.slice(0, 20)) console.log(`  closed ${job.id}  ${job.title}`);
  console.log(`Closed ${dead.length} roles in ${companies.length} companies.`);
}

/**
 * Writes the starting company list into D1. Safe to run again:
 * existing rows keep their id and get the fresh details.
 *
 *   node scripts/seed.mjs --local
 *   node scripts/seed.mjs --remote
 *   node scripts/seed.mjs --add-only   # add new companies, leave old rows as they are
 */
import { readFile } from 'node:fs/promises';
import { connect, sql } from './lib/d1.mjs';

const target = process.argv.includes('--local') ? '--local' : '--remote';
const addOnly = process.argv.includes('--add-only');
const db = connect(target);

const { companies } = JSON.parse(
  await readFile(new URL('../data/companies.json', import.meta.url), 'utf8'),
);

const statements = companies.map(
  (company) => `INSERT INTO companies (id, name, source, slug, domain, logo, accent, active)
VALUES (${[
    company.id,
    company.name,
    company.source,
    company.slug,
    company.domain,
    company.logo,
    company.accent,
    1,
  ]
    .map(sql)
    .join(', ')})
ON CONFLICT (id) DO ${addOnly ? 'NOTHING' : `UPDATE SET
  name = excluded.name,
  source = excluded.source,
  slug = excluded.slug,
  domain = excluded.domain,
  logo = excluded.logo,
  accent = excluded.accent`};`,
);

statements.push(`INSERT INTO settings (key, value) VALUES ('schema_version', '1')
ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = datetime('now');`);

await db.run(statements.join('\n'));

const rows = await db.query('SELECT count(*) AS n FROM companies');
console.log(`Seeded ${companies.length} companies into ${target.replace('--', '')} D1. Table now holds ${rows[0].n}.`);

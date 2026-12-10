/**
 * Finds which job board a company uses, from its own careers link.
 *
 *   node scripts/discover.mjs https://example.com/careers
 *   node scripts/discover.mjs https://example.com/careers --add --name="Example Inc"
 */
import { connect, sql } from './lib/d1.mjs';

const args = process.argv.slice(2);
const target = args.includes('--local') ? '--local' : '--remote';
const add = args.includes('--add');
const nameArg = args.find((arg) => arg.startsWith('--name='))?.slice('--name='.length);
const url = args.find((arg) => !arg.startsWith('--'));

if (!url) {
  console.error('Give a careers page URL. Example:\n  node scripts/discover.mjs https://example.com/careers');
  process.exit(1);
}

const PATTERNS = [
  { source: 'greenhouse', pattern: /(?:boards|job-boards)\.greenhouse\.io\/([a-z0-9_-]+)/i },
  { source: 'greenhouse', pattern: /greenhouse\.io\/embed\/job_board\?for=([a-z0-9_-]+)/i },
  { source: 'lever', pattern: /jobs\.lever\.co\/([a-z0-9_-]+)/i },
  { source: 'ashby', pattern: /jobs\.ashbyhq\.com\/([a-z0-9._-]+)/i },
  { source: 'workable', pattern: /apply\.workable\.com\/([a-z0-9_-]+)/i },
  { source: 'workable', pattern: /([a-z0-9-]+)\.workable\.com/i },
  { source: 'smartrecruiters', pattern: /(?:jobs|careers)\.smartrecruiters\.com\/([A-Za-z0-9_-]+)/i },
];

const response = await fetch(url, {
  headers: {
    'user-agent': 'Mozilla/5.0 (compatible; RemoteWorldwideBot/1.0)',
    accept: 'text/html',
  },
  redirect: 'follow',
  signal: AbortSignal.timeout(20_000),
});

if (!response.ok) {
  console.error(`Could not read ${url}: ${response.status} ${response.statusText}`);
  process.exit(1);
}

const html = await response.text();
const found = [];
for (const { source, pattern } of PATTERNS) {
  const match = html.match(pattern);
  if (match) {
    const slug = match[1].toLowerCase();
    if (!found.some((item) => item.source === source && item.slug === slug)) {
      found.push({ source, slug });
    }
  }
}

if (found.length === 0) {
  console.log('No Greenhouse, Lever, Ashby, Workable or SmartRecruiters board found on that page.');
  process.exit(0);
}

const host = new URL(url).hostname.replace(/^www\./, '');
const name = nameArg ?? host.split('.')[0].replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

const db = connect(target);
const statements = found.map(
  (item) => `INSERT INTO discovery (name, source, slug, url, status)
VALUES (${[name, item.source, item.slug, url, 'found'].map(sql).join(', ')})
ON CONFLICT (source, slug) DO UPDATE SET status = 'found', url = excluded.url, found_at = datetime('now');`,
);

if (add) {
  for (const item of found) {
    const id = `${item.slug}`.replace(/[^a-z0-9-]/g, '-');
    statements.push(`INSERT INTO companies (id, name, source, slug, domain, logo, accent, active)
VALUES (${[id, name, item.source, item.slug, host, null, null, 1].map(sql).join(', ')})
ON CONFLICT (id) DO UPDATE SET source = excluded.source, slug = excluded.slug, domain = excluded.domain;`);
  }
}

await db.run(statements.join('\n'));

for (const item of found) {
  console.log(`${add ? 'Added' : 'Found'}: ${name} -> ${item.source} (${item.slug})`);
}
if (!add) console.log('Run again with --add to put it on the board.');

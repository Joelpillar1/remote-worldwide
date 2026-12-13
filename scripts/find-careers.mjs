/**
 * Finds the job board of each company from the company's own careers page.
 *
 * A guessed slug misses most boards, but a careers page names the board it
 * uses, so this reads the page and keeps the board that answers with a job.
 *
 *   node scripts/find-careers.mjs                 # YC companies, 10+ people
 *   node scripts/find-careers.mjs --min-team=25
 *   node scripts/find-careers.mjs --limit=200     # quick test
 *   node scripts/find-careers.mjs --add           # also add finds to the board list
 *
 * Boards that are already in data/companies.json are not read again, and a
 * company that was read before is kept in data/careers-checked.json, so a run
 * can stop and start again. Finds go to data/yc-found.json and, with --add, to
 * data/companies.json.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { getSource } from './sources/index.mjs';
import { addCompanies } from './lib/boards.mjs';

const arg = (name, fallback) => {
  const found = process.argv.find((value) => value.startsWith(`--${name}=`));
  return found ? Number(found.split('=')[1]) : fallback;
};

const ADD = process.argv.includes('--add');
const MIN_TEAM = arg('min-team', 10);
const LIMIT = arg('limit', Infinity);
const CONCURRENCY = 12;
const CACHE = new URL('../data/yc-companies.json', import.meta.url);
const OUT = new URL('../data/yc-found.json', import.meta.url);
const CHECKED = new URL('../data/careers-checked.json', import.meta.url);

// The same shapes scripts/discover.mjs reads on a careers page.
const PATTERNS = [
  { source: 'greenhouse', pattern: /(?:boards|job-boards)\.greenhouse\.io\/([a-z0-9_-]+)/i },
  { source: 'greenhouse', pattern: /greenhouse\.io\/embed\/job_board\?for=([a-z0-9_-]+)/i },
  { source: 'lever', pattern: /jobs\.lever\.co\/([a-z0-9_-]+)/i },
  { source: 'ashby', pattern: /jobs\.ashbyhq\.com\/([a-z0-9._-]+)/i },
  { source: 'workable', pattern: /apply\.workable\.com\/([a-z0-9_-]+)/i },
  { source: 'workable', pattern: /([a-z0-9-]+)\.workable\.com/i },
  { source: 'smartrecruiters', pattern: /(?:jobs|careers)\.smartrecruiters\.com\/([A-Za-z0-9_-]+)/i },
];

async function readPage(url) {
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; RemoteWorldwideBot/1.0)', accept: 'text/html' },
      redirect: 'follow',
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) return null;
    const type = response.headers.get('content-type') ?? '';
    if (!type.includes('html')) return null;
    return (await response.text()).slice(0, 400_000);
  } catch {
    return null;
  }
}

function boardsIn(html) {
  const found = [];
  for (const { source, pattern } of PATTERNS) {
    const match = html.match(pattern);
    if (!match) continue;
    const slug = match[1].toLowerCase();
    if (!found.some((item) => item.source === source && item.slug === slug)) found.push({ source, slug });
  }
  return found;
}

/** A board counts only when it is the site we can read and it has a job now. */
async function liveBoard(source, slug) {
  try {
    const jobs = await getSource(source).fetchJobs(slug);
    return jobs.length > 0 ? jobs.length : 0;
  } catch {
    return 0;
  }
}

const cached = JSON.parse(await readFile(CACHE, 'utf8')).companies ?? [];
let checked = new Set();
let previous = [];
try {
  checked = new Set(JSON.parse(await readFile(CHECKED, 'utf8')).ids ?? []);
} catch {
  // First run.
}
try {
  previous = JSON.parse(await readFile(OUT, 'utf8')).companies ?? [];
} catch {
  // First run.
}
const known = new Set(previous.map((company) => company.id));
const boardList = JSON.parse(await readFile(new URL('../data/companies.json', import.meta.url), 'utf8'));
const haveSlug = new Set((boardList.companies ?? []).map((company) => company.slug));

const targets = [];
const seen = new Set();
for (const company of cached) {
  const id = String(company.slug ?? '').trim().toLowerCase();
  if (!id || seen.has(id)) continue;
  if (company.status && company.status !== 'Active') continue;
  if (Number(company.teamSize ?? 0) < MIN_TEAM) continue;
  if (!company.website) continue;
  seen.add(id);
  if (known.has(id) || haveSlug.has(id) || checked.has(id)) continue;
  targets.push(company);
}
const todo = targets.slice(0, LIMIT);
console.log(`Reading the careers page of ${todo.length} companies with ${MIN_TEAM}+ people...`);

const found = [];
let done = 0;
let cursor = 0;

async function save() {
  const byId = new Map(previous.map((company) => [company.id, company]));
  for (const company of found) byId.set(company.id, company);
  const merged = [...byId.values()].sort((a, b) => b.jobs - a.jobs);
  await writeFile(OUT, JSON.stringify({ companies: merged }, null, 2));
  await writeFile(CHECKED, JSON.stringify({ ids: [...checked] }));
  if (!ADD) return;
  const { added, total } = await addCompanies(merged);
  if (added > 0) console.log(`  added ${added} companies to data/companies.json (${total} in the list)`);
}

async function worker() {
  while (cursor < todo.length) {
    const company = todo[cursor];
    cursor += 1;
    const site = String(company.website).replace(/\/+$/, '');
    const pages = [site, `${site}/careers`, `${site}/jobs`];
    let hit = null;

    for (const page of pages) {
      const html = await readPage(page);
      if (!html) continue;
      for (const candidate of boardsIn(html)) {
        const jobs = await liveBoard(candidate.source, candidate.slug);
        if (jobs > 0) {
          hit = { ...candidate, jobs };
          break;
        }
      }
      if (hit) break;
    }

    if (hit) {
      const host = site.replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
      found.push({
        id: company.slug.toLowerCase(),
        name: company.name,
        source: hit.source,
        slug: hit.slug,
        domain: host || null,
        logo: null,
        accent: null,
        jobs: hit.jobs,
        batch: company.batch ?? null,
      });
      console.log(`  found ${company.name} -> ${hit.source} (${hit.slug}, ${hit.jobs} roles)`);
    }

    checked.add(company.slug.toLowerCase());
    done += 1;
    if (done % 100 === 0) {
      console.log(`  read ${done}/${todo.length}, ${found.length} boards found`);
      await save();
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));
await save();
console.log(`\nFound ${found.length} boards this run.`);

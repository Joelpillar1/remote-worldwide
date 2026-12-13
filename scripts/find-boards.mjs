/**
 * Finds YC-backed companies that keep their jobs on a board we can read.
 *
 * It reads the public YC company list, then tries the company slug against
 * Greenhouse, Ashby, Lever and Workable. A board that answers with at least one
 * job is kept.
 *
 *   node scripts/find-boards.mjs                 # YC companies, 10+ people
 *   node scripts/find-boards.mjs --min-team=25
 *   node scripts/find-boards.mjs --pages=20      # quick test
 *
 * The result goes to data/yc-found.json. Nothing is added to the site here.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { getSource } from './sources/index.mjs';

const arg = (name, fallback) => {
  const found = process.argv.find((value) => value.startsWith(`--${name}=`));
  return found ? Number(found.split('=')[1]) : fallback;
};

const MIN_TEAM = arg('min-team', 10);
const MAX_PAGES = arg('pages', 300);
// The list is rate limited, so a run can start again from a later page.
const START_PAGE = arg('start-page', 1);
const CACHE = new URL('../data/yc-companies.json', import.meta.url);
const OUT = new URL('../data/yc-found.json', import.meta.url);
const SOURCES = ['greenhouse', 'ashby', 'lever', 'workable'];
const CONCURRENCY = 10;

async function ycCompanies() {
  if (START_PAGE === 1) {
    try {
      const cached = JSON.parse(await readFile(CACHE, 'utf8'));
      if (Array.isArray(cached.companies) && cached.companies.length > 0) {
        console.log(`Using ${cached.companies.length} YC companies from the cache.`);
        return cached.companies;
      }
    } catch {
      // No cache yet.
    }
  }

  const companies = [];
  let page = START_PAGE;
  let lastPage = START_PAGE > 1 ? Number.MAX_SAFE_INTEGER : 1;
  while (page <= MAX_PAGES && page <= lastPage) {
    let data = null;
    // The list is rate limited, so a page is tried a few times with a pause.
    for (let attempt = 0; attempt < 5 && !data; attempt += 1) {
      try {
        const response = await fetch(`https://api.ycombinator.com/v0.1/companies?page=${page}`, {
          signal: AbortSignal.timeout(30_000),
        });
        if (response.ok) data = await response.json();
      } catch {
        // Try again.
      }
      if (!data) await new Promise((resolve) => setTimeout(resolve, 1500 * (attempt + 1)));
    }
    if (!data) {
      console.log(`  page ${page} did not answer; stopping the list here.`);
      break;
    }
    companies.push(...(data.companies ?? []));
    lastPage = Number(data.totalPages ?? 1);
    page += 1;
    if (page % 20 === 0) console.log(`  read ${companies.length} YC companies`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (START_PAGE === 1) await writeFile(CACHE, JSON.stringify({ companies }));
  console.log(`Read ${companies.length} YC companies.`);
  return companies;
}

async function findBoard(slug) {
  for (const source of SOURCES) {
    try {
      const jobs = await getSource(source).fetchJobs(slug);
      if (jobs.length > 0) return { source, count: jobs.length };
    } catch {
      // Not on this board.
    }
  }
  return null;
}

const all = await ycCompanies();
const seen = new Set();
const targets = [];
for (const company of all) {
  const slug = String(company.slug ?? '').trim().toLowerCase();
  if (!slug || seen.has(slug)) continue;
  if (company.status && company.status !== 'Active') continue;
  if (Number(company.teamSize ?? 0) < MIN_TEAM) continue;
  seen.add(slug);
  targets.push(company);
}

console.log(`Checking ${targets.length} companies with ${MIN_TEAM}+ people...`);

const found = [];
let done = 0;
let cursor = 0;
async function worker() {
  while (cursor < targets.length) {
    const company = targets[cursor];
    cursor += 1;
    const board = await findBoard(company.slug.toLowerCase());
    if (board) {
      const host = String(company.website ?? '')
        .replace(/^https?:\/\//, '')
        .replace(/^www\./, '')
        .split('/')[0];
      found.push({
        id: company.slug.toLowerCase(),
        name: company.name,
        source: board.source,
        slug: company.slug.toLowerCase(),
        domain: host || null,
        logo: null,
        accent: null,
        jobs: board.count,
        batch: company.batch ?? null,
      });
      console.log(`  found ${company.name} -> ${board.source} (${board.count} roles)`);
    }
    done += 1;
    if (done % 100 === 0) console.log(`  checked ${done}/${targets.length}, ${found.length} boards found`);
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));

// Keep what an earlier run found, so the file is always the full list.
let previous = [];
try {
  previous = JSON.parse(await readFile(OUT, 'utf8')).companies ?? [];
} catch {
  // First run.
}
const byId = new Map(previous.map((company) => [company.id, company]));
for (const company of found) byId.set(company.id, company);
const merged = [...byId.values()].sort((a, b) => b.jobs - a.jobs);
await writeFile(OUT, JSON.stringify({ companies: merged }, null, 2));
console.log(`\nFound ${found.length} boards this run, ${merged.length} in the file.`);

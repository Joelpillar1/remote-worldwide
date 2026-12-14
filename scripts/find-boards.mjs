/**
 * Finds YC-backed companies that keep their jobs on a board we can read.
 *
 * It reads the public YC company list, then tries the company slug against
 * Greenhouse, Ashby, Lever and Workable. A board that answers with at least one
 * job is kept.
 *
 *   node scripts/find-boards.mjs                 # YC companies, 10+ people
 *   node scripts/find-boards.mjs --min-team=1    # every YC company
 *   node scripts/find-boards.mjs --pages=20      # quick test
 *   node scripts/find-boards.mjs --add           # also add the finds to the board list
 *
 * The result goes to data/yc-found.json. With --add the new boards also go to
 * data/companies.json, which is the list the site reads.
 * Boards that are already in the file are not checked again.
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
const ADD = process.argv.includes('--add');
const CACHE = new URL('../data/yc-companies.json', import.meta.url);
const OUT = new URL('../data/yc-found.json', import.meta.url);
const BOARD_LIST = new URL('../data/companies.json', import.meta.url);
const CHECKED_FILE = new URL('../data/yc-checked.json', import.meta.url);

let checkedBefore = [];
try {
  checkedBefore = JSON.parse(await readFile(CHECKED_FILE, 'utf8')).slugs ?? [];
} catch {
  // First run with the resume file.
}
const checked = new Set(checkedBefore);
// Ashby and Greenhouse answer 404 for a board that is not there; Workable
// answers 429, so it goes last and a full answer is not expected from it.
const SOURCES = ['ashby', 'greenhouse', 'lever', 'workable', 'rippling'];
const CONCURRENCY = 8;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One shared gate keeps the whole run under about 7 requests a second, which
// is the rate the boards accept without a 429.
let nextAt = 0;
async function gate() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + 140;
  if (at > now) await pause(at - now);
}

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

// A board that answers 429 to everything is blocked, not rate limited. After
// three of them in a row the run stops asking that source.
const blocked = new Set();
const limits = new Map();

// A rate limit is not an answer, so the run waits and tries that board again.
async function readBoard(source, slug) {
  if (blocked.has(source)) return null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await gate();
    try {
      const jobs = await getSource(source).fetchJobs(slug);
      limits.set(source, 0);
      return jobs;
    } catch (error) {
      const message = String(error?.message ?? error);
      const limited = message.startsWith('429');
      if (!limited && !/timeout|fetch failed/i.test(message)) {
        limits.set(source, 0);
        return null;
      }
      if (limited) {
        const count = (limits.get(source) ?? 0) + 1;
        limits.set(source, count);
        if (count >= 6) {
          blocked.add(source);
          console.log(`  ${source} keeps answering 429; skipped for this run`);
          return null;
        }
      }
      if (attempt === 2) return null;
      // A 429 slows every worker, not only this one.
      if (limited) nextAt = Date.now() + 3000 * (attempt + 1);
      await pause(1000 * (attempt + 1));
    }
  }
  return null;
}

async function findBoard(slug) {
  for (const source of SOURCES) {
    const jobs = await readBoard(source, slug);
    if (jobs && jobs.length > 0) return { source, count: jobs.length };
  }
  return null;
}

// Keep what an earlier run found, so a run can stop and start again.
let previous = [];
try {
  previous = JSON.parse(await readFile(OUT, 'utf8')).companies ?? [];
} catch {
  // First run.
}
const known = new Set(previous.map((company) => company.id));

const all = await ycCompanies();
const seen = new Set();
const targets = [];
for (const company of all) {
  const slug = String(company.slug ?? '').trim().toLowerCase();
  if (!slug || seen.has(slug)) continue;
  if (company.status && company.status !== 'Active') continue;
  if (Number(company.teamSize ?? 0) < MIN_TEAM) continue;
  seen.add(slug);
  if (known.has(slug) || checked.has(slug)) continue;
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
    checked.add(company.slug.toLowerCase());
    done += 1;
    if (done % 100 === 0) {
      console.log(`  checked ${done}/${targets.length}, ${found.length} boards found`);
      await save();
      await writeFile(CHECKED_FILE, JSON.stringify({ slugs: [...checked] }));
    }
  }
}

async function save() {
  const byId = new Map(previous.map((company) => [company.id, company]));
  for (const company of found) byId.set(company.id, company);
  const merged = [...byId.values()].sort((a, b) => b.jobs - a.jobs);
  await writeFile(OUT, JSON.stringify({ companies: merged }, null, 2));
  if (!ADD) return;

  const boardList = JSON.parse(await readFile(BOARD_LIST, 'utf8'));
  const boards = boardList.companies ?? [];
  const haveId = new Set(boards.map((company) => company.id));
  const haveBoard = new Set(boards.map((company) => `${company.source}:${company.slug}`));
  let count = 0;
  for (const company of merged) {
    const board = `${company.source}:${company.slug}`;
    if (haveId.has(company.id) || haveBoard.has(board)) continue;
    boards.push({
      id: company.id,
      name: company.name,
      source: company.source,
      slug: company.slug,
      domain: company.domain,
      logo: null,
      accent: null,
    });
    haveId.add(company.id);
    haveBoard.add(board);
    count += 1;
  }
  if (count > 0) {
    await writeFile(BOARD_LIST, JSON.stringify({ companies: boards }, null, 2));
    console.log(`  added ${count} companies to data/companies.json (${boards.length} in the list)`);
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));
await save();
await writeFile(CHECKED_FILE, JSON.stringify({ slugs: [...checked] }));
const total = JSON.parse(await readFile(OUT, 'utf8')).companies.length;
console.log(`\nFound ${found.length} boards this run, ${total} in the file.`);

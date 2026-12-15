/**
 * Finds careers-page.com career boards that publish remote roles.
 *
 *   node scripts/find-careers-page.mjs                  # check every candidate
 *   node scripts/find-careers-page.mjs --min-remote=3   # only busy boards
 *   node scripts/find-careers-page.mjs --add            # add the finds to the board list
 *
 * A career page on careers-page.com has a public job list at
 *   https://api.manatal.com/open/v3/career-page/<slug>/jobs/
 * The candidate slugs are in data/careers-page-candidates.txt, one per line.
 * Only a board that answers with a remote role is kept. Finds go to
 * data/careers-page-found.json and, with --add, to data/companies.json.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { mapLimit } from './lib/rules.mjs';
import { addCompanies } from './lib/boards.mjs';

const arg = (name, fallback) => {
  const found = process.argv.find((value) => value.startsWith(`--${name}=`));
  return found ? Number(found.split('=')[1]) : fallback;
};

const ADD = process.argv.includes('--add');
const LIMIT = arg('limit', Infinity);
const MIN_REMOTE = arg('min-remote', 1);
const CONCURRENCY = 6;
const UA = 'RemoteWorldwideBot/1.0 (+https://remote-worldwide.remote-worldwide.workers.dev)';
const CANDIDATES = new URL('../data/careers-page-candidates.txt', import.meta.url);
const LIST = new URL('../data/careers-page-found.json', import.meta.url);
const BOARDS = new URL('../data/companies.json', import.meta.url);
const RUN = /(^|[^a-z])remote([^a-z]|$)/i;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One shared gate keeps the run under about 7 requests a second.
let nextAt = 0;
async function gate() {
  const now = Date.now();
  const at = Math.max(now, nextAt);
  nextAt = at + 140;
  if (at > now) await pause(at - now);
}

async function getJson(url) {
  const response = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    signal: AbortSignal.timeout(25_000),
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return response.json();
}

/** The company name on the board page, such as "- Acme | Career Page". */
async function boardName(slug) {
  try {
    await gate();
    const response = await fetch(`https://careers-page.com/${encodeURIComponent(slug)}`, {
      headers: { 'user-agent': UA },
      redirect: 'follow',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const html = await response.text();
    const title = html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '';
    const clean = title
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/\s*\|\s*Career Page\s*$/i, '')
      .replace(/^-\s*/, '')
      .replace(/&amp;/g, '&')
      .trim();
    return clean || null;
  } catch {
    return null;
  }
}

/** Remote roles a board shows in its first 100, or null when it does not answer. */
async function remoteCount(slug) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await gate();
    try {
      const data = await getJson(
        `https://api.manatal.com/open/v3/career-page/${encodeURIComponent(slug)}/jobs/?page=1&page_size=100`,
      );
      if (!data || !Array.isArray(data.results)) return null;
      const remote = data.results.filter((row) => {
        const text = `${row.location_display ?? ''} ${row.position_name ?? ''}`;
        return row.is_remote === true || RUN.test(text);
      }).length;
      return { remote, total: Number(data.count ?? data.results.length) };
    } catch (error) {
      if (attempt === 2) return null;
      await pause(1000 * (attempt + 1));
    }
  }
  return null;
}

/** A clean company id: the slug, without a leading hyphen, and never a clash. */
function companyId(slug, boards) {
  const base = slug.replace(/^-+/, '') || slug;
  const clash = boards.some(
    (company) => company.id === base && !(company.source === 'careerspage' && company.slug === slug),
  );
  return clash ? `${base}-careerspage` : base;
}

const text = await readFile(CANDIDATES, 'utf8');
const slugs = [
  ...new Set(
    text
      .split('\n')
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line !== '' && !line.startsWith('#')),
  ),
].slice(0, LIMIT);
if (slugs.length === 0) {
  console.error('data/careers-page-candidates.txt has no slugs to check.');
  process.exit(1);
}
const boards = JSON.parse(await readFile(BOARDS, 'utf8')).companies ?? [];
console.log(`Checking ${slugs.length} careers-page.com boards for remote roles.`);

const checked = await mapLimit(slugs, CONCURRENCY, async (slug) => {
  const count = await remoteCount(slug);
  if (!count || count.remote < MIN_REMOTE) return null;
  const name = (await boardName(slug)) ?? slug;
  return {
    id: companyId(slug, boards),
    name,
    source: 'careerspage',
    slug,
    domain: null,
    remote: count.remote,
    total: count.total,
  };
});

const found = checked.filter(Boolean).sort((a, b) => b.remote - a.remote);
await writeFile(LIST, JSON.stringify({ companies: found }, null, 2));
console.log(`Kept ${found.length} boards with ${MIN_REMOTE}+ remote roles.`);
for (const board of found.slice(0, 15)) {
  console.log(`  ${board.name} (${board.slug}): ${board.remote} remote of ${board.total}`);
}

if (ADD) {
  const { added, total } = await addCompanies(found);
  console.log(`Added ${added} boards. data/companies.json now has ${total}.`);
}

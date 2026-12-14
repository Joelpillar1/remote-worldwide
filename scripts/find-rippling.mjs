/**
 * Finds Rippling career boards that publish remote roles.
 *
 *   node scripts/find-rippling.mjs --limit=50     # quick test
 *   node scripts/find-rippling.mjs                # read every known board
 *   node scripts/find-rippling.mjs --add          # add the finds to the board list
 *   node scripts/find-rippling.mjs --add --min-remote=3
 *
 * The board names come from a public list of Rippling career pages. Only a
 * board that answers with a remote role is kept. Finds go to
 * data/rippling-found.json and, with --add, to data/companies.json.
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
const LIST = new URL('../data/rippling-found.json', import.meta.url);
const LETTERS = 'abcdefghijklmnopqrstuvwxyz'.split('');
const SOURCE = 'https://raw.githubusercontent.com/career-ops-hq/career-ops/main/employers/boards/rippling';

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

/** Board slug and company name for every known Rippling career page. */
async function knownBoards() {
  const boards = new Map();
  for (const letter of LETTERS) {
    let text = '';
    try {
      const response = await fetch(`${SOURCE}/${letter}.ndjson`, {
        headers: { 'user-agent': UA },
        signal: AbortSignal.timeout(25_000),
      });
      if (response.ok) text = await response.text();
    } catch {
      // A missing letter is not a problem.
    }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const row = JSON.parse(line);
        if (row.board && row.name) boards.set(row.board, String(row.name).trim());
      } catch {
        // A broken line is skipped.
      }
    }
  }
  return [...boards].map(([slug, name]) => ({ slug, name }));
}

/** Remote roles a board shows, or null when the board does not answer. */
async function remoteCount(slug) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await gate();
    try {
      const data = await getJson(
        `https://ats.rippling.com/api/v2/board/${encodeURIComponent(slug)}/jobs?page=0&pageSize=100`,
      );
      if (!data) return null;
      const items = Array.isArray(data.items) ? data.items : [];
      const remote = items.filter((item) =>
        (item.locations ?? []).some(
          (place) => String(place.workplaceType ?? '').toUpperCase() === 'REMOTE',
        ),
      ).length;
      return { remote, total: Number(data.totalItems ?? items.length) };
    } catch (error) {
      if (attempt === 2) return null;
      await pause(1000 * (attempt + 1));
    }
  }
  return null;
}

const boards = (await knownBoards()).slice(0, LIMIT);
if (boards.length === 0) {
  console.error('The list of Rippling career pages did not answer. Try again later.');
  process.exit(1);
}
console.log(`Checking ${boards.length} Rippling boards for remote roles.`);

const checked = await mapLimit(boards, CONCURRENCY, async (board) => {
  const count = await remoteCount(board.slug);
  if (!count || count.remote < MIN_REMOTE) return null;
  return {
    id: board.slug,
    name: board.name,
    source: 'rippling',
    slug: board.slug,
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

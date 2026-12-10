/**
 * Reads the career pages of companies on the board and keeps the newest roles
 * that are open worldwide and publish a salary. Writes public/fresh.json.
 *
 * The company is left out on purpose: the landing page hides who is hiring,
 * so a reader must use the board to find it.
 *
 *   node scripts/fresh.mjs            # write 10 roles
 *   node scripts/fresh.mjs --dry      # print them, write nothing
 */
import { writeFile } from 'node:fs/promises';
import { isWorldwide, titleNamesPlace } from './lib/locations.mjs';

const UA = 'RemoteWorldwideBot/1.0 (+https://remote-worldwide.remote-worldwide.workers.dev)';
const COUNT = 10;

/** Companies already on the board, so a fresh role can also be found there. */
const BOARDS = [
  ['ashby', 'clickup'],
  ['ashby', 'replit'],
  ['ashby', 'helpscout'],
  ['ashby', 'buffer'],
  ['ashby', 'linear'],
  ['ashby', 'ramp'],
  ['ashby', 'runway'],
  ['ashby', 'elevenlabs'],
  ['ashby', 'camunda'],
  ['ashby', 'posthog'],
  ['ashby', 'railway'],
  ['ashby', 'clerk'],
  ['ashby', 'supabase'],
  ['ashby', 'deel'],
  ['ashby', 'loom'],
  ['ashby', 'docker'],
  ['ashby', 'cohere'],
  ['ashby', 'temporal'],
  ['ashby', 'vanta'],
  ['ashby', 'hex'],
  ['ashby', 'grafana'],
  ['ashby', 'zapier'],
  ['ashby', 'framer'],
  ['ashby', 'neon'],
  ['ashby', 'sentry'],
  ['ashby', 'render'],
  ['ashby', 'retool'],
  ['ashby', 'airtable'],
  ['ashby', 'gamma'],
  ['ashby', 'mercury'],
  ['ashby', 'rippling'],
  ['ashby', 'scale'],
  ['ashby', 'writer'],
  ['ashby', 'deepgram'],
  ['greenhouse', 'canonical'],
  ['greenhouse', 'gitlab'],
  ['greenhouse', 'cloudflare'],
  ['greenhouse', 'dropbox'],
  ['greenhouse', 'asana'],
  ['greenhouse', 'stripe'],
  ['greenhouse', 'airbnb'],
  ['greenhouse', 'boxinc'],
  ['greenhouse', 'robinhood'],
  ['greenhouse', 'duolingo'],
  ['greenhouse', 'elastic'],
  ['greenhouse', 'datadog'],
  ['greenhouse', 'coinbase'],
  ['greenhouse', 'discord'],
  ['greenhouse', 'reddit'],
  ['greenhouse', 'pinterest'],
  ['greenhouse', 'instacart'],
  ['greenhouse', 'affirm'],
];

async function getText(url) {
  const response = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'application/json' },
    signal: AbortSignal.timeout(25_000),
  });
  if (!response.ok) throw new Error(`${response.status} for ${url}`);
  return response.text();
}

function clean(text) {
  return String(text ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&[a-z]+;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const REGION_TITLE =
  /(^|\s)(na|amer|americas|emea|apac|latam|us|usa|uk|eu|canada|india|australia|federal)(\s|$)/i;

const MONEY = '[$€£]\\s?\\d[\\d,.]*(?:\\s?[kK])?';
const RANGE = new RegExp(
  `(${MONEY})\\s*(?:-|–|—|to|and)\\s*(${MONEY})(?:\\s*(?:USD|EUR|GBP|CAD|AUD|per year|\\/yr|a year))?`,
);

/** The first pay range that sits near the word "salary" or "compensation". */
function findSalary(text) {
  if (!text) return null;
  const lower = text.toLowerCase();
  for (const word of ['salary range', 'salary', 'compensation', 'base pay', 'pay range']) {
    let at = lower.indexOf(word);
    while (at !== -1) {
      const window = text.slice(at, at + 220);
      const match = window.match(RANGE);
      if (match) {
        const [whole, low, high] = match;
        const currency = low.trim().charAt(0);
        const tail = /[kK]/.test(low) || /[kK]/.test(high) ? 'K' : '';
        const hasHighCurrency = /[$€£]/.test(high);
        return `${low.trim()} – ${hasHighCurrency ? high.trim() : currency + high.trim()}${tail ? '' : ''}`.replace(
          /\s+/g,
          ' ',
        );
      }
      at = lower.indexOf(word, at + 1);
    }
  }
  const loose = text.match(RANGE);
  return loose ? `${loose[1].trim()} – ${loose[2].trim()}` : null;
}

function moneyNumber(token) {
  const digits = token.replace(/[^\d.]/g, '');
  return Number.parseFloat(digits) || 0;
}

/** A short label such as "$200K – $250K". */
function shortSalary(salary) {
  const match = salary.match(RANGE);
  if (!match) return salary;
  const [whole, low, high] = match;
  const currency = (low.match(/[$€£]/) ?? ['$'])[0];
  const format = (token) => {
    const value = moneyNumber(token);
    if (!value) return token.trim();
    if (value < 1000 && !/[kK]/.test(token)) return `${currency}${Math.round(value)}`;
    return `${currency}${Math.round(value >= 1000 ? value / 1000 : value)}K`;
  };
  return `${format(low)} – ${format(high)}`;
}

async function readAshby(slug) {
  const data = JSON.parse(
    await getText(
      `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`,
    ),
  );
  return (data.jobs ?? [])
    .filter((job) => job.isListed !== false)
    .map((job) => ({
      title: job.title,
      department: job.department ?? null,
      locations: [job.location, ...(job.secondaryLocations ?? [])]
        .filter((part) => typeof part === 'string')
        .map((part) => part.trim())
        .filter(Boolean),
      postedAt: job.publishedAt ?? null,
      salary:
        job.compensation?.compensationTierSummary ??
        job.compensation?.scrapeableCompensationSalarySummary ??
        findSalary(job.descriptionPlain),
    }));
}

async function readGreenhouse(slug) {
  const data = JSON.parse(
    await getText(
      `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs?content=true`,
    ),
  );
  return (data.jobs ?? []).map((job) => ({
    title: job.title,
    department: job.departments?.[0]?.name ?? null,
    locations: String(job.location?.name ?? '')
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean),
    postedAt: job.updated_at ?? job.first_published ?? null,
    salary: findSalary(`${job.title} ${clean(job.content)}`),
  }));
}

const dry = process.argv.includes('--dry');
const roles = [];
const seen = new Set();

const queue = [...BOARDS];
async function worker() {
  while (queue.length) {
    const [source, slug] = queue.shift();
    try {
      const jobs = source === 'ashby' ? await readAshby(slug) : await readGreenhouse(slug);
      for (const job of jobs) {
        if (!job.salary || !/[$€£]/.test(job.salary)) continue;
        if (!isWorldwide(job.locations) || titleNamesPlace(job.title)) continue;
        // A region in the title makes the role local, even if the location says Remote.
        if (REGION_TITLE.test(job.title)) continue;
        const key = job.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        if (seen.has(key)) continue;
        seen.add(key);
        roles.push({ ...job, source, slug });
      }
    } catch (error) {
      console.warn(`${source}/${slug}: ${error.message}`);
    }
  }
}
await Promise.all(Array.from({ length: 6 }, worker));

roles.sort((a, b) => String(b.postedAt ?? '').localeCompare(String(a.postedAt ?? '')));

// A section of ten should not read as ten roles from one company.
const picked = [];
const perBoard = new Map();
for (const role of roles) {
  const key = `${role.source}/${role.slug}`;
  if ((perBoard.get(key) ?? 0) >= 2) continue;
  perBoard.set(key, (perBoard.get(key) ?? 0) + 1);
  picked.push(role);
  if (picked.length === COUNT) break;
}

// Fill up when too few companies publish a salary.
if (picked.length < COUNT) {
  for (const role of roles) {
    if (picked.length === COUNT) break;
    if (!picked.includes(role)) picked.push(role);
  }
}

const fresh = {
  updatedAt: new Date().toISOString(),
  roles: picked.map((role) => ({
    title: role.title,
    salary: shortSalary(role.salary),
    department: role.department,
    postedAt: role.postedAt,
  })),
};

const debug = process.argv.includes('--debug');
console.log(`Kept ${roles.length} roles, newest ${picked.length}:\n`);
fresh.roles.forEach((role, index) => {
  const from = debug ? ` [${picked[index].source}/${picked[index].slug} raw: ${picked[index].salary}]` : '';
  console.log(`- ${role.title} | ${role.salary} | ${role.department ?? '-'} | ${role.postedAt ?? '-'}${from}`);
});

if (!dry) {
  await writeFile('public/fresh.json', `${JSON.stringify(fresh, null, 2)}\n`);
  console.log('\nWrote public/fresh.json');
}

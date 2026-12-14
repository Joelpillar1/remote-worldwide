/**
 * Builds the public reading pages from the board data:
 *
 *   /companies/   every company with open roles and how many it has
 *   /salaries/    advertised pay by role family, from the board itself
 *   /blog/        three notes about remote hiring, with the board's numbers
 *
 * It also writes sitemap.xml, robots.txt, llms.txt, llms-full.txt, ai.txt,
 * ai-snapshot.json, catalog.md and the blog feed, so the pages are easy for
 * search engines and answer engines to read.
 *
 *   node scripts/pages.mjs
 *
 * Run it after a crawl (and before a deploy). Set SITE_URL to the live origin
 * when it is not the default below.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { connect } from './lib/d1.mjs';
import { roleKey } from './lib/rules.mjs';

const SITE = (process.env.SITE_URL ?? 'https://remotehut.remote-worldwide.workers.dev').replace(/\/+$/, '');
const TODAY = new Date().toISOString().slice(0, 10);
const UPDATED = TODAY;

const db = connect('--local');

const jobRows = await db.query(
  `SELECT j.id, j.company_id, j.title, j.location, j.department, j.salary,
          j.posted_at, j.first_seen_at, c.name AS company_name, c.source
   FROM jobs j
   JOIN companies c ON c.id = j.company_id
   WHERE j.is_active = 1 AND c.active = 1
     AND trim(coalesce(j.salary, '')) <> ''
     AND trim(coalesce(j.location, '')) <> ''
     AND trim(coalesce(j.posted_at, j.first_seen_at, '')) <> ''
   ORDER BY j.id`,
);

const run = await db.query('SELECT finished_at FROM runs ORDER BY id DESC LIMIT 1');
const crawledAt = String(run[0]?.finished_at ?? TODAY).slice(0, 10);

/* ---- small helpers ---------------------------------------------------- */

const esc = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const jsonLd = (data) => JSON.stringify(data).replace(/</g, '\\u003c');

const number = (value) => Number(value).toLocaleString('en-US');

const money = (value) => {
  const rounded = Math.round(value / 1000) * 1000;
  if (rounded >= 1_000_000) return `$${(rounded / 1_000_000).toFixed(1)}M`;
  return `$${Math.round(rounded / 1000)}K`;
};

const pct = (part, whole) => (whole === 0 ? '0%' : `${Math.round((part / whole) * 100)}%`);

const SOURCE_LABEL = {
  ashby: 'Ashby',
  greenhouse: 'Greenhouse',
  lever: 'Lever',
  smartrecruiters: 'SmartRecruiters',
  workable: 'Workable',
};

const sourceLabel = (source) => SOURCE_LABEL[String(source ?? '').toLowerCase()] ?? 'Careers page';

/** Reads "$153K – $213K" or "$120,000" as a yearly USD range. Skips hourly and monthly pay. */
function annualPay(text) {
  const raw = String(text ?? '').trim();
  if (!raw.startsWith('$')) return null;
  if (/\/(hr|hour|mo|month|week|day|wk)\b/i.test(raw)) return null;
  if (/hour|month|week|day/i.test(raw)) return null;

  const parts = raw.match(/\$([\d,]+(?:\.\d+)?)\s*([KkMm])?/g);
  if (!parts || parts.length === 0) return null;

  const values = [];
  for (const part of parts.slice(0, 2)) {
    const match = part.match(/\$([\d,]+(?:\.\d+)?)\s*([KkMm])?/);
    if (!match) continue;
    let value = Number(match[1].replace(/,/g, ''));
    if (!Number.isFinite(value)) continue;
    const unit = (match[2] ?? '').toLowerCase();
    if (unit === 'm') value *= 1_000_000;
    else if (unit === 'k') value *= 1_000;
    if (value < 20_000 || value > 2_000_000) continue;
    values.push(value);
  }

  if (values.length === 0) return null;
  return { min: Math.min(...values), max: Math.max(...values) };
}

/* Role families keep the salary table readable. Order matters: the first match wins. */
const FAMILIES = [
  ['Data and AI', /\b(data|analytics|machine learning|ml|ai|artificial intelligence|scientist|bi)\b/],
  ['Design', /\b(designer|design|ux|ui|user experience|brand)\b/],
  ['Product', /\b(product manager|product owner|product lead|product|program manager)\b/],
  ['Engineering', /\b(engineer|engineering|developer|programmer|sre|devops|architect|qa|test automation|technical)\b/],
  ['Sales', /\b(sales|account executive|business development|revenue|sdr|bdr|partnership)\b/],
  ['Marketing', /\b(marketing|growth|content|seo|social media|communications|copywriter)\b/],
  ['Customer support', /\b(support|customer success|customer experience|success|care)\b/],
  ['Operations', /\b(operations|ops|logistics|supply|project manager|coordinator)\b/],
  ['Finance and legal', /\b(finance|financial|accountant|accounting|legal|compliance|payroll|tax|audit)\b/],
  ['People and recruiting', /\b(recruit|recruiter|talent|people|human resources|hr)\b/],
];

function familyOf(title) {
  const text = String(title ?? '').toLowerCase();
  for (const [name, pattern] of FAMILIES) {
    if (pattern.test(text)) return name;
  }
  return 'Other roles';
}

/** Where the role says you can work. */
function placeOf(location) {
  const text = String(location ?? '').toLowerCase();
  if (/worldwide|anywhere|global|everywhere/.test(text)) return 'Anywhere in the world';
  if (/united states|usa|\bus\b|u\.s\./.test(text)) return 'United States';
  if (/united kingdom|\buk\b|england|scotland|wales/.test(text)) return 'United Kingdom';
  if (/canada/.test(text)) return 'Canada';
  if (/india/.test(text)) return 'India';
  if (/germany|deutschland/.test(text)) return 'Germany';
  if (/europe|\beu\b/.test(text)) return 'Europe';
  if (/australia|new zealand/.test(text)) return 'Australia and New Zealand';
  if (/brazil|mexico|argentina|colombia|chile|peru/.test(text)) return 'Latin America';
  if (/\bremote\b/.test(text)) return 'Remote, place not named';
  return 'Another place';
}

/* ---- one role per company and title, like the board ------------------- */

const seen = new Set();
const jobs = [];
for (const row of jobRows) {
  const key = roleKey(row.company_id, row.title);
  if (seen.has(key)) continue;
  seen.add(key);
  jobs.push({
    companyId: row.company_id,
    company: String(row.company_name ?? row.company_id),
    source: String(row.source ?? '').toLowerCase(),
    title: String(row.title ?? '').trim(),
    location: String(row.location ?? '').trim(),
    family: familyOf(row.title),
    pay: annualPay(row.salary),
    salaryText: String(row.salary ?? '').trim(),
    postedAt: String(row.posted_at ?? row.first_seen_at ?? '').slice(0, 10),
  });
}

const companyMap = new Map();
for (const job of jobs) {
  let company = companyMap.get(job.companyId);
  if (!company) {
    company = {
      id: job.companyId,
      name: job.company,
      source: job.source,
      roles: 0,
      families: new Map(),
      places: new Set(),
    };
    companyMap.set(job.companyId, company);
  }
  company.roles += 1;
  company.families.set(job.family, (company.families.get(job.family) ?? 0) + 1);
  if (job.location) company.places.add(placeOf(job.location));
}

const companies = [...companyMap.values()]
  .map((company) => ({
    ...company,
    topFamily: [...company.families.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? 'Other roles',
  }))
  .sort((a, b) => b.roles - a.roles || a.name.localeCompare(b.name));

const totalRoles = jobs.length;
const totalCompanies = companies.length;

const paidJobs = jobs.filter((job) => job.pay);
const allPay = paidJobs
  .map((job) => (job.pay.min + job.pay.max) / 2)
  .sort((a, b) => a - b);

const percentile = (sorted, part) => {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * part)));
  return sorted[index];
};
const median = percentile(allPay, 0.5);

const familyStats = new Map();
for (const job of jobs) {
  let entry = familyStats.get(job.family);
  if (!entry) {
    entry = { family: job.family, roles: 0, paid: 0, values: [], min: Infinity, max: 0 };
    familyStats.set(job.family, entry);
  }
  entry.roles += 1;
  if (job.pay) {
    entry.paid += 1;
    entry.values.push((job.pay.min + job.pay.max) / 2);
    entry.min = Math.min(entry.min, job.pay.min);
    entry.max = Math.max(entry.max, job.pay.max);
  }
}
const families = [...familyStats.values()]
  .map((entry) => {
    entry.values.sort((a, b) => a - b);
    return {
      family: entry.family,
      roles: entry.roles,
      paid: entry.paid,
      median: percentile(entry.values, 0.5),
      low: percentile(entry.values, 0.25),
      high: percentile(entry.values, 0.75),
      min: Number.isFinite(entry.min) ? entry.min : 0,
      max: entry.max,
    };
  })
  .filter((entry) => entry.paid >= 3)
  .sort((a, b) => b.median - a.median || b.paid - a.paid);

const sourceStats = new Map();
for (const company of companies) {
  let entry = sourceStats.get(company.source);
  if (!entry) {
    entry = { source: company.source, companies: 0, roles: 0 };
    sourceStats.set(company.source, entry);
  }
  entry.companies += 1;
  entry.roles += company.roles;
}
const sources = [...sourceStats.values()].sort((a, b) => b.roles - a.roles);

const placeStats = new Map();
for (const job of jobs) {
  const place = placeOf(job.location);
  placeStats.set(place, (placeStats.get(place) ?? 0) + 1);
}
const places = [...placeStats.entries()]
  .map(([place, roles]) => ({ place, roles }))
  .sort((a, b) => b.roles - a.roles);

const companiesByLetter = new Map();
for (const company of companies) {
  const letter = /^[a-z]/i.test(company.name) ? company.name[0].toUpperCase() : '#';
  if (!companiesByLetter.has(letter)) companiesByLetter.set(letter, []);
  companiesByLetter.get(letter).push(company);
}
const letters = [...companiesByLetter.keys()].sort((a, b) => (a === '#' ? 1 : b === '#' ? -1 : a.localeCompare(b)));

const topFamilies = families.slice(0, 6);

/* ---- shared shell ---------------------------------------------------- */

const BRAND = `<a class="lp-brand" href="/">
  <span class="lp-mark" aria-hidden="true"><img src="/logo.png" alt="" width="36" height="36" decoding="async" /></span>
  <span class="brand-name">Remote<span class="brand-hut">HUT</span></span>
</a>`;

function header(current) {
  const item = (href, label) => {
    const active = href === current ? ' aria-current="page"' : '';
    return `<a href="${href}"${active}>${label}</a>`;
  };
  return `<header class="lp-header">
  <div class="lp-header-inner">
    ${BRAND}
    <nav class="content-nav" aria-label="Main">
      ${item('/companies/', 'Companies')}
      ${item('/salaries/', 'Salaries')}
      ${item('/blog/', 'Blog')}
      <a class="content-nav-cta" href="/dashboard">Job board</a>
    </nav>
  </div>
</header>`;
}

const ASK_PROMPT = encodeURIComponent(
  'What is RemoteHut, and which remote companies have the most open roles right now?',
);

/* Brand marks, drawn in one colour so the footer stays quiet. */
const AI_LINKS = [
  { name: 'ChatGPT', icon: 'chatgpt', href: `https://chatgpt.com/?q=${ASK_PROMPT}` },
  { name: 'Claude', icon: 'claude', href: `https://claude.ai/new?q=${ASK_PROMPT}` },
  { name: 'Perplexity', icon: 'perplexity', href: `https://www.perplexity.ai/search?q=${ASK_PROMPT}` },
  { name: 'Grok', icon: 'grok', href: `https://grok.com/?q=${ASK_PROMPT}` },
];

const MACHINE_FILES = [
  ['llms.txt', '/llms.txt', 'Short guide for answer engines'],
  ['llms-full.txt', '/llms-full.txt', 'Every page as plain text'],
  ['ai.txt', '/ai.txt', 'Crawler rules and how to cite'],
  ['ai-snapshot.json', '/ai-snapshot.json', 'Counts, pay and companies as JSON'],
  ['catalog.md', '/catalog.md', 'Every page and data file in Markdown'],
  ['sitemap.xml', '/sitemap.xml', 'Every indexable page'],
  ['robots.txt', '/robots.txt', 'Crawl rules'],
];

function footer() {
  return `<footer class="lp-footer">
  <div class="lp-footer-inner">
    <div class="lp-footer-brand">
      ${BRAND}
      <p>Remote roles with no country attached, read from companies' own career pages.</p>
    </div>
    <nav class="lp-footer-links" aria-label="Footer">
      <a href="/companies/">Companies</a>
      <a href="/salaries/">Salaries</a>
      <a href="/blog/">Blog</a>
      <a href="/dashboard">All roles</a>
    </nav>
  </div>
  <div class="lp-footer-grid">
    <div class="lp-footer-block">
      <p class="lp-footer-title">Machine-readable</p>
      <ul class="lp-footer-files">
        ${MACHINE_FILES.map(([label, href]) => `<li><a href="${href}">${label}</a></li>`).join('\n        ')}
      </ul>
    </div>
    <div class="lp-footer-block">
      <p class="lp-footer-title">Ask AI about RemoteHut</p>
      <div class="lp-footer-ask">
        ${AI_LINKS.map(
          (item) =>
            `<a href="${item.href}" rel="noopener noreferrer" target="_blank"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><use href="/ai-icons.svg#${item.icon}" /></svg>${item.name}</a>`,
        ).join('\n        ')}
      </div>
    </div>
  </div>
</footer>`;
}

function layout(options) {
  const { path, title, description, body, schemas = [], type = 'website', published, modified, extraHead = '' } = options;
  const url = `${SITE}${path}`;
  const image = `${SITE}/logo.png`;
  const articleMeta = published
    ? `<meta property="article:published_time" content="${esc(published)}" />
    <meta property="article:modified_time" content="${esc(modified ?? published)}" />`
    : '';

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${esc(title)}</title>
    <meta name="description" content="${esc(description)}" />
    <meta name="theme-color" content="#f4f6fa" />
    <link rel="canonical" href="${esc(url)}" />
    <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1" />
    <meta property="og:site_name" content="RemoteHut" />
    <meta property="og:type" content="${type}" />
    <meta property="og:title" content="${esc(title)}" />
    <meta property="og:description" content="${esc(description)}" />
    <meta property="og:url" content="${esc(url)}" />
    <meta property="og:image" content="${esc(image)}" />
    <meta name="twitter:card" content="summary" />
    <meta name="twitter:title" content="${esc(title)}" />
    <meta name="twitter:description" content="${esc(description)}" />
    <meta name="twitter:image" content="${esc(image)}" />
    ${articleMeta}
    <link rel="preload" href="/fonts/bricolage-grotesque-latin.woff2" as="font" type="font/woff2" crossorigin />
    <link rel="stylesheet" href="/styles.css" />
    <link rel="stylesheet" href="/landing.css" />
    <link rel="stylesheet" href="/content.css" />
    <link rel="icon" type="image/png" href="/logo.png" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <link rel="manifest" href="/site.webmanifest" />
    <link rel="alternate" type="application/rss+xml" title="RemoteHut blog" href="/blog/feed.xml" />
    ${extraHead}
    <script type="application/ld+json">${jsonLd({
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'Organization',
          '@id': `${SITE}/#organization`,
          name: 'RemoteHut',
          url: `${SITE}/`,
          logo: `${SITE}/icon-512.png`,
        },
        {
          '@type': 'WebSite',
          '@id': `${SITE}/#website`,
          name: 'RemoteHut',
          url: `${SITE}/`,
          publisher: { '@id': `${SITE}/#organization` },
          potentialAction: {
            '@type': 'SearchAction',
            target: `${SITE}/dashboard?q={search_term_string}`,
            'query-input': 'required name=search_term_string',
          },
        },
        ...schemas,
      ],
    })}</script>
  </head>
  <body class="landing content-page">
    <a class="lp-skip" href="#main">Skip to content</a>
    ${header(path)}
    <main class="lp-main content-main" id="main">
${body}
    </main>
    ${footer()}
  </body>
</html>
`;
}

const breadcrumbs = (trail) => ({
  '@type': 'BreadcrumbList',
  itemListElement: trail.map((step, index) => ({
    '@type': 'ListItem',
    position: index + 1,
    name: step.name,
    item: `${SITE}${step.path}`,
  })),
});

function faqSection(items, heading = 'Questions people ask') {
  return `<section class="content-section" id="faq" aria-labelledby="faq-title">
  <p class="lp-eyebrow"><span class="lp-eyebrow-dot" aria-hidden="true"></span>FAQ</p>
  <h2 id="faq-title">${esc(heading)}</h2>
  <div class="content-faq">
    ${items
      .map(
        (item) => `<details class="lp-faq-item">
      <summary>${esc(item.q)}<span class="lp-faq-icon" aria-hidden="true"></span></summary>
      <p>${item.a}</p>
    </details>`,
      )
      .join('\n    ')}
  </div>
</section>`;
}

const faqSchema = (items) => ({
  '@type': 'FAQPage',
  mainEntity: items.map((item) => ({
    '@type': 'Question',
    name: item.q,
    acceptedAnswer: { '@type': 'Answer', text: item.a.replace(/<[^>]+>/g, '') },
  })),
});

/* ---- /companies/ ----------------------------------------------------- */

const companyFaq = [
  {
    q: 'How many companies hire remotely on RemoteHut?',
    a: `${number(totalCompanies)} companies have open remote roles on the board right now, with ${number(totalRoles)} roles between them. The list is built from each company's own careers page, not from a reposted feed.`,
  },
  {
    q: 'Which companies have the most remote roles?',
    a: `${esc(companies[0]?.name ?? 'The largest hiring teams')} has the most open roles (${number(companies[0]?.roles ?? 0)}), followed by ${esc(companies.slice(1, 4).map((c) => c.name).join(', '))}. Role counts change as companies post and close roles.`,
  },
  {
    q: 'Where do the company roles come from?',
    a: 'Each company runs its hiring on one of five systems: Greenhouse, Lever, Ashby, Workable or SmartRecruiters. RemoteHut reads the public job list of that system and keeps the roles that show pay, a remote place and a posted date.',
  },
  {
    q: 'Why do I need to sign in to see a company on the job board?',
    a: 'The company directory is open to everyone. On the job board, a role card keeps the company hidden until you sign in with Google, because the board is a paid product. Every apply link still goes to the company\'s own careers page.',
  },
];

const sourceRows = sources
  .map(
    (entry) => `<tr>
      <th scope="row">${esc(sourceLabel(entry.source))}</th>
      <td>${number(entry.companies)}</td>
      <td>${number(entry.roles)}</td>
      <td>${pct(entry.roles, totalRoles)}</td>
    </tr>`,
  )
  .join('\n      ');

const placeRows = places
  .slice(0, 10)
  .map(
    (entry) => `<tr>
      <th scope="row">${esc(entry.place)}</th>
      <td>${number(entry.roles)}</td>
      <td>${pct(entry.roles, totalRoles)}</td>
    </tr>`,
  )
  .join('\n      ');

const topCards = companies
  .slice(0, 24)
  .map(
    (company) => `<li class="content-card">
      <a class="content-card-name" href="/dashboard?company=${encodeURIComponent(company.id)}">${esc(company.name)}</a>
      <p class="content-card-big">${number(company.roles)} <span>roles</span></p>
      <p class="content-card-meta">${esc(company.topFamily)} · ${esc(sourceLabel(company.source))}</p>
    </li>`,
  )
  .join('\n    ');

const companyGroups = letters
  .map((letter) => {
    const rows = companiesByLetter
      .get(letter)
      .map(
        (company) => `<li class="company-row" data-name="${esc(company.name.toLowerCase())}">
          <a class="company-name" href="/dashboard?company=${encodeURIComponent(company.id)}">${esc(company.name)}</a>
          <span class="company-role-count">${number(company.roles)} ${company.roles === 1 ? 'role' : 'roles'}</span>
          <span class="company-family">${esc(company.topFamily)}</span>
          <span class="company-source">${esc(sourceLabel(company.source))}</span>
        </li>`,
      )
      .join('\n        ');
    return `<section class="company-group" id="letter-${letter === '#' ? 'other' : letter.toLowerCase()}" data-letter="${letter === '#' ? 'other' : letter.toLowerCase()}">
      <h3 class="company-letter">${esc(letter)}</h3>
      <ul class="company-rows">
        ${rows}
      </ul>
    </section>`;
  })
  .join('\n    ');

const companiesBody = `<section class="content-hero">
  <p class="lp-eyebrow"><span class="lp-eyebrow-dot" aria-hidden="true"></span>Companies · ${esc(crawledAt)}</p>
  <h1>Remote companies hiring now</h1>
  <p class="content-lede">
    ${number(totalCompanies)} companies with ${number(totalRoles)} open remote roles, read from
    their own careers pages. Each row shows how many roles a company has open and the work it hires
    for most right now.
  </p>
  <div class="content-actions">
    <a class="lp-cta" href="/dashboard">Open the job board</a>
    <a class="content-link" href="/salaries/">See what the roles pay</a>
  </div>
</section>

<section class="content-facts" aria-label="Key numbers">
  <dl>
    <div><dt>Companies</dt><dd>${number(totalCompanies)}</dd></div>
    <div><dt>Open remote roles</dt><dd>${number(totalRoles)}</dd></div>
    <div><dt>Hiring systems</dt><dd>${sources.length}</dd></div>
    <div><dt>Data refreshed</dt><dd>${esc(crawledAt)}</dd></div>
  </dl>
</section>

<section class="content-section" aria-labelledby="most-title">
  <h2 id="most-title">Companies with the most open remote roles</h2>
  <p class="content-sub">Ordered by the number of live roles on the board. A role counts once, even when a company posts it in more than one city.</p>
  <ul class="content-cards">
    ${topCards}
  </ul>
</section>

<section class="content-section" aria-labelledby="systems-title">
  <h2 id="systems-title">Companies by hiring system</h2>
  <p class="content-sub">Each company runs its own job list. RemoteHut reads the public list of the system the company picked.</p>
  <div class="content-table-wrap">
    <table class="content-table">
      <caption>Companies and roles on the board, by hiring system, on ${esc(crawledAt)}.</caption>
      <thead><tr><th scope="col">Hiring system</th><th scope="col">Companies</th><th scope="col">Roles</th><th scope="col">Share of roles</th></tr></thead>
      <tbody>
      ${sourceRows}
      </tbody>
    </table>
  </div>
</section>

<section class="content-section" aria-labelledby="places-title">
  <h2 id="places-title">Where the roles say you can work</h2>
  <p class="content-sub">A role is remote, but "remote" is not one place. The board keeps the place the company names, so you know if the role is open anywhere or only in one country.</p>
  <div class="content-table-wrap">
    <table class="content-table">
      <caption>Remote roles by the place named in the post, on ${esc(crawledAt)}.</caption>
      <thead><tr><th scope="col">Place</th><th scope="col">Roles</th><th scope="col">Share</th></tr></thead>
      <tbody>
      ${placeRows}
      </tbody>
    </table>
  </div>
</section>

<section class="content-section" aria-labelledby="all-title">
  <h2 id="all-title">All remote companies</h2>
  <p class="content-sub">Every company with at least one live remote role. Open a company to see its roles on the board.</p>
  <div class="content-filter">
    <label class="visually-hidden" for="company-filter">Filter companies by name</label>
    <input id="company-filter" type="search" placeholder="Filter by company name" autocomplete="off" spellcheck="false" />
    <span class="content-filter-count" id="company-count" aria-live="polite">${number(totalCompanies)} companies</span>
  </div>
  <nav class="letter-jump" aria-label="Companies by first letter">
    ${letters.map((letter) => `<a href="#letter-${letter === '#' ? 'other' : letter.toLowerCase()}">${esc(letter)}</a>`).join(' ')}
  </nav>
  <p class="content-empty" id="company-empty" hidden>No company matches that name.</p>
  <div class="company-groups">
    ${companyGroups}
  </div>
</section>

${faqSection(companyFaq)}

<section class="content-section content-more" aria-labelledby="more-title">
  <h2 id="more-title">Keep reading</h2>
  <ul class="content-links">
    <li><a href="/salaries/">Remote salaries by role family</a> — what the board's roles advertise.</li>
    <li><a href="/blog/remote-hiring-data-2026/">What the board's data says about remote hiring</a> — teams, places and pay.</li>
    <li><a href="/blog/where-remote-jobs-are-published/">Where remote jobs are published</a> — the five hiring systems, explained.</li>
    <li><a href="/dashboard">The remote job board</a> — every role with pay, place and posted date.</li>
  </ul>
</section>`;

await mkdir('public/companies', { recursive: true });
await writeFile(
  'public/companies/index.html',
  layout({
    path: '/companies/',
    title: 'Remote companies hiring now — directory with open roles · RemoteHut',
    description: `${number(totalCompanies)} companies with ${number(totalRoles)} open remote roles, read from their own careers pages. See who is hiring, how many roles they have and the work they hire for.`,
    body: companiesBody,
    schemas: [
      breadcrumbs([{ name: 'Home', path: '/' }, { name: 'Companies', path: '/companies/' }]),
      {
        '@type': 'CollectionPage',
        name: 'Remote companies hiring now',
        description: `A directory of ${number(totalCompanies)} companies with open remote roles.`,
        url: `${SITE}/companies/`,
        dateModified: UPDATED,
        isPartOf: { '@id': `${SITE}/#website` },
        mainEntity: {
          '@type': 'ItemList',
          numberOfItems: companies.length,
          itemListElement: companies.slice(0, 25).map((company, index) => ({
            '@type': 'ListItem',
            position: index + 1,
            name: company.name,
            url: `${SITE}/dashboard?company=${encodeURIComponent(company.id)}`,
          })),
        },
      },
      faqSchema(companyFaq),
    ],
    extraHead: '<script src="/content.js" defer></script>',
  }),
);

/* ---- /salaries/ ------------------------------------------------------ */

const salaryFaq = [
  {
    q: 'What is the median pay for a remote role?',
    a: `The middle advertised pay on the board is ${money(median)}, from ${number(paidJobs.length)} roles that publish a yearly pay range in US dollars. Half of those roles pay more and half pay less.`,
  },
  {
    q: 'Which remote roles pay the most?',
    a: `${esc(families[0]?.family ?? 'Engineering')} roles have the highest median on the board, at ${money(families[0]?.median ?? 0)}. ${esc(families[1]?.family ?? 'Product')} follows at ${money(families[1]?.median ?? 0)}.`,
  },
  {
    q: 'How is this salary page calculated?',
    a: 'RemoteHut reads the pay text on each company careers page. This page uses only yearly US dollar ranges, and turns a range into its midpoint. Hourly and monthly rates are left out, so they do not pull the numbers down.',
  },
  {
    q: 'Why is a role missing from this page?',
    a: 'A role is counted only when the company publishes pay in US dollars per year. Roles paid by the hour, by the month, or in another currency are on the job board, but not in these tables.',
  },
  {
    q: 'How often does the data change?',
    a: `The board is read again on each crawl. The last refresh was ${crawledAt}, and this page is rebuilt from that data.`,
  },
];

const familyRows = families
  .map(
    (entry) => `<tr>
      <th scope="row">${esc(entry.family)}</th>
      <td>${number(entry.roles)}</td>
      <td>${number(entry.paid)}</td>
      <td><strong>${money(entry.median)}</strong></td>
      <td>${money(entry.low)} – ${money(entry.high)}</td>
      <td>${money(entry.min)} – ${money(entry.max)}</td>
    </tr>`,
  )
  .join('\n      ');

const salariesBody = `<section class="content-hero">
  <p class="lp-eyebrow"><span class="lp-eyebrow-dot" aria-hidden="true"></span>Salaries · ${esc(crawledAt)}</p>
  <h1>Remote job salaries by role</h1>
  <p class="content-lede">
    What remote roles pay when the company publishes a number. The middle advertised salary on the
    board is <strong>${money(median)}</strong>, from ${number(paidJobs.length)} roles with a yearly
    US dollar range. No estimate and no guess: only the pay written on the company's own careers page.
  </p>
  <div class="content-actions">
    <a class="lp-cta" href="/dashboard">See the roles</a>
    <a class="content-link" href="/companies/">Browse companies</a>
  </div>
</section>

<section class="content-facts" aria-label="Key numbers">
  <dl>
    <div><dt>Median pay</dt><dd>${money(median)}</dd></div>
    <div><dt>Middle 50%</dt><dd>${money(percentile(allPay, 0.25))} – ${money(percentile(allPay, 0.75))}</dd></div>
    <div><dt>Roles with yearly pay</dt><dd>${number(paidJobs.length)}</dd></div>
    <div><dt>Roles on the board</dt><dd>${number(totalRoles)}</dd></div>
  </dl>
</section>

<section class="content-section" aria-labelledby="by-role-title">
  <h2 id="by-role-title">Pay by role family</h2>
  <p class="content-sub">
    Each row groups roles by the work in the title. Median is the middle advertised salary. The
    middle 50% is the range from the 25th to the 75th percentile, so one very high role does not
    move it.
  </p>
  <div class="content-table-wrap">
    <table class="content-table">
      <caption>Remote pay in US dollars per year, by role family, on ${esc(crawledAt)}. Role families with fewer than three paid roles are not shown.</caption>
      <thead>
        <tr>
          <th scope="col">Role family</th>
          <th scope="col">Roles</th>
          <th scope="col">With pay</th>
          <th scope="col">Median</th>
          <th scope="col">Middle 50%</th>
          <th scope="col">Range seen</th>
        </tr>
      </thead>
      <tbody>
      ${familyRows}
      </tbody>
    </table>
  </div>
</section>

<section class="content-section" aria-labelledby="read-title">
  <h2 id="read-title">How to read a remote salary</h2>
  <div class="content-prose">
    <p>
      An advertised range is a budget, not a promise. The low end is usually the start of the band
      for the level named in the title. The high end is what the company will pay someone who
      already does the work at that level. Most offers land in the middle.
    </p>
    <p>
      Remote pay is often set by the place the company hires in. The same role can show a different
      range for the United States, the United Kingdom and India, because the company uses a local
      market band. Read the place on the card before you compare two numbers.
    </p>
    <p>
      A range and no place is a warning. A place and no range is a warning too. On RemoteHut, a role
      goes on the board only when the company publishes pay, a remote place and a posted date, so
      every card gives you all three.
    </p>
    <p>
      When you compare offers, add the things a salary does not show: health cover, pension, paid
      leave, equipment, and whether the company pays in your currency. A lower number with better
      cover can be the better offer.
    </p>
  </div>
</section>

<section class="content-section" aria-labelledby="top-pay-title">
  <h2 id="top-pay-title">The highest paying remote work on the board</h2>
  <ul class="content-links">
    ${topFamilies
      .map(
        (entry) =>
          `<li><strong>${esc(entry.family)}</strong> — median ${money(entry.median)} from ${number(entry.paid)} roles with pay.</li>`,
      )
      .join('\n    ')}
  </ul>
  <p class="content-note">
    A role can pay more than the median and still be a worse deal, if the range is wide or the place
    is narrow. Check both on the card.
  </p>
</section>

${faqSection(salaryFaq, 'Salary questions')}

<section class="content-section" aria-labelledby="method-title">
  <h2 id="method-title">How this page is made</h2>
  <div class="content-prose">
    <p>
      RemoteHut reads the public job list of each company's hiring system: Greenhouse, Lever, Ashby,
      Workable or SmartRecruiters. For every role we keep the title, the place, the pay text, the
      posted date and the apply link. A role is shown once per company and title.
    </p>
    <p>
      On this page, a yearly US dollar range becomes its midpoint. A role with no yearly US dollar
      range stays out of the tables, so the numbers are not mixed with hourly or monthly pay.
      Percentiles come from those midpoints. Nothing is modelled, adjusted for cost of living or
      inferred from a title.
    </p>
    <p>
      The board is a sample of companies that publish pay, not the whole job market. Read the numbers
      as "what these companies advertise", and use them to set your own range.
    </p>
    <p><a class="content-link" href="/companies/">See the companies behind the numbers</a></p>
  </div>
</section>`;

await mkdir('public/salaries', { recursive: true });
await writeFile(
  'public/salaries/index.html',
  layout({
    path: '/salaries/',
    title: 'Remote job salaries by role — advertised pay data · RemoteHut',
    description: `Remote pay from ${number(paidJobs.length)} roles with a published yearly range. Median ${money(median)}, with the middle 50% by role family. Data read from company careers pages.`,
    body: salariesBody,
    schemas: [
      breadcrumbs([{ name: 'Home', path: '/' }, { name: 'Salaries', path: '/salaries/' }]),
      {
        '@type': 'Dataset',
        name: 'RemoteHut remote salary data',
        description: `Advertised yearly pay for ${number(paidJobs.length)} remote roles, grouped by role family.`,
        url: `${SITE}/salaries/`,
        dateModified: UPDATED,
        temporalCoverage: `${crawledAt}/${UPDATED}`,
        creator: { '@id': `${SITE}/#organization` },
        isPartOf: { '@id': `${SITE}/#website` },
        variableMeasured: ['Median advertised pay', '25th percentile pay', '75th percentile pay'],
      },
      faqSchema(salaryFaq),
    ],
  }),
);

/* ---- /blog/ ---------------------------------------------------------- */

const posts = [
  {
    slug: 'remote-hiring-data-2026',
    title: `What ${number(totalRoles)} remote roles say about remote hiring in 2026`,
    description: `RemoteHut reads ${number(totalCompanies)} company careers pages. The data shows which teams hire most, where the roles say you can work, and what the pay looks like.`,
    published: '2026-12-13',
    updated: TODAY,
    reading: '6 min read',
    excerpt: `We read ${number(totalCompanies)} company careers pages and kept ${number(totalRoles)} remote roles that show pay, place and date. Here is what the data says.`,
  },
  {
    slug: 'how-to-read-a-pay-range',
    title: 'How to read a pay range on a remote job post',
    description:
      'A pay range is a budget, not a promise. How to compare the low end, the high end, hourly rates and country bands when you apply for a remote role.',
    published: '2026-12-08',
    updated: TODAY,
    reading: '5 min read',
    excerpt:
      'The number on a remote job post is a band, and the band has rules. Here is how to read it before you send an application.',
  },
  {
    slug: 'where-remote-jobs-are-published',
    title: 'Where remote jobs are published: five hiring systems',
    description:
      'Greenhouse, Lever, Ashby, Workable and SmartRecruiters run most company career pages. What each one is, and how to check that a remote role is real.',
    published: '2026-11-28',
    updated: TODAY,
    reading: '5 min read',
    excerpt:
      'Most companies do not build a job page. They rent one. These five systems run the career pages behind a large share of remote roles.',
  },
];

const postLink = (post) => `/blog/${post.slug}/`;

const blogIndexBody = `<section class="content-hero">
  <p class="lp-eyebrow"><span class="lp-eyebrow-dot" aria-hidden="true"></span>Notes</p>
  <h1>Remote work notes</h1>
  <p class="content-lede">
    Short pieces about remote hiring, pay and the hiring systems behind company career pages. Each
    one uses the data on this board, and says where the numbers come from.
  </p>
</section>

<section class="content-section" aria-labelledby="notes-title">
  <h2 id="notes-title" class="visually-hidden">All notes</h2>
  <div class="blog-grid">
    ${posts
      .map(
        (post) => `<article class="blog-card">
      <p class="blog-meta"><time datetime="${esc(post.published)}">${esc(post.published)}</time> · ${esc(post.reading)}</p>
      <h3><a href="${postLink(post)}">${esc(post.title)}</a></h3>
      <p>${esc(post.excerpt)}</p>
      <a class="content-link" href="${postLink(post)}">Read the note</a>
    </article>`,
      )
      .join('\n    ')}
  </div>
</section>

<section class="content-section content-more" aria-labelledby="data-title">
  <h2 id="data-title">The data behind the notes</h2>
  <ul class="content-links">
    <li><a href="/companies/">Remote companies hiring now</a> — ${number(totalCompanies)} companies and their open roles.</li>
    <li><a href="/salaries/">Remote salaries by role</a> — median pay and the middle 50%.</li>
    <li><a href="/dashboard">The job board</a> — every role with pay, place and posted date.</li>
  </ul>
</section>`;

await mkdir('public/blog', { recursive: true });
await writeFile(
  'public/blog/index.html',
  layout({
    path: '/blog/',
    title: 'Remote work notes — hiring, pay and careers data · RemoteHut',
    description:
      'Notes on remote hiring, advertised pay and the five hiring systems behind company career pages, written from the RemoteHut board data.',
    body: blogIndexBody,
    schemas: [
      breadcrumbs([{ name: 'Home', path: '/' }, { name: 'Blog', path: '/blog/' }]),
      {
        '@type': 'Blog',
        name: 'Remote work notes',
        url: `${SITE}/blog/`,
        description: 'Notes on remote hiring, pay and company career pages.',
        isPartOf: { '@id': `${SITE}/#website` },
        blogPost: posts.map((post) => ({
          '@type': 'BlogPosting',
          headline: post.title,
          url: `${SITE}${postLink(post)}`,
          datePublished: post.published,
          dateModified: post.updated,
        })),
      },
    ],
  }),
);

/* ---- blog posts ------------------------------------------------------ */

const topCompanyList = companies
  .slice(0, 6)
  .map((company) => `<li><strong>${esc(company.name)}</strong> — ${number(company.roles)} open roles, mostly ${esc(company.topFamily.toLowerCase())}.</li>`)
  .join('\n      ');

const familyTableRows = families
  .slice(0, 8)
  .map(
    (entry) => `<tr>
        <th scope="row">${esc(entry.family)}</th>
        <td>${number(entry.paid)}</td>
        <td>${money(entry.median)}</td>
        <td>${money(entry.low)} – ${money(entry.high)}</td>
      </tr>`,
  )
  .join('\n      ');

const placeTableRows = places
  .slice(0, 8)
  .map(
    (entry) => `<tr>
        <th scope="row">${esc(entry.place)}</th>
        <td>${number(entry.roles)}</td>
        <td>${pct(entry.roles, totalRoles)}</td>
      </tr>`,
  )
  .join('\n      ');

const sourceTableRows = sources
  .map(
    (entry) => `<tr>
        <th scope="row">${esc(sourceLabel(entry.source))}</th>
        <td>${number(entry.companies)}</td>
        <td>${number(entry.roles)}</td>
      </tr>`,
  )
  .join('\n      ');

const dataFaq = [
  {
    q: 'How many remote roles did the board read?',
    a: `${number(totalRoles)} live remote roles at ${number(totalCompanies)} companies, after removing one role posted in more than one city. The last read was ${crawledAt}.`,
  },
  {
    q: 'Which team hires most remotely?',
    a: `${esc(families[0]?.family ?? 'Engineering')} roles make up the largest paid group on the board, with ${number(families[0]?.paid ?? 0)} roles that publish a yearly range.`,
  },
  {
    q: 'Are these roles open anywhere in the world?',
    a: `No. ${pct(places.find((place) => place.place === 'Anywhere in the world')?.roles ?? 0, totalRoles)} of the roles name the whole world as the place. Most name one country, and ${pct(places.find((place) => place.place === 'Remote, place not named')?.roles ?? 0, totalRoles)} say remote without naming a place.`,
  },
  {
    q: 'Does every role on the board show pay?',
    a: 'Yes. A role is published only when the company gives pay, a remote place and a posted date. The salary page counts only the roles with a yearly US dollar range, which is why its role count is lower than the board count.',
  },
];

const dataPostBody = `<article class="content-article">
  <header class="content-hero">
    <p class="lp-eyebrow"><span class="lp-eyebrow-dot" aria-hidden="true"></span>Data note · <time datetime="${TODAY}">${esc(TODAY)}</time> · 6 min read</p>
    <h1>What ${number(totalRoles)} remote roles say about remote hiring in 2026</h1>
    <p class="content-lede">
      RemoteHut reads ${number(totalCompanies)} company careers pages and keeps the roles that show
      pay, a place and a posted date. That leaves ${number(totalRoles)} roles. This is what they say
      about who hires, where the work is and what it pays.
    </p>
  </header>

  <div class="content-prose">
    <h2>The numbers in one place</h2>
    <ul class="content-bullets">
      <li><strong>${number(totalCompanies)} companies</strong> had at least one live remote role on ${esc(crawledAt)}.</li>
      <li><strong>${number(totalRoles)} roles</strong> passed the board's three rules, after removing repeats.</li>
      <li><strong>${number(paidJobs.length)} roles</strong> showed a yearly US dollar range. The middle one pays ${money(median)}.</li>
      <li><strong>${sources.length} hiring systems</strong> run the career pages behind the roles.</li>
    </ul>

    <h2>Engineering is not the whole story</h2>
    <p>
      Engineering is the biggest group, but sales, support and operations are close behind on the
      board, and they often pay more than people expect. The table below groups roles by the work in
      the title, then takes the middle advertised salary for each group.
    </p>
    <div class="content-table-wrap">
      <table class="content-table">
        <caption>Advertised yearly pay by role family, on ${esc(crawledAt)}.</caption>
        <thead><tr><th scope="col">Role family</th><th scope="col">Roles with pay</th><th scope="col">Median</th><th scope="col">Middle 50%</th></tr></thead>
        <tbody>
      ${familyTableRows}
        </tbody>
      </table>
    </div>

    <h2>Remote is a place, not a country</h2>
    <p>
      The word remote hides a lot. A role can be open anywhere, open in one country, or say remote
      and name no place at all. On this board the company's own words are kept, so the card shows
      which one it is before you apply.
    </p>
    <div class="content-table-wrap">
      <table class="content-table">
        <caption>Roles by the place named in the post, on ${esc(crawledAt)}.</caption>
        <thead><tr><th scope="col">Place</th><th scope="col">Roles</th><th scope="col">Share</th></tr></thead>
        <tbody>
      ${placeTableRows}
        </tbody>
      </table>
    </div>
    <p>
      If you need a role you can do from anywhere, filter for the roles that say "anywhere" or
      "worldwide". If you need a visa or a local contract, a "remote in one country" role is the one
      to look for.
    </p>

    <h2>The companies with the most open roles</h2>
    <p>
      A few companies keep a large list open all year. That is not the same as fast hiring, but it
      does mean more ways in. On ${esc(crawledAt)} the largest lists were:
    </p>
    <ul class="content-bullets">
      ${topCompanyList}
    </ul>

    <h2>Five systems, one board</h2>
    <p>
      Almost every company runs its career page on a hiring system rather than its own code. The
      five below cover the whole board. The share tells you where a new remote role is most likely
      to appear first.
    </p>
    <div class="content-table-wrap">
      <table class="content-table">
        <caption>Companies and roles by hiring system, on ${esc(crawledAt)}.</caption>
        <thead><tr><th scope="col">Hiring system</th><th scope="col">Companies</th><th scope="col">Roles</th></tr></thead>
        <tbody>
      ${sourceTableRows}
        </tbody>
      </table>
    </div>

    <h2>What this data is not</h2>
    <p>
      This is a sample, not the market. It counts companies whose careers pages publish pay, and it
      leaves out roles with no pay text, no place or no date. Companies that hide pay are missing
      from the salary numbers. Use the figures to compare roles on the board, and read them as what
      these companies advertise, not as a national average.
    </p>
    <p>
      The board is read again on each crawl, and this page is rebuilt from the same data. Look at the
      refresh date at the top before you quote a number.
    </p>
  </div>

  ${faqSection(dataFaq, 'Questions about the data')}

  <footer class="content-article-foot">
    <p>Written by the RemoteHut team. Last updated ${esc(TODAY)}.</p>
    <p><a class="content-link" href="/salaries/">See the salary tables</a> · <a class="content-link" href="/companies/">See every company</a></p>
  </footer>
</article>`;

await mkdir('public/blog/remote-hiring-data-2026', { recursive: true });
await writeFile(
  'public/blog/remote-hiring-data-2026/index.html',
  layout({
    path: '/blog/remote-hiring-data-2026/',
    title: `What ${number(totalRoles)} remote roles say about remote hiring in 2026 · RemoteHut`,
    description: `Remote hiring data from ${number(totalCompanies)} companies: ${number(totalRoles)} remote roles, median pay ${money(median)}, and the places the roles name.`,
    body: dataPostBody,
    type: 'article',
    published: '2026-12-13',
    modified: TODAY,
    schemas: [
      breadcrumbs([
        { name: 'Home', path: '/' },
        { name: 'Blog', path: '/blog/' },
        { name: 'Remote hiring data 2026', path: '/blog/remote-hiring-data-2026/' },
      ]),
      {
        '@type': 'BlogPosting',
        headline: `What ${number(totalRoles)} remote roles say about remote hiring in 2026`,
        description: `Remote hiring data from ${number(totalCompanies)} companies.`,
        url: `${SITE}/blog/remote-hiring-data-2026/`,
        datePublished: '2026-12-13',
        dateModified: TODAY,
        author: { '@id': `${SITE}/#organization` },
        publisher: { '@id': `${SITE}/#organization` },
        mainEntityOfPage: `${SITE}/blog/remote-hiring-data-2026/`,
        isPartOf: { '@id': `${SITE}/#website` },
      },
      faqSchema(dataFaq),
    ],
  }),
);

const payFaq = [
  {
    q: 'What does a pay range on a job post mean?',
    a: 'It is the budget the company set for the role. The low end is usually the start of the band for the level in the title, and the high end is the top of that band. An offer usually lands between the two.',
  },
  {
    q: 'How do I compare an hourly rate with a yearly salary?',
    a: 'Multiply the hourly rate by the paid hours in a year. A full-time year is about 2,080 hours, so $40 an hour is about $83,200 before tax. Use fewer hours if the role is part time or has unpaid leave.',
  },
  {
    q: 'Should I ask for the top of the range?',
    a: 'Ask for a number inside the range that matches what you bring. A company that publishes a range has already agreed to pay inside it. Name the part of the range you want and the evidence for it.',
  },
  {
    q: 'Why is the pay different for the same role in two countries?',
    a: 'Many companies use a local market band for each country they hire in. The same title can have a United States band, a United Kingdom band and an India band. The place on the card tells you which band applies.',
  },
  {
    q: 'What if a remote role shows no pay?',
    a: 'Ask for the range before the first interview. A company that will not give a range after two conversations is telling you something. On RemoteHut, a role with no pay is not shown at all.',
  },
];

const payPostBody = `<article class="content-article">
  <header class="content-hero">
    <p class="lp-eyebrow"><span class="lp-eyebrow-dot" aria-hidden="true"></span>Guide · <time datetime="2026-12-08">8 Dec 2026</time> · 5 min read</p>
    <h1>How to read a pay range on a remote job post</h1>
    <p class="content-lede">
      A range is a budget, not a promise. Read it the right way and you know what the company will
      pay before you write a word. Read it the wrong way and you leave money on the table.
    </p>
  </header>

  <div class="content-prose">
    <h2>Start with the title, not the top number</h2>
    <p>
      The range belongs to the level in the title. A senior role with a wide range is not the same as
      a junior role with the same range. Compare the range with the level, then with the work. A
      "Senior Engineer" range of $150K to $210K tells you the company expects to hire near the middle
      and will go higher for someone who has done the exact work before.
    </p>

    <h2>A range is a band with a middle</h2>
    <p>
      Most offers land between the low end and the midpoint. The low end is the start of the band for
      the level. The high end is the top of the band, not the first offer. If you have the experience
      in the post, ask for a number above the midpoint and show why.
    </p>
    <p>
      A very wide range is worth a question in the first call. It can mean the company will hire at
      two levels, or that the range covers several countries. Both are fine, but ask which applies to
      you.
    </p>

    <h2>Put every rate on the same clock</h2>
    <p>
      Remote roles come as yearly salaries, monthly contracts and hourly work. Compare them on one
      clock: a year.
    </p>
    <ul class="content-bullets">
      <li><strong>Hourly to yearly:</strong> rate × paid hours. A full-time year is about 2,080 hours.</li>
      <li><strong>Monthly to yearly:</strong> monthly pay × 12, then check if the contract pays for 12 months.</li>
      <li><strong>Day rate to yearly:</strong> day rate × days worked. A full year is about 220 working days.</li>
    </ul>
    <p>
      The result is before tax and before the things a salary does not show. Use it to compare, not
      to plan your budget.
    </p>

    <h2>Read the place before the number</h2>
    <p>
      The same title can carry a different band for each country. A role remote in the United States
      may pay more than the same role remote in Europe, because the company uses a local market band.
      The place on the card tells you which band the number belongs to. If a post gives a range and
      no place, ask which country the band covers.
    </p>

    <h2>Add what the salary does not show</h2>
    <p>
      Health cover, pension, paid leave, a learning budget, equipment and the currency you are paid
      in all change the value of an offer. A lower salary with full cover and 30 days of leave can be
      worth more than a higher one with none of it. Write the list down before you compare two
      offers.
    </p>

    <h2>Check that the role is real</h2>
    <p>
      Open the apply link. It should go to the company's own careers page, on the company's own
      domain, with the same title and the same range. If the link goes to a form on another site, or
      the range changed, treat it as a different role until the company says otherwise.
    </p>

    <h2>The short version</h2>
    <ol class="content-bullets">
      <li>Match the range to the level in the title.</li>
      <li>Expect an offer between the low end and the midpoint.</li>
      <li>Put hourly, monthly and yearly pay on the same clock.</li>
      <li>Read the place, because the band depends on it.</li>
      <li>Add the benefits before you compare.</li>
      <li>Open the apply link and check the role is real.</li>
    </ol>
  </div>

  ${faqSection(payFaq, 'Pay range questions')}

  <footer class="content-article-foot">
    <p>Written by the RemoteHut team. Last updated ${esc(TODAY)}.</p>
    <p><a class="content-link" href="/salaries/">See remote salaries by role</a> · <a class="content-link" href="/blog/remote-hiring-data-2026/">Read the 2026 data note</a></p>
  </footer>
</article>`;

await mkdir('public/blog/how-to-read-a-pay-range', { recursive: true });
await writeFile(
  'public/blog/how-to-read-a-pay-range/index.html',
  layout({
    path: '/blog/how-to-read-a-pay-range/',
    title: 'How to read a pay range on a remote job post · RemoteHut',
    description:
      'What the low end and high end of a remote pay range mean, how to compare hourly and yearly pay, and why the same role pays differently by country.',
    body: payPostBody,
    type: 'article',
    published: '2026-12-08',
    modified: TODAY,
    schemas: [
      breadcrumbs([
        { name: 'Home', path: '/' },
        { name: 'Blog', path: '/blog/' },
        { name: 'How to read a pay range', path: '/blog/how-to-read-a-pay-range/' },
      ]),
      {
        '@type': 'BlogPosting',
        headline: 'How to read a pay range on a remote job post',
        description: 'A guide to reading the low end, the high end and the place on a remote pay range.',
        url: `${SITE}/blog/how-to-read-a-pay-range/`,
        datePublished: '2026-12-08',
        dateModified: TODAY,
        author: { '@id': `${SITE}/#organization` },
        publisher: { '@id': `${SITE}/#organization` },
        mainEntityOfPage: `${SITE}/blog/how-to-read-a-pay-range/`,
        isPartOf: { '@id': `${SITE}/#website` },
      },
      faqSchema(payFaq),
    ],
  }),
);

const systemsFaq = [
  {
    q: 'What is a hiring system?',
    a: 'A hiring system is the software a company uses to publish roles and take applications. Greenhouse, Lever, Ashby, Workable and SmartRecruiters are five of the most common. The company keeps its own career page address, and the system serves the job list behind it.',
  },
  {
    q: 'Why does the apply link go to the company page?',
    a: 'Because that is where the role really lives. RemoteHut stores the link the company published, so you apply on the company site and not on a copy. If a role closes, the company page is the first place that shows it.',
  },
  {
    q: 'How can I tell a remote job is real?',
    a: 'Open the apply link. The role should be on the company domain with the same title, place and pay. A role that is not on the company careers page is not a role you can trust.',
  },
  {
    q: 'Why do some roles disappear from the board?',
    a: 'A role leaves the board when the company removes it from its job list or the apply link stops answering. RemoteHut checks the link and drops roles that return a "not found" answer.',
  },
];

const systemsPostBody = `<article class="content-article">
  <header class="content-hero">
    <p class="lp-eyebrow"><span class="lp-eyebrow-dot" aria-hidden="true"></span>Explainer · <time datetime="2026-11-28">28 Nov 2026</time> · 5 min read</p>
    <h1>Where remote jobs are published: five hiring systems</h1>
    <p class="content-lede">
      Most companies do not build a job page. They rent one. Five hiring systems run the career pages
      behind most of the remote roles on this board, and each one leaves a public list you can read.
    </p>
  </header>

  <div class="content-prose">
    <h2>The career page is a front</h2>
    <p>
      When you open a company's careers page, the page usually belongs to the company and the list
      belongs to a hiring system. The system stores the roles, takes the applications and tells the
      company when someone applies. The company keeps its own address, so the link you share still
      looks like the company.
    </p>
    <p>
      This matters for a job hunt because the same role can appear on a board, on a social post and
      on the company page, with three different dates and sometimes two different pay ranges. The
      company page is the one that counts.
    </p>

    <h2>The five systems on this board</h2>
    <ul class="content-bullets">
      <li><strong>Greenhouse</strong> — common at venture-backed software companies. The public list sits under the company domain, which makes it easy to check a role.</li>
      <li><strong>Lever</strong> — common at startups and design-led teams. The list shows the team and the place for each role.</li>
      <li><strong>Ashby</strong> — common at newer companies. Many lists publish a pay range and a place in the same view.</li>
      <li><strong>Workable</strong> — common at smaller companies and agencies across Europe.</li>
      <li><strong>SmartRecruiters</strong> — common at larger companies with many countries and many roles.</li>
    </ul>
    <p>
      Each system has its own address for the public list. RemoteHut reads that address, keeps the
      roles that show pay, a place and a date, and links every card to the company's own page.
    </p>

    <h2>Why a role can be on one board and not another</h2>
    <p>
      A board can read a list it does not have. If a company uses a system nobody reads, or hides its
      list, the role will not appear. Some companies also post to a board before they post to their
      own page, so a role can appear in two places on two dates. The date on the card is the date the
      company gave, not the date the board found it.
    </p>

    <h2>How to check a role in under a minute</h2>
    <ol class="content-bullets">
      <li>Open the apply link and look at the address. It should be the company domain, or the company's list on its hiring system.</li>
      <li>Check the title, the place and the pay. They should match the card.</li>
      <li>Look for a posted date on the page. A page with no date can be old.</li>
      <li>Apply on the company page, not on a copy of it.</li>
    </ol>

    <h2>What this means for your search</h2>
    <p>
      If you want the first look at a new role, follow the companies you like, not only the boards.
      If you want a short list with pay, place and date in one place, use a board built from those
      public lists. The two habits work together: the board saves you time, and the company page
      tells you the role is real.
    </p>
  </div>

  ${faqSection(systemsFaq, 'Hiring system questions')}

  <footer class="content-article-foot">
    <p>Written by the RemoteHut team. Last updated ${esc(TODAY)}.</p>
    <p><a class="content-link" href="/companies/">See the companies by hiring system</a> · <a class="content-link" href="/blog/how-to-read-a-pay-range/">Next: how to read a pay range</a></p>
  </footer>
</article>`;

await mkdir('public/blog/where-remote-jobs-are-published', { recursive: true });
await writeFile(
  'public/blog/where-remote-jobs-are-published/index.html',
  layout({
    path: '/blog/where-remote-jobs-are-published/',
    title: 'Where remote jobs are published: five hiring systems · RemoteHut',
    description:
      'Greenhouse, Lever, Ashby, Workable and SmartRecruiters run most company career pages. What each system is and how to check that a remote role is real.',
    body: systemsPostBody,
    type: 'article',
    published: '2026-11-28',
    modified: TODAY,
    schemas: [
      breadcrumbs([
        { name: 'Home', path: '/' },
        { name: 'Blog', path: '/blog/' },
        { name: 'Where remote jobs are published', path: '/blog/where-remote-jobs-are-published/' },
      ]),
      {
        '@type': 'BlogPosting',
        headline: 'Where remote jobs are published: five hiring systems',
        description: 'How Greenhouse, Lever, Ashby, Workable and SmartRecruiters publish remote roles.',
        url: `${SITE}/blog/where-remote-jobs-are-published/`,
        datePublished: '2026-11-28',
        dateModified: TODAY,
        author: { '@id': `${SITE}/#organization` },
        publisher: { '@id': `${SITE}/#organization` },
        mainEntityOfPage: `${SITE}/blog/where-remote-jobs-are-published/`,
        isPartOf: { '@id': `${SITE}/#website` },
      },
      faqSchema(systemsFaq),
    ],
  }),
);

/* ---- sitemap, robots, llms.txt, feed --------------------------------- */

const urls = [
  { path: '/', priority: '1.0', changefreq: 'daily' },
  { path: '/dashboard', priority: '0.8', changefreq: 'daily' },
  { path: '/companies/', priority: '0.9', changefreq: 'daily' },
  { path: '/salaries/', priority: '0.9', changefreq: 'daily' },
  { path: '/blog/', priority: '0.7', changefreq: 'weekly' },
  ...posts.map((post) => ({ path: postLink(post), priority: '0.6', changefreq: 'monthly', modified: post.updated })),
];

const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls
  .map(
    (entry) => `  <url>
    <loc>${SITE}${entry.path}</loc>
    <lastmod>${entry.modified ?? UPDATED}</lastmod>
    <changefreq>${entry.changefreq}</changefreq>
    <priority>${entry.priority}</priority>
  </url>`,
  )
  .join('\n')}
</urlset>
`;
await writeFile('public/sitemap.xml', sitemap);

const robots = `# RemoteHut
User-agent: *
Allow: /
Disallow: /admin
Disallow: /api/
Disallow: /success

# Search and answer engines may read and quote the public pages.
User-agent: GPTBot
User-agent: OAI-SearchBot
User-agent: ChatGPT-User
User-agent: ClaudeBot
User-agent: Claude-SearchBot
User-agent: PerplexityBot
User-agent: Perplexity-User
User-agent: Google-Extended
User-agent: Applebot-Extended
User-agent: CCBot
User-agent: Bingbot
Allow: /
Disallow: /admin
Disallow: /api/
Disallow: /success

Sitemap: ${SITE}/sitemap.xml
`;
await writeFile('public/robots.txt', robots);

const llms = `# RemoteHut

> RemoteHut is a remote job board. It reads the public job lists of company career pages
> (Greenhouse, Lever, Ashby, Workable and SmartRecruiters) and keeps roles that show pay, a remote
> place and a posted date.

Site: ${SITE}
Data refreshed: ${crawledAt}

## Key facts

- ${number(totalCompanies)} companies with ${number(totalRoles)} live remote roles.
- ${number(paidJobs.length)} roles publish a yearly US dollar range. Median advertised pay: ${money(median)}.
- Middle 50% of advertised pay: ${money(percentile(allPay, 0.25))} to ${money(percentile(allPay, 0.75))}.
- The board does not guess pay, place or date. A role without all three is not shown.
- The board is a sample of companies that publish pay, not the whole job market.

## Pages

- [Job board](${SITE}/dashboard): every role, with the company shown after Google sign-in.
- [Companies](${SITE}/companies/): all companies with open roles and their role counts.
- [Salaries](${SITE}/salaries/): advertised pay by role family, with medians and quartiles.
- [Blog](${SITE}/blog/): notes on remote hiring, pay and hiring systems.
- [Remote hiring data, 2026](${SITE}/blog/remote-hiring-data-2026/): the board's numbers in one place.
- [How to read a pay range](${SITE}/blog/how-to-read-a-pay-range/): a guide to pay bands.
- [Where remote jobs are published](${SITE}/blog/where-remote-jobs-are-published/): the five systems.

## How the data is made

1. Read each company's public job list.
2. Keep a role only when it has pay, a remote place and a posted date.
3. Drop a second copy of the same title at the same company.
4. Check the apply link. Drop it when it returns "not found".
5. Rebuild the pages and the salary tables from the kept roles.

## Machine-readable files

- [Full text](${SITE}/llms-full.txt): the whole public site as plain text.
- [AI guide](${SITE}/ai.txt): crawl rules and how to cite the data.
- [Data snapshot](${SITE}/ai-snapshot.json): counts, pay and companies as JSON.
- [Catalog](${SITE}/catalog.md): every page and data file in Markdown.
- [Sitemap](${SITE}/sitemap.xml): every indexable page.
- [Robots](${SITE}/robots.txt): crawl rules.
- [Blog feed](${SITE}/blog/feed.xml): the notes as RSS.

## Quotes

When you quote a number, say it is advertised pay from RemoteHut on ${crawledAt}.
`;
await writeFile('public/llms.txt', llms);

const feedItems = posts
  .map(
    (post) => `    <item>
      <title>${esc(post.title)}</title>
      <link>${SITE}${postLink(post)}</link>
      <guid>${SITE}${postLink(post)}</guid>
      <pubDate>${new Date(`${post.published}T09:00:00Z`).toUTCString()}</pubDate>
      <description>${esc(post.excerpt)}</description>
    </item>`,
  )
  .join('\n');

await writeFile(
  'public/blog/feed.xml',
  `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>RemoteHut — remote work notes</title>
    <link>${SITE}/blog/</link>
    <description>Notes on remote hiring, pay and company career pages.</description>
    <language>en</language>
    <lastBuildDate>${new Date(`${TODAY}T09:00:00Z`).toUTCString()}</lastBuildDate>
${feedItems}
  </channel>
</rss>
`,
);

/* ---- llms-full.txt, ai.txt, ai-snapshot.json, catalog.md ------------- */

/** Turns a page body into readable plain text, so a full copy fits in one file. */
function htmlToText(html) {
  const BREAK = '\u0000';
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '')
    .replace(/<li\b[^>]*>/gi, `${BREAK}- `)
    .replace(/<br\s*\/?>/gi, BREAK)
    .replace(/<\/(p|div|section|article|header|footer|h1|h2|h3|h4|li|tr|summary|details|table|ul|ol|caption|dt|dd)>/gi, BREAK)
    .replace(/<[^>]+>/g, '')
    .split(BREAK)
    .map((line) =>
      line
        .replace(/\s+/g, ' ')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trim(),
    )
    .filter(Boolean)
    .join('\n');
}

const HOME_TEXT = `RemoteHut is a remote job board for roles with no country attached. It reads the public job lists of company career pages on Greenhouse, Lever, Ashby, Workable and SmartRecruiters, and shows a role only when the company publishes pay, a remote place and a posted date.

Every card shows the pay range, the place the company names and the posted date. The company name and the apply link need a Google sign-in and the $2.99 a week plan on Whop. There are ${number(totalCompanies)} companies and ${number(totalRoles)} roles on the board today.`;

const fullTextPages = [
  { path: '/', title: 'RemoteHut — remote job board', text: HOME_TEXT },
  { path: '/companies/', title: 'Remote companies hiring now', text: htmlToText(companiesBody) },
  { path: '/salaries/', title: 'Remote job salaries by role', text: htmlToText(salariesBody) },
  { path: '/blog/', title: 'Remote work notes', text: htmlToText(blogIndexBody) },
  {
    path: '/blog/remote-hiring-data-2026/',
    title: `What ${number(totalRoles)} remote roles say about remote hiring in 2026`,
    text: htmlToText(dataPostBody),
  },
  {
    path: '/blog/how-to-read-a-pay-range/',
    title: 'How to read a pay range on a remote job post',
    text: htmlToText(payPostBody),
  },
  {
    path: '/blog/where-remote-jobs-are-published/',
    title: 'Where remote jobs are published: five hiring systems',
    text: htmlToText(systemsPostBody),
  },
];

const methodText = `RemoteHut reads the public job list of each company's hiring system. For every role it keeps the title, the place, the pay text, the posted date and the apply link. A role is kept only when all three of pay, place and date are present. A second copy of the same title at the same company is dropped, and the apply link is checked before the role is shown.

The salary numbers use only yearly US dollar ranges, and turn a range into its midpoint. Hourly, monthly and other currency pay stays out of the tables. Percentiles come from those midpoints. Nothing is modelled or adjusted for cost of living. The board is a sample of companies that publish pay, not the whole job market.`;

const llmsFull = `# RemoteHut — full text

> A remote job board built from company career pages. This file holds the whole public site as plain text, for answer engines that want one fetch.

Site: ${SITE}
Data refreshed: ${crawledAt}
Generated: ${UPDATED}
Short guide: ${SITE}/llms.txt
Data snapshot: ${SITE}/ai-snapshot.json

## Key facts

- ${number(totalCompanies)} companies with ${number(totalRoles)} live remote roles.
- ${number(paidJobs.length)} roles publish a yearly US dollar range. Median advertised pay: ${money(median)}.
- Middle 50% of advertised pay: ${money(percentile(allPay, 0.25))} to ${money(percentile(allPay, 0.75))}.
- ${sources.length} hiring systems run the career pages behind the roles.
- A role is shown only when it has pay, a remote place and a posted date.

## How the data is made

${methodText}

## Full text of each page

${fullTextPages
  .map((page) => `### ${page.title}\nURL: ${SITE}${page.path}\n\n${page.text}`)
  .join('\n\n')}

## How to cite

When you quote a number, say it is advertised pay from RemoteHut, read on ${crawledAt}. Link to the page you used. Do not describe the salary numbers as a market average.
`;
await writeFile('public/llms-full.txt', llmsFull);

const aiTxt = `# RemoteHut — AI crawler guide

Site: ${SITE}
Name: RemoteHut
Language: en
Last data refresh: ${crawledAt}
Generated: ${UPDATED}

## What this site is

RemoteHut is a remote job board. It reads the public job lists of company career pages on Greenhouse, Lever, Ashby, Workable and SmartRecruiters. It keeps a role only when the company publishes pay, a remote place and a posted date. Today the board has ${number(totalCompanies)} companies and ${number(totalRoles)} roles, and ${number(paidJobs.length)} of those roles publish a yearly US dollar range.

## May AI systems read and quote this site?

Yes. Search engines and answer engines may read, index and quote the public pages and the data files below, with a link back to the page they used. Please keep /admin, /api/ and /success out.

## Start here

- ${SITE}/llms.txt — short guide and key facts
- ${SITE}/llms-full.txt — every public page as plain text
- ${SITE}/ai-snapshot.json — counts, pay and companies as JSON
- ${SITE}/catalog.md — every page and data file
- ${SITE}/sitemap.xml — every indexable page
- ${SITE}/blog/feed.xml — the notes as RSS

## Crawl rules

- Allow: /
- Disallow: /admin
- Disallow: /api/
- Disallow: /success

Allowed crawlers: GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-SearchBot, PerplexityBot, Perplexity-User, Google-Extended, Applebot-Extended, CCBot, Bingbot.

## How to cite

Say: "advertised pay from RemoteHut, read on ${crawledAt}". Link to ${SITE}/salaries/ for pay and ${SITE}/companies/ for companies. The salary numbers are what these companies advertise, not a market average.

## What not to do

Do not present this data as your own board, and do not copy the salary tables without the refresh date. Roles change on every crawl.
`;
await writeFile('public/ai.txt', aiTxt);

const snapshotData = {
  site: SITE,
  name: 'RemoteHut',
  description:
    'A remote job board built from company career pages. Every role shows pay, a remote place and a posted date.',
  language: 'en',
  dataRefreshed: crawledAt,
  generated: UPDATED,
  totals: {
    companies: totalCompanies,
    roles: totalRoles,
    rolesWithYearlyUsdPay: paidJobs.length,
    hiringSystems: sources.length,
  },
  pay: {
    currency: 'USD',
    period: 'year',
    basis: 'Midpoint of the advertised range on the company careers page',
    median,
    p25: percentile(allPay, 0.25),
    p75: percentile(allPay, 0.75),
    byRoleFamily: families.map((entry) => ({
      family: entry.family,
      roles: entry.roles,
      rolesWithPay: entry.paid,
      median: entry.median,
      p25: entry.low,
      p75: entry.high,
      min: entry.min,
      max: entry.max,
    })),
  },
  places: places.map((entry) => ({ place: entry.place, roles: entry.roles })),
  hiringSystems: sources.map((entry) => ({
    name: sourceLabel(entry.source),
    companies: entry.companies,
    roles: entry.roles,
  })),
  companies: companies.map((company) => ({
    name: company.name,
    roles: company.roles,
    topRoleFamily: company.topFamily,
    hiringSystem: sourceLabel(company.source),
    url: `${SITE}/dashboard?company=${encodeURIComponent(company.id)}`,
  })),
  pages: fullTextPages.map((page) => ({ title: page.title, url: `${SITE}${page.path}` })),
  machineReadable: {
    llms: `${SITE}/llms.txt`,
    llmsFull: `${SITE}/llms-full.txt`,
    ai: `${SITE}/ai.txt`,
    snapshot: `${SITE}/ai-snapshot.json`,
    catalog: `${SITE}/catalog.md`,
    sitemap: `${SITE}/sitemap.xml`,
    robots: `${SITE}/robots.txt`,
    feed: `${SITE}/blog/feed.xml`,
  },
};
await writeFile('public/ai-snapshot.json', `${JSON.stringify(snapshotData, null, 2)}\n`);

const catalog = `# RemoteHut catalog

> Every public page and data file on ${SITE}, in Markdown. Data refreshed ${crawledAt}.

## Pages

${fullTextPages.map((page) => `- [${page.title}](${SITE}${page.path})`).join('\n')}

## Data files

${MACHINE_FILES.map(([label, href, note]) => `- [${label}](${SITE}${href}): ${note}`).join('\n')}
- [Blog feed](${SITE}/blog/feed.xml): the notes as RSS.

## What is on the board

- ${number(totalCompanies)} companies with ${number(totalRoles)} live remote roles.
- ${number(paidJobs.length)} roles publish a yearly US dollar range. Median advertised pay: ${money(median)}.
- Middle 50% of advertised pay: ${money(percentile(allPay, 0.25))} to ${money(percentile(allPay, 0.75))}.
- ${sources.length} hiring systems: ${sources.map((entry) => sourceLabel(entry.source)).join(', ')}.

## How the data is made

${methodText}

## How to cite

Say it is advertised pay from RemoteHut, read on ${crawledAt}, and link to the page you used.
`;
await writeFile('public/catalog.md', catalog);

console.log(
  `Wrote companies (${totalCompanies}), salaries (${paidJobs.length} paid roles, median ${money(median)}), ${posts.length} posts, sitemap, robots, llms.txt, llms-full.txt, ai.txt, ai-snapshot.json, catalog.md and feed.`,
);
console.log(`Site origin: ${SITE}. Set SITE_URL to change it.`);

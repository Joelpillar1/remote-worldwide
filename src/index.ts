/**
 * Remote Worldwide Worker.
 *
 * Serves three read-only JSON endpoints. Every other request is handled by
 * the static assets in ./public (see wrangler.jsonc).
 *
 * On a fresh database the Worker creates the tables and writes the roles that
 * were crawled locally (see src/snapshot.ts). A crawl on the host itself is
 * not possible, so `npm run crawl:local` then `npm run snapshot` then a new
 * deploy is how the live board gets new roles.
 */
import { schemaSql } from './schema';
import { companies as snapshotCompanies, jobs as snapshotJobs, updatedAt } from './snapshot';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** Full Whop checkout link, e.g. https://whop.com/checkout/plan_xxx/ */
  WHOP_CHECKOUT_URL?: string;
  /** Whop plan ID, used when no full link is set. */
  WHOP_PLAN_ID?: string;
}

/* The paywall asks for this, then sends the visitor to Whop. */
function checkoutLink(env: Env): Response {
  const link = (env.WHOP_CHECKOUT_URL ?? '').trim();
  const plan = (env.WHOP_PLAN_ID ?? '').trim();
  const target = link || (plan ? `https://whop.com/checkout/${plan}/` : '');

  if (!target) {
    return new Response(JSON.stringify({ url: null, error: 'Whop is not connected yet.' }), {
      status: 503,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  return new Response(JSON.stringify({ url: target }), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 24;

const CACHE = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'public, max-age=60',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: CACHE });
}

function readText(url: URL, key: string, maxLength = 80): string {
  const value = (url.searchParams.get(key) ?? '').trim().toLowerCase();
  return value.slice(0, maxLength);
}

function readNumber(url: URL, key: string, fallback: number, max: number): number {
  const value = Number.parseInt(url.searchParams.get(key) ?? '', 10);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.min(value, max);
}

const SCHEMA = schemaSql
  .replace(/^\s*--.*$/gm, '')
  .split(';')
  .map((statement) => statement.trim())
  .filter((statement) => statement.length > 0);

const INSERT_COMPANY = `INSERT INTO companies (id, name, source, slug, domain, logo, accent, active)
VALUES (?, ?, ?, ?, ?, ?, ?, 1)
ON CONFLICT(id) DO UPDATE SET
  name = excluded.name,
  source = excluded.source,
  slug = excluded.slug,
  domain = excluded.domain,
  logo = excluded.logo,
  accent = excluded.accent,
  active = 1`;

const INSERT_JOB = `INSERT INTO jobs
  (id, company_id, title, location, url, department, employment_type, posted_at, first_seen_at, last_seen_at, is_active)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
ON CONFLICT(id) DO UPDATE SET
  company_id = excluded.company_id,
  title = excluded.title,
  location = excluded.location,
  url = excluded.url,
  department = excluded.department,
  employment_type = excluded.employment_type,
  posted_at = excluded.posted_at,
  last_seen_at = excluded.last_seen_at,
  is_active = 1`;

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size));
  return out;
}

/** Names this exact bundled snapshot, so a warm database is not written again. */
const SNAPSHOT_MARK = `snapshot:${snapshotCompanies.length}:${snapshotJobs.length}:${
  snapshotJobs[0]?.id ?? '-'
}:${snapshotJobs[snapshotJobs.length - 1]?.id ?? '-'}`;

/** Runs once per Worker instance: create the tables and fill an empty database. */
async function prepare(env: Env): Promise<void> {
  await env.DB.batch(SCHEMA.map((statement) => env.DB.prepare(statement)));

  // A cold start must not rewrite the whole snapshot. The free plan limits
  // database writes per day, so leave a warm database alone.
  const [lastRun, jobCount, companyCount] = await Promise.all([
    env.DB.prepare('SELECT note FROM runs ORDER BY id DESC LIMIT 1').first<{ note: string | null }>(),
    env.DB.prepare('SELECT count(*) AS n FROM jobs WHERE is_active = 1').first<{ n: number }>(),
    env.DB.prepare('SELECT count(*) AS n FROM companies').first<{ n: number }>(),
  ]);

  if (
    lastRun?.note === SNAPSHOT_MARK &&
    jobCount?.n === snapshotJobs.length &&
    companyCount?.n === snapshotCompanies.length
  ) {
    return;
  }

  // Sync the hosted database with the bundled snapshot: deactivate every
  // role, then upsert the fresh ones.
  await env.DB.prepare('UPDATE jobs SET is_active = 0 WHERE is_active = 1').run();

  for (const group of chunks(snapshotCompanies, 25)) {
    await env.DB.batch(
      group.map((company) =>
        env.DB.prepare(INSERT_COMPANY).bind(
          company.id,
          company.name,
          company.source,
          company.slug,
          company.domain,
          company.logo,
          company.accent,
        ),
      ),
    );
  }

  for (const group of chunks(snapshotJobs, 25)) {
    await env.DB.batch(
      group.map((job) =>
        env.DB.prepare(INSERT_JOB).bind(
          job.id,
          job.company_id,
          job.title,
          job.location,
          job.url,
          job.department,
          job.employment_type,
          job.posted_at,
          job.first_seen_at,
          job.last_seen_at,
        ),
      ),
    );
  }

  await env.DB.prepare(
    `UPDATE companies SET job_count =
       (SELECT count(*) FROM jobs j WHERE j.company_id = companies.id AND j.is_active = 1)`,
  ).run();

  await env.DB.prepare(
    `INSERT INTO runs (finished_at, companies_read, companies_ok, jobs_seen, jobs_kept, jobs_added, jobs_closed, note)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
  )
    .bind(
      updatedAt,
      snapshotCompanies.length,
      snapshotCompanies.length,
      snapshotJobs.length,
      snapshotJobs.length,
      snapshotJobs.length,
      SNAPSHOT_MARK,
    )
    .run();
}

let prepared: Promise<void> | null = null;

function ensureData(env: Env): Promise<void> {
  if (!prepared) {
    prepared = prepare(env).catch((error) => {
      prepared = null;
      throw error;
    });
  }
  return prepared;
}

type JobRow = {
  id: string;
  title: string;
  location: string | null;
  url: string;
  department: string | null;
  employment_type: string | null;
  posted_at: string | null;
  first_seen_at: string;
  company_id: string;
  company_name: string;
  logo: string | null;
  accent: string | null;
  source: string;
};

async function listJobs(url: URL, env: Env): Promise<Response> {
  const q = readText(url, 'q');
  const company = readText(url, 'company');
  const department = readText(url, 'department');
  const source = readText(url, 'source');
  const ids = (url.searchParams.get('ids') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => /^[a-z0-9:._-]{1,80}$/i.test(id))
    .slice(0, 40);
  const limit = readNumber(url, 'limit', DEFAULT_LIMIT, MAX_LIMIT) || DEFAULT_LIMIT;
  const offset = readNumber(url, 'offset', 0, 1_000_000);

  const where: string[] = ['j.is_active = 1'];
  const binds: unknown[] = [];

  if (q) {
    where.push(
      '(instr(lower(j.title), ?) > 0 OR instr(lower(c.name), ?) > 0 OR instr(lower(coalesce(j.department, \'\')), ?) > 0)',
    );
    binds.push(q, q, q);
  }
  if (company) {
    where.push('c.id = ?');
    binds.push(company);
  }
  if (department) {
    where.push("lower(trim(coalesce(j.department, ''))) = ?");
    binds.push(department);
  }
  if (ids.length > 0) {
    where.push(`j.id IN (${ids.map(() => '?').join(', ')})`);
    binds.push(...ids);
  }
  if (source) {
    where.push('c.source = ?');
    binds.push(source);
  }

  const whereSql = where.join(' AND ');
  const from = 'FROM jobs j JOIN companies c ON c.id = j.company_id';

  const [rows, total] = await Promise.all([
    env.DB.prepare(
      `SELECT j.id, j.title, j.location, j.url, j.department, j.employment_type,
              j.posted_at, j.first_seen_at,
              c.id AS company_id, c.name AS company_name, c.logo, c.accent, c.source
       ${from}
       WHERE ${whereSql}
       ORDER BY coalesce(j.posted_at, j.first_seen_at) DESC, j.id
       LIMIT ? OFFSET ?`,
    )
      .bind(...binds, limit, offset)
      .all<JobRow>(),
    env.DB.prepare(`SELECT count(*) AS n ${from} WHERE ${whereSql}`)
      .bind(...binds)
      .first<{ n: number }>(),
  ]);

  const jobs = (rows.results ?? []).map((row) => ({
    id: row.id,
    title: row.title,
    location: row.location,
    url: row.url,
    department: row.department,
    employmentType: row.employment_type,
    postedAt: row.posted_at ?? row.first_seen_at,
    company: {
      id: row.company_id,
      name: row.company_name,
      logo: row.logo,
      accent: row.accent,
      source: row.source,
    },
  }));

  return json({
    jobs,
    total: total?.n ?? 0,
    next: offset + jobs.length < (total?.n ?? 0) ? offset + jobs.length : null,
  });
}

async function listCompanies(url: URL, env: Env): Promise<Response> {
  const limit = readNumber(url, 'limit', 15, MAX_LIMIT) || 15;
  const offset = readNumber(url, 'offset', 0, 1_000_000);

  const rows = await env.DB.prepare(
    `SELECT id, name, logo, accent, source, job_count
     FROM companies
     WHERE active = 1 AND job_count > 0
     ORDER BY job_count DESC, name
     LIMIT ? OFFSET ?`,
  )
    .bind(limit, offset)
    .all<{
      id: string;
      name: string;
      logo: string | null;
      accent: string | null;
      source: string;
      job_count: number;
    }>();

  const companies = (rows.results ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    logo: row.logo,
    accent: row.accent,
    source: row.source,
    jobCount: row.job_count,
  }));

  return json({
    companies,
    next: companies.length === limit ? offset + companies.length : null,
  });
}

async function listTeams(env: Env): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT trim(j.department) AS name, count(*) AS jobs
     FROM jobs j JOIN companies c ON c.id = j.company_id
     WHERE j.is_active = 1 AND trim(coalesce(j.department, '')) <> ''
     GROUP BY lower(trim(j.department))
     ORDER BY jobs DESC, name`,
  ).all<{ name: string; jobs: number }>();

  return json({
    teams: (rows.results ?? []).map((row) => ({ name: row.name, jobs: row.jobs })),
  });
}

async function getStats(env: Env): Promise<Response> {
  const [jobs, companies, sources, lastRun] = await Promise.all([
    env.DB.prepare('SELECT count(*) AS n FROM jobs WHERE is_active = 1').first<{ n: number }>(),
    env.DB.prepare('SELECT count(*) AS n FROM companies WHERE active = 1 AND job_count > 0').first<{ n: number }>(),
    env.DB.prepare(
      `SELECT c.source, count(*) AS jobs, count(DISTINCT c.id) AS companies
       FROM companies c
       JOIN jobs j ON j.company_id = c.id AND j.is_active = 1
       GROUP BY c.source
       ORDER BY jobs DESC`,
    ).all<{ source: string; jobs: number; companies: number }>(),
    env.DB.prepare(
      `SELECT finished_at FROM runs ORDER BY id DESC LIMIT 1`,
    ).first<{ finished_at: string | null }>(),
  ]);

  return json({
    jobs: jobs?.n ?? 0,
    companies: companies?.n ?? 0,
    updatedAt: lastRun?.finished_at ?? null,
    sources: (sources.results ?? []).map((row) => ({
      source: row.source,
      jobs: row.jobs,
      companies: row.companies,
    })),
  });
}

/** Serves the bundled snapshot when the D1 database is missing or busy. */
function snapshotResponse(url: URL): Response {
  const path = url.pathname;

  if (path === '/api/checkout') {
    return json({ url: null, error: 'Whop is not connected yet.' }, 503);
  }

  if (path === '/api/stats') {
    const companyIds = new Set(snapshotJobs.map((job) => job.company_id));
    const sources = new Map<string, { jobs: number; companies: Set<string> }>();
    for (const job of snapshotJobs) {
      const company = snapshotCompanies.find((item) => item.id === job.company_id);
      const source = company?.source ?? 'unknown';
      if (!sources.has(source)) sources.set(source, { jobs: 0, companies: new Set() });
      const entry = sources.get(source)!;
      entry.jobs += 1;
      entry.companies.add(job.company_id);
    }
    return json({
      jobs: snapshotJobs.length,
      companies: companyIds.size,
      updatedAt,
      sources: [...sources.entries()].map(([source, value]) => ({
        source,
        jobs: value.jobs,
        companies: value.companies.size,
      })),
    });
  }

  if (path === '/api/teams') {
    const counts = new Map<string, number>();
    for (const job of snapshotJobs) {
      const name = (job.department ?? '').trim();
      if (!name) continue;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const teams = [...counts.entries()]
      .map(([name, jobs]) => ({ name, jobs }))
      .sort((a, b) => b.jobs - a.jobs || a.name.localeCompare(b.name));
    return json({ teams });
  }

  if (path === '/api/companies') {
    const limit = readNumber(url, 'limit', 15, MAX_LIMIT) || 15;
    const offset = readNumber(url, 'offset', 0, 1_000_000);
    const counts = new Map<string, number>();
    for (const job of snapshotJobs) counts.set(job.company_id, (counts.get(job.company_id) ?? 0) + 1);
    const list = snapshotCompanies
      .filter((company) => (counts.get(company.id) ?? 0) > 0)
      .map((company) => ({
        id: company.id,
        name: company.name,
        logo: company.logo,
        accent: company.accent,
        source: company.source,
        jobCount: counts.get(company.id) ?? 0,
      }))
      .sort((a, b) => b.jobCount - a.jobCount || a.name.localeCompare(b.name))
      .slice(offset, offset + limit);
    return json({
      companies: list,
      next: list.length === limit ? offset + list.length : null,
    });
  }

  if (path === '/api/jobs') {
    const q = readText(url, 'q');
    const company = readText(url, 'company');
    const department = readText(url, 'department');
    const source = readText(url, 'source');
    const ids = (url.searchParams.get('ids') ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => /^[a-z0-9:._-]{1,80}$/i.test(id))
      .slice(0, 40);
    const limit = readNumber(url, 'limit', DEFAULT_LIMIT, MAX_LIMIT) || DEFAULT_LIMIT;
    const offset = readNumber(url, 'offset', 0, 1_000_000);

    const companyById = new Map(snapshotCompanies.map((item) => [item.id, item]));

    let filtered = snapshotJobs.filter((job) => {
      const foundCompany = companyById.get(job.company_id);
      if (!foundCompany) return false;
      if (q) {
        const haystack = `${job.title} ${foundCompany.name} ${job.department ?? ''}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      if (company && job.company_id !== company) return false;
      if (department && (job.department ?? '').trim().toLowerCase() !== department) return false;
      if (ids.length > 0 && !ids.includes(job.id)) return false;
      if (source && foundCompany.source !== source) return false;
      return true;
    });

    filtered.sort((a, b) => {
      const aTime = new Date(a.posted_at ?? a.first_seen_at).getTime();
      const bTime = new Date(b.posted_at ?? b.first_seen_at).getTime();
      if (bTime !== aTime) return bTime - aTime;
      return a.id.localeCompare(b.id);
    });

    const page = filtered.slice(offset, offset + limit);
    const jobs = page.map((job) => {
      const foundCompany = companyById.get(job.company_id)!;
      return {
        id: job.id,
        title: job.title,
        location: job.location,
        url: job.url,
        department: job.department,
        employmentType: job.employment_type,
        postedAt: job.posted_at ?? job.first_seen_at,
        company: {
          id: foundCompany.id,
          name: foundCompany.name,
          logo: foundCompany.logo,
          accent: foundCompany.accent,
          source: foundCompany.source,
        },
      };
    });

    return json({
      jobs,
      total: filtered.length,
      next: offset + jobs.length < filtered.length ? offset + jobs.length : null,
    });
  }

  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === '/api/checkout') return checkoutLink(env);

    if (url.pathname.startsWith('/api/')) {
      if (!env.DB) return snapshotResponse(url);
      try {
        await ensureData(env);
        if (url.pathname === '/api/jobs') return await listJobs(url, env);
        if (url.pathname === '/api/companies') return await listCompanies(url, env);
        if (url.pathname === '/api/teams') return await listTeams(env);
        if (url.pathname === '/api/stats') return await getStats(env);
        return json({ error: 'Not found' }, 404);
      } catch (error) {
        console.error('api error', url.pathname, error);
        return snapshotResponse(url);
      }
    }

    return env.ASSETS.fetch(request);
  },
};

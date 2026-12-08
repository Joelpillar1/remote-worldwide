import type { Env } from "./types";

/**
 * The live site only reads: a static page plus three small JSON endpoints.
 * Fetching happens off Cloudflare (scripts/fetch.mjs), so the free plan is
 * never spent on crawling.
 */

const MAX_AGE_DAYS = 60;

/** ISO timestamp of the oldest posting still worth showing. */
const staleCutoff = (): string =>
  new Date(Date.now() - MAX_AGE_DAYS * 86_400_000)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z");

const nowIso = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

const json = (data: unknown, maxAge = 60): Response =>
  new Response(JSON.stringify(data), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": `public, max-age=${maxAge}, s-maxage=${maxAge}`,
    },
  });

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/jobs") return jobsApi(env, url);
    if (url.pathname === "/api/companies") return companiesApi(env);
    if (url.pathname === "/api/hiring") return hiringApi(env, url);
    if (url.pathname === "/api/stats") return statsApi(env);

    // The board lives at /dashboard; the root is the landing page.
    if (url.pathname === "/dashboard" || url.pathname === "/dashboard/") {
      return env.ASSETS.fetch(
        new Request(new URL("/dashboard.html", url).toString(), request),
      );
    }

    return env.ASSETS.fetch(request);
  },
};

// ------------------------------------------------------------------- API

interface JobRow {
  id: string;
  title: string;
  location: string;
  reach: string;
  salary: string | null;
  summary: string | null;
  url: string;
  department: string | null;
  posted_at: string | null;
  platform: string;
  slug: string;
  name: string | null;
  domain: string | null;
}

const label = (name: string | null, slug: string): string =>
  name
    ? name.replace(/\b\w/g, (c) => c.toUpperCase())
    : slug.replace(/[-_]/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

async function jobsApi(env: Env, url: URL): Promise<Response> {
  const q = (url.searchParams.get("q") || "").trim().slice(0, 80);
  const reachParam = url.searchParams.get("reach") || "all";
  const reach = ["worldwide", "remote_open"].includes(reachParam) ? reachParam : "all";
  const rank = reach === "worldwide" ? 1 : reach === "remote_open" ? 2 : 0;
  const company = (url.searchParams.get("company") || "").trim().slice(0, 80);
  const limit = Math.min(60, Math.max(1, Number(url.searchParams.get("limit")) || 30));
  const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);

  const like = q ? `%${q.toLowerCase()}%` : "";
  const stmt = env.DB.prepare(
    `SELECT j.id, j.title, j.location, j.reach, j.salary, j.summary, j.url,
            j.department, j.posted_at, c.platform, c.slug, c.name, c.domain
       FROM jobs j
       JOIN companies c ON c.id = j.company_id
      WHERE j.closed_at IS NULL
        AND (j.posted_at IS NULL OR j.posted_at >= ?)
        AND (? = 0 OR j.reach_rank = ?)
        AND (? = '' OR c.slug = ?)
        AND (? = '' OR lower(j.title) LIKE ? OR lower(c.name) LIKE ? OR lower(c.slug) LIKE ?)
      ORDER BY j.reach_rank ASC, j.posted_at DESC
      LIMIT ? OFFSET ?`,
  ).bind(
    staleCutoff(),
    rank, rank,
    company, company,
    q, like, like, like,
    limit + 1, offset,
  );

  const { results } = await stmt.all<JobRow>();
  const rows = results || [];
  const more = rows.length > limit;
  return json({
    jobs: rows.slice(0, limit).map((r) => ({
      id: r.id,
      title: r.title,
      company: label(r.name, r.slug),
      location: r.location,
      reach: r.reach,
      salary: r.salary || "",
      summary: r.summary || "",
      url: r.url,
      department: r.department || "",
      posted_at: r.posted_at || "",
      platform: r.platform,
      slug: r.slug,
      domain: r.domain || "",
    })),
    more,
    next_offset: offset + limit,
  });
}

async function companiesApi(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT slug, name, roles FROM companies
      WHERE roles > 0 AND status = 'active'
      ORDER BY roles DESC LIMIT 500`,
  ).all<{ slug: string; name: string | null; roles: number }>();
  return json(
    (results || []).map((r) => ({ slug: r.slug, name: label(r.name, r.slug), roles: r.roles })),
    300,
  );
}

/** Paged list of companies that have roles right now; the hero scrolls it. */
async function hiringApi(env: Env, url: URL): Promise<Response> {
  const limit = Math.min(40, Math.max(1, Number(url.searchParams.get("limit")) || 15));
  const offset = Math.max(0, Math.min(9000, Number(url.searchParams.get("offset")) || 0));

  const { results } = await env.DB.prepare(
    `SELECT slug, name, roles FROM companies
      WHERE roles > 0 AND status = 'active'
      ORDER BY roles DESC, name ASC
      LIMIT ? OFFSET ?`,
  )
    .bind(limit + 1, offset)
    .all<{ slug: string; name: string | null; roles: number }>();

  const rows = results || [];
  const more = rows.length > limit;
  const page = rows.slice(0, limit);

  return json(
    {
      companies: page.map((r) => ({
        slug: r.slug,
        name: label(r.name, r.slug),
        roles: r.roles || 0,
      })),
      more,
      next_offset: offset + page.length,
    },
    300,
  );
}

async function statsApi(env: Env): Promise<Response> {
  const row = await env.DB.prepare("SELECT json, updated_at FROM stats WHERE id = 1").first<{
    json: string;
    updated_at: string;
  }>();
  // The fetch script refreshes this row, so it is always cheap to serve.
  if (row && Date.now() - new Date(row.updated_at).getTime() < 24 * 3_600_000) {
    return json(JSON.parse(row.json), 120);
  }
  return json(await recomputeStats(env), 120);
}

async function recomputeStats(env: Env) {
  const counts = await env.DB.prepare(
    `SELECT COUNT(*) AS roles,
            SUM(CASE WHEN reach = 'worldwide' THEN 1 ELSE 0 END) AS worldwide,
            COUNT(DISTINCT company_id) AS companies
       FROM jobs
      WHERE closed_at IS NULL
        AND (posted_at IS NULL OR posted_at >= ?)`,
  )
    .bind(staleCutoff())
    .first<{ roles: number; worldwide: number; companies: number }>();

  const last = await env.DB.prepare(
    "SELECT MAX(last_checked_at) AS started_at FROM companies",
  ).first<{ started_at: string | null }>();

  const watching = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM companies WHERE status = 'active'",
  ).first<{ n: number }>();

  const stats = {
    roles: counts?.roles ?? 0,
    worldwide: counts?.worldwide ?? 0,
    companies: counts?.companies ?? 0,
    watching: watching?.n ?? 0,
    last_run: last?.started_at ?? null,
  };

  await env.DB.prepare(
    "INSERT INTO stats (id, json, updated_at) VALUES (1, ?, ?) " +
      "ON CONFLICT (id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
  )
    .bind(JSON.stringify(stats), nowIso())
    .run();

  return stats;
}

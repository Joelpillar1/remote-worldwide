/**
 * Reading company career pages, and deciding which roles are remote worldwide.
 *
 * Every reader here talks to the same public JSON the company's own /careers
 * page calls in the browser, so nothing is scraped and no key is needed. Every
 * role keeps the company's own URL.
 */

const UA = "RemoteWorldwideBot/1.0 (job board; on-demand fetch)";

export class HttpError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

async function getJson(url) {
  const res = await fetch(url, {
    headers: { "user-agent": UA, accept: "application/json" },
    redirect: "follow",
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new HttpError(res.status);
  return res.json();
}

const iso = (value) => {
  if (!value) return "";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
};

async function greenhouse(slug) {
  const data = await getJson(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`);
  return (data.jobs || []).map((j) => {
    const loc = j.location?.name || "";
    const offices = (j.offices || []).map((o) => o.name).join(", ");
    return {
      id: `gh-${slug}-${j.id}`,
      title: j.title || "",
      location: loc,
      remote_flag: false,
      loc_hint: `${loc} ${offices}`,
      url: j.absolute_url || "",
      department: "",
      posted_at: iso(j.first_published || j.updated_at),
      salary: "",
      summary: "",
    };
  });
}

async function lever(slug) {
  const data = await getJson(`https://api.lever.co/v0/postings/${slug}?mode=json`);
  if (!Array.isArray(data)) return [];
  return data.map((j) => {
    const cat = j.categories || {};
    const sal = j.salaryRange || {};
    const salary =
      sal.min && sal.max
        ? `${sal.currency || ""} ${Number(sal.min).toLocaleString("en-US")}–${Number(
            sal.max,
          ).toLocaleString("en-US")}`.trim()
        : "";
    return {
      id: `lv-${slug}-${j.id}`,
      title: j.text || "",
      location: cat.location || "",
      remote_flag: j.workplaceType === "remote",
      loc_hint: `${cat.location || ""} ${cat.team || ""}`,
      url: j.hostedUrl || "",
      department: cat.team || "",
      posted_at: iso(j.createdAt),
      salary,
      summary: cleanHtml(j.descriptionPlain),
    };
  });
}

async function ashby(slug) {
  const data = await getJson(
    `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`,
  );
  return (data.jobs || []).map((j) => {
    const locs = [j.location, ...(j.secondaryLocations || []).map((s) => s?.location)];
    return {
      id: `ab-${slug}-${j.id}`,
      title: j.title || "",
      location: j.location || "",
      remote_flag: Boolean(j.isRemote) || j.workplaceType === "Remote",
      loc_hint: locs.filter(Boolean).join(" "),
      url: j.jobUrl || "",
      department: j.department || "",
      posted_at: iso(j.publishedAt),
      salary: j.compensation?.compensationTierSummary || "",
      summary: cleanHtml(j.descriptionPlain),
    };
  });
}

async function workable(slug) {
  const data = await getJson(
    `https://apply.workable.com/api/v1/widget/accounts/${slug}?details=true`,
  );
  return (data.jobs || []).map((j) => {
    const loc = j.location || {};
    const locS = [loc.city, loc.region, loc.country].filter(Boolean).join(", ");
    return {
      id: `wk-${slug}-${j.shortcode}`,
      title: j.title || "",
      location: locS,
      remote_flag: Boolean(loc.telecommuting),
      loc_hint: `${locS} ${loc.telecommuting ? "remote" : ""}`,
      url: j.url || j.shortlink || "",
      department: j.department || "",
      posted_at: iso(j.published_on),
      salary: "",
      summary: cleanHtml(j.description),
    };
  });
}

async function smartrecruiters(slug) {
  const data = await getJson(
    `https://api.smartrecruiters.com/v1/companies/${slug}/postings?limit=100`,
  );
  return (data.content || []).map((j) => {
    const loc = j.location || {};
    const locS = [loc.city, loc.country].filter(Boolean).join(", ");
    return {
      id: `sr-${slug}-${j.id}`,
      title: j.name || "",
      location: locS,
      remote_flag: Boolean(loc.remote),
      loc_hint: `${locS} ${loc.remote ? "remote" : ""}`,
      url: `https://jobs.smartrecruiters.com/${slug}/${j.id}`,
      department: j.department?.label || "",
      posted_at: iso(j.releasedDate),
      salary: "",
      summary: "",
    };
  });
}

const READERS = { greenhouse, lever, ashby, workable, smartrecruiters };

/** Pull one company's board. Throws HttpError on a non-2xx answer. */
export function fetchBoard(platform, slug) {
  const reader = READERS[platform];
  if (!reader) throw new HttpError(400);
  return reader(slug);
}

// --------------------------------------------------------------- classifying

const GLOBAL_MARKERS = [
  "worldwide", "world wide", "anywhere", "global", "all countries",
  "international", "remote (global)", "earth", "fully remote - global",
];

const REGION_MARKERS = [
  "emea", "apac", "latam", "europe", "asia", "africa", "america", "usa",
  "us only", "united states", "canada", "india", "germany", "uk", "united kingdom",
  "australia", "brazil", "japan", "singapore", "netherlands", "spain", "france",
  "poland", "portugal", "ireland", "israel", "mexico", "argentina", "timezone",
  "time zone", "est", "pst", "cet", "gmt", "utc+", "utc-", "hybrid", "on-site",
  "onsite", "office", "north america", "south america", "new zealand",
  "south korea", "korea", "china", "taiwan", "hong kong", "sweden", "austria",
  "switzerland", "denmark", "norway", "finland", "italy", "belgium", "czech",
  "romania", "ukraine", "turkey", "egypt", "nigeria", "kenya", "south africa",
  "uae", "saudi", "pakistan", "bangladesh", "vietnam", "thailand",
  "philippines", "indonesia", "malaysia", "colombia", "chile", "peru",
  "hungary", "greece", "bulgaria", "serbia", "croatia", "estonia", "lithuania",
  "latvia", "slovakia", "slovenia", "iceland", "luxembourg", "qatar",
];

const REMOTE_TOKENS = [
  "remote", "anywhere", "worldwide", "world wide", "global", "distributed",
  "work from home", "wfh", "telecommute", "telework", "fully remote",
  "remote-first", "remote first", "remoto", "remota", "télétravail",
];

const NON_JOB_PATTERNS = [
  "talent community", "talent pool", "talent network", "talent pipeline",
  "banco de talentos", "general application", "general upwork application",
  "future opportunities", "expression of interest", "speculative",
  "no current openings", "join our talent", "spontaneous application",
  "candidature spontanée", "open application", "unsolicited",
];

const CITIES = [
  "toronto", "calgary", "vancouver", "montreal", "ottawa", "new york", "nyc",
  "san francisco", "seattle", "austin", "dallas", "raleigh", "chicago",
  "boston", "denver", "atlanta", "miami", "los angeles", "san diego",
  "portland", "phoenix", "houston", "nashville", "washington",
  "philadelphia", "pittsburgh", "salt lake", "minneapolis", "detroit",
  "columbus", "charlotte", "orlando", "tampa", "london", "manchester",
  "edinburgh", "dublin", "paris", "berlin", "munich", "hamburg",
  "amsterdam", "rotterdam", "madrid", "barcelona", "lisbon", "porto",
  "milan", "rome", "zurich", "geneva", "vienna", "prague", "warsaw",
  "krakow", "budapest", "bucharest", "sofia", "athens", "stockholm",
  "oslo", "copenhagen", "helsinki", "tallinn", "vilnius", "riga",
  "kyiv", "kiev", "istanbul", "tel aviv", "dubai", "abu dhabi", "riyadh",
  "cairo", "lagos", "nairobi", "cape town", "johannesburg", "singapore",
  "hong kong", "tokyo", "osaka", "seoul", "taipei", "beijing", "shanghai",
  "shenzhen", "bangalore", "bengaluru", "hyderabad", "mumbai", "delhi",
  "gurgaon", "pune", "chennai", "jakarta", "kuala lumpur", "manila",
  "bangkok", "hanoi", "sydney", "melbourne", "brisbane", "perth",
  "auckland", "wellington", "sao paulo", "são paulo", "rio de janeiro",
  "buenos aires", "santiago", "bogota", "bogotá", "lima", "mexico city",
  "cdmx", "guadalajara", "monterrey", "nordics", "benelux", "dach",
  "las vegas", "sacramento", "st. louis", "cincinnati", "cleveland",
  "indianapolis", "milwaukee", "kansas city", "madison", "boulder",
];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const CITY_RE = new RegExp(`\\b(?:${CITIES.map(escapeRe).join("|")})\\b`);
const STATE_RE = new RegExp(
  ",\\s*(?:al|ak|az|ar|ca|co|ct|de|fl|ga|hi|id|il|in|ia|ks|ky|la|me" +
    "|md|ma|mi|mn|ms|mo|mt|ne|nv|nh|nj|nm|ny|nc|nd|oh|ok|or|pa|ri" +
    "|sc|sd|tn|tx|ut|vt|va|wa|wv|wi|wy|ab|bc|mb|nb|nl|ns|nt|nu|on" +
    "|pe|qc|sk|yt)\\b",
);
const PAREN_RE = /\(([^)]*)\)/g;

function hasPlace(text) {
  const t = ` ${(text || "").toLowerCase()} `;
  for (const m of REGION_MARKERS) if (t.includes(m)) return true;
  if (CITY_RE.test(t)) return true;
  if (STATE_RE.test(t)) return true;
  return false;
}

function residue(location) {
  let t = (location || "").toLowerCase();
  t = t.replace(PAREN_RE, (whole, inner) =>
    REMOTE_TOKENS.some((tok) => inner.includes(tok)) ? " " : ` ${inner} `,
  );
  for (const tok of REMOTE_TOKENS) t = t.split(tok).join(" ");
  for (const tok of GLOBAL_MARKERS) t = t.split(tok).join(" ");
  t = t.replace(/[^a-z\u00c0-\u024f]+/g, " ");
  return t.split(/\s+/).filter(Boolean).join(" ");
}

/** "worldwide", "remote_open", "region" or "not_remote". */
export function classify(job) {
  const title = (job.title || "").toLowerCase();
  for (const p of NON_JOB_PATTERNS) if (title.includes(p)) return "not_remote";

  const loc = (job.location || "").toLowerCase();
  const hint = `${job.loc_hint || ""} ${loc}`.toLowerCase();

  const saysRemote =
    REMOTE_TOKENS.some((tok) => loc.includes(tok)) || job.remote_flag === true;
  if (!saysRemote) return "not_remote";

  const left = residue(job.location);
  const hasGlobal = GLOBAL_MARKERS.some((m) => hint.includes(m));
  const hasRegion = hasPlace(left) || hasPlace(title);

  if (left && !hasGlobal) return "region";
  if (hasGlobal) return "worldwide";
  if (hasRegion) return "region";
  return "remote_open";
}

/** Strip HTML, collapse whitespace, keep a short plain-text teaser only. */
export function cleanHtml(input, limit = 260) {
  if (!input) return "";
  let s = String(input).replace(/<[^>]+>/g, " ").replace(/&[a-z]+;/gi, " ");
  s = s.replace(/\s+/g, " ").trim();
  if (s.length <= limit) return s;
  const cut = s.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  return `${space > 60 ? cut.slice(0, space) : cut}…`;
}

// ---------------------------------------------------------------- discovering

const SIGNATURES = [
  {
    platform: "greenhouse",
    marker: "greenhouse.io",
    re: /(?:boards|job-boards)\.greenhouse\.io\/(?:embed\/job_board\?for=|embed\/job_app\?for=)?([a-z0-9][a-z0-9_-]{1,60})/i,
  },
  {
    platform: "lever",
    marker: "lever.co",
    re: /jobs\.lever\.co\/([a-z0-9][a-z0-9_-]{1,60})/i,
  },
  {
    platform: "ashby",
    marker: "ashbyhq.com",
    re: /jobs\.ashbyhq\.com\/([a-z0-9][a-z0-9_.-]{1,60})/i,
  },
  {
    platform: "workable",
    marker: "workable.com",
    re: /(?:apply\.workable\.com\/|([a-z0-9][a-z0-9-]{1,60})\.workable\.com)([a-z0-9][a-z0-9_-]{1,60})?/i,
  },
  {
    platform: "smartrecruiters",
    marker: "smartrecruiters.com",
    re: /(?:jobs|careers)\.smartrecruiters\.com\/([a-z0-9][a-z0-9_-]{1,60})/i,
  },
];

const NOT_A_SLUG = new Set([
  "embed", "job_board", "job_app", "js", "v1", "api", "boards", "www",
  "assets", "static", "images", "jobs", "careers", "about",
]);

function detect(html, finalUrl) {
  for (const sig of SIGNATURES) {
    for (const hay of [finalUrl, html]) {
      const at = hay.indexOf(sig.marker);
      if (at === -1) continue;
      const window = hay.slice(Math.max(0, at - 120), at + 320);
      const m = sig.re.exec(window);
      if (!m) continue;
      const slug = (sig.platform === "workable" ? m[1] || m[3] || m[2] : m[1])?.toLowerCase();
      if (slug && slug.length > 1 && !NOT_A_SLUG.has(slug)) {
        return { platform: sig.platform, slug };
      }
    }
  }
  return null;
}

async function grab(url) {
  try {
    const res = await fetch(url, {
      headers: { "user-agent": UA, accept: "text/html" },
      redirect: "follow",
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    const ctype = res.headers.get("content-type") || "";
    if (!ctype.includes("html") && !ctype.includes("text")) return null;
    return { html: await res.text(), finalUrl: res.url };
  } catch {
    return null;
  }
}

const HREF = /href=["']([^"'#]+)["']/gi;
const CAREER_WORD = /(career|jobs|join-?us|work-with-us|hiring|open-roles|openings)/i;

/** Career-page links found on a page's navigation, absolute and deduplicated. */
function careerLinks(html, base) {
  const out = [];
  HREF.lastIndex = 0;
  let m;
  while ((m = HREF.exec(html)) !== null && out.length < 40) {
    const href = m[1];
    if (!CAREER_WORD.test(href)) continue;
    try {
      const url = new URL(href, base);
      if (url.protocol.startsWith("http")) out.push(url.toString());
    } catch {
      /* not a URL, skip */
    }
  }
  return [...new Set(out)].slice(0, 4);
}

/**
 * Visit one company website and name the job platform behind its careers page.
 * The homepage goes first: it often links to the board directly, and its own
 * navigation knows where the careers page really lives (`/company/careers`,
 * `/join-us`, ...), which guessed paths miss.
 */
export async function discoverDomain(domain) {
  const home = await grab(`https://${domain}/`);

  const guessed = [`https://${domain}/careers`, `https://${domain}/jobs`];
  const linked = home ? careerLinks(home.html, home.finalUrl) : [];
  const targets = [...new Set([...linked, ...guessed])].filter(
    (url) => !home || url !== home.finalUrl,
  );

  const pages = home ? [home] : [];
  const extra = await Promise.all(targets.slice(0, 4).map(grab));
  pages.push(...extra.filter(Boolean));

  for (const page of pages) {
    const hit = detect(page.html, page.finalUrl);
    if (hit) return hit;
  }
  return null;
}

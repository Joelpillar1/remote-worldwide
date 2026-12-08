#!/usr/bin/env node
/**
 * Load known company job boards into the database.
 *
 * A public directory lists company boards across the big job platforms, each
 * address checked against the platform's own public API. Reading that list is
 * much faster than guessing career pages: one command yields thousands of real
 * companies whose postings we can read directly.
 *
 *   node scripts/import-boards.mjs            # load everything supported
 *   node scripts/import-boards.mjs --limit 500
 *
 * Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, optional D1_DATABASE_ID,
 * or LOCAL_DB=./copy.db for a local SQLite copy.
 *
 * Boards we already know are left untouched (INSERT OR IGNORE), so running it
 * again only adds what is new.
 */

import { DatabaseSync } from "node:sqlite";

const API = "https://api.cloudflare.com/client/v4";
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const DB = process.env.D1_DATABASE_ID || "1ad50dc8-a5b9-4033-b3a0-9cbd0532791f";
const LOCAL = process.env.LOCAL_DB;

const DIRECTORY =
  "https://raw.githubusercontent.com/storesignalhq/ats-job-boards/main/boards.csv";

const SUPPORTED = new Set([
  "greenhouse",
  "lever",
  "ashby",
  "workable",
  "smartrecruiters",
]);

const limitArg = process.argv.indexOf("--limit");
const LIMIT = limitArg > -1 ? Number(process.argv[limitArg + 1]) : Infinity;

const q = (v) =>
  v === null || v === undefined ? "NULL" : `'${String(v).replace(/'/g, "''")}'`;

const local = LOCAL ? new DatabaseSync(LOCAL) : null;

async function sql(text) {
  if (local) {
    const rows = local.prepare(text).all();
    return rows.length;
  }
  const res = await fetch(`${API}/accounts/${ACCOUNT}/d1/database/${DB}/query`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ sql: text }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(data.errors?.[0]?.message || `HTTP ${res.status}`);
  }
  return (data.result || []).reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}

// ------------------------------------------------------------------ csv

function parseCsv(text) {
  const rows = [];
  let field = "";
  let row = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (c !== "\r") {
      field += c;
    }
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// ------------------------------------------------------------------ main

const res = await fetch(DIRECTORY, { headers: { "user-agent": "remote-worldwide/1.0" } });
if (!res.ok) throw new Error(`${DIRECTORY} -> HTTP ${res.status}`);
const table = parseCsv(await res.text());
const header = table.shift();
const at = (name) => header.indexOf(name);

const seen = new Set();
const boards = [];
for (const row of table) {
  const platform = (row[at("ats")] || "").trim();
  const slug = (row[at("slug")] || "").trim();
  const name = (row[at("company_name")] || "").trim();
  if (!SUPPORTED.has(platform) || slug.length < 2) continue;
  const key = `${platform}/${slug}`;
  if (seen.has(key)) continue;
  seen.add(key);
  boards.push({ platform, slug, name: name.slice(0, 80) || null });
  if (boards.length >= LIMIT) break;
}

console.log(`directory: ${table.length} rows, ${boards.length} usable boards`);

let written = 0;
const CHUNK = 300;
for (let i = 0; i < boards.length; i += CHUNK) {
  const values = boards
    .slice(i, i + CHUNK)
    .map((b) => `(${q(b.platform)}, ${q(b.slug)}, ${q(b.name)}, 'active')`)
    .join(", ");
  written += await sql(
    `INSERT OR IGNORE INTO companies (platform, slug, name, status) VALUES ${values}`,
  );
  process.stdout.write(`\r${Math.min(i + CHUNK, boards.length)} / ${boards.length} sent`);
}
console.log(`\nnew boards added: ${written}`);

const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
await sql(
  `INSERT INTO runs (kind, started_at, ok, detail) VALUES ('import', ${q(now)}, 1, ${q(
    `${written} boards from the public ATS directory`,
  )})`,
);
console.log("next: node scripts/fetch.mjs --domains 0   (reads the new boards)");

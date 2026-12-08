#!/usr/bin/env node
/**
 * Bootstrap the crawl.
 *
 * Nothing about companies lives in the Worker's code: this script downloads a
 * public directory of company websites, reduces it to bare domains, and writes
 * `seed.sql` for the `discovery` table. The crawler then visits each site and
 * works out for itself which job platform it uses.
 *
 *   node scripts/seed.mjs            # YC directory (~6,400 companies)
 *   node scripts/seed.mjs --limit 500
 *
 * Then:  npx wrangler d1 execute remote-worldwide --remote --file=seed.sql
 */

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");

const SOURCE = "https://yc-oss.github.io/api/companies/all.json";
const limitArg = process.argv.indexOf("--limit");
const LIMIT = limitArg > -1 ? Number(process.argv[limitArg + 1]) : Infinity;

const esc = (s) => String(s).replace(/'/g, "''");

function domainOf(website) {
  if (!website) return null;
  try {
    const url = new URL(website.startsWith("http") ? website : `https://${website}`);
    const host = url.hostname.replace(/^www\./, "").toLowerCase();
    if (!host.includes(".") || host.length < 4) return null;
    return host;
  } catch {
    return null;
  }
}

const domains = new Map();

// 1. A public directory of company websites.
const res = await fetch(SOURCE, { headers: { "user-agent": "remote-worldwide/1.0" } });
if (!res.ok) throw new Error(`${SOURCE} -> HTTP ${res.status}`);
const companies = await res.json();
for (const c of companies) {
  const d = domainOf(c.website);
  if (d) domains.set(d, "yc-directory");
}

// 2. Boards already found by the offline probe, so the first deploy is not empty.
let existingBoards = [];
try {
  const report = JSON.parse(
    await readFile(join(ROOT, "..", "data", "report.json"), "utf8"),
  );
  existingBoards = report.boards || [];
} catch {
  // No previous probe on disk; the crawler will find boards on its own.
}

const picked = [...domains.entries()].slice(0, LIMIT);
const lines = ["PRAGMA foreign_keys = ON;", ""];

for (let i = 0; i < picked.length; i += 200) {
  const values = picked
    .slice(i, i + 200)
    .map(([domain, source]) => `('${esc(domain)}', '${esc(source)}')`)
    .join(",\n  ");
  lines.push(`INSERT OR IGNORE INTO discovery (domain, source) VALUES\n  ${values};\n`);
}

for (const board of existingBoards) {
  if (!board.company || !board.platform) continue;
  lines.push(
    `INSERT OR IGNORE INTO companies (platform, slug, name, status) VALUES ` +
      `('${esc(board.platform)}', '${esc(board.company)}', ` +
      `'${esc(board.company)}', 'active');`,
  );
}

const out = join(ROOT, "seed.sql");
await writeFile(out, lines.join("\n"), "utf8");

console.log(`sites queued for discovery : ${picked.length}`);
console.log(`boards from earlier probe  : ${existingBoards.length}`);
console.log(`wrote ${out}`);
console.log(
  "\nnext: npx wrangler d1 execute remote-worldwide --remote --file=seed.sql",
);

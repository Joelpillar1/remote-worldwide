# Remote Worldwide — Cloudflare job board

A job board that reads companies' **own** career pages, keeps only roles that are
remote and not tied to a country, and links every role straight to the company's
posting.

It has two halves:

- **The site** lives on Cloudflare — a read-only Worker, a static page and a D1
  database. It never crawls, so it costs almost nothing and cannot exhaust the
  free plan on its own.
- **The fetching** runs off Cloudflare, from `scripts/fetch.mjs`, whenever you
  start it. One round visits websites, reads boards, saves new roles and stops.

No company list is written into the code. Fetching discovers boards by visiting
company websites and recognising the five job platforms they use (Greenhouse,
Lever, Ashby, Workable, SmartRecruiters).

## Fetching on demand

```bash
cd worker
export CLOUDFLARE_API_TOKEN=...
export CLOUDFLARE_ACCOUNT_ID=...

node scripts/fetch.mjs                      # a normal round
node scripts/fetch.mjs --boards 400 --domains 800   # a big round
node scripts/fetch.mjs --domains 0          # boards only
node scripts/fetch.mjs --boards 0 --domains 500     # websites only
```

A round does four things:

1. **Websites** — visits waiting company sites (careers page, jobs page,
   homepage), names the platform behind the careers page, saves the board.
2. **Boards** — reads the boards that are due, keeps remote-worldwide roles
   posted in the last 60 days, closes roles that disappeared.
3. **Housekeeping** — closes aged roles, drops old history.
4. **Stats** — refreshes the cached headline numbers the page shows.

Websites are walked in domain order from where the last round stopped
(`discovery_cursor`), and boards are chosen from the `(status, next_check_at)`
index, so a round reads a few hundred rows instead of scanning the whole list.
That is what keeps it inside D1's free daily row-read allowance.

### Loading known company boards

Guessing career pages is slow — most company websites do not publish a board at
all. A public directory lists company job boards across the big platforms, every
address checked against the platform's own public API, so one command adds
thousands of companies whose postings can be read directly:

```bash
node scripts/import-boards.mjs            # everything on a platform we read
node scripts/import-boards.mjs --limit 500
```

It only adds boards that are new, so it is safe to run again later. Website
discovery still runs in every round and keeps adding boards that the directory
does not list.

Add `LOCAL_DB=./copy.db` to run the same round against a local SQLite copy of
the schema instead of the live database:

```bash
sqlite3 copy.db < schema.sql
LOCAL_DB=copy.db node scripts/fetch.mjs --boards 5 --domains 3
```

## Deploying the site

```bash
cd worker
npm install
npm run db:create     # only the first time; paste the printed id into wrangler.jsonc
npm run db:init       # creates the tables
npm run seed          # builds seed.sql from a public company directory
npx wrangler d1 execute remote-worldwide --remote --file=seed.sql
npm run deploy
```

`wrangler.jsonc` deliberately has **no cron triggers**: nothing wakes the Worker
on a schedule, so the free plan is spent only on real page views.

## API

| Endpoint | Returns |
| --- | --- |
| `/api/jobs?q=&reach=&company=&offset=` | roles, newest first, worldwide first |
| `/api/companies` | companies that currently have roles |
| `/api/stats` | headline counts, cached |

## Local preview

```bash
npm run db:init:local
npx wrangler dev --port 8787
```

## Rules it follows

- Reads the same public JSON the company's own careers page calls.
- One request per board per round, with an identifying user agent.
- Keeps only roles that are remote and not tied to a country, posted within the
  last 60 days.
- Stores titles, locations, pay, links and a 300-character plain teaser only —
  never job descriptions. All links go to the company's own posting.
- Retires a board after repeated failures instead of hammering it.

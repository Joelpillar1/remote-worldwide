# Remote Worldwide

A job board for remote roles that companies post on their own career pages. No LinkedIn, no third-party job sites.

- Live site: https://remote-worldwide.remote-worldwide.workers.dev
- Landing page: `/`
- Job board: `/dashboard`

## Layout

- `worker/` — Cloudflare Worker. It serves the two pages and three read-only JSON endpoints (`/api/jobs`, `/api/companies`, `/api/hiring`, `/api/stats`), all on the free plan.
- `worker/schema.sql` — D1 tables.
- `worker/scripts/` — crawl and import scripts. They run on demand from a laptop, not on Cloudflare, so the free plan is not spent on fetching.
- `worker/public/` — the pages, the font and the saved company logos.

## Run

```bash
cd worker
npm install
npx wrangler d1 execute remote-worldwide --file schema.sql --remote
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...
npx wrangler deploy
```

Fetch jobs from the companies:

```bash
node scripts/import-boards.mjs   # load the directory of companies once
node scripts/fetch.mjs --boards 400 --domains 600
```

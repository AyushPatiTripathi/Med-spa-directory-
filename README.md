# Med Spa Directory

Internal tool. See `docs/PLAN.md` for architecture and schema.

## Local setup
1. `cp .env.example .env` and fill `DATABASE_URL_DIRECT` / `DATABASE_URL_POOLED` (Postgres 18, same as Neon's default).
2. `npm install && npm run db:migrate`

## Commands
- `npm test`, `npm run typecheck`
- `npm run stage:ingest -- --country US --state TX --release 2026-12-16.0`
- `npm run stage:normalize -- --country US --state TX` (candidates -> businesses, locations, contacts, sourced values)
- `npm run stage:dedupe -- --country US --state TX` (certain duplicates -> merged_into_id, uncertain -> review)
- `npm run dev` (UI at http://localhost:3000)
- `npm run stage:preclassify -- --country US --state TX` (dry run; add `--apply` to write)
- Move data to another database (e.g. Neon) without re-ingesting:
  1. `npm run db:migrate -- --url "<target>"`
  2. `npm run db:export`
  3. `NEON_DIRECT="<target>" npm run db:import -- --url-env NEON_DIRECT`
  Import refuses non-empty tables (use `--truncate` to replace), verifies row counts and resets id sequences.

## Crawl, verify, classify, people (Milestone 4)

One polite fetch pass per website feeds all four stages (no page cache is kept; only extracted facts and source URLs are stored).

```bash
npx tsx scripts/crawl-sample.ts        # creates the 50-record stratified test job, prints its id
npx tsx scripts/crawl-ids.ts 12 34     # creates a job for specific business ids
npm run stage:crawl -- --job <id>      # runs or resumes a job; finished items are skipped
npm run stage:crawl -- --job <id> --retry-failed
```

- Identifies itself as `MedSpaDirectoryBot/0.1`. Set the optional `CRAWLER_CONTACT` in `.env` to add a contact URL. Do not put a personal email there.
- Obeys robots.txt (incl. Crawl-delay), waits at least 2 s between requests to the same host, backs off on 429/5xx/timeouts and gives up on a host after 3 consecutive failures.
- Never fetches Facebook, Instagram, Google, YouTube, TikTok, LinkedIn, X or Yelp. Social links are saved only when found on a business's own website.
- Booking, payment and link-in-bio pages are not crawled; those businesses are classified from Overture data only.
- A per-job JSONL report of what was extracted (with source URLs) is written to `.data/crawl-reports/` (git-ignored).
- Classification is rules-based (`src/pipeline/classify/rules.ts`), no AI model calls.

## Manual add/edit, review queue, jobs (Milestone 5)

```bash
npm run dev          # the web app
npm run worker       # runs queued jobs from the Jobs page (leave it running; Ctrl-C re-queues the job it is on)
```

- **Add business** (`/add`) and **edit in place** on a business page. Every manual value is saved as `manual` and locked (🔒): no pipeline stage can overwrite it, and a differing scraped value becomes a *suggestion*.
- **Hide, never delete**: businesses, contacts, people and links are hidden with a locked flag and can be restored from the business page.
- **Review** (`/review`): possible duplicates (merge either way or keep separate; a merge is undone from the business page), suggestions (accept or reject), unknown types, conflicts, and businesses that need a real website.
- **Jobs** (`/jobs`): create a crawl job for a region, then Stop, Resume or Retry failed. The database is the queue (`FOR UPDATE SKIP LOCKED`); a worker that stops heartbeating has its job re-queued automatically.

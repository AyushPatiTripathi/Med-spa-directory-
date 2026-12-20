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

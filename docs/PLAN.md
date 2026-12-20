# Med Spa Directory: Milestone 1 plan

Status: proposal, awaiting approval. No code written.

## 1. Architecture

```
Next.js (App Router, UI + API routes)  ──►  Neon Postgres  ◄──  Worker (Node, tsx)
   starts jobs, shows progress               job queue = crawl_jobs/job_items     runs stages
   edits records, review queue               all state lives here                 DuckDB, Cheerio, Playwright
```

- One repo, one `package.json`. Folders: `src/app` (UI), `src/db` (Drizzle schema, migrations), `src/pipeline/<stage>` (pure logic, no I/O where possible), `src/worker` (queue loop), `src/lib` (normalizers, lock logic), `tests/`.
- Stage code is shared. The worker calls it, and each stage also has a CLI entry (`npm run stage:ingest -- --country US --state TX`), so it is runnable by hand.
- **Queue.** The UI inserts a `crawl_jobs` row (state `queued`) and its `job_items`. The worker polls with `SELECT … FOR UPDATE SKIP LOCKED`, sets a heartbeat, and processes items. A stale heartbeat means the job is reclaimed. The worker uses Neon's direct (non-pooled) connection, and the app uses the pooled one.
- **Resumable and idempotent.** Each item is `pending → running → done|failed`. Re-running skips `done` items. All writes are upserts keyed on natural keys (Overture ID, `(entity, field, source, source_url)`).
- **Manual lock.** One function, `writeFieldValue()`, is the only write path for pipeline stages. If a `manual` row exists for that entity and field, the new value is stored as a `suggestions` row (pending) and the live value does not change. Stages cannot bypass it, and the unit tests cover it.
- **Crawler.** A custom `User-Agent` with a contact URL, robots.txt cached per domain, one request at a time per domain with a minimum delay (default 2s), exponential backoff on 429 and 5xx, and a per-domain stop after repeated failures. Plain HTTP and Cheerio first. Playwright only when the page has no usable content without JS. No Facebook, Instagram or Google fetching; social links are read from the business's own pages only.
- **Tests.** Vitest. Fixtures are saved HTML pages for extraction and hand-written cases for normalize, dedupe, classify and the lock.

## 2. Findings from checking current docs (they affect the build)

**Overture.** The docs say the `categories` property was removed from the places schema in the 2026-09-23.0 release. It is replaced by `taxonomy` (`primary`, `hierarchy`, `alternates`) and `basic_category`. The search snippets did not confirm whether a med-spa category exists. Plan: in Milestone 2, before writing the filter, I query one real parquet file, list the actual columns and the distinct taxonomy values containing `spa`, `beauty`, `medical`, `aesthetic`, and show you the result. The name match (med spa, medspa, medical spa, aesthetics) is the fallback and the main filter if no good category exists. Release path pattern: `s3://overturemaps-us-west-2/release/<version>/theme=places/type=place/*` (to be verified in M2 as well). Overture attribution and license are stored with every candidate.

**Apollo.** The People Search docs say the endpoint consumes credits and is not available on free plans. Apollo's marketing page claims the API is on every plan. These conflict. Enrichment (`/api/v1/people/match`) is documented at 1 to 9 credits per person. I did not read the live pages, only search snippets, so I cannot say what your plan allows. Plan: the Milestone 6 code starts with a single zero-cost capability probe that only runs after you approve it, and falls back to CSV export and re-import if the API is refused. Credit estimates are shown before any call, and nothing runs without your confirmation.

## 3. Schema

Tables as you specified them, plus the changes below. Per your rule, **nothing below is applied until you approve it.**

### 3.1 Your tables, with my column and constraint choices

| Table | Notes |
|---|---|
| `regions` | `id`, `parent_id` (self FK), `type` enum(`country`,`state`,`city`), `name`, `country_code` (US/GB/CA), plus `code` (e.g. `TX`) and `slug`. Unique `(parent_id, type, slug)`. Index on `(country_code, type)`. |
| `businesses` | As specified. `business_type` enum(`med_spa`,`surgery_with_med_spa`,`not_relevant`,`unknown`), default `unknown`. Indexes: `domain`, `lower(name)` trigram, `(business_type, is_hidden)`. `domain` is not unique, because a chain shares one. `created_by` is enum(`pipeline`,`manual`). |
| `locations` | As specified. `status` enum(`open`,`closed`,`unknown`,`no_website`,`dead_website`). Unique `overture_id` (nullable). Indexes: `business_id`, `city_id`, `(latitude, longitude)`. |
| `contact_points` | Unique `(location_id, type, value)`. `value` is stored normalized (E.164 or lowercase email). |
| `people` | `role` is stored verbatim as the source states it. Unique `(business_id, lower(full_name), role)`. |
| `social_links` | Unique `(business_id, platform, url)`. |
| `field_sources` | As specified. Unique `(entity_type, entity_id, field, source, source_url, value)`. Index `(entity_type, entity_id, field)`. Status enum as you listed. |
| `suggestions` | As specified. Unique on `field_source_id`. |
| `crawl_jobs` | `region_id` points at the state chosen. Index `(state, created_at)`. |
| `job_items` | Unique `(job_id, business_id)`. Index `(job_id, state)`. |

### 3.2 Proposed additions (each needs your OK)

1. **`overture_candidates`** (staging): `overture_id` (PK), `release`, raw name, address parts, phone, website, taxonomy/category values, lat/lon, `attribution`/`license`, `ingested_at`, `processed_at`. Why: ingest stays a streaming copy that is safe to re-run, and normalize/dedupe reads from it instead of re-reading S3. Attribution lives here, so it survives merges.
2. **`duplicate_candidates`**: `id`, `business_a`, `business_b`, `reason` (domain/phone/name+address), `score`, `state` (pending/merged/kept_separate). Why: uncertain matches go to the review queue and not into a merge. "Kept separate" decisions are remembered so the same pair isn't re-flagged.
3. **`crawl_jobs` extra columns**: `params jsonb`, `heartbeat_at`, `created_at`, `worker_id`. Why: stale-job reclaim, the retry button, and the UI progress view.
4. **`field_sources` extra columns**: `is_current boolean`, `locked boolean` (true for `manual`). Why: the lock check and the "current value" lookup become simple indexed reads, and old observations are kept as history.
5. **`businesses.merged_into_id`** (nullable). Why: merges are reversible, so no data is deleted.
6. **`crawl_pages`** (cache): `business_id`, `url`, `fetched_at`, `http_status`, `content_hash`, `html` (compressed). Why: a re-run does not hit sites again, and extraction can be re-tested offline. This is optional. Say no if you'd rather keep the database small.

### 3.3 Where the rules land

- **Apollo tagging:** `field_sources.source = 'apollo'`. Exports filter it out by default. It cannot reach the export unless you switch it on.
- **Hide, don't delete:** `businesses.is_hidden`. Ingest skips an `overture_id` that belongs to a hidden business.
- **Missing means empty:** there are no default or generated values. The nullable columns stay null, and an empty row is never written.

## 4. Pipeline stages: how each one is made resumable

| Stage | Input → output | Safe to run twice because |
|---|---|---|
| 1 Ingest | Overture via DuckDB → `overture_candidates` | upsert on `overture_id`, streamed in batches of ~5k, never fully in memory |
| 2 Normalize/dedupe | candidates → businesses/locations/contacts | natural-key upserts, `processed_at` marker |
| 3 Crawl/verify | website pages → field_sources with `confirmed` or `conflicting` | `job_items` state, page cache |
| 4 Classify | page text + name → `business_type`, `type_reason` | deterministic, rule-based first (see 5) |
| 5 People | team/about pages → `people` | unique key, role kept verbatim |
| 6 Apollo | gaps only → `field_sources` (source `apollo`) | confirmation step, credit estimate first |

## 5. Decisions I'd like you to confirm

1. **Classifier.** Rules and keyword scoring on website text (offers injectables, laser, Botox, filler plus a medical supervision signal; surgical-practice terms flag `surgery_with_med_spa`; eye surgeon, salt spa, day spa without medical services → `not_relevant`; anything unclear → `unknown` and the review queue). It makes no AI model calls. If rules prove too weak at the Milestone 4 test on 50 records, I'll ask before using a model.
2. **City regions.** Cities come from the address locality in the data and are created as `regions` rows on demand. Names are normalized (case, accents) but not merged by fuzzy match.
3. **GB and CA regions.** Overture's `region` values for these countries may be codes that need mapping (for example nations and counties for the UK). I'll check real data in Milestone 7 and propose the mapping then. Milestones 2 to 6 only touch Texas.
4. **Testing stack.** Vitest, with `@duckdb/node-api` for DuckDB.

## 6. What I need from you before Milestone 2

- A **Neon connection string** (direct and pooled) for a project or branch, in `.env`. I never read or print it.
- Approval of 3.2 (or which items to drop).
- Confirmation that "State" in the UI means US states, UK nations/regions and Canadian provinces, all stored in `regions` with `type = state`.

## 7. Risks I can already see

- Overture has no owner or email data, so owner and email coverage will depend entirely on the crawler. Coverage will be reported separately, as you asked.
- Overture's 2026 schema change could make the category filter differ from older tutorials. This is why the first M2 step is a schema check.
- Many sites block bots or render with JS. Those rows stay marked, not deleted, and the Playwright path is the fallback.
- The 90% accuracy target can only be measured once you have hand-checked the 100 sample records in Milestone 7.

Sources:
- [Overture places guide](https://docs.overturemaps.org/guides/places)
- [Overture 2025-12-17 release notes](https://docs.overturemaps.org/blog/2025/12/17/release-notes/)
- [Overture taxonomy](https://docs.overturemaps.org/guides/places/taxonomy/)
- [Apollo API pricing](https://docs.apollo.io/docs/api-pricing)
- [Apollo People Search](https://docs.apollo.io/docs/people-search)
- [Apollo People Enrichment](https://docs.apollo.io/reference-link/people-enrichment)

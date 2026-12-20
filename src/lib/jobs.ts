import { and, eq, inArray, sql } from "drizzle-orm";
import type { createDb } from "@/db/client";
import { crawlJobs, jobItems } from "@/db/schema";
import { BUSINESS_TYPES } from "@/lib/manual";
import { createCrawlJob } from "@/pipeline/crawl/runner";

type Db = ReturnType<typeof createDb>["db"];

export type JobScope = {
  countryCode: string;
  stateCode?: string; // region code, e.g. TX
  cityId?: number;
  onlyUncrawled: boolean; // skip businesses that already have a crawl result
  types: string[]; // business types to include; empty = all except not_relevant
  includeNoWebsite: boolean; // businesses without a website finish instantly; off by default
  limit?: number;
};

/** Creates a queued crawl job for the canonical (unmerged, visible) businesses in a scope. The worker picks it up. */
export async function createCrawlJobFromScope(db: Db, s: JobScope): Promise<{ ok: true; jobId: number; total: number } | { ok: false; error: string }> {
  const types = (s.types.length ? s.types : ["med_spa", "surgery_with_med_spa", "unknown"]).filter((t) => (BUSINESS_TYPES as readonly string[]).includes(t));
  if (!types.length) return { ok: false, error: "Choose at least one business type." };
  const limit = Math.min(Math.max(s.limit ?? 5000, 1), 50000);
  const rows = await db.execute<{ id: number }>(sql`
    SELECT DISTINCT b.id FROM businesses b
    JOIN locations l ON l.business_id = b.id AND l.merged_into_id IS NULL
    JOIN regions c ON c.id = l.city_id
    JOIN regions st ON st.id = c.parent_id
    WHERE b.merged_into_id IS NULL AND NOT b.is_hidden
      AND st.country_code = ${s.countryCode.toUpperCase()}
      ${s.stateCode ? sql`AND st.code = ${s.stateCode.toUpperCase()}` : sql``}
      ${s.cityId ? sql`AND c.id = ${s.cityId}` : sql``}
      AND b.business_type::text IN (${sql.join(types.map((t) => sql`${t}`), sql`, `)})
      ${s.includeNoWebsite ? sql`` : sql`AND b.website IS NOT NULL`}
      ${s.onlyUncrawled ? sql`AND NOT EXISTS (SELECT 1 FROM field_sources f WHERE f.entity_type = 'business' AND f.entity_id = b.id AND f.field = 'website_status' AND f.source = 'website')` : sql``}
    ORDER BY b.id LIMIT ${limit}`);
  if (!rows.rows.length) return { ok: false, error: "No businesses match this scope." };
  let regionId: number | null = null;
  if (s.stateCode) {
    const r = await db.execute<{ id: number }>(sql`SELECT id FROM regions WHERE type = 'state' AND country_code = ${s.countryCode.toUpperCase()} AND code = ${s.stateCode.toUpperCase()} LIMIT 1`);
    regionId = r.rows[0]?.id ?? null;
  }
  const jobId = await createCrawlJob(db, { businessIds: rows.rows.map((r) => r.id), regionId, params: { scope: s } });
  return { ok: true, jobId, total: rows.rows.length };
}

/** Stop: a queued or running job becomes cancelled; the worker stops after the item it is on. Nothing is lost. */
export async function stopJob(db: Db, jobId: number): Promise<boolean> {
  const r = await db.update(crawlJobs).set({ state: "cancelled" }).where(and(eq(crawlJobs.id, jobId), inArray(crawlJobs.state, ["queued", "running"]))).returning({ id: crawlJobs.id });
  return r.length > 0;
}

/**
 * Resume (or retry): a cancelled, failed or finished job goes back to queued. Finished items stay finished;
 * items left running by a crash go back to pending; failed items go back to pending only when retryFailed is set.
 */
export async function requeueJob(db: Db, jobId: number, retryFailed: boolean): Promise<boolean> {
  return db.transaction(async (tx) => {
    const r = await tx.update(crawlJobs).set({ state: "queued", workerId: null, error: null, finishedAt: null }).where(and(eq(crawlJobs.id, jobId), inArray(crawlJobs.state, ["cancelled", "failed", "done"]))).returning({ id: crawlJobs.id });
    if (!r.length) return false;
    await tx.update(jobItems).set({ state: "pending" }).where(and(eq(jobItems.jobId, jobId), inArray(jobItems.state, retryFailed ? ["running", "failed"] : ["running"])));
    return true;
  });
}

/** Atomically claims the oldest queued crawl job (FOR UPDATE SKIP LOCKED, so two workers never take the same one). */
export async function claimJob(db: Db, workerId: string): Promise<number | null> {
  const r = await db.execute<{ id: number }>(sql`
    UPDATE crawl_jobs SET state = 'running', worker_id = ${workerId}, started_at = coalesce(started_at, now()), heartbeat_at = now()
    WHERE id = (SELECT id FROM crawl_jobs WHERE state = 'queued' AND stage = 'crawl' ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1)
    RETURNING id`);
  return r.rows[0]?.id ?? null;
}

/** A running job whose worker stopped heartbeating (crash, machine off) goes back to the queue. */
export async function reclaimStaleJobs(db: Db, staleSeconds = 120): Promise<number> {
  const r = await db.execute(sql`UPDATE crawl_jobs SET state = 'queued', worker_id = NULL WHERE state = 'running' AND (heartbeat_at IS NULL OR heartbeat_at < now() - make_interval(secs => ${staleSeconds}))`);
  return r.rowCount ?? 0;
}

export async function heartbeat(db: Db, jobId: number) {
  await db.update(crawlJobs).set({ heartbeatAt: sql`now()` }).where(eq(crawlJobs.id, jobId));
}

/** Worker shutting down mid-job: hand the job back to the queue; finished items stay finished. */
export async function releaseJob(db: Db, jobId: number): Promise<void> {
  await db.execute(sql`UPDATE crawl_jobs SET state = 'queued', worker_id = NULL WHERE id = ${jobId} AND state = 'running'`);
  await db.update(jobItems).set({ state: "pending" }).where(and(eq(jobItems.jobId, jobId), eq(jobItems.state, "running")));
}

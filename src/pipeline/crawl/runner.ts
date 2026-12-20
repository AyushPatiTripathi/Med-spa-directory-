import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { createDb } from "@/db/client";
import { crawlJobs, jobItems } from "@/db/schema";
import { ownDomain } from "@/lib/normalize";
import { applySite, loadContext, type ApplySummary } from "./apply";
import { PoliteFetcher } from "./fetcher";
import { crawlSite } from "./site";

type Db = ReturnType<typeof createDb>["db"];

export async function createCrawlJob(db: Db, o: { businessIds: number[]; regionId?: number | null; params?: Record<string, unknown> }): Promise<number> {
  const [job] = await db.insert(crawlJobs).values({ stage: "crawl", state: "queued", regionId: o.regionId ?? null, total: o.businessIds.length, params: o.params ?? {} }).returning({ id: crawlJobs.id });
  for (let i = 0; i < o.businessIds.length; i += 500) {
    await db.insert(jobItems).values(o.businessIds.slice(i, i + 500).map((businessId) => ({ jobId: job!.id, businessId }))).onConflictDoNothing();
  }
  return job!.id;
}

export type RunOptions = {
  concurrency?: number; retryFailed?: boolean; fetcher?: PoliteFetcher; reportPath?: string; log?: (m: string) => void;
  /** Checked before every item. True means "stop taking new items" (shutdown). A job set to cancelled in the database also stops it. */
  shouldStop?: () => boolean;
};

/**
 * Runs (or resumes) one crawl job. Items already `done` are skipped; items left `running` by a crash are retried;
 * `retryFailed` also retries `failed` ones. Safe to run twice: every write is an upsert or lock-aware.
 * One item = fetch the site, verify values, classify and find people, in a single polite pass
 * (pages are not stored, so there is only one fetch per site).
 */
export async function runCrawlJob(db: Db, jobId: number, o: RunOptions = {}) {
  const log = o.log ?? (() => {});
  const fetcher = o.fetcher ?? new PoliteFetcher();
  // a job stopped from the UI between "claimed" and "started" must stay stopped
  const started = await db
    .update(crawlJobs)
    .set({ state: "running", startedAt: sql`coalesce(${crawlJobs.startedAt}, now())`, heartbeatAt: sql`now()`, error: null })
    .where(and(eq(crawlJobs.id, jobId), inArray(crawlJobs.state, ["queued", "running", "failed"])))
    .returning({ id: crawlJobs.id });
  if (!started.length) return { summaries: [] as ApplySummary[], fetcher: fetcher.stats, done: 0, failed: 0, stopped: true };
  let stopped = false;
  const mustStop = async () => {
    if (o.shouldStop?.()) return true;
    const [j] = await db.select({ state: crawlJobs.state }).from(crawlJobs).where(eq(crawlJobs.id, jobId));
    return j?.state !== "running";
  };

  const states = o.retryFailed ? (["pending", "running", "failed"] as const) : (["pending", "running"] as const);
  const items = await db.select().from(jobItems).where(and(eq(jobItems.jobId, jobId), inArray(jobItems.state, [...states])));
  const queue = [...items];
  const summaries: ApplySummary[] = [];
  if (o.reportPath) mkdirSync(dirname(o.reportPath), { recursive: true });

  const work = async () => {
    for (let it = queue.shift(); it; it = queue.shift()) {
      if (stopped || (await mustStop())) { stopped = true; return; }
      await db.update(jobItems).set({ state: "running", attempts: sql`${jobItems.attempts} + 1` }).where(eq(jobItems.id, it.id));
      try {
        const ctx = await loadContext(db, it.businessId);
        if (!ctx) throw new Error("business not found");
        let summary: ApplySummary;
        let extracted: unknown = null;
        if (!ctx.website) {
          summary = await applySite(db, ctx, null, "no_website");
        } else if (!ownDomain(ctx.website)) {
          // a booking, payment or link-in-bio page, not the business's own site: not crawled
          summary = await applySite(db, ctx, null, "platform");
        } else {
          const site = await crawlSite(fetcher, ctx.website);
          summary = await applySite(db, ctx, site);
          extracted = site.pages.map((p) => ({ url: p.url, title: p.title, schemaNames: p.schemaNames, phones: p.phones, emails: p.emails, addresses: p.addresses.map((a) => a.raw), socials: p.socials.map((s) => s.url), closed: p.closedSignals }));
        }
        summaries.push(summary);
        if (o.reportPath) appendFileSync(o.reportPath, JSON.stringify({ jobItemId: it.id, businessName: ctx.name, website: ctx.website, summary, extracted }) + "\n");
        await db.update(jobItems).set({ state: "done", lastError: null }).where(eq(jobItems.id, it.id));
        await db.update(crawlJobs).set({ done: sql`${crawlJobs.done} + 1`, heartbeatAt: sql`now()` }).where(eq(crawlJobs.id, jobId));
        log(`#${it.businessId} ${ctx.name.slice(0, 40)} -> ${summary.outcome} type=${summary.type}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await db.update(jobItems).set({ state: "failed", lastError: msg.slice(0, 500) }).where(eq(jobItems.id, it.id));
        await db.update(crawlJobs).set({ failed: sql`${crawlJobs.failed} + 1`, heartbeatAt: sql`now()` }).where(eq(crawlJobs.id, jobId));
        log(`#${it.businessId} FAILED: ${msg}`);
      }
    }
  };
  await Promise.all(Array.from({ length: o.concurrency ?? 4 }, work));

  const [left] = await db.select({ n: sql<number>`count(*)::int` }).from(jobItems).where(and(eq(jobItems.jobId, jobId), inArray(jobItems.state, ["pending", "running", "failed"])));
  const [counts] = await db.select({ done: sql<number>`count(*) filter (where state = 'done')::int`, failed: sql<number>`count(*) filter (where state = 'failed')::int` }).from(jobItems).where(eq(jobItems.jobId, jobId));
  const final = stopped ? "running" : left!.n === 0 ? "done" : counts!.failed ? "failed" : "running";
  // only a job that is still running gets a final state: a cancelled one stays cancelled
  await db
    .update(crawlJobs)
    .set({ state: final, done: counts!.done, failed: counts!.failed, finishedAt: stopped ? null : sql`now()` })
    .where(and(eq(crawlJobs.id, jobId), eq(crawlJobs.state, "running")));
  await db.update(crawlJobs).set({ done: counts!.done, failed: counts!.failed }).where(eq(crawlJobs.id, jobId));
  return { summaries, fetcher: fetcher.stats, done: counts!.done, failed: counts!.failed, stopped };
}

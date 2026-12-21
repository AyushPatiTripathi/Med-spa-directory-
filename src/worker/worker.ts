import "dotenv/config";
import os from "node:os";
import { sql } from "drizzle-orm";
import { createDb } from "@/db/client";
import { claimJob, heartbeat, reclaimStaleJobs, releaseJob } from "@/lib/jobs";
import { PoliteFetcher } from "@/pipeline/crawl/fetcher";
import { runCrawlJob } from "@/pipeline/crawl/runner";

/**
 * Job worker. The database is the queue: jobs created in the UI sit in crawl_jobs as "queued"; this process claims
 * them one at a time, works through job_items, heartbeats, and stops cleanly on Ctrl-C (the job goes back to the queue).
 *   npm run worker            (run it next to the web app; one worker is enough)
 */
const POLL_MS = 3000;
const workerId = `${os.hostname()}:${process.pid}`;
const { db, pool } = createDb("direct");
const fetcher = new PoliteFetcher(); // shared, so the per-host rate limit holds across jobs
let stopping = false;
let currentJob: number | null = null;
process.on("SIGINT", () => { stopping = true; console.log("stopping after the current items..."); });
process.on("SIGTERM", () => { stopping = true; });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
console.log(`worker ${workerId} started. User-Agent: ${fetcher.userAgent}`);
if (fetcher.userAgent.includes("CRAWLER_CONTACT-not-set")) console.log("note: CRAWLER_CONTACT is not set in .env; the User-Agent carries a placeholder.");

const beat = setInterval(() => { if (currentJob) void heartbeat(db, currentJob).catch(() => {}); }, 20_000);

while (!stopping) {
  const reclaimed = await reclaimStaleJobs(db);
  if (reclaimed) console.log(`re-queued ${reclaimed} stale job(s)`);
  const jobId = await claimJob(db, workerId);
  if (!jobId) { await sleep(POLL_MS); continue; }
  currentJob = jobId;
  console.log(`job ${jobId}: started`);
  try {
    const res = await runCrawlJob(db, jobId, { fetcher, concurrency: Number(process.env.WORKER_CONCURRENCY) || 4, reportPath: `.data/crawl-reports/job-${jobId}.jsonl`, shouldStop: () => stopping, log: (m) => console.log(`  ${m}`) });
    if (res.stopped && stopping) {
      await releaseJob(db, jobId);
    }
    console.log(`job ${jobId}: ${res.stopped ? "stopped" : "finished"} (${res.done} done, ${res.failed} failed)`);
  } catch (e) {
    console.error(`job ${jobId}: crashed`, e);
    await db.execute(sql`UPDATE crawl_jobs SET state = 'failed', error = ${String(e instanceof Error ? e.message : e).slice(0, 300)} WHERE id = ${jobId} AND state = 'running'`);
  }
  currentJob = null;
}
clearInterval(beat);
await pool.end();
console.log("worker stopped");

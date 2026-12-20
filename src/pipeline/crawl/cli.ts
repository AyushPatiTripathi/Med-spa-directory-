import "dotenv/config";
import { createDb } from "@/db/client";
import { PoliteFetcher } from "./fetcher";
import { createCrawlJob, runCrawlJob } from "./runner";

/**
 * npm run stage:crawl -- --job <id> [--retry-failed] [--concurrency 4] [--delay-ms 2000]
 * Jobs are created by the UI (Milestone 5) or by scripts/crawl-sample.ts. A job can be re-run any time:
 * finished items are skipped.
 */
const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : undefined; };
const jobId = Number(arg("job"));
if (!jobId) throw new Error("usage: stage:crawl -- --job <id>");
const { db, pool } = createDb("direct");
const fetcher = new PoliteFetcher({ minDelayMs: Number(arg("delay-ms") ?? 2000) });
const res = await runCrawlJob(db, jobId, {
  concurrency: Number(arg("concurrency") ?? 4), retryFailed: process.argv.includes("--retry-failed"), fetcher,
  reportPath: `.data/crawl-reports/job-${jobId}.jsonl`, log: (m) => console.log(m),
});
await pool.end();
console.log(JSON.stringify({ jobId, done: res.done, failed: res.failed, fetcher: res.fetcher, userAgent: fetcher.userAgent }));
export { createCrawlJob };

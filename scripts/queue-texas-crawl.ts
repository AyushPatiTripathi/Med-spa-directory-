import "dotenv/config";
import { createDb } from "@/db/client";
import { createCrawlJobFromScope } from "@/lib/jobs";
/** Queues one crawl job for the Texas businesses (the worker runs it). Default: those not crawled yet; --recrawl: all of them. npx tsx scripts/queue-texas-crawl.ts [--recrawl] */
const { db, pool } = createDb("direct");
console.log(JSON.stringify(await createCrawlJobFromScope(db, { countryCode: "US", stateCode: "TX", onlyUncrawled: !process.argv.includes("--recrawl"), types: ["med_spa", "surgery_with_med_spa", "unknown"], includeNoWebsite: false, limit: 50000 })));
await pool.end();

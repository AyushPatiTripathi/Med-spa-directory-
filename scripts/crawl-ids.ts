import "dotenv/config";
import { createDb } from "@/db/client";
import { createCrawlJob } from "@/pipeline/crawl/runner";
/** Creates a crawl job for specific business ids: npx tsx scripts/crawl-ids.ts 12 34 56 */
const { db, pool } = createDb("direct");
const ids = process.argv.slice(2).map(Number).filter(Boolean);
console.log(await createCrawlJob(db, { businessIds: ids, params: { ids } }));
await pool.end();

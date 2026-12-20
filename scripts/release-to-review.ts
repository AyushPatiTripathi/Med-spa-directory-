import "dotenv/config";
import { createDb } from "@/db/client";
import { releaseToReview } from "@/pipeline/ingest/preclassify-stage";

// npx tsx scripts/release-to-review.ts "<reason>" <overture_id> [<overture_id> ...]
const [reason, ...ids] = process.argv.slice(2);
if (!reason || !ids.length) throw new Error('usage: release-to-review.ts "<reason>" <overture_id>...');
const { db, pool } = createDb("direct");
console.log(JSON.stringify({ released: await releaseToReview(db, ids, reason) }));
await pool.end();

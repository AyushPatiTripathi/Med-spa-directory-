import "dotenv/config";
import { sql } from "drizzle-orm";
import { createDb } from "@/db/client";
import { createCrawlJob } from "@/pipeline/crawl/runner";
import { selectSample } from "@/pipeline/crawl/sample";

/**
 * Creates a crawl job for the Milestone 4 test sample (does not run it):
 *   npx tsx scripts/crawl-sample.ts   ->  prints the job id and the strata
 * Then: npm run stage:crawl -- --job <id>
 */
const HAND: [string, string][] = [
  ["Austex Wellness and Medical Spa", "hand-checked: Austex"],
  ["Dlb Enterprises, Llc Dba Austex Wellness And Medical Spa", "hand-checked: Austex (legal-name record)"],
  ["Wink Medical Aesthetics", "hand-checked: Wink"],
  ["The Golden Wink Spa", "hand-checked: Wink (similar name)"],
  ["Ritz XV", "hand-checked: Ritz XV"],
  ["Luminosity Med Spa", "hand-checked: Luminosity"],
  ["Glow Medspa", "hand-checked: Glow Medspa"],
  ["Glow Medspa - Colleyville", "hand-checked: Glow Medspa"],
  ["The Glow Medspa", "hand-checked: Glow Medspa"],
  ["GLOW Medspa", "hand-checked: Glow Medspa"],
];
const SIX = ["Artistry Medical Aesthetics", "Luxury Aesthetics Academy", "Moammar Global Aesthetics", "Aesthetics of Eleven: Artistry + Academy", "Aesthetic Next", "Dermology College of Aesthetics and Wellness"];

const { db, pool } = createDb("direct");
const pinned: { id: number; stratum: string }[] = [];
for (const [name, stratum] of [...HAND, ...SIX.map((n) => [n, "education row released to review"] as [string, string])]) {
  const r = await db.execute<{ id: number }>(sql`SELECT id FROM businesses WHERE name = ${name} AND merged_into_id IS NULL AND NOT is_hidden ORDER BY id`);
  for (const row of r.rows) pinned.push({ id: row.id, stratum });
}
const items = await selectSample(db, { pinned, total: 50 });
const strata: Record<number, string> = Object.fromEntries(items.map((i) => [i.businessId, i.stratum]));
const jobId = await createCrawlJob(db, { businessIds: items.map((i) => i.businessId), params: { sample: true, strata } });
const counts: Record<string, number> = {};
for (const i of items) counts[i.stratum] = (counts[i.stratum] ?? 0) + 1;
console.log(JSON.stringify({ jobId, total: items.length, counts }, null, 1));
await pool.end();

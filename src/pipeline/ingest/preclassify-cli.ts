import "dotenv/config";
import { createDb } from "@/db/client";
import { preclassifyStage } from "./preclassify-stage";

// npm run stage:preclassify -- --country US --state TX [--reevaluate] [--apply]
// Default is a DRY RUN: it only reports. Nothing is written without --apply.
const arg = (n: string) => process.argv[process.argv.indexOf(`--${n}`) + 1];
const { db, pool } = createDb("direct");
const res = await preclassifyStage(db, {
  country: arg("country")!,
  state: arg("state")!,
  apply: process.argv.includes("--apply"),
  reevaluate: process.argv.includes("--reevaluate"),
});
await pool.end();
console.log(JSON.stringify(res, null, 2));

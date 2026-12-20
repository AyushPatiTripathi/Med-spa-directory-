import "dotenv/config";
import { createDb } from "@/db/client";
import { dedupeState } from "./dedupe";

// npm run stage:dedupe -- --country US --state TX
const arg = (n: string) => process.argv[process.argv.indexOf(`--${n}`) + 1]!;
const { db, pool } = createDb("direct");
const res = await dedupeState(db, { country: arg("country"), state: arg("state") });
await pool.end();
console.log(JSON.stringify(res, null, 2));

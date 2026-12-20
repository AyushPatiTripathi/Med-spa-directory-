import "dotenv/config";
import { createDb } from "@/db/client";
import { normalizeState } from "./normalize";

// npm run stage:normalize -- --country US --state TX
const arg = (n: string) => process.argv[process.argv.indexOf(`--${n}`) + 1]!;
const { db, pool } = createDb("direct");
const res = await normalizeState(db, { country: arg("country"), state: arg("state") });
await pool.end();
console.log(JSON.stringify(res, null, 2));

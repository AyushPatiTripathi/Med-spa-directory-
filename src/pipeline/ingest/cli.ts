import "dotenv/config";
import { createDb } from "@/db/client";
import { ingestState } from "./ingest";

// npm run stage:ingest -- --country US --state TX --release 2026-12-16.0
function arg(name: string, def?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i > -1 ? process.argv[i + 1] : def;
  if (!v) throw new Error(`Missing --${name}`);
  return v;
}

const { db, pool } = createDb("direct");
const t0 = Date.now();
const res = await ingestState(db, {
  release: arg("release", "2026-12-16.0"),
  country: arg("country"),
  state: arg("state"),
  log: (m) => console.log(m),
});
await pool.end();
console.log(JSON.stringify({ ...res, seconds: Math.round((Date.now() - t0) / 1000) }));

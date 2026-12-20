import "dotenv/config";
import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import pg from "pg";
import Cursor from "pg-cursor";
import { TABLES } from "./db-tables";

/**
 * Dump every table to NDJSON (one row_to_json per line) + manifest.json.
 * Streams with a cursor; never holds a table in memory.
 *   npm run db:export [-- --out .data/dump] [--url-env SOME_ENV_VAR]
 * Source defaults to DATABASE_URL_DIRECT. Connection strings are never printed.
 */
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const urlEnv = arg("url-env");
const url = urlEnv ? process.env[urlEnv] : process.env.DATABASE_URL_DIRECT;
if (!url) throw new Error(`${urlEnv ?? "DATABASE_URL_DIRECT"} is not set`);
const out = arg("out") ?? ".data/dump";
mkdirSync(out, { recursive: true });

const client = new pg.Client({ connectionString: url });
await client.connect();
const manifest: Record<string, number> = {};

for (const table of TABLES) {
  const file = createWriteStream(join(out, `${table}.ndjson`));
  const cursor = client.query(new Cursor(`SELECT row_to_json(t)::text AS j FROM "${table}" t`));
  let n = 0;
  for (;;) {
    const rows: { j: string }[] = await cursor.read(2000);
    if (!rows.length) break;
    const ok = file.write(rows.map((r) => r.j).join("\n") + "\n");
    n += rows.length;
    if (!ok) await once(file, "drain");
  }
  await cursor.close();
  file.end();
  await once(file, "finish");
  manifest[table] = n;
  console.log(`exported ${table}: ${n}`);
}
writeFileSync(join(out, "manifest.json"), JSON.stringify({ exportedAt: new Date().toISOString(), tables: manifest }, null, 2));
await client.end();

import "dotenv/config";
import { createWriteStream, mkdirSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import pg from "pg";
import Cursor from "pg-cursor";
import { TABLES, checksumSql } from "./db-tables";

/**
 * Dump every table to NDJSON (one row_to_json per line) + manifest.json.
 * Streams with a cursor; never holds a table in memory. Everything is read in ONE repeatable-read snapshot, so the tables agree
 * with each other even while a worker is writing, and each table's row count and content checksum are recorded in the manifest.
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
const checksums: Record<string, string> = {};

// every table of the database must be in TABLES, or it would silently not be moved
const { rows: present } = await client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '__drizzle_migrations'`);
const missing = present.map((r: { table_name: string }) => r.table_name).filter((n: string) => !(TABLES as readonly string[]).includes(n));
if (missing.length) throw new Error(`Tables not covered by db-tables.ts: ${missing.join(", ")}`);

await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
await client.query("SET LOCAL TIME ZONE 'UTC'");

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
  checksums[table] = (await client.query(checksumSql(table))).rows[0].sum;
  console.log(`exported ${table}: ${n} rows, checksum ${checksums[table]!.slice(0, 8)}…`);
}
await client.query("COMMIT");
writeFileSync(join(out, "manifest.json"), JSON.stringify({ exportedAt: new Date().toISOString(), tables: manifest, checksums }, null, 2));
await client.end();

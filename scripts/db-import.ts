import "dotenv/config";
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import pg from "pg";
import { IDENTITY_TABLES, TABLES } from "./db-tables";

/**
 * Restore a dump made by db:export into ANOTHER, already-migrated database.
 *   npm run db:import -- --url-env NEON_DIRECT [--in .data/dump] [--truncate]
 * (or --url <connection string>). There is deliberately no default target.
 * Refuses to load into non-empty tables unless --truncate. Verifies row counts
 * against manifest.json and resets identity sequences. URLs are never printed.
 */
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const urlEnv = arg("url-env");
const url = arg("url") ?? (urlEnv ? process.env[urlEnv] : undefined);
if (!url) throw new Error("Pass --url-env <ENV_VAR_NAME> or --url <connection string>. There is no default target.");
if (url === process.env.DATABASE_URL_DIRECT && !process.argv.includes("--allow-same")) {
  throw new Error("Target equals DATABASE_URL_DIRECT (the source). Refusing; pass a different target.");
}
const dir = arg("in") ?? ".data/dump";
const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { tables: Record<string, number> };
const truncate = process.argv.includes("--truncate");
const BATCH = 1000;

const client = new pg.Client({ connectionString: url });
await client.connect();

// preflight: tables exist and are empty
for (const t of TABLES) {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM "${t}"`).catch(() => {
    throw new Error(`Table "${t}" is missing in the target. Run db:migrate against it first.`);
  });
  if (rows[0].n > 0 && !truncate) throw new Error(`Target table "${t}" has ${rows[0].n} rows. Use --truncate to replace.`);
}

await client.query("BEGIN");
try {
  if (truncate) await client.query(`TRUNCATE ${TABLES.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`);
  for (const t of TABLES) {
    const rl = createInterface({ input: createReadStream(join(dir, `${t}.ndjson`)), crlfDelay: Infinity });
    let buf: string[] = [];
    let n = 0;
    const flush = async () => {
      if (!buf.length) return;
      await client.query(
        `INSERT INTO "${t}" OVERRIDING SYSTEM VALUE SELECT * FROM json_populate_recordset(null::"${t}", $1::json)`,
        ["[" + buf.join(",") + "]"],
      );
      n += buf.length;
      buf = [];
    };
    for await (const line of rl) {
      if (!line) continue;
      buf.push(line);
      if (buf.length >= BATCH) await flush();
    }
    await flush();
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM "${t}"`);
    if (rows[0].n !== manifest.tables[t]) throw new Error(`Count mismatch in ${t}: dump ${manifest.tables[t]}, target ${rows[0].n}`);
    console.log(`restored ${t}: ${n}`);
  }
  for (const t of IDENTITY_TABLES) {
    await client.query(
      `SELECT setval(pg_get_serial_sequence('"${t}"', 'id'), coalesce(max(id), 1), max(id) IS NOT NULL) FROM "${t}"`,
    );
  }
  await client.query("COMMIT");
  console.log("restore complete, counts verified, sequences reset");
} catch (e) {
  await client.query("ROLLBACK");
  throw e;
} finally {
  await client.end();
}

import "dotenv/config";
import { createReadStream, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import pg from "pg";
import { IDENTITY_TABLES, TABLES, checksumSql } from "./db-tables";

/**
 * Restore a dump made by db:export into ANOTHER, already-migrated database.
 *   npm run db:import -- --url-env NEON_DIRECT [--in .data/dump] [--truncate]
 * (or --url <connection string>). There is deliberately no default target.
 * Refuses to load into non-empty tables unless --truncate. Verifies row counts and content
 * checksums against manifest.json (a mismatch rolls everything back) and resets identity sequences. URLs are never printed.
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
const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { tables: Record<string, number>; checksums?: Record<string, string> };
if (!manifest.checksums) throw new Error("manifest.json has no checksums: re-run db:export with the current scripts.");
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

// columns that reference the same table (merged_into_id, parent_id): a batch can point at a row loaded later, so they are
// loaded as NULL and filled in once the whole table is there (needs no special privileges, unlike disabling triggers)
const selfRefs = new Map<string, string>();
{
  const { rows } = await client.query(`
    SELECT c.conrelid::regclass::text AS t, a.attname AS col FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.contype = 'f' AND c.conrelid = c.confrelid AND array_length(c.conkey, 1) = 1`);
  for (const r of rows as { t: string; col: string }[]) selfRefs.set(r.t.replace(/"/g, ""), r.col);
}

await client.query("BEGIN");
await client.query("SET LOCAL TIME ZONE 'UTC'");
try {
  if (truncate) await client.query(`TRUNCATE ${TABLES.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`);
  for (const t of TABLES) {
    const rl = createInterface({ input: createReadStream(join(dir, `${t}.ndjson`)), crlfDelay: Infinity });
    let buf: string[] = [];
    let n = 0;
    const selfCol = selfRefs.get(t);
    const later: { id: number; ref: number }[] = [];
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
      if (selfCol) {
        const row = JSON.parse(line) as Record<string, unknown>;
        if (row[selfCol] !== null && row[selfCol] !== undefined) { later.push({ id: row.id as number, ref: row[selfCol] as number }); row[selfCol] = null; }
        buf.push(JSON.stringify(row));
      } else buf.push(line);
      if (buf.length >= BATCH) await flush();
    }
    await flush();
    for (let i = 0; i < later.length; i += 5000) {
      await client.query(`UPDATE "${t}" x SET "${selfCol}" = r.ref FROM json_to_recordset($1::json) AS r(id int, ref int) WHERE x.id = r.id`, [JSON.stringify(later.slice(i, i + 5000))]);
    }
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM "${t}"`);
    if (rows[0].n !== manifest.tables[t]) throw new Error(`Count mismatch in ${t}: dump ${manifest.tables[t]}, target ${rows[0].n}`);
    const sum = (await client.query(checksumSql(t))).rows[0].sum as string;
    if (sum !== manifest.checksums![t]) throw new Error(`Checksum mismatch in ${t}: the restored rows differ from the dump`);
    console.log(`restored ${t}: ${n} rows, count and checksum match`);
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

import "dotenv/config";
import { randomBytes } from "node:crypto";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import { createDb } from "@/db/client";

export const hasDb = Boolean(process.env.DATABASE_URL_DIRECT);

function withDb(url: string, name: string) {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
}

/** Creates an empty, fully migrated scratch database and returns a handle that drops it. */
export async function createScratchDb() {
  const base = process.env.DATABASE_URL_DIRECT!;
  const name = `medspa_test_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: withDb(base, "postgres") });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();

  const url = withDb(base, name);
  const { db, pool } = createDb("direct", url);
  await migrate(db, { migrationsFolder: "./drizzle" });

  return {
    db,
    pool,
    url,
    async drop() {
      await pool.end();
      const a = new pg.Client({ connectionString: withDb(base, "postgres") });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await a.end();
    },
  };
}

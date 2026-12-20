import "dotenv/config";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema";

type Kind = "direct" | "pooled";

export function connectionString(kind: Kind): string {
  const key = kind === "direct" ? "DATABASE_URL_DIRECT" : "DATABASE_URL_POOLED";
  const v = process.env[key];
  if (!v) throw new Error(`${key} is not set (see .env.example)`);
  return v;
}

/** `direct`: migrations, worker, CLI stages. `pooled`: the web app. */
export function createDb(kind: Kind = "direct", urlOverride?: string) {
  const pool = new pg.Pool({ connectionString: urlOverride ?? connectionString(kind), max: 5 });
  return { db: drizzle(pool, { schema }), pool };
}

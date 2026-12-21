/** Tables in FK-safe load order. Keep in sync with src/db/schema.ts. */
export const TABLES = [
  "regions",
  "businesses",
  "locations",
  "contact_points",
  "people",
  "social_links",
  "field_sources",
  "suggestions",
  "crawl_jobs",
  "job_items",
  "overture_candidates",
  "duplicate_candidates",
  "apollo_ledger",
] as const;

/** Tables whose `id` is a generated identity (sequence must be reset after import). */
export const IDENTITY_TABLES = TABLES.filter((t) => t !== "overture_candidates");

/** The column rows are ordered by when a table is checksummed. */
const orderKey = (t: string) => (t === "overture_candidates" ? "overture_id" : "id");

/**
 * Content checksum of a table: md5 over the md5 of every row's JSON, in key order. Run on the source (db:export) and on the
 * target (db:import) inside a UTC session, so timestamps print the same way on both sides.
 */
export const checksumSql = (t: string) =>
  `SELECT md5(coalesce(string_agg(md5(row_to_json(x)::text), '' ORDER BY x."${orderKey(t)}"), '')) AS sum FROM "${t}" x`;

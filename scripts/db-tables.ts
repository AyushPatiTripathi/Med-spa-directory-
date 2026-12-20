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
] as const;

/** Tables whose `id` is a generated identity (sequence must be reset after import). */
export const IDENTITY_TABLES = TABLES.filter((t) => t !== "overture_candidates");

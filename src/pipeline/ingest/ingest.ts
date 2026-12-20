import { DuckDBInstance } from "@duckdb/node-api";
import { sql } from "drizzle-orm";
import type { createDb } from "@/db/client";
import { overtureCandidates } from "@/db/schema";
import { buildIngestSql, matchReason, normalizeRegion } from "./config";

type Db = ReturnType<typeof createDb>["db"];

const BATCH = 500;

export type IngestResult = { release: string; scanned: number; written: number; skippedNoMatch: number; byReason: Record<string, number> };

/** Streams Overture rows for one state into overture_candidates. Safe to run twice (upsert on overture_id). */
export async function ingestState(
  db: Db,
  opts: { release: string; country: string; state: string; source?: string; log?: (m: string) => void },
): Promise<IngestResult> {
  const log = opts.log ?? (() => {});
  const duck = await DuckDBInstance.create(":memory:");
  const conn = await duck.connect();
  if (!opts.source) {
    await conn.run("INSTALL httpfs; LOAD httpfs; SET s3_region='us-west-2';");
  }
  const result = await conn.stream(buildIngestSql(opts));

  const out: IngestResult = { release: opts.release, scanned: 0, written: 0, skippedNoMatch: 0, byReason: {} };
  let batch: (typeof overtureCandidates.$inferInsert)[] = [];

  const flush = async () => {
    if (!batch.length) return;
    await db
      .insert(overtureCandidates)
      .values(batch)
      .onConflictDoUpdate({
        target: overtureCandidates.overtureId,
        // refresh source data; never touch preclass_* or processed_at
        set: {
          release: sql`excluded.release`,
          regionRaw: sql`excluded.region_raw`,
          name: sql`excluded.name`,
          addressFreeform: sql`excluded.address_freeform`,
          locality: sql`excluded.locality`,
          postcode: sql`excluded.postcode`,
          latitude: sql`excluded.latitude`,
          longitude: sql`excluded.longitude`,
          websites: sql`excluded.websites`,
          phones: sql`excluded.phones`,
          emails: sql`excluded.emails`,
          socials: sql`excluded.socials`,
          taxonomyPrimary: sql`excluded.taxonomy_primary`,
          taxonomyHierarchy: sql`excluded.taxonomy_hierarchy`,
          basicCategory: sql`excluded.basic_category`,
          operatingStatus: sql`excluded.operating_status`,
          confidence: sql`excluded.confidence`,
          sources: sql`excluded.sources`,
          matchReason: sql`excluded.match_reason`,
          noWebsite: sql`excluded.no_website`,
        },
      });
    out.written += batch.length;
    batch = [];
    log(`written ${out.written}`);
  };

  for await (const rows of result.yieldRowObjectJson()) {
    for (const r of rows) {
      out.scanned++;
      const name = String(r.name);
      const taxonomyPrimary = (r.taxonomy_primary as string | null) ?? null;
      const reason = matchReason(taxonomyPrimary, name);
      if (!reason) {
        out.skippedNoMatch++;
        continue;
      }
      const websites = (r.websites as string[]).filter(Boolean);
      out.byReason[reason] = (out.byReason[reason] ?? 0) + 1;
      batch.push({
        overtureId: String(r.overture_id),
        release: opts.release,
        countryCode: opts.country.toUpperCase(),
        stateCode: normalizeRegion(opts.country, r.region_raw as string) ?? opts.state.toUpperCase(),
        regionRaw: (r.region_raw as string | null) ?? null,
        name,
        addressFreeform: (r.address_freeform as string | null) ?? null,
        locality: (r.locality as string | null) ?? null,
        postcode: (r.postcode as string | null) ?? null,
        latitude: r.latitude as number | null,
        longitude: r.longitude as number | null,
        websites,
        phones: (r.phones as string[]).filter(Boolean),
        emails: (r.emails as string[]).filter(Boolean),
        socials: (r.socials as string[]).filter(Boolean),
        taxonomyPrimary,
        taxonomyHierarchy: r.taxonomy_hierarchy as string[],
        basicCategory: (r.basic_category as string | null) ?? null,
        operatingStatus: (r.operating_status as string | null) ?? null,
        confidence: r.confidence as number | null,
        sources: r.sources ? JSON.parse(String(r.sources)) : null,
        matchReason: reason,
        noWebsite: websites.length === 0,
      });
      if (batch.length >= BATCH) await flush();
    }
  }
  await flush();
  conn.closeSync();
  return out;
}

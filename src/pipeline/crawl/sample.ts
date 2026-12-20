import { sql } from "drizzle-orm";
import type { createDb } from "@/db/client";

type Db = ReturnType<typeof createDb>["db"];

/** Platform/booking hosts as stored in `website` when `domain` is null (no own domain). */
const BASE = sql`b.merged_into_id IS NULL AND NOT b.is_hidden`;

export type SampleItem = { businessId: number; stratum: string };

/**
 * A reproducible, stratified sample (ordered by md5 of the id, no randomness).
 * `pinned` are businesses the user named; they always come first.
 */
export async function selectSample(db: Db, opts: { pinned: { id: number; stratum: string }[]; total?: number }): Promise<SampleItem[]> {
  const total = opts.total ?? 50;
  const chosen = new Map<number, string>();
  for (const p of opts.pinned) chosen.set(p.id, p.stratum);

  const take = async (stratum: string, n: number, where: ReturnType<typeof sql>) => {
    const taken = [...chosen.keys()];
    const rows = await db.execute<{ id: number }>(sql`
      SELECT b.id FROM businesses b WHERE ${BASE} AND ${where} ${taken.length ? sql`AND b.id NOT IN (${sql.join(taken.map((t) => sql`${t}`), sql`, `)})` : sql``}
      ORDER BY md5(b.id::text) LIMIT ${n}`);
    for (const r of rows.rows) chosen.set(r.id, stratum);
  };

  await take("chain (3+ locations)", 5, sql`(SELECT count(*) FROM businesses m JOIN locations l ON l.business_id = m.id AND l.merged_into_id IS NULL WHERE coalesce(m.merged_into_id, m.id) = b.id) >= 3 AND b.website IS NOT NULL AND b.business_type <> 'not_relevant'`);
  await take("practitioner-looking name", 4, sql`b.name ~ ',[[:space:]]*(RN|NP|APRN|FNP|MSN|MD|DO|PA-C|DNP)([^A-Za-z]|$)' AND b.business_type <> 'not_relevant'`);
  await take("no website", 5, sql`b.website IS NULL AND b.business_type <> 'not_relevant'`);
  await take("booking/link page as website", 4, sql`b.website IS NOT NULL AND b.domain IS NULL AND b.business_type <> 'not_relevant'`);
  await take("Overture says closed", 2, sql`b.website IS NOT NULL AND b.domain IS NOT NULL AND EXISTS (SELECT 1 FROM locations l WHERE l.business_id = b.id AND l.status = 'closed')`);
  await take("pre-classified not relevant", 3, sql`b.business_type = 'not_relevant' AND b.domain IS NOT NULL`);
  await take("own website (random)", Math.max(0, total - chosen.size), sql`b.domain IS NOT NULL AND b.business_type <> 'not_relevant'`);
  return [...chosen.entries()].map(([businessId, stratum]) => ({ businessId, stratum }));
}

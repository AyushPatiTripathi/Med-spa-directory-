import { and, eq, isNull, or, sql } from "drizzle-orm";
import type { createDb } from "@/db/client";
import { businesses, fieldSources, locations, overtureCandidates as c } from "@/db/schema";
import { preclassify } from "./preclassify";

type Db = ReturnType<typeof createDb>["db"];

const AUTO = "Name matched but the Overture category is unrelated%";

/**
 * Dry run by default; with apply=true writes the result. Idempotent.
 * reevaluate=true also re-checks rows this stage classified earlier (never manual decisions),
 * so a rule change can release rows back to unknown.
 */
export async function preclassifyStage(db: Db, opts: { country: string; state: string; apply: boolean; reevaluate?: boolean }) {
  const scope = and(eq(c.countryCode, opts.country.toUpperCase()), eq(c.stateCode, opts.state.toUpperCase()), eq(c.matchReason, "name"));
  const rows = await db
    .select()
    .from(c)
    .where(opts.reevaluate ? and(scope, or(isNull(c.preclassType), sql`${c.preclassReason} LIKE ${AUTO}`)) : and(scope, isNull(c.preclassType)));

  const out = {
    applied: opts.apply, examined: rows.length, notRelevantAfter: 0, newlyNotRelevant: 0, released: [] as string[],
    byGroup: {} as Record<string, number>,
  };
  for (const r of rows) {
    const p = preclassify({ name: r.name, matchReason: r.matchReason, taxonomyHierarchy: r.taxonomyHierarchy, taxonomyPrimary: r.taxonomyPrimary });
    const was = r.preclassType === "not_relevant";
    if (p) {
      out.notRelevantAfter++;
      const g = /\((.+?):/.exec(p.reason)?.[1] ?? "?";
      out.byGroup[g] = (out.byGroup[g] ?? 0) + 1;
      if (!was) out.newlyNotRelevant++;
    } else if (was) {
      out.released.push(`${r.name} (${r.locality ?? "?"}; ${r.taxonomyPrimary ?? "none"})`);
    }
    if (!opts.apply) continue;

    const next = p ? { type: p.type, reason: p.reason } : null;
    if ((r.preclassType ?? null) === (next?.type ?? null) && r.preclassReason === (next?.reason ?? null)) continue;
    await db.update(c).set({ preclassType: next?.type ?? null, preclassReason: next?.reason ?? null }).where(eq(c.overtureId, r.overtureId));

    // carry to the business, unless a person decided its type (locked manual value)
    const [loc] = await db.select({ businessId: locations.businessId }).from(locations).where(eq(locations.overtureId, r.overtureId));
    if (!loc) continue;
    const [locked] = await db
      .select({ id: fieldSources.id })
      .from(fieldSources)
      .where(and(eq(fieldSources.entityType, "business"), eq(fieldSources.entityId, loc.businessId), eq(fieldSources.field, "business_type"), eq(fieldSources.locked, true), eq(fieldSources.isCurrent, true)));
    if (locked) continue;
    await db
      .update(businesses)
      .set({ businessType: next?.type ?? "unknown", typeReason: next?.reason ?? null, updatedAt: new Date() })
      .where(and(eq(businesses.id, loc.businessId), or(eq(businesses.typeReason, r.preclassReason ?? ""), isNull(businesses.typeReason))));
  }
  return out;
}

/**
 * A person releases specific rows from a pre-classification: they become `unknown` for review.
 * Not a lock: later stages may still classify them. The stage will not pre-classify them again.
 */
export async function releaseToReview(db: Db, overtureIds: string[], reason: string) {
  let n = 0;
  for (const id of overtureIds) {
    await db.update(c).set({ preclassType: "unknown", preclassReason: reason }).where(eq(c.overtureId, id));
    const [loc] = await db.select({ businessId: locations.businessId }).from(locations).where(eq(locations.overtureId, id));
    if (loc) {
      await db.update(businesses).set({ businessType: "unknown", typeReason: reason, updatedAt: new Date() }).where(eq(businesses.id, loc.businessId));
      n++;
    }
  }
  return n;
}

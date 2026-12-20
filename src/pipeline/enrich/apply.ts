import { and, eq, sql } from "drizzle-orm";
import type { createDb } from "@/db/client";
import { businesses, contactPoints, people } from "@/db/schema";
import { recordObservation } from "@/lib/field-values";
import type { Candidate } from "./provider";

type Db = ReturnType<typeof createDb>["db"];

export type ApplyResult = { people: number; emails: number; suggested: number; skipped: string[] };

/**
 * Saves provider candidates. Rules:
 *  - source = apollo, status = unverified, source URL = the provider's reference. Apollo-only contacts are excluded from exports by default.
 *  - additive only: a person or contact is added if it is new; an existing value is never replaced. A differing value for a field that
 *    already has a manual (locked) value becomes a suggestion through recordObservation. Confirmed website values stay as they are.
 *  - names and emails come only from what the provider returned. Nothing is guessed.
 */
export async function applyCandidates(db: Db, businessId: number, candidates: Candidate[]): Promise<ApplyResult> {
  const res: ApplyResult = { people: 0, emails: 0, suggested: 0, skipped: [] };
  const [biz] = await db.select().from(businesses).where(eq(businesses.id, businessId));
  if (!biz) { res.skipped.push("business not found"); return res; }
  const canonicalId = biz.mergedIntoId ?? biz.id;

  for (const c of candidates) {
    if (c.kind === "person") {
      const name = c.fullName.replace(/\s+/g, " ").trim();
      if (!name || name.split(" ").length < 2) { res.skipped.push(`person without a full name`); continue; }
      const existing = await db.execute<{ id: number }>(sql`SELECT p.id FROM people p JOIN businesses b ON b.id = p.business_id WHERE coalesce(b.merged_into_id, b.id) = ${canonicalId} AND lower(p.full_name) = lower(${name}) LIMIT 1`);
      let id = existing.rows[0]?.id;
      if (!id) {
        const ins = await db.insert(people).values({ businessId: canonicalId, fullName: name, role: c.role }).onConflictDoNothing().returning({ id: people.id });
        id = ins[0]?.id ?? (await db.select({ id: people.id }).from(people).where(and(eq(people.businessId, canonicalId), eq(people.fullName, name), eq(people.role, c.role))))[0]?.id;
        if (id) res.people++;
      }
      if (!id) continue;
      // the person row keeps whatever role/name it already has; Apollo's statement is recorded beside it, sourced and unverified
      for (const [field, value] of [["full_name", name], ["role", c.role]] as const) {
        const r = await recordObservation(db, { entityType: "person", entityId: id, field, value, source: "apollo", sourceUrl: c.ref, status: "unverified" });
        if (r === "suggested") res.suggested++;
      }
    } else {
      const places = await db.execute<{ id: number }>(sql`SELECT l.id FROM locations l JOIN businesses b ON b.id = l.business_id WHERE coalesce(b.merged_into_id, b.id) = ${canonicalId} AND l.merged_into_id IS NULL ORDER BY l.id`);
      if (places.rows.length === 1) {
        const lid = places.rows[0]!.id;
        await db.insert(contactPoints).values({ locationId: lid, type: "email", value: c.value }).onConflictDoNothing();
        const [cp] = await db.select().from(contactPoints).where(and(eq(contactPoints.locationId, lid), eq(contactPoints.type, "email"), eq(contactPoints.value, c.value)));
        const r = await recordObservation(db, { entityType: "contact_point", entityId: cp!.id, field: "value", value: c.value, source: "apollo", sourceUrl: c.ref, status: "unverified" });
        if (r === "suggested") res.suggested++;
      } else {
        // several places: the email is the business's, not any one place's
        const r = await recordObservation(db, { entityType: "business", entityId: canonicalId, field: "email", value: c.value, source: "apollo", sourceUrl: c.ref, status: "unverified" });
        if (r === "suggested") res.suggested++;
      }
      res.emails++;
    }
  }
  return res;
}

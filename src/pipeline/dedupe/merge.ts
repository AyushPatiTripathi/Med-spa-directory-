import { and, eq, inArray, or } from "drizzle-orm";
import type { createDb } from "@/db/client";
import { businesses, duplicateCandidates, locations } from "@/db/schema";
import { collapseCluster } from "./collapse";

type Db = ReturnType<typeof createDb>["db"];

const ordered = (a: number, b: number) => (a < b ? ([a, b] as const) : ([b, a] as const));

/**
 * Fold `childId` into `canonicalId`. Nothing is deleted: the child row keeps its locations, contacts and
 * field values and only gets merged_into_id set. Anything already merged into the child is re-pointed
 * at the canonical business so chains never form.
 */
export async function mergeBusinesses(db: Db, childId: number, canonicalId: number, meta?: { reason?: "domain" | "phone" | "name_address"; score?: number }) {
  if (childId === canonicalId) throw new Error("Cannot merge a business into itself");
  await db.transaction(async (tx) => {
    const [canon] = await tx.select().from(businesses).where(eq(businesses.id, canonicalId));
    if (!canon) throw new Error(`Business ${canonicalId} not found`);
    if (canon.mergedIntoId !== null) throw new Error(`Business ${canonicalId} is itself merged into ${canon.mergedIntoId}`);
    await tx.update(businesses).set({ mergedIntoId: canonicalId, updatedAt: new Date() }).where(eq(businesses.id, childId));
    await tx.update(businesses).set({ mergedIntoId: canonicalId }).where(eq(businesses.mergedIntoId, childId));
    const [a, b] = ordered(childId, canonicalId);
    await tx
      .insert(duplicateCandidates)
      .values({ businessA: a, businessB: b, reason: meta?.reason ?? "name_address", score: meta?.score ?? null, state: "merged" })
      .onConflictDoUpdate({ target: [duplicateCandidates.businessA, duplicateCandidates.businessB], set: { state: "merged" } });
    await collapseCluster(tx, canonicalId);
  });
}

/**
 * Reverse a merge. The business is independent again and the pair is remembered as kept_separate,
 * so a later dedupe run does not merge it again.
 */
export async function unmergeBusiness(db: Db, businessId: number) {
  await db.transaction(async (tx) => {
    const [row] = await tx.select().from(businesses).where(eq(businesses.id, businessId));
    if (!row || row.mergedIntoId === null) throw new Error(`Business ${businessId} is not merged`);
    const canonicalId = row.mergedIntoId;
    await tx.update(businesses).set({ mergedIntoId: null, updatedAt: new Date() }).where(eq(businesses.id, businessId));
    await tx.update(locations).set({ mergedIntoId: null }).where(eq(locations.businessId, businessId)); // its places are visible again
    // only pairs between this business and the rest of its former cluster are reversed
    const siblings = await tx.select({ id: businesses.id }).from(businesses).where(eq(businesses.mergedIntoId, canonicalId));
    const members = [canonicalId, ...siblings.map((x) => x.id)].filter((x) => x !== businessId);
    await tx
      .update(duplicateCandidates)
      .set({ state: "kept_separate" })
      .where(
        and(
          eq(duplicateCandidates.state, "merged"),
          or(
            and(eq(duplicateCandidates.businessA, businessId), inArray(duplicateCandidates.businessB, members)),
            and(eq(duplicateCandidates.businessB, businessId), inArray(duplicateCandidates.businessA, members)),
          ),
        ),
      );
    const [a, b] = ordered(businessId, canonicalId);
    await tx
      .insert(duplicateCandidates)
      .values({ businessA: a, businessB: b, reason: "name_address", state: "kept_separate" })
      .onConflictDoUpdate({ target: [duplicateCandidates.businessA, duplicateCandidates.businessB], set: { state: "kept_separate" } });
    await collapseCluster(tx, canonicalId); // the rest of the cluster is recomputed without the undone business
  });
}

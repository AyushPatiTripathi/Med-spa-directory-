import { eq, inArray, or } from "drizzle-orm";
import type { createDb } from "@/db/client";
import { businesses, locations, regions } from "@/db/schema";
import { addressKey } from "@/lib/normalize";

type Db = ReturnType<typeof createDb>["db"];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Collapse duplicate records of the SAME place inside one merged cluster (a canonical business and the
 * businesses merged into it): all but one location per address key get merged_into_id = the kept location.
 * Nothing is deleted. Recomputed from scratch each time, so it is idempotent and also repairs after an undo.
 * The kept location is the canonical business's own when it has one, else the lowest id.
 * Returns the number of collapsed (hidden) location rows in the cluster.
 */
export async function collapseCluster(db: Db | Tx, canonicalId: number): Promise<number> {
  const members = await db
    .select({ id: businesses.id })
    .from(businesses)
    .where(or(eq(businesses.id, canonicalId), eq(businesses.mergedIntoId, canonicalId)));
  const memberIds = members.map((m) => m.id);

  const locs = await db
    .select({
      id: locations.id, businessId: locations.businessId, address: locations.addressLine, postcode: locations.postalCode, city: regions.name,
    })
    .from(locations)
    .leftJoin(regions, eq(regions.id, locations.cityId))
    .where(inArray(locations.businessId, memberIds));

  const groups = new Map<string, typeof locs>();
  for (const l of locs) {
    const k = addressKey(l.address, l.postcode, l.city);
    if (!k) continue;
    groups.set(k, [...(groups.get(k) ?? []), l]);
  }

  await db.update(locations).set({ mergedIntoId: null }).where(inArray(locations.businessId, memberIds));
  let collapsed = 0;
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const keeper = [...g].sort((a, b) => Number(b.businessId === canonicalId) - Number(a.businessId === canonicalId) || a.id - b.id)[0]!;
    const rest = g.filter((l) => l.id !== keeper.id).map((l) => l.id);
    await db.update(locations).set({ mergedIntoId: keeper.id }).where(inArray(locations.id, rest));
    collapsed += rest.length;
  }
  return collapsed;
}

/** Every canonical business that has merged children in a state: used to (re)collapse a whole state. */
export async function clustersInState(db: Db, stateRegionId: number): Promise<number[]> {
  const rows = await db
    .selectDistinct({ canonical: businesses.mergedIntoId })
    .from(businesses)
    .innerJoin(locations, eq(locations.businessId, businesses.id))
    .innerJoin(regions, eq(regions.id, locations.cityId))
    .where(eq(regions.parentId, stateRegionId));
  return rows.map((r) => r.canonical).filter((x): x is number => x !== null);
}

import { and, eq, inArray, isNull } from "drizzle-orm";
import type { createDb } from "@/db/client";
import { businesses, contactPoints, duplicateCandidates, locations, overtureCandidates, regions } from "@/db/schema";
import { addressKey, ownDomain } from "@/lib/normalize";
import { clustersInState, collapseCluster } from "./collapse";
import { decidePair, detectSharedDomains, pickCanonical, type DedupeNode } from "./classify";

type Db = ReturnType<typeof createDb>["db"];

export type DedupeResult = {
  businessesConsidered: number;
  pairsExamined: number;
  autoMerged: number; // businesses folded into another (merged_into_id set)
  sameLocationMerges: number; // of those: same address (a duplicate record of one place)
  multiLocationMerges: number; // of those: same business at a different address
  sentToReview: number;
  skippedKnownPairs: number;
  skippedHugeBlocks: number;
  locationsCollapsed: number; // location rows hidden as duplicate records of the same place (merged_into_id)
  sharedDomainsIgnored: number; // domains shared by unrelated businesses (platforms/vendors), not used for matching
};

const MAX_BLOCK = 200;
const key = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);

/**
 * Finds duplicates among the not-hidden, not-yet-merged businesses of one state.
 * Certain matches set merged_into_id (reversible); uncertain ones become pending duplicate_candidates rows.
 * Pairs already decided (any duplicate_candidates row, including kept_separate) are never re-flagged.
 */
export async function dedupeState(db: Db, opts: { country: string; state: string }): Promise<DedupeResult> {
  const cc = opts.country.toUpperCase();
  const [stateRegion] = await db
    .select({ id: regions.id })
    .from(regions)
    .where(and(eq(regions.type, "state"), eq(regions.countryCode, cc), eq(regions.code, opts.state.toUpperCase())));
  if (!stateRegion) throw new Error(`State region ${cc}-${opts.state} not found (run normalize first)`);

  const rows = await db
    .select({
      id: businesses.id,
      name: businesses.name,
      domain: businesses.domain,
      website: businesses.website,
      createdBy: businesses.createdBy,
      businessType: businesses.businessType,
      locId: locations.id,
      address: locations.addressLine,
      postcode: locations.postalCode,
      status: locations.status,
      locality: regions.name,
      matchReason: overtureCandidates.matchReason,
      confidence: overtureCandidates.confidence,
    })
    .from(businesses)
    .innerJoin(locations, eq(locations.businessId, businesses.id))
    .innerJoin(regions, eq(regions.id, locations.cityId))
    .leftJoin(overtureCandidates, eq(overtureCandidates.overtureId, locations.overtureId))
    .where(and(eq(regions.parentId, stateRegion.id), eq(businesses.isHidden, false), isNull(businesses.mergedIntoId)));

  const phones = new Map<number, string[]>();
  const locIds = rows.map((r) => r.locId);
  for (let i = 0; i < locIds.length; i += 5000) {
    const cps = await db
      .select({ locationId: contactPoints.locationId, value: contactPoints.value })
      .from(contactPoints)
      .where(and(eq(contactPoints.type, "phone"), inArray(contactPoints.locationId, locIds.slice(i, i + 5000))));
    for (const cp of cps) phones.set(cp.locationId, [...(phones.get(cp.locationId) ?? []), cp.value]);
  }

  const nodes = new Map<number, DedupeNode>();
  for (const r of rows) {
    nodes.set(r.id, {
      id: r.id,
      name: r.name,
      locality: r.locality,
      domain: r.domain ?? ownDomain(r.website),
      phones: phones.get(r.locId) ?? [],
      addrKey: addressKey(r.address, r.postcode, r.locality),
      createdBy: r.createdBy,
      businessType: r.businessType,
      matchReason: r.matchReason ?? null,
      hasWebsite: Boolean(r.website),
      confidence: r.confidence ?? null,
      closed: r.status === "closed",
    });
  }

  const shared = detectSharedDomains([...nodes.values()]);
  for (const n of nodes.values()) if (n.domain && shared.has(n.domain)) n.domain = null;

  // blocking: candidate pairs share an address key, a phone or an own-domain
  const blocks = new Map<string, number[]>();
  const put = (k: string, id: number) => blocks.set(k, [...(blocks.get(k) ?? []), id]);
  for (const n of nodes.values()) {
    if (n.addrKey) put(`a|${n.addrKey}`, n.id);
    if (n.domain) put(`d|${n.domain}`, n.id);
    for (const p of new Set(n.phones)) put(`p|${p}`, n.id);
  }
  const pairs = new Set<string>();
  let skippedHugeBlocks = 0;
  for (const ids of blocks.values()) {
    if (ids.length < 2) continue;
    if (ids.length > MAX_BLOCK) { skippedHugeBlocks++; continue; }
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) pairs.add(key(ids[i]!, ids[j]!));
  }

  const known = new Set<string>();
  for (const d of await db.select({ a: duplicateCandidates.businessA, b: duplicateCandidates.businessB }).from(duplicateCandidates)) {
    known.add(key(d.a, d.b));
  }

  const result: DedupeResult = {
    businessesConsidered: nodes.size, pairsExamined: 0, autoMerged: 0, sameLocationMerges: 0, multiLocationMerges: 0,
    sentToReview: 0, skippedKnownPairs: 0, skippedHugeBlocks, locationsCollapsed: 0, sharedDomainsIgnored: shared.size,
  };

  // union-find over certain merges
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    const p = parent.get(x) ?? x;
    if (p === x) return x;
    const r = find(p);
    parent.set(x, r);
    return r;
  };
  const merges: { a: number; b: number; reason: "domain" | "phone" | "name_address"; score: number; same: boolean }[] = [];
  const reviews: { a: number; b: number; reason: "domain" | "phone" | "name_address"; score: number }[] = [];

  for (const k of [...pairs].sort()) {
    if (known.has(k)) { result.skippedKnownPairs++; continue; }
    const [a, b] = k.split(":").map(Number) as [number, number];
    result.pairsExamined++;
    const d = decidePair(nodes.get(a)!, nodes.get(b)!);
    if (d.action === "merge") {
      merges.push({ a, b, reason: d.reason, score: d.score, same: d.sameLocation });
      parent.set(find(a), find(b));
    } else if (d.action === "review") {
      reviews.push({ a, b, reason: d.reason, score: d.score });
    }
  }

  // clusters -> canonical + children
  const clusters = new Map<number, number[]>();
  for (const m of merges) for (const id of [m.a, m.b]) {
    const root = find(id);
    const list = clusters.get(root) ?? [];
    if (!list.includes(id)) list.push(id);
    clusters.set(root, list);
  }
  const canonicalOf = new Map<number, number>();
  for (const ids of clusters.values()) {
    const canon = pickCanonical(ids.map((i) => nodes.get(i)!));
    for (const i of ids) if (i !== canon.id) canonicalOf.set(i, canon.id);
  }

  await db.transaction(async (tx) => {
    for (const [child, canon] of canonicalOf) {
      await tx.update(businesses).set({ mergedIntoId: canon, updatedAt: new Date() }).where(eq(businesses.id, child));
      result.autoMerged++;
    }
    for (const m of merges) {
      const [a, b] = m.a < m.b ? [m.a, m.b] : [m.b, m.a];
      await tx
        .insert(duplicateCandidates)
        .values({ businessA: a, businessB: b, reason: m.reason, score: m.score, state: "merged" })
        .onConflictDoNothing();
    }
    for (const r of reviews) {
      // a pair whose members ended up in the same cluster is already resolved
      if (find(r.a) === find(r.b) && clusters.has(find(r.a))) continue;
      await tx
        .insert(duplicateCandidates)
        .values({ businessA: Math.min(r.a, r.b), businessB: Math.max(r.a, r.b), reason: r.reason, score: r.score, state: "pending" })
        .onConflictDoNothing();
      result.sentToReview++;
    }
  });

  // collapse same-place location rows in every cluster of the state (also repairs earlier runs)
  for (const canon of await clustersInState(db, stateRegion.id)) result.locationsCollapsed += await collapseCluster(db, canon);

  // classify merges for the report: a child is a same-location duplicate if it shares an address with its canonical
  for (const [child, canon] of canonicalOf) {
    const c = nodes.get(child)!;
    const k = nodes.get(canon)!;
    if (c.addrKey && c.addrKey === k.addrKey) result.sameLocationMerges++;
    else result.multiLocationMerges++;
  }
  return result;
}

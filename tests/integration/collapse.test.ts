import { eq, isNotNull, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { businesses, contactPoints, locations, regions } from "@/db/schema";
import { collapseCluster } from "@/pipeline/dedupe/collapse";
import { dedupeState } from "@/pipeline/dedupe/dedupe";
import { mergeBusinesses, unmergeBusiness } from "@/pipeline/dedupe/merge";
import { ensureStateRegion } from "@/pipeline/normalize/normalize";
import { createScratchDb, hasDb } from "../helpers/db";

describe.skipIf(!hasDb)("same-place location collapse (locations.merged_into_id)", () => {
  let s: Awaited<ReturnType<typeof createScratchDb>>;
  let austin: number;
  let dallas: number;
  beforeAll(async () => {
    s = await createScratchDb();
    const st = await ensureStateRegion(s.db, "US", "TX");
    const [a] = await s.db.insert(regions).values({ type: "city", name: "Austin", countryCode: "US", slug: "austin", parentId: st }).returning();
    const [d] = await s.db.insert(regions).values({ type: "city", name: "Dallas", countryCode: "US", slug: "dallas", parentId: st }).returning();
    austin = a!.id;
    dallas = d!.id;
  });
  afterAll(async () => { await s?.drop(); });

  async function add(name: string, o: { city?: number; address: string; postcode: string; domain?: string; phone?: string }) {
    const [b] = await s.db.insert(businesses).values({ name, website: o.domain ? `https://${o.domain}` : null, domain: o.domain ?? null }).returning();
    const [l] = await s.db.insert(locations).values({ businessId: b!.id, cityId: o.city ?? austin, addressLine: o.address, postalCode: o.postcode }).returning();
    if (o.phone) await s.db.insert(contactPoints).values({ locationId: l!.id, type: "phone", value: o.phone });
    return { b: b!.id, l: l!.id };
  }
  const collapsed = async () => (await s.db.select().from(locations).where(isNotNull(locations.mergedIntoId))).map((l) => [l.id, l.mergedIntoId]);
  const visible = async () => (await s.db.select().from(locations).where(isNull(locations.mergedIntoId))).length;

  let one: { b: number; l: number }, two: { b: number; l: number }, branch1: { b: number; l: number }, branch2: { b: number; l: number };

  it("a same-address duplicate is collapsed, a second branch is not", async () => {
    one = await add("Glow Med Spa", { address: "123 North Main Street, Suite 2", postcode: "78701", domain: "glow.example", phone: "+15125550100" });
    two = await add("Glow Aesthetics", { address: "123 N. Main St", postcode: "78701", phone: "+15125550111" });
    branch1 = await add("Ideal Image Austin", { address: "1 A St", postcode: "78701", domain: "ideal.example" });
    branch2 = await add("Ideal Image Dallas", { city: dallas, address: "9 B St", postcode: "75201", domain: "ideal.example" });

    const res = await dedupeState(s.db, { country: "US", state: "TX" });
    expect(res).toMatchObject({ autoMerged: 2, sameLocationMerges: 1, multiLocationMerges: 1, locationsCollapsed: 1 });

    const rows = await collapsed();
    expect(rows).toHaveLength(1); // only the same-place pair
    const [childLoc, keeperLoc] = rows[0]!;
    expect([one.l, two.l]).toContain(childLoc);
    expect([one.l, two.l]).toContain(keeperLoc);
    expect(childLoc).not.toBe(keeperLoc);
    expect(await visible()).toBe(3); // 4 location records, 3 distinct places
  });

  it("nothing is deleted: both rows and their contacts still exist", async () => {
    expect((await s.db.select().from(locations)).length).toBe(4);
    expect((await s.db.select().from(contactPoints)).length).toBe(2);
  });

  it("is idempotent", async () => {
    const before = await collapsed();
    const res = await dedupeState(s.db, { country: "US", state: "TX" });
    expect(res.autoMerged).toBe(0);
    expect(await collapsed()).toEqual(before);
    expect(await collapseCluster(s.db, (await s.db.select().from(businesses).where(eq(businesses.id, one.b)))[0]!.mergedIntoId ?? one.b)).toBe(1);
  });

  it("undo: unmerging a business makes its place visible again and keeps the pair separate", async () => {
    const child = (await s.db.select().from(businesses).where(isNotNull(businesses.mergedIntoId))).find((b) => [one.b, two.b].includes(b.id))!;
    await unmergeBusiness(s.db, child.id);
    expect(await collapsed()).toHaveLength(0);
    expect(await visible()).toBe(4);
    // the multi-location cluster is untouched by the undo
    const stillMerged = await s.db.select().from(businesses).where(isNotNull(businesses.mergedIntoId));
    expect(stillMerged.map((b) => b.id).some((id) => [branch1.b, branch2.b].includes(id))).toBe(true);
    // and a later run does not collapse it again
    await dedupeState(s.db, { country: "US", state: "TX" });
    expect(await collapsed()).toHaveLength(0);
  });

  it("accepting a review merge (mergeBusinesses) collapses the same place; undo restores it", async () => {
    const child = two.b; // both are independent again after the undo above
    const other = one.b;
    await mergeBusinesses(s.db, child, other, { reason: "name_address" });
    expect(await collapsed()).toHaveLength(1);
    expect(await visible()).toBe(3);
    await unmergeBusiness(s.db, child);
    expect(await collapsed()).toHaveLength(0);
    expect(await visible()).toBe(4);
  });

  it("undoing a business the kept location belongs to re-homes the rest of the cluster", async () => {
    // three records at one address: a, b, c all merged into a
    const a = await add("Zed Skin", { address: "7 Elm St", postcode: "78702", domain: "zed.example" });
    const b = await add("Zed Skin", { address: "7 Elm Street", postcode: "78702" });
    const c = await add("Zed Skin Clinic", { address: "7 Elm St.", postcode: "78702" });
    await mergeBusinesses(s.db, b.b, a.b);
    await mergeBusinesses(s.db, c.b, a.b);
    const hidden = (await collapsed()).filter(([id]) => [a.l, b.l, c.l].includes(id as number));
    expect(hidden).toHaveLength(2);
    expect(hidden.every(([, keeper]) => keeper === a.l)).toBe(true); // canonical's own location is kept
    await unmergeBusiness(s.db, b.b);
    const after = (await collapsed()).filter(([id]) => [a.l, b.l, c.l].includes(id as number));
    expect(after).toEqual([[c.l, a.l]]); // b is visible again, c still collapsed into a
  });
});

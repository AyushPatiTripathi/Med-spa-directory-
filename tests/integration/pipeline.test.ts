import { resolve } from "node:path";
import { and, eq, isNotNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  businesses, contactPoints, duplicateCandidates, fieldSources, locations, overtureCandidates as oc, regions,
} from "@/db/schema";
import { ingestState } from "@/pipeline/ingest/ingest";
import { dedupeState } from "@/pipeline/dedupe/dedupe";
import { mergeBusinesses, unmergeBusiness } from "@/pipeline/dedupe/merge";
import { ensureStateRegion, normalizeState } from "@/pipeline/normalize/normalize";
import { createScratchDb, hasDb } from "../helpers/db";

type Scratch = Awaited<ReturnType<typeof createScratchDb>>;

describe.skipIf(!hasDb)("normalize stage (fixture -> businesses/locations)", () => {
  let s: Scratch;
  beforeAll(async () => {
    s = await createScratchDb();
    await ingestState(s.db, {
      release: "fixture", country: "US", state: "TX", source: `read_parquet('${resolve("tests/fixtures/places.parquet")}')`,
    });
    // a pre-classification must carry over to the business, with its reason
    await s.db.update(oc).set({ preclassType: "not_relevant", preclassReason: "test reason" }).where(eq(oc.overtureId, "fx-6"));
  });
  afterAll(async () => { await s?.drop(); });

  it("creates one business + one location per candidate, under Texas", async () => {
    const res = await normalizeState(s.db, { country: "US", state: "TX" });
    expect(res).toMatchObject({ candidates: 5, businesses: 5, locations: 5, cities: 1 });
    const [city] = await s.db.select().from(regions).where(eq(regions.type, "city"));
    expect(city?.name).toBe("Austin");
    const [state] = await s.db.select().from(regions).where(eq(regions.id, city!.parentId!));
    expect(state).toMatchObject({ type: "state", code: "TX", name: "Texas" });
  });

  it("sets location status: closed beats no_website; no website -> no_website; else unknown", async () => {
    const st = Object.fromEntries((await s.db.select().from(locations)).map((l) => [l.overtureId, l.status]));
    expect(st).toEqual({ "fx-1": "unknown", "fx-2": "unknown", "fx-3": "closed", "fx-6": "no_website", "fx-7": "unknown" });
  });

  it("carries the pre-classification and its reason", async () => {
    const [l] = await s.db.select().from(locations).where(eq(locations.overtureId, "fx-6"));
    const [b] = await s.db.select().from(businesses).where(eq(businesses.id, l!.businessId));
    expect(b).toMatchObject({ businessType: "not_relevant", typeReason: "test reason" });
    const [other] = await s.db.select().from(locations).where(eq(locations.overtureId, "fx-1"));
    const [b1] = await s.db.select().from(businesses).where(eq(businesses.id, other!.businessId));
    expect(b1?.businessType).toBe("unknown");
    expect(b1?.domain).toBe("rejen.example");
  });

  it("stores only valid E.164 phones", async () => {
    const cps = await s.db.select().from(contactPoints);
    for (const cp of cps) expect(cp.value).toMatch(/^\+1\d{10}$/);
  });

  it("records every value with source, source reference and status", async () => {
    const obs = await s.db.select().from(fieldSources).where(and(eq(fieldSources.entityType, "business"), eq(fieldSources.field, "name")));
    expect(obs).toHaveLength(5);
    for (const o of obs) {
      expect(o).toMatchObject({ source: "overture", status: "unverified", isCurrent: true, locked: false });
      expect(o.sourceUrl).toMatch(/^overture:fixture:fx-/);
    }
  });

  it("is idempotent", async () => {
    const before = [await s.db.select().from(businesses), await s.db.select().from(locations), await s.db.select().from(fieldSources)].map((r) => r.length);
    const res = await normalizeState(s.db, { country: "US", state: "TX" });
    expect(res).toMatchObject({ candidates: 0, businesses: 0 });
    const after = [await s.db.select().from(businesses), await s.db.select().from(locations), await s.db.select().from(fieldSources)].map((r) => r.length);
    expect(after).toEqual(before);
  });
});

describe.skipIf(!hasDb)("dedupe stage (reversible merges, uncertain -> review)", () => {
  let s: Scratch;
  let austin: number;
  beforeAll(async () => {
    s = await createScratchDb();
    const stateId = await ensureStateRegion(s.db, "US", "TX");
    const [c] = await s.db.insert(regions).values({ type: "city", name: "Austin", countryCode: "US", slug: "austin", parentId: stateId }).returning();
    austin = c!.id;
  });
  afterAll(async () => { await s?.drop(); });

  async function add(name: string, o: { address?: string; postcode?: string; website?: string; domain?: string; phone?: string; createdBy?: "pipeline" | "manual" }) {
    const [b] = await s.db.insert(businesses).values({ name, website: o.website ?? null, domain: o.domain ?? null, createdBy: o.createdBy ?? "pipeline" }).returning();
    const [l] = await s.db.insert(locations).values({ businessId: b!.id, cityId: austin, addressLine: o.address ?? null, postalCode: o.postcode ?? "78701" }).returning();
    if (o.phone) await s.db.insert(contactPoints).values({ locationId: l!.id, type: "phone", value: o.phone });
    return b!.id;
  }
  const merged = async () => Object.fromEntries((await s.db.select().from(businesses).where(isNotNull(businesses.mergedIntoId))).map((b) => [b.id, b.mergedIntoId]));

  let dupA: number, dupB: number, chain1: number, chain2: number, rev1: number, rev2: number, phoneA: number, phoneB: number, man: number, manTwin: number, loner: number;
  it("merges certain duplicates, reviews uncertain ones, leaves the rest", async () => {
    dupA = await add("Glow Med Spa", { address: "123 North Main Street, Suite 2", website: "https://glow.example", domain: "glow.example" });
    dupB = await add("Glow Aesthetics", { address: "123 N. Main St", });
    chain1 = await add("Ideal Image Austin", { address: "1 A St", website: "https://idealimage.example", domain: "idealimage.example" });
    // a second branch of the same business in another place
    const [dallas] = await s.db.insert(regions).values({ type: "city", name: "Dallas", countryCode: "US", slug: "dallas", parentId: (await s.db.select().from(regions).where(eq(regions.code, "TX")))[0]!.id }).returning();
    const [b] = await s.db.insert(businesses).values({ name: "Ideal Image Dallas", website: "https://idealimage.example", domain: "idealimage.example" }).returning();
    chain2 = b!.id;
    await s.db.insert(locations).values({ businessId: chain2, cityId: dallas!.id, addressLine: "9 B St", postalCode: "75201" });
    rev1 = await add("Radiance Skin", { address: "50 Elm St", postcode: "78702", website: "https://x.example", domain: "x.example" });
    rev2 = await add("Zen Wellness Studio", { address: "77 Oak St", postcode: "78703", website: "https://x.example/zen", domain: "x.example" });
    phoneA = await add("Alpha Spa", { address: "5 Pine St", postcode: "78704", phone: "+15125550199" });
    phoneB = await add("Omega Clinic", { address: "6 Cedar St", postcode: "78705", phone: "+15125550199" });
    man = await add("Pure Glow", { address: "300 Lamar Blvd", postcode: "78706", createdBy: "manual" });
    manTwin = await add("Pure Glow", { address: "300 Lamar Boulevard", postcode: "78706" });
    loner = await add("Unique Name Here", { address: "1 Solo Way", postcode: "78799" });

    const res = await dedupeState(s.db, { country: "US", state: "TX" });
    const m = await merged();
    // same-address duplicate and the multi-location business are merged...
    expect(Object.keys(m).length).toBe(2);
    expect(m[dupA] === dupB || m[dupB] === dupA).toBe(true);
    expect(m[chain1] === chain2 || m[chain2] === chain1).toBe(true);
    expect(res).toMatchObject({ autoMerged: 2, sameLocationMerges: 1, multiLocationMerges: 1 });
    // ...everything uncertain is pending review, nothing else touched
    const pend = await s.db.select().from(duplicateCandidates).where(eq(duplicateCandidates.state, "pending"));
    const pairs = pend.map((p) => [p.businessA, p.businessB, p.reason].join(":")).sort();
    expect(pairs).toEqual(
      [
        [Math.min(rev1, rev2), Math.max(rev1, rev2), "domain"].join(":"),
        [Math.min(phoneA, phoneB), Math.max(phoneA, phoneB), "phone"].join(":"),
        [Math.min(man, manTwin), Math.max(man, manTwin), "name_address"].join(":"),
      ].sort(),
    );
    expect(res.sentToReview).toBe(3);
    expect(m[loner]).toBeUndefined();
    expect(m[man] ?? m[manTwin]).toBeUndefined(); // manual record is never auto-merged
  });

  it("nothing is deleted by a merge: children keep their locations", async () => {
    expect((await s.db.select().from(businesses)).length).toBe(11);
    expect((await s.db.select().from(locations)).length).toBe(11);
  });

  it("is idempotent: a second run adds no merges and no review rows", async () => {
    const before = [(await merged()), (await s.db.select().from(duplicateCandidates)).length];
    const res = await dedupeState(s.db, { country: "US", state: "TX" });
    expect(res).toMatchObject({ autoMerged: 0, sentToReview: 0 });
    expect([(await merged()), (await s.db.select().from(duplicateCandidates)).length]).toEqual(before);
  });

  it("a merge is reversible, and a later run does not re-merge it", async () => {
    const [child] = Object.keys(await merged()).map(Number).filter((id) => id === dupA || id === dupB);
    await unmergeBusiness(s.db, child!);
    expect((await merged())[child!]).toBeUndefined();
    const [row] = await s.db.select().from(businesses).where(eq(businesses.id, child!));
    expect(row?.mergedIntoId).toBeNull();
    const res = await dedupeState(s.db, { country: "US", state: "TX" });
    expect(res.autoMerged).toBe(0);
    expect((await merged())[child!]).toBeUndefined();
    const kept = await s.db.select().from(duplicateCandidates).where(eq(duplicateCandidates.state, "kept_separate"));
    expect(kept).toHaveLength(1);
  });

  it("mergeBusinesses folds a child in (review accept) and flattens chains", async () => {
    await mergeBusinesses(s.db, phoneB, phoneA, { reason: "phone" });
    await mergeBusinesses(s.db, phoneA, loner);
    const m = await merged();
    expect(m[phoneA]).toBe(loner);
    expect(m[phoneB]).toBe(loner); // re-pointed, no chain
    await expect(mergeBusinesses(s.db, loner, phoneA)).rejects.toThrow(/itself merged/);
  });
});

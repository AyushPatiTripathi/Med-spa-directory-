import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { overtureCandidates as c } from "@/db/schema";
import { ingestState } from "@/pipeline/ingest/ingest";
import { createScratchDb, hasDb } from "../helpers/db";

const FIXTURE = `read_parquet('${resolve("tests/fixtures/places.parquet")}')`;
const run = (db: Awaited<ReturnType<typeof createScratchDb>>["db"]) =>
  ingestState(db, { release: "fixture", country: "US", state: "TX", source: FIXTURE });

describe.skipIf(!hasDb)("ingestState (scratch database + fixture parquet)", () => {
  let scratch: Awaited<ReturnType<typeof createScratchDb>>;
  beforeAll(async () => {
    scratch = await createScratchDb();
  });
  afterAll(async () => {
    await scratch?.drop();
  });

  const rows = async () => (await scratch.db.select().from(c)).sort((a, b) => a.overtureId.localeCompare(b.overtureId));

  it("ingests only Texas rows that match category or name", async () => {
    const res = await run(scratch.db);
    expect(res.written).toBe(5);
    expect((await rows()).map((r) => r.overtureId)).toEqual(["fx-1", "fx-2", "fx-3", "fx-6", "fx-7"]);
    // excluded: fx-4 (no match), fx-5 (Oklahoma region, Texas coordinates), fx-8 (country MX)
  });

  it("stores match_reason", async () => {
    const by = Object.fromEntries((await rows()).map((r) => [r.overtureId, r.matchReason]));
    expect(by).toEqual({ "fx-1": "both", "fx-2": "name", "fx-3": "category", "fx-6": "name", "fx-7": "category" });
  });

  it('accepts both region spellings and normalizes to "TX"', async () => {
    const by = Object.fromEntries((await rows()).map((r) => [r.overtureId, [r.regionRaw, r.stateCode]]));
    expect(by["fx-1"]).toEqual(["US-TX", "TX"]);
    expect(by["fx-2"]).toEqual(["TX", "TX"]);
  });

  it("keeps closed places and records their status", async () => {
    const by = Object.fromEntries((await rows()).map((r) => [r.overtureId, r.operatingStatus]));
    expect(by["fx-3"]).toBe("permanently_closed");
    expect(by["fx-7"]).toBe("temporarily_closed");
    expect(by["fx-1"]).toBe("open");
    expect(by["fx-6"]).toBeNull();
  });

  it("flags rows without a website and keeps them", async () => {
    const by = Object.fromEntries((await rows()).map((r) => [r.overtureId, r.noWebsite]));
    expect(by).toEqual({ "fx-1": false, "fx-2": false, "fx-3": true, "fx-6": true, "fx-7": false });
  });

  it("keeps attribution", async () => {
    const [r] = await scratch.db.select().from(c).where(eq(c.overtureId, "fx-1"));
    expect(r?.release).toBe("fixture");
    expect(JSON.stringify(r?.sources)).toContain("CDLA-Permissive-2.0");
  });

  it("is idempotent: a second run changes nothing and creates no duplicates", async () => {
    const before = JSON.stringify(await rows());
    const res = await run(scratch.db);
    expect(res.written).toBe(5);
    expect(await rows()).toHaveLength(5);
    expect(JSON.stringify(await rows())).toBe(before);
  });

  it("a re-run never overwrites pre-classification or processed_at", async () => {
    await scratch.db
      .update(c)
      .set({ preclassType: "not_relevant", preclassReason: "manual override", processedAt: new Date("2026-01-01") })
      .where(eq(c.overtureId, "fx-6"));
    await run(scratch.db);
    const [r] = await scratch.db.select().from(c).where(eq(c.overtureId, "fx-6"));
    expect(r?.preclassType).toBe("not_relevant");
    expect(r?.preclassReason).toBe("manual override");
    expect(r?.processedAt?.toISOString()).toBe("2026-01-01T00:00:00.000Z");
  });
});

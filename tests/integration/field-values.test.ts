import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fieldSources, suggestions } from "@/db/schema";
import { recordObservation, type Observation } from "@/lib/field-values";
import { createScratchDb, hasDb } from "../helpers/db";

const base: Observation = {
  entityType: "business", entityId: 1, field: "name", value: "Glow Med Spa", source: "overture", sourceUrl: "overture:r:1", status: "unverified",
};

describe.skipIf(!hasDb)("manual lock (recordObservation)", () => {
  let s: Awaited<ReturnType<typeof createScratchDb>>;
  beforeAll(async () => { s = await createScratchDb(); });
  afterAll(async () => { await s?.drop(); });
  const rows = (field: string) =>
    s.db.select().from(fieldSources).where(and(eq(fieldSources.entityType, "business"), eq(fieldSources.entityId, 1), eq(fieldSources.field, field)));

  it("records a pipeline value, and an identical one again is a no-op", async () => {
    expect(await recordObservation(s.db, base)).toBe("recorded");
    expect(await recordObservation(s.db, base)).toBe("unchanged");
    expect(await rows("name")).toHaveLength(1);
  });

  it("a newer value from the same source supersedes the older one", async () => {
    await recordObservation(s.db, { ...base, value: "Glow Medical Spa" });
    const cur = (await rows("name")).filter((r) => r.isCurrent);
    expect(cur.map((r) => r.value)).toEqual(["Glow Medical Spa"]);
  });

  it("a manual value is locked: pipeline values become suggestions and never replace it", async () => {
    await recordObservation(s.db, { ...base, value: "Glow by Dr. Roe", source: "manual", status: "manual", sourceUrl: "" });
    expect(await recordObservation(s.db, { ...base, value: "Glow Aesthetics" })).toBe("suggested");
    expect(await recordObservation(s.db, { ...base, value: "Glow Aesthetics" })).toBe("suggested"); // idempotent
    const cur = (await rows("name")).filter((r) => r.isCurrent);
    expect(cur).toHaveLength(1);
    expect(cur[0]).toMatchObject({ value: "Glow by Dr. Roe", source: "manual", status: "manual", locked: true });
    const sug = await s.db.select().from(suggestions);
    expect(sug).toHaveLength(1);
    expect(sug[0]?.state).toBe("pending");
  });

  it("a pipeline value equal to the locked one is not a suggestion", async () => {
    expect(await recordObservation(s.db, { ...base, value: "Glow by Dr. Roe", source: "website", sourceUrl: "https://glow.example", status: "confirmed" })).toBe("unchanged");
    expect(await s.db.select().from(suggestions)).toHaveLength(1);
  });

  it("the lock is per field", async () => {
    expect(await recordObservation(s.db, { ...base, field: "website", value: "https://glow.example" })).toBe("recorded");
  });

  it("a later manual edit replaces the manual value and keeps history", async () => {
    await recordObservation(s.db, { ...base, value: "Glow Studio", source: "manual", status: "manual", sourceUrl: "" });
    const all = await rows("name");
    expect(all.filter((r) => r.isCurrent && r.locked).map((r) => r.value)).toEqual(["Glow Studio"]);
    expect(all.some((r) => r.value === "Glow by Dr. Roe" && !r.isCurrent)).toBe(true);
  });
});

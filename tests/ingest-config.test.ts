import { describe, expect, it } from "vitest";
import { buildIngestSql, matchesRegion, matchReason, normalizeRegion } from "@/pipeline/ingest/config";

describe("region filter (per-country config)", () => {
  it('accepts the ISO form "US-TX"', () => {
    expect(matchesRegion("US", "TX", "US-TX")).toBe(true);
    expect(normalizeRegion("US", "US-TX")).toBe("TX");
  });
  it('accepts the bare form "TX"', () => {
    expect(matchesRegion("US", "TX", "TX")).toBe(true);
    expect(normalizeRegion("US", "TX")).toBe("TX");
  });
  it("is case/whitespace tolerant", () => {
    expect(matchesRegion("US", "TX", " us-tx ")).toBe(true);
  });
  it("rejects other states, empty values and the wrong country prefix", () => {
    expect(matchesRegion("US", "TX", "US-OK")).toBe(false);
    expect(matchesRegion("US", "TX", "OK")).toBe(false);
    expect(matchesRegion("US", "TX", "MX-TX")).toBe(false);
    expect(matchesRegion("US", "TX", null)).toBe(false);
    expect(normalizeRegion("US", "")).toBeNull();
  });
  it("generated SQL lists both forms and a validated state", () => {
    const sql = buildIngestSql({ release: "2026-12-16.0", country: "US", state: "tx" });
    expect(sql).toContain("IN ('TX', 'US-TX')");
    expect(() => buildIngestSql({ release: "2026-12-16.0", country: "US", state: "TX'; DROP" })).toThrow();
    expect(() => buildIngestSql({ release: "x", country: "US", state: "TX" })).toThrow();
    expect(() => buildIngestSql({ release: "2026-12-16.0", country: "FR", state: "TX" })).toThrow();
  });
});

describe("match rules", () => {
  it("category only", () => expect(matchReason("medical_spa", "Biorejuvenate")).toBe("category"));
  it("aesthetic_medicine counts as a category match", () => expect(matchReason("aesthetic_medicine", "Skin Co")).toBe("category"));
  it("name only", () => expect(matchReason("health_care", "Laser Lounge Med Spa")).toBe("name"));
  it("both", () => expect(matchReason("medical_spa", "Rejen MedSpa")).toBe("both"));
  it.each(["Med Spa", "MedSpa", "Medical Spa", "med-spa", "Medispa", "Glow Aesthetics", "Aesthetic Remedi"])(
    "name pattern matches %s",
    (n) => expect(matchReason(null, n)).toBe("name"),
  );
  it("no match", () => expect(matchReason("beauty_salon", "Bella Hair Studio")).toBeNull());
  it("a spa category alone is not enough", () => expect(matchReason("spa", "Serenity Massage")).toBeNull());
});

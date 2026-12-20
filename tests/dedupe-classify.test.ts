import { describe, expect, it } from "vitest";
import { decidePair, pickCanonical, type DedupeNode } from "@/pipeline/dedupe/classify";

let n = 0;
const node = (o: Partial<DedupeNode>): DedupeNode => ({
  id: ++n, name: "Glow Med Spa", locality: "Austin", domain: null, phones: [], addrKey: null, createdBy: "pipeline",
  businessType: "unknown", matchReason: "category", hasWebsite: false, confidence: 0.9, closed: false, ...o,
});

describe("decidePair", () => {
  it("same address + same-brand name merges (a duplicate record of one place)", () => {
    const d = decidePair(node({ addrKey: "1 main st|78701" }), node({ name: "Glow Aesthetics", addrKey: "1 main st|78701" }));
    expect(d).toMatchObject({ action: "merge", reason: "name_address", sameLocation: true });
  });
  it("same address + shared phone + loosely similar name merges", () => {
    const a = node({ name: "Bella Rose Gold Med Spa", addrKey: "1 main st|78701", phones: ["+15125550100"] });
    const b = node({ name: "Bella Rose Lux Med Spa", addrKey: "1 main st|78701", phones: ["+15125550100"] });
    expect(decidePair(a, b).action).toBe("merge");
  });
  it("same domain + same name at different addresses merges as a multi-location business", () => {
    const a = node({ name: "Ideal Image Austin", locality: "Austin", domain: "idealimage.example", addrKey: "1 a st|78701" });
    const b = node({ name: "Ideal Image Dallas", locality: "Dallas", domain: "idealimage.example", addrKey: "9 b st|75201" });
    expect(decidePair(a, b)).toMatchObject({ action: "merge", reason: "domain", sameLocation: false });
  });
  it("same domain but different names goes to review", () => {
    const a = node({ name: "Glow Med Spa", domain: "x.example", addrKey: "1 a st|78701" });
    const b = node({ name: "Radiance Skin Clinic", domain: "x.example", addrKey: "9 b st|75201" });
    expect(decidePair(a, b)).toMatchObject({ action: "review", reason: "domain" });
  });
  it("same phone at a different address always goes to review, even with the same name", () => {
    const a = node({ phones: ["+15125550100"], addrKey: "1 a st|78701" });
    const b = node({ phones: ["+15125550100"], addrKey: "9 b st|75201" });
    expect(decidePair(a, b)).toMatchObject({ action: "review", reason: "phone" });
  });
  it("same address sharing only one distinctive word, no other evidence, goes to review", () => {
    const a = node({ name: "Bella Rose Med Spa", addrKey: "1 main st|78701" });
    const b = node({ name: "Bella Vita Med Spa", addrKey: "1 main st|78701" });
    expect(decidePair(a, b)).toMatchObject({ action: "review", reason: "name_address" });
  });
  it("different businesses sharing a building (same address, unrelated names) are left alone", () => {
    const a = node({ name: "Glow Med Spa", addrKey: "1 main st|78701" });
    const b = node({ name: "Smith Family Dental", addrKey: "1 main st|78701" });
    expect(decidePair(a, b).action).toBe("none");
  });
  it("no shared evidence: nothing", () => expect(decidePair(node({}), node({})).action).toBe("none"));
  it("never auto-merges a manual record", () => {
    const a = node({ addrKey: "1 main st|78701", createdBy: "manual" });
    const b = node({ addrKey: "1 main st|78701" });
    expect(decidePair(a, b).action).toBe("review");
  });
  it("never auto-merges records of different business types", () => {
    const a = node({ addrKey: "1 main st|78701", businessType: "not_relevant" });
    const b = node({ addrKey: "1 main st|78701" });
    expect(decidePair(a, b).action).toBe("review");
  });
});

describe("pickCanonical", () => {
  it("prefers a website, then category match, then lower id", () => {
    const a = node({ hasWebsite: false, matchReason: "both" });
    const b = node({ hasWebsite: true, matchReason: "name" });
    expect(pickCanonical([a, b]).id).toBe(b.id);
    const c = node({ hasWebsite: true, matchReason: "both" });
    expect(pickCanonical([b, c]).id).toBe(c.id);
    const d = node({ hasWebsite: true, matchReason: "both" });
    expect(pickCanonical([d, c]).id).toBe(c.id);
  });
  it("a closed record loses to an open one", () => {
    const a = node({ closed: true });
    const b = node({ closed: false });
    expect(pickCanonical([a, b]).id).toBe(b.id);
  });
});

import { detectSharedDomains } from "@/pipeline/dedupe/classify";

describe("detectSharedDomains", () => {
  const on = (domain: string, names: string[]) => names.map((name) => node({ name, domain }));
  it("flags a vendor/booking domain shared by unrelated businesses, keeps a chain", () => {
    const vendor = on("booking.example", ["Alpha Spa", "Rise Skin Studio", "Velvet Lounge", "Nurse Emilie", "Glow Up Bar"]);
    const chain = on("idealimage.example", ["Ideal Image Plano", "Ideal Image Webster", "Ideal Image Garland", "Ideal Image Austin", "Ideal Image Tyler"]);
    const set = detectSharedDomains([...vendor, ...chain]);
    expect(set.has("booking.example")).toBe(true);
    expect(set.has("idealimage.example")).toBe(false);
  });
  it("small groups are never flagged", () => {
    expect(detectSharedDomains(on("x.example", ["Alpha Spa", "Beta Skin", "Gamma Lounge"])).size).toBe(0);
  });
});

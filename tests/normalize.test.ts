import { describe, expect, it } from "vitest";
import {
  addressKey, cleanCity, nameSimilarity, normalizeDomain, normalizeEmail, normalizePhone, normalizeStreet, ownDomain, pickWebsite, slugify,
} from "@/lib/normalize";

describe("phones -> E.164", () => {
  it.each([
    ["(512) 555-0123", "US", "+15125550123"],
    ["512-555-0123", "US", "+15125550123"],
    ["+1 512 555 0123", "US", "+15125550123"],
    ["020 7946 0958", "GB", "+442079460958"],
  ] as const)("%s", (raw, c, out) => expect(normalizePhone(raw, c)).toBe(out));
  it("returns null for invalid numbers instead of guessing", () => {
    expect(normalizePhone("555-0123", "US")).toBeNull();
    expect(normalizePhone("12345", "US")).toBeNull();
    expect(normalizePhone("", "US")).toBeNull();
    expect(normalizePhone(null, "US")).toBeNull();
  });
});

describe("emails", () => {
  it("lowercases and strips mailto", () => expect(normalizeEmail(" MAILTO:Info@Glow.Example ")).toBe("info@glow.example"));
  it("rejects junk", () => {
    expect(normalizeEmail("not an email")).toBeNull();
    expect(normalizeEmail("a@b")).toBeNull();
  });
});

describe("domains", () => {
  it("reduces to the registrable domain", () => {
    expect(normalizeDomain("https://www.Glow.example/contact?x=1")).toBe("glow.example");
    expect(normalizeDomain("book.glow.co.uk/a")).toBe("glow.co.uk");
    expect(normalizeDomain("not a url")).toBeNull();
  });
  it("platform hosts never count as the business's own domain", () => {
    expect(ownDomain("https://linktr.ee/empowerinstitutetx")).toBeNull();
    expect(ownDomain("https://alipros.square.site/")).toBeNull();
    expect(ownDomain("https://www.facebook.com/glow")).toBeNull();
    expect(ownDomain("https://glow.example")).toBe("glow.example");
  });
  it("pickWebsite adds a scheme when missing and skips garbage", () => {
    expect(pickWebsite(["", "glow.example"])).toBe("https://glow.example");
    expect(pickWebsite([])).toBeNull();
  });
});

describe("addresses", () => {
  it("same place written differently gets the same key", () => {
    const a = addressKey("123 North Main Street, Suite 200", "78701-1234", "Austin");
    const b = addressKey("123 N. Main St #4", "78701", "Austin");
    expect(a).toBe(b);
    expect(a).toBe("123 n main st|78701");
  });
  it("different numbers differ", () => expect(addressKey("125 N Main St", "78701", null)).not.toBe(addressKey("123 N Main St", "78701", null)));
  it("no street number -> no key (not matchable)", () => {
    expect(normalizeStreet("Main Street")).toBeNull();
    expect(addressKey(null, "78701", "Austin")).toBeNull();
  });
  it("falls back to the locality without a postcode", () => expect(addressKey("1 Main St", null, "Round Rock")).toBe("1 main st|roundrock"));
});

describe("name similarity", () => {
  it("same brand with generic words differing is a match", () => expect(nameSimilarity("Glow Med Spa", "Glow Aesthetics")).toBeGreaterThanOrEqual(0.9));
  it("legal suffixes and punctuation are ignored", () => expect(nameSimilarity("Rejen MedSpa, LLC", "REJEN Medspa")).toBe(1));
  it("chain branches match once the city is removed", () =>
    expect(nameSimilarity("Ideal Image Austin", "Ideal Image Dallas", "Austin", "Dallas")).toBe(1));
  it("different brands do not", () => expect(nameSimilarity("Glow Med Spa", "Radiance Med Spa")).toBe(0));
  it("partial overlap is in between", () => {
    const s = nameSimilarity("Bella Rose Med Spa", "Bella Vita Med Spa");
    expect(s).toBeGreaterThan(0.2);
    expect(s).toBeLessThan(0.85);
  });
});

describe("cities", () => {
  it("recases only all-upper/lower", () => {
    expect(cleanCity("AUSTIN")).toBe("Austin");
    expect(cleanCity("san antonio")).toBe("San Antonio");
    expect(cleanCity("McKinney")).toBe("McKinney");
  });
  it("slugs", () => expect(slugify("San Antonio")).toBe("san-antonio"));
});

// ---------- Milestone 7: road-name variants count as the same address ----------
import { sameStreetSameCity, streetsMatch } from "@/pipeline/crawl/apply";
const same = (a: string, b: string) => streetsMatch(normalizeStreet(a)!, normalizeStreet(b)!);

describe("address matcher: road variants", () => {
  it("Hwy / TX / State Hwy / State Highway", () => {
    expect(same("3101 Hwy 71 E, Ste 100", "3101 TX-71, Ste 100")).toBe(true);
    expect(same("3101 State Highway 71", "3101 TX-71")).toBe(true);
    expect(same("3101 State Hwy 71", "3101 Hwy 71")).toBe(true);
    expect(same("14267 US Hwy 190W", "14267 US-190")).toBe(true);
  });
  it("St / Saint", () => expect(same("14811 St Marys Ln Ste 173", "14811 Saint Marys Ln")).toBe(true));
  it("Parkrow / Park Row spacing", () => expect(same("2733 W Parkrow Dr.", "2733 W Park Row Dr")).toBe(true));
  it("Rd / Road", () => expect(same("9922 Fry Road", "9922 Fry Rd")).toBe(true));
  it("Ste / Suite / # / Office", () => {
    expect(same("10611 Garland Rd Suite 210", "10611 Garland Rd Ste 210")).toBe(true);
    expect(same("10611 Garland Rd #210", "10611 Garland Rd Ste 210")).toBe(true);
    expect(same("12111 Frankford Ave. Suite 105 & 106", "12111 Frankford Ave Office 105")).toBe(true);
  });
  it("FM / Farm to Market Road and RR / Ranch Road", () => {
    expect(same("2100 Farm to Market Road 1189", "2100 FM 1189")).toBe(true);
    expect(same("28515 Ranch Road 12", "28515 RR 12")).toBe(true);
    expect(same("28515 Ranch Rd", "28515 Ranch Road 12")).toBe(true); // the earlier Glow 892 case still holds
  });
  it("different roads, numbers or streets still differ", () => {
    expect(same("3101 Hwy 71", "3101 Hwy 290")).toBe(false);
    expect(same("123 N Main St", "125 N Main St")).toBe(false);
    expect(same("100 Oak St", "100 Elm St")).toBe(false);
    expect(same("100 Congress Ave", "100 Congress Blvd")).toBe(false);
  });
  it("same street in the same city matches even when the postcodes differ", () => {
    expect(sameStreetSameCity("9922 Fry Rd", "Cypress", "9922 Fry Rd.", "Cypress")).toBe(true);
    expect(sameStreetSameCity("9922 Fry Rd", "Cypress", "9922 Fry Rd", "Katy")).toBe(false);
    expect(sameStreetSameCity("9922 Fry Rd", null, "9922 Fry Rd", null)).toBe(false);
  });
});

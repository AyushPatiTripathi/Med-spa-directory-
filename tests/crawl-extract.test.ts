import { describe, expect, it } from "vitest";
import { discoverLinks, extractPage, socialProfile } from "@/pipeline/crawl/extract";

const HOME = `<!doctype html><html><head><title>Glow Med Spa | Austin</title>
<meta property="og:site_name" content="Glow Med Spa">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"MedicalBusiness","name":"Glow Med Spa","telephone":"(512) 373-4253",
 "email":"hello@glowmedspa.example","address":{"@type":"PostalAddress","streetAddress":"123 N Main St Ste 4","addressLocality":"Austin","addressRegion":"TX","postalCode":"78701"},
 "sameAs":["https://www.facebook.com/glowmedspaatx/","https://instagram.com/glowmedspa"]}</script></head>
<body><nav><a href="/about-us">About</a><a href="/contact">Contact us</a><a href="/our-team">Meet the team</a><a href="/shop">Shop</a><a href="/gallery.jpg">pic</a></nav>
<h1>Welcome to Glow</h1><p>Call (512) 373-4253 or email <a href="mailto:Info@GlowMedSpa.example?subject=hi">us</a>.</p>
<a href="https://www.facebook.com/sharer/sharer.php?u=x">share</a><a href="https://twitter.com/intent/tweet?text=x">tweet</a>
<a href="https://www.instagram.com/glowmedspa/">ig</a><a href="https://www.tiktok.com/@glowmedspa">tt</a>
<a href="tel:+1-512-555-0100">tel</a><span data-cfemail="${"6a" + ["info@cf.example"].map((s) => [...s].map((c) => (c.charCodeAt(0) ^ 0x6a).toString(16).padStart(2, "0")).join(""))[0]}">[protected]</span>
<address>123 N Main St Ste 4, Austin, TX 78701</address>
<script>var junk = "not-an-email@sentry.io"</script><img src="logo@2x.png"></body></html>`;

describe("extractPage", () => {
  const f = extractPage(HOME, "https://glowmedspa.example/", "US");
  it("reads JSON-LD name, phone, email, address", () => {
    expect(f.schemaNames).toEqual(["Glow Med Spa"]);
    expect(f.addresses[0]).toMatchObject({ street: "123 N Main St Ste 4", city: "Austin", state: "TX", postal: "78701" });
    expect(f.siteName).toBe("Glow Med Spa");
  });
  it("phones are valid E.164 only (tel: links + text + JSON-LD), no duplicates", () => {
    expect(f.phones).toContain("+15123734253");
    expect(f.phones.filter((p) => p === "+15123734253")).toHaveLength(1);
    for (const p of f.phones) expect(p).toMatch(/^\+1\d{10}$/);
  });
  it("emails: mailto, JSON-LD and Cloudflare-obfuscated; junk is ignored", () => {
    expect(f.emails).toEqual(expect.arrayContaining(["info@glowmedspa.example", "hello@glowmedspa.example", "info@cf.example"]));
    expect(f.emails.join()).not.toMatch(/sentry|2x|png/);
  });
  it("social links: profiles only, canonical, from the page and JSON-LD", () => {
    const urls = f.socials.map((s) => s.url).sort();
    // canonical form: https, no www, no query, no trailing slash (so www and bare hosts never become two links)
    expect(urls).toEqual(["https://facebook.com/glowmedspaatx", "https://instagram.com/glowmedspa", "https://tiktok.com/@glowmedspa"]);
  });
  it("no phone or email is invented when the page has none", () => {
    const e = extractPage("<html><body><h1>Hi</h1><p>Welcome to our spa.</p></body></html>", "https://x.example/");
    expect(e.phones).toEqual([]);
    expect(e.emails).toEqual([]);
    expect(e.socials).toEqual([]);
  });
  it("flags closure, parked pages and JS app shells", () => {
    expect(extractPage("<body><p>We have permanently closed. Thank you for 10 years.</p></body>", "https://x.example/").closedSignals.length).toBeGreaterThan(0);
    expect(extractPage("<body><h1>This domain is for sale</h1></body>", "https://x.example/").deadSignals.length).toBeGreaterThan(0);
    const shell = extractPage(`<body><div id="root"></div><script src="a.js"></script><script src="b.js"></script></body>`, "https://x.example/");
    expect(shell.needsJs).toBe(true);
    expect(f.needsJs).toBe(false);
  });
});

describe("socialProfile", () => {
  it.each([
    ["https://www.facebook.com/glowmedspa/", "facebook", "https://facebook.com/glowmedspa"],
    ["https://m.facebook.com/glow", "facebook", "https://facebook.com/glow"],
    ["https://fb.com/glow", "facebook", "https://facebook.com/glow"],
    ["https://www.instagram.com/glow.spa/?hl=en", "instagram", "https://instagram.com/glow.spa"],
    ["https://twitter.com/glow", "x", "https://twitter.com/glow"],
    ["https://www.youtube.com/@glow", "youtube", "https://youtube.com/@glow"],
  ])("%s", (href, platform, url) => expect(socialProfile(href)).toEqual({ platform, url }));
  it.each([
    "https://www.facebook.com/sharer/sharer.php?u=x", "https://facebook.com/", "https://instagram.com/p/ABC123/", "https://twitter.com/intent/tweet",
    "https://example.com/facebook", "https://www.facebook.com/plugins/like.php",
  ])("rejects %s", (href) => expect(socialProfile(href)).toBeNull());
});

describe("discoverLinks", () => {
  it("picks contact, team and about pages on the same site, ranked, skipping files and other hosts", () => {
    const html = `<a href="/about-us">About</a><a href="/contact">Contact</a><a href="/our-team">Our team</a><a href="/shop">Shop</a>
      <a href="https://other.example/team">x</a><a href="/photo.jpg">y</a><a href="mailto:a@b.co">z</a><a href="/blog/2020/05/12/a/b">blog</a><a href="/our-team#x">dup</a>`;
    const out = discoverLinks(html, "https://www.glow.example/");
    expect(out).toEqual(["https://www.glow.example/contact", "https://www.glow.example/our-team", "https://www.glow.example/about-us"]);
  });
});

import { looseSameAddress } from "@/pipeline/crawl/apply";
describe("looseSameAddress", () => {
  it("matches a street name that only gains a road number", () => expect(looseSameAddress("28515 ranch rd|78620", "28515 ranch rd 12|78620")).toBe(true));
  it("needs the same number and postcode", () => {
    expect(looseSameAddress("28515 ranch rd|78620", "28516 ranch rd 12|78620")).toBe(false);
    expect(looseSameAddress("28515 ranch rd|78620", "28515 ranch rd 12|78621")).toBe(false);
  });
  it("does not match different streets", () => expect(looseSameAddress("100 main st|78701", "100 oak st|78701")).toBe(false));
});

describe("text addresses need a street word", () => {
  it("ignores '402 Flower Mound, TX 75022' but keeps a real street", () => {
    const f = extractPage(`<html><body><p>Visit 402 Flower Mound, TX 75022 or 123 Main St, Austin, TX 78701</p></body></html>`, "https://x.test/", "US");
    expect(f.addresses.map((a) => a.street)).toEqual(["123 Main St"]);
  });
});

describe("addresses with unit parts between street and city", () => {
  it("reads '2525 Wallingwood Dr, Bldg 15, Suite 1501, Austin, TX 78746'", () => {
    const f = extractPage(`<html><body><footer><p>2525 Wallingwood Dr, Bldg 15, Suite 1501, Austin, TX 78746</p></footer></body></html>`, "https://x.test/", "US");
    expect(f.addresses).toHaveLength(1);
    expect(f.addresses[0]).toMatchObject({ street: "2525 Wallingwood Dr", city: "Austin", state: "TX", postal: "78746" });
  });
});

// ---------- Milestone 7 fixes ----------
import { cleanStreet, decodeEntities } from "@/pipeline/crawl/extract";
const streets = (body: string) => extractPage(`<html><body><p>${body}</p></body></html>`, "https://x.test/", "US").addresses.map((a) => a.street);

describe("a stray number glued in front of the street is dropped", () => {
  it("'2440 430 E Lamar Blvd Ste 116, Austin, TX 78752' -> the street starts at 430", () => {
    expect(streets("Visit 2440 430 E Lamar Blvd Ste 116, Austin, TX 78752")).toEqual(["430 E Lamar Blvd Ste 116"]);
  });
  it("'2 190 North Main Drive' and '8551 4613-A Bee Cave Rd Unit 101' too", () => {
    expect(streets("2 190 North Main Drive, Keller, TX 76248")).toEqual(["190 North Main Drive"]);
    expect(streets("8551 4613-A Bee Cave Rd, Austin, TX 78746")).toEqual(["4613-A Bee Cave Rd"]);
  });
  it("a six-digit 'street number' is not an address at all (missing beats wrong)", () => {
    expect(streets("877924 Preston Road, Frisco, TX 75034")).toEqual([]);
  });
  it("real numbers are kept: ordinals, highway numbers, a lone street number", () => {
    expect(streets("100 5th Ave, Austin, TX 78701")).toEqual(["100 5th Ave"]);
    expect(streets("12345 FM 1960 Rd, Houston, TX 77065")).toEqual(["12345 FM 1960 Rd"]);
    expect(streets("9899 E Bankhead Hwy, Weatherford, TX 76087")).toEqual(["9899 E Bankhead Hwy"]);
  });
});

describe("page text inside an address", () => {
  it("'99 Shop now Find UsKaty Med Tech Spa25145 Star Ln' -> '25145 Star Ln'", () => {
    expect(streets("99 Shop now Find UsKaty Med Tech Spa25145 Star Ln, Katy, TX 77494")).toEqual(["25145 Star Ln"]);
  });
  it("'5 PM BOOK NOW Location 1919 Oakwell Farms Pkwy' -> '1919 Oakwell Farms Pkwy'", () => {
    expect(streets("Open until 5 PM BOOK NOW Location 1919 Oakwell Farms Pkwy, San Antonio, TX 78218")).toEqual(["1919 Oakwell Farms Pkwy"]);
  });
  it("text with no street at all gives no address, and 'Suite 272' alone is not a street", () => {
    expect(cleanStreet("1000 Suite 272")).toBeNull();
    expect(cleanStreet("5 PM BOOK NOW Location Oakwell Farms")).toBeNull();
  });
});

describe("HTML entities in names", () => {
  it("'&amp;' in JSON-LD is decoded ('Amani Health &amp; Wellness')", () => {
    const f = extractPage(`<html><head><script type="application/ld+json">{"@type":"MedicalBusiness","name":"Amani Health &amp; Wellness"}</script></head><body></body></html>`, "https://x.test/", "US");
    expect(f.schemaNames).toEqual(["Amani Health & Wellness"]);
  });
  it("decodeEntities: named, numeric, double-encoded; unknown entities stay as written", () => {
    expect(decodeEntities("A &amp; B &#38; C &#x26; D &amp;amp; E &nope;")).toBe("A & B & C & D & E &nope;");
  });
});

import http from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { businesses, contactPoints, crawlJobs, fieldSources, jobItems, locations, people, regions, socialLinks } from "@/db/schema";
import { recordObservation } from "@/lib/field-values";
import { applySite, loadContext } from "@/pipeline/crawl/apply";
import { PoliteFetcher } from "@/pipeline/crawl/fetcher";
import { createCrawlJob, runCrawlJob } from "@/pipeline/crawl/runner";
import { crawlSite } from "@/pipeline/crawl/site";
import { ensureStateRegion } from "@/pipeline/normalize/normalize";
import { createScratchDb, hasDb } from "../helpers/db";

const SERVICES = "<p>Botox, dermal fillers, microneedling and laser hair removal. Our Medical Director supervises every treatment.</p>".repeat(2);
const pad = "<p>Welcome to our practice in Austin. We care about every patient and offer a relaxing, professional experience.</p>".repeat(3);

const SITE: Record<string, string> = {
  "/glow/": `<html><head><title>Glow Med Spa | Austin</title><script type="application/ld+json">{"@type":"MedicalBusiness","name":"Glow Med Spa","telephone":"(213) 373-4253","email":"hello@glow.example","address":{"streetAddress":"123 N Main St Ste 4","addressLocality":"Austin","addressRegion":"TX","postalCode":"78701"}}</script></head>
    <body><nav><a href="/glow/team">Meet the team</a><a href="/glow/contact">Contact</a></nav><h1>Glow Med Spa</h1>${SERVICES}${pad}
    <a href="https://www.instagram.com/glowmedspa/">ig</a><a href="https://www.facebook.com/glowmedspaatx">fb</a><a href="https://www.facebook.com/sharer/sharer.php?u=x">share</a></body></html>`,
  "/glow/team": `<html><body><h2>Our Team</h2><div><h3>Jane Roe, MD</h3><p>Medical Director</p></div><div><h3>Sam Patel</h3><p>Owner &amp; Founder</p></div></body></html>`,
  "/glow/contact": `<html><body><h1>Contact</h1><address>123 N Main St Ste 4, Austin, TX 78701</address>${pad}</body></html>`,
  "/other/": `<html><head><title>Totally Different Name</title><script type="application/ld+json">{"@type":"LocalBusiness","name":"Totally Different Name","telephone":"(213) 373-4253","address":{"streetAddress":"9 Elm Rd","addressLocality":"Dallas","addressRegion":"TX","postalCode":"75201"}}</script></head><body>${pad}${SERVICES}</body></html>`,
  "/closed/": `<html><head><title>Old Glow Spa</title></head><body><h1>Old Glow Spa</h1><p>We have permanently closed. Thank you for ten wonderful years.</p>${pad}${pad}</body></html>`,
  "/locked/": `<html><head><title>Locked Spa</title></head><body><h1>Locked Spa</h1>${SERVICES}${pad}</body></html>`,
  "/robots-block/": `<html><body>should never be fetched</body></html>`,
};

let server: http.Server;
let base: string;
const requested: string[] = [];
beforeAll(async () => {
  server = http.createServer((req, res) => {
    requested.push(req.url ?? "");
    if (req.url === "/robots.txt") { res.setHeader("content-type", "text/plain"); return res.end("User-agent: *\nDisallow: /robots-block/\n"); }
    const page = SITE[req.url ?? ""];
    if (!page) { res.statusCode = 404; return res.end(); }
    res.setHeader("content-type", "text/html"); res.end(page);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
const fetcher = () => new PoliteFetcher({ minDelayMs: 0, backoffBaseMs: 1, timeoutMs: 3000 });

describe.skipIf(!hasDb)("crawl -> verify -> classify -> people (fixture sites, scratch database)", () => {
  let s: Awaited<ReturnType<typeof createScratchDb>>;
  let city: number;
  beforeAll(async () => {
    s = await createScratchDb();
    const st = await ensureStateRegion(s.db, "US", "TX");
    const [c] = await s.db.insert(regions).values({ type: "city", name: "Austin", countryCode: "US", slug: "austin", parentId: st }).returning();
    city = c!.id;
  });
  afterAll(async () => { await s?.drop(); });

  async function seed(name: string, o: { website?: string | null; address?: string; postcode?: string; phone?: string; email?: string; status?: "unknown" | "closed" }) {
    const [b] = await s.db.insert(businesses).values({ name, website: o.website ?? null }).returning();
    const [l] = await s.db.insert(locations).values({ businessId: b!.id, cityId: city, addressLine: o.address ?? null, postalCode: o.postcode ?? null, status: o.status ?? "unknown" }).returning();
    const add = async (type: "phone" | "email", value: string) => {
      const [cp] = await s.db.insert(contactPoints).values({ locationId: l!.id, type, value }).returning();
      await s.db.insert(fieldSources).values({ entityType: "contact_point", entityId: cp!.id, field: "value", value, source: "overture", sourceUrl: "overture:t:1", status: "unverified" });
      return cp!.id;
    };
    const phone = o.phone ? await add("phone", o.phone) : null;
    if (o.email) await add("email", o.email);
    await s.db.insert(fieldSources).values([
      { entityType: "business", entityId: b!.id, field: "name", value: name, source: "overture", sourceUrl: "overture:t:1", status: "unverified" },
      { entityType: "location", entityId: l!.id, field: "address_line", value: o.address ?? null, source: "overture", sourceUrl: "overture:t:1", status: "unverified" },
    ]);
    return { b: b!.id, l: l!.id, phone };
  }
  const manualStatus = async (locationId: number, v: string) => {
    const { manualEdit } = await import("@/lib/manual");
    expect((await manualEdit(s.db, { entityType: "location", field: "status" }, locationId, v)).ok).toBe(true);
  };
  const run = async (id: number, url: string) => {
    const ctx = (await loadContext(s.db, id))!;
    return applySite(s.db, ctx, await crawlSite(fetcher(), url));
  };
  const status = async (entityType: "business" | "location" | "contact_point", entityId: number, field: string) =>
    (await s.db.select().from(fieldSources).where(and(eq(fieldSources.entityType, entityType), eq(fieldSources.entityId, entityId), eq(fieldSources.field, field), eq(fieldSources.source, "overture"), eq(fieldSources.isCurrent, true))))[0]?.status;

  it("a matching site confirms name, phone and address, adds what the record lacked, and classifies", async () => {
    const g = await seed("Glow Med Spa", { website: `${base}/glow/`, address: "123 North Main Street", postcode: "78701", phone: "+12133734253" });
    const sum = await run(g.b, `${base}/glow/`);
    expect(sum).toMatchObject({ outcome: "ok", name: { verdict: "confirmed" }, address: { verdict: "confirmed" }, phone: { verdict: "confirmed" }, type: "med_spa" });
    expect(await status("business", g.b, "name")).toBe("confirmed");
    expect(await status("contact_point", g.phone!, "value")).toBe("confirmed");
    expect(await status("location", g.l, "address_line")).toBe("confirmed");
    // an email the record lacked is added, with its page as the source URL
    expect(sum.email.added).toEqual(["hello@glow.example"]);
    const web = await s.db.select().from(fieldSources).where(and(eq(fieldSources.source, "website"), eq(fieldSources.field, "value")));
    expect(web.find((w) => w.value === "hello@glow.example")).toMatchObject({ status: "confirmed", sourceUrl: `${base}/glow/` });
    // single location + site says open + name confirmed
    expect((await s.db.select().from(locations).where(eq(locations.id, g.l)))[0]?.status).toBe("open");
  });

  it("saves social PROFILE links found on the site (not share links) and the exact roles", async () => {
    const g = (await s.db.select().from(businesses).where(eq(businesses.name, "Glow Med Spa")))[0]!;
    const soc = await s.db.select().from(socialLinks).where(eq(socialLinks.businessId, g.id));
    expect(soc.map((x) => x.url).sort()).toEqual(["https://facebook.com/glowmedspaatx", "https://instagram.com/glowmedspa"]);
    const ppl = await s.db.select().from(people).where(eq(people.businessId, g.id));
    expect(ppl.map((p) => `${p.fullName} | ${p.role}`).sort()).toEqual(["Jane Roe | Medical Director", "Sam Patel | Owner & Founder"]);
    // the medical director is NOT recorded as an owner
    expect(ppl.find((p) => p.fullName === "Jane Roe")?.role).not.toMatch(/owner/i);
    const src = await s.db.select().from(fieldSources).where(and(eq(fieldSources.entityType, "person"), eq(fieldSources.field, "role")));
    expect(src.every((r) => r.source === "website" && r.sourceUrl === `${base}/glow/team`)).toBe(true);
  });

  it("a site that disagrees marks the values conflicting instead of overwriting them", async () => {
    const o = await seed("Other Place Spa", { website: `${base}/other/`, address: "55 Pine Street", postcode: "78702", phone: "+15125559999" });
    const sum = await run(o.b, `${base}/other/`);
    expect(sum.name.verdict).toBe("conflicting");
    expect(sum.address.verdict).toBe("conflicting");
    expect(sum.phone.verdict).toBe("conflicting");
    expect(await status("business", o.b, "name")).toBe("conflicting");
    expect(await status("contact_point", o.phone!, "value")).toBe("conflicting");
    // the record's own values are untouched
    expect((await s.db.select().from(businesses).where(eq(businesses.id, o.b)))[0]?.name).toBe("Other Place Spa");
    expect((await s.db.select().from(locations).where(eq(locations.id, o.l)))[0]?.addressLine).toBe("55 Pine Street");
    expect((await s.db.select().from(locations).where(eq(locations.id, o.l)))[0]?.status).toBe("unknown"); // name not confirmed -> not "open"
  });

  it("a site that says it has closed marks the location closed", async () => {
    const c = await seed("Old Glow Spa", { website: `${base}/closed/`, address: "1 Old Rd", postcode: "78703" });
    const sum = await run(c.b, `${base}/closed/`);
    expect(sum.status).toBe("closed");
    expect((await s.db.select().from(locations).where(eq(locations.id, c.l)))[0]?.status).toBe("closed");
  });

  it("a booking/gift-card/link page as website sets needs_website and does not guess a domain", async () => {
    const b = await seed("Booking Only Spa", { website: "https://patient.prospyrmed.com/gift-card/abc", address: "6 Book St", postcode: "78708" });
    const { ownDomain } = await import("@/lib/normalize");
    expect(ownDomain("https://patient.prospyrmed.com/gift-card/abc")).toBeNull();
    const sum = await applySite(s.db, (await loadContext(s.db, b.b))!, null, "platform");
    expect(sum.status).toBe("needs_website");
    expect((await s.db.select().from(locations).where(eq(locations.id, b.l)))[0]?.status).toBe("needs_website");
    expect((await s.db.select().from(businesses).where(eq(businesses.id, b.b)))[0]?.website).toBe("https://patient.prospyrmed.com/gift-card/abc");
  });

  it("a manual (locked) location status is not overwritten by what the site says: it becomes a suggestion", async () => {
    const c = await seed("Closed But Manual Open", { website: `${base}/closed/`, address: "7 Lock Rd", postcode: "78709" });
    await manualStatus(c.l, "open");
    const sum = await run(c.b, `${base}/closed/`);
    expect(sum.status).toMatch(/suggested/);
    expect((await s.db.select().from(locations).where(eq(locations.id, c.l)))[0]?.status).toBe("open");
    const pending = await s.db.execute(`SELECT count(*)::int AS n FROM suggestions s JOIN field_sources f ON f.id = s.field_source_id WHERE f.entity_type='location' AND f.entity_id=${c.l} AND f.field='status' AND s.state='pending'` as never);
    expect((pending.rows[0] as { n: number }).n).toBe(1);
  });

  it("an unreachable domain is marked dead_website, and nothing is deleted", async () => {
    const d = await seed("Gone Spa", { website: "http://does-not-exist.invalid/", address: "2 Gone St", postcode: "78704" });
    const sum = await run(d.b, "http://does-not-exist.invalid/");
    expect(sum.outcome).toBe("dead");
    expect((await s.db.select().from(locations).where(eq(locations.id, d.l)))[0]?.status).toBe("dead_website");
    expect((await s.db.select().from(businesses).where(eq(businesses.id, d.b))).length).toBe(1);
  });

  it("robots.txt is obeyed: a disallowed site is never fetched", async () => {
    requested.length = 0;
    const r = await s.db.insert(businesses).values({ name: "Robots Spa", website: `${base}/robots-block/` }).returning();
    const res = await crawlSite(fetcher(), `${base}/robots-block/`);
    expect(res.outcome).toBe("robots");
    expect(requested).not.toContain("/robots-block/");
    expect(r).toHaveLength(1);
  });

  it("a manual business type is locked: the classification becomes a suggestion", async () => {
    const m = await seed("Locked Spa", { website: `${base}/locked/`, address: "3 Lock St", postcode: "78705" });
    await s.db.update(businesses).set({ businessType: "not_relevant", typeReason: "set by hand" }).where(eq(businesses.id, m.b));
    await recordObservation(s.db, { entityType: "business", entityId: m.b, field: "business_type", value: "not_relevant", source: "manual", status: "manual" });
    const sum = await run(m.b, `${base}/locked/`);
    expect(sum.typeLocked).toBe(true);
    const row = (await s.db.select().from(businesses).where(eq(businesses.id, m.b)))[0]!;
    expect(row).toMatchObject({ businessType: "not_relevant", typeReason: "set by hand" });
  });

  it("is idempotent: running the same site again changes no rows", async () => {
    const g = (await s.db.select().from(businesses).where(eq(businesses.name, "Glow Med Spa")))[0]!;
    const count = async () => [(await s.db.select().from(fieldSources)).length, (await s.db.select().from(people)).length, (await s.db.select().from(socialLinks)).length, (await s.db.select().from(contactPoints)).length];
    const before = await count();
    await run(g.id, `${base}/glow/`);
    expect(await count()).toEqual(before);
  });

  it("job runner: runs items, marks failures, resumes and retries without redoing finished work", async () => {
    const n = await seed("No Site Spa", { website: null, address: "4 None St", postcode: "78706" });
    const boom = await seed("Boom Spa", { website: "https://boom.example/", address: "5 Boom St", postcode: "78707" });
    const broken = { stats: { requests: 0, robotsBlocked: 0, retries: 0 }, userAgent: "x", get: async () => { throw new Error("boom"); } } as unknown as PoliteFetcher;
    const job = await createCrawlJob(s.db, { businessIds: [n.b, boom.b] });
    const res = await runCrawlJob(s.db, job, { concurrency: 2, fetcher: broken });
    expect(res).toMatchObject({ done: 1, failed: 1 });
    const items = await s.db.select().from(jobItems).where(eq(jobItems.jobId, job));
    expect(items.find((i) => i.businessId === n.b)?.state).toBe("done");
    expect(items.find((i) => i.businessId === boom.b)).toMatchObject({ state: "failed", lastError: "boom", attempts: 1 });
    expect((await s.db.select().from(crawlJobs).where(eq(crawlJobs.id, job)))[0]).toMatchObject({ state: "failed", done: 1, failed: 1 });
    // re-running skips the finished item and leaves the failed one alone unless asked
    expect((await runCrawlJob(s.db, job, { fetcher: broken })).summaries).toHaveLength(0);
    const retried = await runCrawlJob(s.db, job, { fetcher: broken, retryFailed: true });
    expect((await s.db.select().from(jobItems).where(and(eq(jobItems.jobId, job), eq(jobItems.businessId, boom.b))))[0]?.attempts).toBe(2);
    expect(retried.failed).toBe(1);
  });

  it("no website: classification stays unknown with a reason, nothing is invented", async () => {
    const n = (await s.db.select().from(businesses).where(eq(businesses.name, "No Site Spa")))[0]!;
    expect(n.businessType).toBe("unknown");
    expect(n.typeReason).toMatch(/no website/);
    const cps = await s.db.select().from(contactPoints).where(eq(contactPoints.locationId, (await s.db.select().from(locations).where(eq(locations.businessId, n.id)))[0]!.id));
    expect(cps).toHaveLength(0);
  });
});

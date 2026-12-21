import http from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { businesses, contactPoints, fieldSources, locations, regions } from "@/db/schema";
import { addBusiness, setHidden } from "@/lib/manual";
import { applySite, loadContext } from "@/pipeline/crawl/apply";
import { PoliteFetcher } from "@/pipeline/crawl/fetcher";
import { crawlSite } from "@/pipeline/crawl/site";
import { qualifying } from "@/pipeline/enrich/qualify";
import { ensureStateRegion } from "@/pipeline/normalize/normalize";
import { createScratchDb, hasDb } from "../helpers/db";

const SERVICES = "<p>Botox, dermal fillers, microneedling and laser hair removal. Our Medical Director supervises every treatment.</p>".repeat(2);
const pad = "<p>Welcome to our practice in Austin. We care about every patient and offer a relaxing, professional experience.</p>".repeat(3);
const PAGE = `<html><head><title>Glow Med Spa | Austin</title><script type="application/ld+json">{"@type":"MedicalBusiness","name":"Glow Med Spa","address":{"streetAddress":"3101 TX-71, Ste 100","addressLocality":"Austin","addressRegion":"TX","postalCode":"78734"}}</script></head><body><h1>Glow Med Spa</h1>${SERVICES}${pad}</body></html>`;

let server: http.Server; let base: string;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/robots.txt") { res.statusCode = 404; return res.end(); }
    res.setHeader("content-type", "text/html"); res.end(req.url === "/glow/" ? PAGE : "<html></html>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe.skipIf(!hasDb)("Milestone 7 fixes (scratch database)", () => {
  let s: Awaited<ReturnType<typeof createScratchDb>>;
  let city: number;
  beforeAll(async () => {
    s = await createScratchDb();
    const st = await ensureStateRegion(s.db, "US", "TX");
    const [c] = await s.db.insert(regions).values({ type: "city", name: "Austin", countryCode: "US", slug: "austin", parentId: st }).returning();
    city = c!.id;
  });
  afterAll(async () => { await s?.drop(); });

  async function seed(name: string, o: { address: string; postcode: string; type?: "med_spa" | "unknown" }) {
    const [b] = await s.db.insert(businesses).values({ name, website: `${base}/glow/`, businessType: o.type ?? "unknown" }).returning();
    const [l] = await s.db.insert(locations).values({ businessId: b!.id, cityId: city, addressLine: o.address, postalCode: o.postcode }).returning();
    await s.db.insert(fieldSources).values([
      { entityType: "business", entityId: b!.id, field: "name", value: name, source: "overture", sourceUrl: "overture:t:1", status: "unverified" },
      { entityType: "location", entityId: l!.id, field: "address_line", value: o.address, source: "overture", sourceUrl: "overture:t:1", status: "unverified" },
    ]);
    return { b: b!.id, l: l!.id };
  }
  const run = async (id: number) => applySite(s.db, (await loadContext(s.db, id))!, await crawlSite(new PoliteFetcher({ minDelayMs: 0, backoffBaseMs: 1, timeoutMs: 3000 }), `${base}/glow/`));
  const obs = (l: number, source: "overture" | "website") => s.db.select().from(fieldSources).where(and(eq(fieldSources.entityType, "location"), eq(fieldSources.entityId, l), eq(fieldSources.field, "address_line"), eq(fieldSources.source, source), eq(fieldSources.isCurrent, true)));

  it("'Hwy 71 E' on the record and 'TX-71' on the site are the same place: confirmed, not conflicting", async () => {
    const g = await seed("Glow Med Spa", { address: "3101 Hwy 71 E, Ste 100", postcode: "78734" });
    expect((await run(g.b)).address.verdict).toBe("confirmed");
    expect((await obs(g.l, "overture"))[0]?.status).toBe("confirmed");
  });

  it("same street, same city, different postcode is confirmed too", async () => {
    const g = await seed("Glow Med Spa Two", { address: "3101 State Highway 71", postcode: "78738" });
    expect((await run(g.b)).address.verdict).toBe("confirmed");
  });

  it("a re-read clears verdicts left by an older run: stale conflicts go, a changed verdict is restated", async () => {
    const g = await seed("Glow Med Spa Three", { address: "3101 Hwy 71 E", postcode: "78734" });
    // what an older, buggier run left behind: a junk website address (current, conflicting) and Overture marked conflicting
    await s.db.insert(fieldSources).values({ entityType: "location", entityId: g.l, field: "address_line", value: "2440 3101 Hwy 71", source: "website", sourceUrl: `${base}/glow/`, status: "conflicting", isCurrent: true });
    // ...and the right value stored earlier with the wrong verdict
    await s.db.update(fieldSources).set({ status: "conflicting" }).where(and(eq(fieldSources.entityType, "location"), eq(fieldSources.entityId, g.l), eq(fieldSources.source, "overture")));
    await run(g.b);
    const cur = await obs(g.l, "website");
    expect(cur.map((c) => [c.value, c.status])).toEqual([["3101 TX-71, Ste 100", "confirmed"]]);
    expect((await obs(g.l, "overture"))[0]?.status).toBe("confirmed");
    // the junk value is history, not deleted
    const hist = await s.db.select().from(fieldSources).where(and(eq(fieldSources.entityId, g.l), eq(fieldSources.value, "2440 3101 Hwy 71")));
    expect(hist).toHaveLength(1);
    expect(hist[0]!.isCurrent).toBe(false);
    // and running it again changes nothing
    await run(g.b);
    expect((await obs(g.l, "website")).map((c) => c.status)).toEqual(["confirmed"]);
  });

  it("a locked (manual) address is never touched by the re-read", async () => {
    const g = await seed("Glow Med Spa Four", { address: "1 Somewhere Else Rd", postcode: "78701" });
    const { manualEdit } = await import("@/lib/manual");
    await manualEdit(s.db, { entityType: "location", field: "address_line" }, g.l, "77 Manual St");
    await run(g.b);
    const [row] = await s.db.select().from(locations).where(eq(locations.id, g.l));
    expect(row!.addressLine).toBe("77 Manual St");
    expect((await obs(g.l, "overture")).length + (await s.db.select().from(fieldSources).where(and(eq(fieldSources.entityId, g.l), eq(fieldSources.source, "manual"), eq(fieldSources.isCurrent, true)))).length).toBeGreaterThan(0);
  });

  it("a med_spa whose name says Academy/School/College/Institute/Training goes back to unknown with the reason", async () => {
    const g = await seed("Glow Training Academy", { address: "3101 Hwy 71", postcode: "78734", type: "med_spa" });
    const sum = await run(g.b);
    expect(sum.type).toBe("unknown");
    expect(sum.typeChanged).toBe(true);
    const [b] = await s.db.select().from(businesses).where(eq(businesses.id, g.b));
    expect(b!.businessType).toBe("unknown");
    expect(b!.typeReason).toMatch(/Academy/);
  });

  it("training names are left out of the Apollo qualifying list, even when the type is med_spa", async () => {
    const mk = async (name: string) => { const r = await addBusiness(s.db, { name, countryCode: "US", stateCode: "TX", city: "Austin", website: `https://${name.replace(/\W/g, "").toLowerCase()}.example`, businessType: "med_spa", allowDuplicate: true }); if (!r.ok) throw new Error(r.error); return r.id; };
    const ok = await mk("Radiant Skin Studio");
    const bad = await Promise.all(["Radiant Academy", "Ogle School of Beauty", "Austin College of Aesthetics", "Skin Institute", "Injector Training Center"].map(mk));
    const ids = (await qualifying(s.db)).map((t) => t.businessId);
    expect(ids).toContain(ok);
    for (const id of bad) expect(ids).not.toContain(id);
  });

  it("hiding with a reason keeps the reason, hides the business, and restoring brings it back", async () => {
    const r = await addBusiness(s.db, { name: "Spam Spa", countryCode: "US", stateCode: "TX", city: "Austin", website: "https://spamspa.example", allowDuplicate: true });
    if (!r.ok) throw new Error(r.error);
    await setHidden(s.db, "business", r.id, true, "Hijacked or spam website (spam name: \"SLOT GACOR\")");
    expect((await s.db.select().from(businesses).where(eq(businesses.id, r.id)))[0]!.isHidden).toBe(true);
    const reason = async () => (await s.db.select().from(fieldSources).where(and(eq(fieldSources.entityType, "business"), eq(fieldSources.entityId, r.id), eq(fieldSources.field, "hidden_reason"), eq(fieldSources.isCurrent, true))))[0];
    await expect(reason()).resolves.toMatchObject({ value: expect.stringContaining("SLOT GACOR"), source: "manual", locked: true });
    await setHidden(s.db, "business", r.id, false, "restored");
    expect((await s.db.select().from(businesses).where(eq(businesses.id, r.id)))[0]!.isHidden).toBe(false);
    // nothing deleted: both reasons remain as history
    expect((await s.db.select().from(fieldSources).where(and(eq(fieldSources.entityId, r.id), eq(fieldSources.field, "hidden_reason")))).length).toBe(2);
    void contactPoints;
  });
});

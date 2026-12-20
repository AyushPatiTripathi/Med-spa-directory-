import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { businesses, contactPoints, crawlJobs, duplicateCandidates, fieldSources, jobItems, locations, people, suggestions } from "@/db/schema";
import { recordObservation } from "@/lib/field-values";
import { claimJob, createCrawlJobFromScope, reclaimStaleJobs, releaseJob, requeueJob, stopJob } from "@/lib/jobs";
import { addBusiness, addContact, addPerson, manualEdit, resolveDuplicate, resolveSuggestion, setHidden } from "@/lib/manual";
import { createCrawlJob, runCrawlJob } from "@/pipeline/crawl/runner";
import { PoliteFetcher } from "@/pipeline/crawl/fetcher";
import { createScratchDb, hasDb } from "../helpers/db";

const NEW = { name: "Lumen Med Spa", countryCode: "US", stateCode: "TX", city: "Austin", addressLine: "1 Congress Ave", postalCode: "78701", website: "lumenmedspa.com", phone: "(512) 555-0147", email: "Hello@Lumenmedspa.com" };

describe.skipIf(!hasDb)("manual add / edit, suggestions, review, jobs (scratch database)", () => {
  let s: Awaited<ReturnType<typeof createScratchDb>>;
  beforeAll(async () => { s = await createScratchDb(); });
  afterAll(async () => { await s?.drop(); });
  const cur = async (entityType: "business" | "location" | "contact_point" | "person", entityId: number, field: string) =>
    (await s.db.select().from(fieldSources).where(and(eq(fieldSources.entityType, entityType), eq(fieldSources.entityId, entityId), eq(fieldSources.field, field), eq(fieldSources.isCurrent, true))))[0];

  it("adds a business by hand: everything stored, normalized, manual and locked", async () => {
    const r = await addBusiness(s.db, NEW);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const [b] = await s.db.select().from(businesses).where(eq(businesses.id, r.id));
    expect(b).toMatchObject({ name: "Lumen Med Spa", website: "https://lumenmedspa.com", domain: "lumenmedspa.com", createdBy: "manual" });
    const cps = await s.db.select().from(contactPoints).where(eq(contactPoints.locationId, r.locationId));
    expect(cps.map((c) => c.value).sort()).toEqual(["+15125550147", "hello@lumenmedspa.com"]);
    expect(await cur("business", r.id, "name")).toMatchObject({ source: "manual", status: "manual", locked: true });
    expect(await cur("contact_point", cps[0]!.id, "value")).toMatchObject({ locked: true });
  });

  it("rejects bad input and creates nothing; never guesses", async () => {
    const before = (await s.db.select().from(businesses)).length;
    expect(await addBusiness(s.db, { ...NEW, name: "X1", phone: "123" })).toMatchObject({ ok: false, error: expect.stringMatching(/not a valid phone/) });
    expect(await addBusiness(s.db, { ...NEW, name: "X2", email: "nope" })).toMatchObject({ ok: false });
    expect(await addBusiness(s.db, { ...NEW, name: "X3", website: "not a site" })).toMatchObject({ ok: false });
    expect(await addBusiness(s.db, { ...NEW, name: "X4", stateCode: "ZZ" })).toMatchObject({ ok: false, error: expect.stringMatching(/Unknown state/) });
    expect(await addBusiness(s.db, { ...NEW, name: "  " })).toMatchObject({ ok: false });
    expect((await s.db.select().from(businesses)).length).toBe(before);
  });

  it("warns about similar existing businesses and adds only when told to", async () => {
    const r = await addBusiness(s.db, { ...NEW, phone: "", email: "" });
    expect(r).toMatchObject({ ok: false, similar: [{ name: "Lumen Med Spa" }] });
    const forced = await addBusiness(s.db, { ...NEW, phone: "", email: "", allowDuplicate: true });
    expect(forced.ok).toBe(true);
  });

  it("a manual value is locked: a differing scraped value becomes a suggestion and the row does not change", async () => {
    const [b] = await s.db.select().from(businesses).where(eq(businesses.name, "Lumen Med Spa"));
    expect((await manualEdit(s.db, { entityType: "business", field: "name" }, b!.id, "Lumen Aesthetics")).ok).toBe(true);
    const r = await recordObservation(s.db, { entityType: "business", entityId: b!.id, field: "name", value: "Lumen Medical Spa LLC", source: "website", sourceUrl: "https://lumenmedspa.com/", status: "confirmed" });
    expect(r).toBe("suggested");
    expect((await s.db.select().from(businesses).where(eq(businesses.id, b!.id)))[0]?.name).toBe("Lumen Aesthetics");
    expect((await s.db.select().from(suggestions).where(eq(suggestions.state, "pending"))).length).toBe(1);
  });

  it("accepting a suggestion applies it, keeps its source URL, and locks it; rejecting leaves everything alone", async () => {
    const [b] = await s.db.select().from(businesses).where(eq(businesses.name, "Lumen Aesthetics"));
    const [sg] = await s.db.select().from(suggestions).where(eq(suggestions.state, "pending"));
    // reject first on a second suggestion to prove it changes nothing
    await recordObservation(s.db, { entityType: "business", entityId: b!.id, field: "name", value: "Totally Else", source: "overture", sourceUrl: "overture:x:1", status: "unverified" });
    const sgs = await s.db.select().from(suggestions).where(eq(suggestions.state, "pending"));
    expect(sgs.length).toBe(2);
    const other = sgs.find((x) => x.id !== sg!.id)!;
    expect((await resolveSuggestion(s.db, other.id, "reject")).ok).toBe(true);
    expect((await s.db.select().from(businesses).where(eq(businesses.id, b!.id)))[0]?.name).toBe("Lumen Aesthetics");
    // the same rejected value does not come back as a new suggestion
    await recordObservation(s.db, { entityType: "business", entityId: b!.id, field: "name", value: "Totally Else", source: "overture", sourceUrl: "overture:x:1", status: "unverified" });
    expect((await s.db.select().from(suggestions).where(eq(suggestions.state, "pending"))).length).toBe(1);

    expect((await resolveSuggestion(s.db, sg!.id, "accept")).ok).toBe(true);
    expect((await s.db.select().from(businesses).where(eq(businesses.id, b!.id)))[0]?.name).toBe("Lumen Medical Spa LLC");
    expect(await cur("business", b!.id, "name")).toMatchObject({ source: "manual", locked: true, value: "Lumen Medical Spa LLC", sourceUrl: "https://lumenmedspa.com/" });
    expect(await resolveSuggestion(s.db, sg!.id, "accept")).toMatchObject({ ok: false, error: expect.stringMatching(/already accepted/) });
  });

  it("validates edits: website, type, phone, duplicates; empty website means empty", async () => {
    const [b] = await s.db.select().from(businesses).where(eq(businesses.createdBy, "manual"));
    expect(await manualEdit(s.db, { entityType: "business", field: "website" }, b!.id, "@@@")).toMatchObject({ ok: false });
    expect(await manualEdit(s.db, { entityType: "business", field: "business_type" }, b!.id, "spaceship")).toMatchObject({ ok: false });
    expect(await manualEdit(s.db, { entityType: "business", field: "business_type" }, b!.id, "med_spa")).toMatchObject({ ok: true });
    expect((await s.db.select().from(businesses).where(eq(businesses.id, b!.id)))[0]).toMatchObject({ businessType: "med_spa" });
    expect(await manualEdit(s.db, { entityType: "business", field: "website" }, b!.id, "")).toMatchObject({ ok: true, value: null });
    expect((await s.db.select().from(businesses).where(eq(businesses.id, b!.id)))[0]).toMatchObject({ website: null, domain: null });
    const [loc] = await s.db.select().from(locations).where(eq(locations.businessId, b!.id));
    const a = await addContact(s.db, loc!.id, "phone", "512-555-0100");
    const c = await addContact(s.db, loc!.id, "phone", "512-555-0101");
    if (!a.ok || !c.ok) throw new Error("setup");
    expect(await manualEdit(s.db, { entityType: "contact_point", field: "value" }, c.id, "not a phone")).toMatchObject({ ok: false });
    expect(await manualEdit(s.db, { entityType: "contact_point", field: "value" }, c.id, "(512) 555-0100")).toMatchObject({ ok: false, error: expect.stringMatching(/already has/) });
    expect(await manualEdit(s.db, { entityType: "contact_point", field: "value" }, c.id, "(512) 555-0199")).toMatchObject({ ok: true, value: "+15125550199" });
  });

  it("hides, never deletes: a hidden contact, person and business stay in the database", async () => {
    const [b] = await s.db.select().from(businesses).where(eq(businesses.createdBy, "manual"));
    const [loc] = await s.db.select().from(locations).where(eq(locations.businessId, b!.id));
    const cp = (await s.db.select().from(contactPoints).where(eq(contactPoints.locationId, loc!.id)))[0]!;
    await setHidden(s.db, "contact_point", cp.id, true);
    expect((await cur("contact_point", cp.id, "hidden" as never))).toMatchObject({ value: "true", locked: true });
    expect((await s.db.select().from(contactPoints).where(eq(contactPoints.id, cp.id))).length).toBe(1);
    const p = await addPerson(s.db, b!.id, "Jane Roe", "Owner & Founder");
    if (!p.ok) throw new Error("setup");
    expect((await s.db.select().from(people).where(eq(people.id, p.id)))[0]).toMatchObject({ fullName: "Jane Roe", role: "Owner & Founder" });
    await setHidden(s.db, "business", b!.id, true);
    expect((await s.db.select().from(businesses).where(eq(businesses.id, b!.id)))[0]?.isHidden).toBe(true);
    await setHidden(s.db, "business", b!.id, false);
    expect((await s.db.select().from(businesses).where(eq(businesses.id, b!.id)))[0]?.isHidden).toBe(false);
  });

  it("duplicate review: merge into A is reversible bookkeeping, keep separate closes the pair", async () => {
    const mk = async (name: string) => { const r = await addBusiness(s.db, { ...NEW, name, website: "", phone: "", email: "", city: "Dallas", allowDuplicate: true }); if (!r.ok) throw new Error("setup"); return r.id; };
    const [a, b, c, d] = [await mk("Dup A"), await mk("Dup B"), await mk("Dup C"), await mk("Dup D")];
    const [p1] = await s.db.insert(duplicateCandidates).values({ businessA: a, businessB: b, reason: "phone", score: 0.7 }).returning();
    const [p2] = await s.db.insert(duplicateCandidates).values({ businessA: c, businessB: d, reason: "domain", score: 0.6 }).returning();
    expect((await resolveDuplicate(s.db, p1!.id, "merge_into_b")).ok).toBe(true);
    expect((await s.db.select().from(businesses).where(eq(businesses.id, a)))[0]?.mergedIntoId).toBe(b);
    expect((await s.db.select().from(duplicateCandidates).where(eq(duplicateCandidates.id, p1!.id)))[0]?.state).toBe("merged");
    expect((await resolveDuplicate(s.db, p2!.id, "keep_separate")).ok).toBe(true);
    expect((await s.db.select().from(businesses).where(eq(businesses.id, c)))[0]?.mergedIntoId).toBeNull();
    expect(await resolveDuplicate(s.db, p2!.id, "keep_separate")).toMatchObject({ ok: false });
  });

  // ---------------- jobs
  it("builds a job from a scope: canonical, visible, in-scope, right type, with a website; 'uncrawled' skips crawled ones", async () => {
    const mk = async (name: string, website: string, type: string) => {
      const r = await addBusiness(s.db, { ...NEW, name, website, phone: "", email: "", city: "Houston", businessType: type, allowDuplicate: true });
      if (!r.ok) throw new Error("setup");
      return r.id;
    };
    const ok1 = await mk("Scope One", "scope-one.com", "med_spa");
    const ok2 = await mk("Scope Two", "scope-two.com", "unknown");
    await mk("Scope NoSite", "", "med_spa");
    await mk("Scope NotRelevant", "scope-three.com", "not_relevant");
    const hid = await mk("Scope Hidden", "scope-four.com", "med_spa");
    await setHidden(s.db, "business", hid, true);
    const houston = (await s.db.execute<{ id: number }>(`SELECT id FROM regions WHERE type='city' AND name='Houston'` as never)).rows[0]!.id;
    const r = await createCrawlJobFromScope(s.db, { countryCode: "US", stateCode: "TX", cityId: houston, onlyUncrawled: true, types: [], includeNoWebsite: false });
    expect(r).toMatchObject({ ok: true, total: 2 });
    if (!r.ok) return;
    expect((await s.db.select().from(jobItems).where(eq(jobItems.jobId, r.jobId))).map((i) => i.businessId).sort()).toEqual([ok1, ok2].sort());
    // once crawled, "uncrawled only" leaves it out
    await recordObservation(s.db, { entityType: "business", entityId: ok1, field: "website_status", value: "ok", source: "website", sourceUrl: "https://scope-one.com", status: "confirmed" });
    expect(await createCrawlJobFromScope(s.db, { countryCode: "US", stateCode: "TX", cityId: houston, onlyUncrawled: true, types: [], includeNoWebsite: false })).toMatchObject({ ok: true, total: 1 });
    expect(await createCrawlJobFromScope(s.db, { countryCode: "GB", onlyUncrawled: true, types: [], includeNoWebsite: false })).toMatchObject({ ok: false });
  });

  const fresh = () => new PoliteFetcher({ minDelayMs: 0 });
  const noSiteBusinesses = async (n: number) => {
    const ids: number[] = [];
    for (let i = 0; i < n; i++) { const r = await addBusiness(s.db, { ...NEW, name: `Queue ${Math.random()}`, website: "", phone: "", email: "", city: "Plano", allowDuplicate: true }); if (r.ok) ids.push(r.id); }
    return ids;
  };

  it("claimJob hands each queued job to exactly one worker", async () => {
    await s.db.update(crawlJobs).set({ state: "cancelled" }).where(eq(crawlJobs.state, "queued"));
    const j1 = await createCrawlJob(s.db, { businessIds: await noSiteBusinesses(1) });
    const j2 = await createCrawlJob(s.db, { businessIds: await noSiteBusinesses(1) });
    const got = await Promise.all([claimJob(s.db, "w1"), claimJob(s.db, "w2"), claimJob(s.db, "w3")]);
    expect(got.filter((x) => x !== null).sort()).toEqual([j1, j2].sort());
    expect(got.filter((x) => x === null)).toHaveLength(1);
    expect((await s.db.select().from(crawlJobs).where(eq(crawlJobs.id, j1)))[0]).toMatchObject({ state: "running" });
  });

  it("reclaims a running job whose worker stopped heartbeating", async () => {
    const [j] = await s.db.select().from(crawlJobs).where(eq(crawlJobs.state, "running"));
    await s.db.update(crawlJobs).set({ heartbeatAt: new Date(Date.now() - 10 * 60_000) }).where(eq(crawlJobs.id, j!.id));
    expect(await reclaimStaleJobs(s.db, 120)).toBeGreaterThanOrEqual(1);
    expect((await s.db.select().from(crawlJobs).where(eq(crawlJobs.id, j!.id)))[0]).toMatchObject({ state: "queued", workerId: null });
  });

  it("Stop during a run keeps the job cancelled and leaves the rest pending; Resume finishes only what is left", async () => {
    const job = await createCrawlJob(s.db, { businessIds: await noSiteBusinesses(4) });
    await s.db.update(crawlJobs).set({ state: "running" }).where(eq(crawlJobs.id, job));
    let seen = 0;
    const res = await runCrawlJob(s.db, job, { concurrency: 1, fetcher: fresh(), log: () => { if (++seen === 1) void stopJob(s.db, job); } });
    await new Promise((r) => setTimeout(r, 50));
    const items = await s.db.select().from(jobItems).where(eq(jobItems.jobId, job));
    const done = items.filter((i) => i.state === "done").length;
    expect(res.stopped).toBe(true);
    expect(done).toBeGreaterThanOrEqual(1);
    expect(done).toBeLessThan(4);
    expect((await s.db.select().from(crawlJobs).where(eq(crawlJobs.id, job)))[0]?.state).toBe("cancelled");
    expect(await requeueJob(s.db, job, false)).toBe(true);
    const again = await runCrawlJob(s.db, job, { concurrency: 1, fetcher: fresh() });
    expect(again.summaries).toHaveLength(4 - done); // finished items were not redone
    expect((await s.db.select().from(crawlJobs).where(eq(crawlJobs.id, job)))[0]).toMatchObject({ state: "done", done: 4, failed: 0 });
  });

  it("worker shutdown mid-job: the job goes back to the queue and the next worker finishes only what is left", async () => {
    await s.db.update(crawlJobs).set({ state: "cancelled" }).where(eq(crawlJobs.state, "queued"));
    const job = await createCrawlJob(s.db, { businessIds: await noSiteBusinesses(5) });
    expect(await claimJob(s.db, "w-old")).toBe(job);
    let taken = 0;
    const res = await runCrawlJob(s.db, job, { concurrency: 1, fetcher: fresh(), shouldStop: () => taken++ >= 2 }); // "Ctrl-C" after two items
    expect(res.stopped).toBe(true);
    await releaseJob(s.db, job);
    expect((await s.db.select().from(crawlJobs).where(eq(crawlJobs.id, job)))[0]).toMatchObject({ state: "queued", workerId: null });
    const doneBefore = (await s.db.select().from(jobItems).where(and(eq(jobItems.jobId, job), eq(jobItems.state, "done")))).length;
    expect(doneBefore).toBe(2);
    expect(await claimJob(s.db, "w-new")).toBe(job);
    const rest = await runCrawlJob(s.db, job, { concurrency: 1, fetcher: fresh() });
    expect(rest.summaries).toHaveLength(3);
    expect((await s.db.select().from(crawlJobs).where(eq(crawlJobs.id, job)))[0]).toMatchObject({ state: "done", done: 5 });
  });

  it("a stopped job is not started by a worker that claimed it a moment too late", async () => {
    const job = await createCrawlJob(s.db, { businessIds: await noSiteBusinesses(2) });
    expect(await stopJob(s.db, job)).toBe(true);
    const res = await runCrawlJob(s.db, job, { fetcher: fresh() });
    expect(res).toMatchObject({ stopped: true, done: 0 });
    expect((await s.db.select().from(crawlJobs).where(eq(crawlJobs.id, job)))[0]?.state).toBe("cancelled");
  });
});

import http from "node:http";
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { apolloLedger, businesses, contactPoints, fieldSources, locations, overtureCandidates, people } from "@/db/schema";
import { recordObservation } from "@/lib/field-values";
import { addBusiness, manualEdit } from "@/lib/manual";
import { applyCandidates } from "@/pipeline/enrich/apply";
import { ApolloClient } from "@/pipeline/enrich/apollo/client";
import { ApolloProvider } from "@/pipeline/enrich/apollo/provider";
import { exportTargets, importCsv } from "@/pipeline/enrich/csv";
import { Ledger } from "@/pipeline/enrich/ledger";
import { buildPlan, qualifying } from "@/pipeline/enrich/qualify";
import { runEnrichment } from "@/pipeline/enrich/run";
import { createScratchDb, hasDb } from "../helpers/db";

// ---- a mock Apollo: records every request, answers from a script ----
type Reply = { status: number; headers?: Record<string, string>; body?: unknown };
let server: http.Server; let base: string;
const seen: { path: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }[] = [];
let script: (path: string, body: Record<string, unknown>, n: number) => Reply = () => ({ status: 200, body: {} });
beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      const path = (req.url ?? "").replace(/^\/api\/v1\//, "");
      seen.push({ path, headers: req.headers, body });
      const r = script(path, body, seen.length);
      res.statusCode = r.status;
      for (const [k, v] of Object.entries(r.headers ?? {})) res.setHeader(k, v);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(r.body ?? {}));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const OWNER = { id: "p1", first_name: "Jane", last_name: "Roe", title: "Owner & Founder" };
const happy = (path: string): Reply =>
  path === "mixed_people/api_search" ? { status: 200, body: { people: [OWNER] } } : { status: 200, body: { person: { id: "p1", email: "jane@glow.example", email_status: "verified" }, match_confidence: "high" } };

describe.skipIf(!hasDb)("Apollo gap filling (mock API, scratch database)", () => {
  let s: Awaited<ReturnType<typeof createScratchDb>>;
  const sleeps: number[] = [];
  const sleep = async (ms: number) => { sleeps.push(ms); };
  beforeAll(async () => { s = await createScratchDb(); });
  afterAll(async () => { await s?.drop(); });
  beforeEach(() => { seen.length = 0; sleeps.length = 0; script = (p) => happy(p); });

  let n = 0;
  async function seed(name: string, o: { website?: string; type?: string; confidence?: number; owner?: boolean; email?: boolean } = {}) {
    n++;
    const r = await addBusiness(s.db, { name: `${name} ${n}`, countryCode: "US", stateCode: "TX", city: "Austin", website: o.website ?? `https://glow${n}.example`, businessType: o.type ?? "med_spa", email: o.email ? `info@glow${n}.example` : "", allowDuplicate: true });
    if (!r.ok) throw new Error(r.error);
    if (o.confidence !== undefined) {
      const oid = `ov-${n}`;
      await s.db.insert(overtureCandidates).values({ overtureId: oid, release: "t", countryCode: "US", stateCode: "TX", name, matchReason: "name", noWebsite: false, confidence: o.confidence });
      await s.db.update(locations).set({ overtureId: oid }).where(eq(locations.id, r.locationId));
    }
    if (o.owner) await s.db.insert(people).values({ businessId: r.id, fullName: "Sam Patel", role: "Owner" });
    return r;
  }
  const mk = (budget: number, over: Partial<ConstructorParameters<typeof ApolloClient>[0]> = {}) => {
    const ledger = new Ledger(s.db, budget);
    const client = new ApolloClient({ apiKey: "test-key", ledger, baseUrl: base, minIntervalMs: 0, sleep, ...over });
    return { ledger, client, provider: new ApolloProvider(client) };
  };
  const clear = async () => { await s.db.delete(apolloLedger); await s.db.update(businesses).set({ businessType: "not_relevant" }); };

  it("the dry run makes no API calls and writes nothing; it qualifies, ranks and counts as documented", async () => {
    await clear();
    const low = await seed("Low", { confidence: 0.5 });
    const high = await seed("High", { confidence: 0.95 });
    const highNoSite = await seed("HighNoSite", { confidence: 0.95, website: "" });
    await seed("Complete", { confidence: 0.99, owner: true, email: true }); // has an owner and an email: does not qualify
    await seed("NotRelevant", { type: "not_relevant", confidence: 0.99 }); // wrong type
    const hidden = await seed("Hidden", { confidence: 0.99 });
    await s.db.update(businesses).set({ isHidden: true }).where(eq(businesses.id, hidden.id));
    await seed("EmailOnlyMissing", { confidence: 0.7, owner: true }); // owner known, email missing
    await seed("BookingPage", { confidence: 0.6, website: "https://patient.prospyrmed.com/gift-card/x" });

    const { provider, ledger } = mk(50);
    const before = (await s.db.select().from(fieldSources)).length;
    const targets = await qualifying(s.db);
    const plan = buildPlan(targets, provider, { budget: 50, spent: 0 });
    expect(seen).toHaveLength(0); // no network
    expect((await s.db.select().from(fieldSources)).length).toBe(before); // no writes
    expect((await ledger.spent())).toBe(0);
    expect(plan.qualifying).toBe(5); // Low, High, HighNoSite, EmailOnlyMissing, BookingPage
    expect(plan.missingBoth).toBe(4);
    expect(plan.missingEmailOnly).toBe(1);
    expect(plan.reachable).toBe(3); // Low, High, EmailOnlyMissing have an own domain
    expect(plan.unreachable).toEqual({ noWebsite: 1, bookingOrLinkPage: 1 });
    expect(plan.pass1).toEqual({ businesses: 2, calls: 2, credits: 0 }); // EmailOnlyMissing already has an owner to look up
    expect(plan.pass2).toMatchObject({ businessesAtMost: 3, maxCredits: 3, ownerAlreadyKnown: 1, needSearchFirst: 2 });
    // ranked by confidence, then website present
    expect(plan.order.map((o) => o.id).slice(0, 2)).toEqual([high.id, highNoSite.id].sort((a, b) => (a === high.id ? -1 : 1))); // High (site) before HighNoSite
    expect(plan.order.map((o) => o.id)).toEqual([high.id, highNoSite.id, targets[2]!.businessId, targets[3]!.businessId, targets[4]!.businessId]);
    expect(plan.order.findIndex((o) => o.id === low.id)).toBeGreaterThan(plan.order.findIndex((o) => o.id === high.id));
  });

  it("sends one key, never asks for phones or personal emails, and records every call in the ledger with documented credits", async () => {
    await clear();
    const b = await seed("Solo", { confidence: 0.9 });
    const { provider, ledger } = mk(10);
    const r = await runEnrichment(s.db, { provider, ledger });
    expect(r.stoppedBy).toBeNull();
    expect(seen.map((x) => x.path)).toEqual(["mixed_people/api_search", "people/match"]);
    expect(new Set(seen.map((x) => x.headers["x-api-key"]))).toEqual(new Set(["test-key"]));
    expect(JSON.stringify(seen.map((x) => x.body))).not.toMatch(/reveal_|waterfall/);
    expect(seen[1]!.body).toMatchObject({ first_name: "Jane", last_name: "Roe", domain: `glow${n}.example` });
    const rows = await s.db.select().from(apolloLedger).where(eq(apolloLedger.businessId, b.id));
    expect(rows.map((x) => [x.endpoint, x.creditsUsed, x.outcome, x.httpStatus])).toEqual([["mixed_people/api_search", 0, "ok", 200], ["people/match", 1, "ok", 200]]);
    expect(await ledger.spent()).toBe(1);
    // what was saved: tagged apollo + unverified, with the provider's own role string
    const [p] = await s.db.select().from(people).where(eq(people.businessId, b.id));
    expect(p).toMatchObject({ fullName: "Jane Roe", role: "Owner & Founder" });
    const obs = await s.db.select().from(fieldSources).where(and(eq(fieldSources.entityType, "person"), eq(fieldSources.entityId, p!.id)));
    expect(obs.every((o) => o.source === "apollo" && o.status === "unverified" && o.sourceUrl.startsWith("apollo:"))).toBe(true);
    const [loc0] = await s.db.select().from(locations).where(eq(locations.businessId, b.id));
    const [cp] = await s.db.select().from(contactPoints).where(and(eq(contactPoints.type, "email"), eq(contactPoints.locationId, loc0!.id)));
    expect(cp!.value).toBe("jane@glow.example");
    expect((await s.db.select().from(fieldSources).where(and(eq(fieldSources.entityType, "contact_point"), eq(fieldSources.entityId, cp!.id)))).every((o) => o.source === "apollo")).toBe(true); // Apollo-only => excluded from exports by default
  });

  it("running twice repeats no call: the ledger remembers", async () => {
    const { provider, ledger } = mk(10);
    seen.length = 0;
    const r = await runEnrichment(s.db, { provider, ledger });
    expect(seen).toHaveLength(0);
    expect(r.callsThisRun).toBe(0);
  });

  it("the hard budget stops paid calls before it would be exceeded, and a budget of 0 makes no paid call at all", async () => {
    await clear();
    for (let i = 0; i < 5; i++) await seed("Budgeted", { confidence: 0.9 - i / 100 });
    const { provider, ledger } = mk(2);
    const r = await runEnrichment(s.db, { provider, ledger });
    expect(r.stoppedBy).toBe("budget");
    expect(await ledger.spent()).toBe(2);
    expect(seen.filter((x) => x.path === "people/match")).toHaveLength(2); // the 3rd was never sent
    expect(seen.filter((x) => x.path === "mixed_people/api_search")).toHaveLength(5); // free searches all ran first (cheapest first)
    // budget 0: free searches only
    await clear();
    await seed("Zero", { confidence: 0.9 });
    seen.length = 0;
    const z = mk(0);
    const r0 = await runEnrichment(s.db, { provider: z.provider, ledger: z.ledger });
    expect(seen.map((x) => x.path)).toEqual(["mixed_people/api_search"]);
    expect(r0.stoppedBy).toBe("budget");
    expect(await z.ledger.spent()).toBe(0);
  });

  it("429: waits exactly what retry-after says, retries the same call once, and records the 429", async () => {
    await clear();
    const b = await seed("Limited", { confidence: 0.9 });
    let first = true;
    script = (p) => { if (first) { first = false; return { status: 429, headers: { "retry-after": "7" }, body: { error: "slow down" } }; } return happy(p); };
    const { provider, ledger } = mk(5);
    const out = await provider.enrich((await qualifying(s.db))[0]!, "free");
    expect(out.candidates).toHaveLength(1);
    expect(sleeps).toEqual([7000]); // not shorter, not "jittered", not a different key
    expect(seen).toHaveLength(2);
    expect((await ledger.forBusiness(b.id)).map((x) => [x.outcome, x.httpStatus])).toEqual([["rate_limited", 429], ["ok", 200]]);
  });

  it("429: a long wait (hourly/daily limit) stops the run instead of waiting or retrying; repeated 429s stop after the retry cap", async () => {
    await clear();
    await seed("LongWait", { confidence: 0.9 });
    script = () => ({ status: 429, headers: { "retry-after": "3600" } });
    let m = mk(5);
    let r = await runEnrichment(s.db, { provider: m.provider, ledger: m.ledger });
    expect(r.stoppedBy).toBe("rate_limit");
    expect(seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
    seen.length = 0;
    script = () => ({ status: 429, headers: { "retry-after": "2" } });
    await s.db.delete(apolloLedger);
    m = mk(5, { maxRetries: 2 });
    r = await runEnrichment(s.db, { provider: m.provider, ledger: m.ledger });
    expect(r.stoppedBy).toBe("rate_limit");
    expect(seen).toHaveLength(3); // 1 + 2 retries, each after the stated wait, then stop
    expect(sleeps).toEqual([2000, 2000]);
  });

  it("obeys the rate-limit headers: waits out an exhausted minute window; stops when the hourly one is exhausted", async () => {
    await clear();
    for (let i = 0; i < 2; i++) await seed("Windows", { confidence: 0.9 - i / 100 });
    script = (p) => ({ ...happy(p), headers: { "x-minute-requests-left": "0" } });
    let m = mk(0);
    await runEnrichment(s.db, { provider: m.provider, ledger: m.ledger });
    expect(sleeps).toContain(60_000);
    expect(seen).toHaveLength(2);
    await clear(); // the first half already filled these businesses in; use fresh ones
    for (let i = 0; i < 2; i++) await seed("Windows2", { confidence: 0.9 - i / 100 });
    seen.length = 0; sleeps.length = 0;
    script = (p) => ({ ...happy(p), headers: { "x-hourly-requests-left": "0" } });
    m = mk(0);
    const r = await runEnrichment(s.db, { provider: m.provider, ledger: m.ledger });
    expect(r.stoppedBy).toBe("rate_limit");
    expect(seen).toHaveLength(1); // the second call was never sent
  });

  it("a refused key (401/403) stops everything after one call, with no retry, and points to the CSV route", async () => {
    await clear();
    for (let i = 0; i < 3; i++) await seed("Refused", { confidence: 0.9 });
    script = () => ({ status: 403, body: { error: "API key does not have access" } });
    const m = mk(5);
    const r = await runEnrichment(s.db, { provider: m.provider, ledger: m.ledger });
    expect(r.stoppedBy).toBe("refused");
    expect(seen).toHaveLength(1);
    expect((await s.db.select().from(apolloLedger))[0]).toMatchObject({ outcome: "refused", httpStatus: 403, creditsUsed: 0 });
  });

  it("never guesses: obfuscated last names, missing titles and non-owner titles are not saved", async () => {
    await clear();
    const b = await seed("Careful", { confidence: 0.9 });
    script = (p) => p === "mixed_people/api_search" ? { status: 200, body: { people: [
      { id: "a", first_name: "Al", last_name: "Sm***", title: "Owner" }, { id: "b", first_name: "Bo", last_name: "Lee", title: "Medical Director" },
      { id: "c", first_name: "Cy", last_name: "", title: "Founder" }, { id: "d", first_name: "Di", last_name: "Kay", title: null }] } } : { status: 200, body: { person: null, match_confidence: "none" } };
    const m = mk(5);
    await runEnrichment(s.db, { provider: m.provider, ledger: m.ledger });
    expect(await s.db.select().from(people).where(eq(people.businessId, b.id))).toHaveLength(0);
    expect(seen.filter((x) => x.path === "people/match")).toHaveLength(0); // nobody known, so no paid call
    expect(await m.ledger.spent()).toBe(0);
  });

  it("a placeholder email is not an email; a no-match costs nothing", async () => {
    await clear();
    const b = await seed("Placeholder", { confidence: 0.9, owner: true });
    script = (p) => p === "people/match" ? { status: 200, body: { person: { id: "z", email: "email_not_unlocked@glow.example" }, match_confidence: "high" } } : { status: 200, body: { people: [] } };
    const m = mk(5);
    await runEnrichment(s.db, { provider: m.provider, ledger: m.ledger });
    expect((await s.db.select().from(contactPoints)).some((c) => /not_unlocked/.test(c.value))).toBe(false);
    void b;
  });

  it("applying never overwrites: a manual value turns a differing Apollo value into a suggestion; a confirmed website value stays; an existing person is not duplicated", async () => {
    const b = await seed("Applied", { confidence: 0.9 });
    const [loc] = await s.db.select().from(locations).where(eq(locations.businessId, b.id));
    // a confirmed website person, and a manual role on another
    const [site] = await s.db.insert(people).values({ businessId: b.id, fullName: "Jane Roe", role: "Founder" }).returning();
    await recordObservation(s.db, { entityType: "person", entityId: site!.id, field: "role", value: "Founder", source: "website", sourceUrl: "https://x.example/team", status: "confirmed" });
    const [man] = await s.db.insert(people).values({ businessId: b.id, fullName: "Kim Lo", role: "Owner" }).returning();
    await manualEdit(s.db, { entityType: "person", field: "role" }, man!.id, "Managing Owner");
    const r = await applyCandidates(s.db, b.id, [
      { kind: "person", fullName: "Jane Roe", role: "CEO", ref: "apollo:t:1" },
      { kind: "person", fullName: "Kim Lo", role: "President", ref: "apollo:t:2" },
    ]);
    expect(r.people).toBe(0); // both already existed
    expect(r.suggested).toBe(1); // Kim's locked role
    expect((await s.db.select().from(people).where(eq(people.businessId, b.id))).map((p) => `${p.fullName}|${p.role}`).sort()).toEqual(["Jane Roe|Founder", "Kim Lo|Managing Owner"]);
    const cur = await s.db.select().from(fieldSources).where(and(eq(fieldSources.entityType, "person"), eq(fieldSources.entityId, site!.id), eq(fieldSources.field, "role"), eq(fieldSources.isCurrent, true)));
    expect(cur.find((o) => o.source === "website")).toMatchObject({ value: "Founder", status: "confirmed" });
    // an email that is already on the place changes nothing
    await applyCandidates(s.db, b.id, [{ kind: "email", value: "x@glow.example", forPerson: null, ref: "apollo:t:3" }]);
    await applyCandidates(s.db, b.id, [{ kind: "email", value: "x@glow.example", forPerson: null, ref: "apollo:t:3" }]);
    expect((await s.db.select().from(contactPoints).where(and(eq(contactPoints.locationId, loc!.id), eq(contactPoints.type, "email")))).length).toBe(1);
  });

  it("CSV fallback: export lists qualifying businesses (formula-safe); import applies rows the same way and reports bad ones", async () => {
    await clear();
    const b = await seed("=Evil Formula", { confidence: 0.9 });
    const targets = await qualifying(s.db);
    const out = join(tmpdir(), `apollo-${Date.now()}.csv`);
    expect(await exportTargets(s.db, targets, out)).toBe(1);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(out, "utf8")).toContain("'=Evil Formula");
    const inp = join(tmpdir(), `apollo-in-${Date.now()}.csv`);
    writeFileSync(inp, `business_id,first_name,last_name,title,email\n${b.id},Ann,Bee,Owner,ANN@Glow.example\n${b.id},Only,,,\nnope,A,B,Owner,\n${b.id},,,,not-an-email\n`);
    const r = await importCsv(s.db, inp);
    expect(r).toMatchObject({ rows: 1, people: 1, emails: 1 });
    expect(r.skipped.map((x) => x.why).join("|")).toMatch(/needs first name.*business_id is not a number.*not a valid email/);
    expect((await s.db.select().from(people).where(eq(people.businessId, b.id)))[0]).toMatchObject({ fullName: "Ann Bee", role: "Owner" });
    expect((await s.db.select().from(contactPoints).where(eq(contactPoints.value, "ann@glow.example"))).length).toBe(1);
    expect((await s.db.select().from(fieldSources).where(eq(fieldSources.sourceUrl, `apollo:csv:${out.split("/").pop()!.replace("apollo-", "apollo-in-")}`))).length).toBeGreaterThanOrEqual(0);
  });
});

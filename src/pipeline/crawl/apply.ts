import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { createDb } from "@/db/client";
import {
  businesses, contactPoints, fieldSources, locations, overtureCandidates, people, regions, socialLinks,
} from "@/db/schema";
import { recordObservation } from "@/lib/field-values";
import { addressKey, brandTokens, nameSimilarity, normalizeStreet } from "@/lib/normalize";
import { classify } from "@/pipeline/classify/rules";
import type { SiteResult } from "./site";

type Db = ReturnType<typeof createDb>["db"];
type FieldStatus = "confirmed" | "conflicting" | "unverified";

export type Ctx = {
  businessId: number; // canonical business
  name: string;
  website: string | null;
  currentType: string;
  overtureCategory: string | null;
  locality: string | null;
  locations: { id: number; businessId: number; addressLine: string | null; postalCode: string | null; city: string | null; status: string; collapsedInto: number | null }[];
  contacts: { id: number; locationId: number; type: "phone" | "email"; value: string }[];
};

/** The canonical business, the places it covers (own + merged-in records) and their contacts. */
export async function loadContext(db: Db, businessId: number): Promise<Ctx | null> {
  const [b] = await db.select().from(businesses).where(eq(businesses.id, businessId));
  if (!b) return null;
  const members = await db.select({ id: businesses.id }).from(businesses).where(or(eq(businesses.id, businessId), eq(businesses.mergedIntoId, businessId)));
  const ids = members.map((m) => m.id);
  const locs = await db
    .select({ id: locations.id, businessId: locations.businessId, addressLine: locations.addressLine, postalCode: locations.postalCode, city: regions.name, status: locations.status, collapsedInto: locations.mergedIntoId, overtureId: locations.overtureId })
    .from(locations)
    .leftJoin(regions, eq(regions.id, locations.cityId))
    .where(inArray(locations.businessId, ids))
    .orderBy(locations.id);
  const contacts = locs.length
    ? await db.select().from(contactPoints).where(inArray(contactPoints.locationId, locs.map((l) => l.id)))
    : [];
  const own = locs.find((l) => l.businessId === businessId);
  const [cand] = own?.overtureId ? await db.select().from(overtureCandidates).where(eq(overtureCandidates.overtureId, own.overtureId)) : [];
  return {
    businessId, name: b.name, website: b.website, currentType: b.businessType,
    overtureCategory: cand?.taxonomyPrimary ?? null,
    locality: own?.city ?? locs[0]?.city ?? null,
    locations: locs.map(({ overtureId: _o, ...l }) => l),
    contacts: contacts.map((c) => ({ id: c.id, locationId: c.locationId, type: c.type, value: c.value })),
  };
}

/**
 * Same street number and one street name's words are all contained in the other's ("28515 ranch rd" vs "28515 ranch rd 12"),
 * or the two are the same words with different spacing ("w parkrow dr" vs "w park row dr"). Streets are already normalized.
 */
export function streetsMatch(sa: string, sb: string): boolean {
  const [na, ...ra] = sa.split(" "), [nb, ...rb] = sb.split(" ");
  if (na !== nb || !ra.length || !rb.length) return false;
  if (ra.join("") === rb.join("")) return true;
  const [small, big] = ra.length <= rb.length ? [ra, new Set(rb)] : [rb, new Set(ra)];
  return small.every((t) => big.has(t));
}

/** Keys are "street|postcode"; the postcode must be the same. Anything else is not treated as the same place. */
export function looseSameAddress(a: string, b: string): boolean {
  const [sa, pa] = a.split("|"), [sb, pb] = b.split("|");
  if (!sa || !sb || !pa || pa !== pb) return false;
  return streetsMatch(sa, sb);
}

/** Same street (loosely) in the same city: sites and Overture often disagree on the postcode of one address. */
export function sameStreetSameCity(ourStreet: string | null, ourCity: string | null, siteStreet: string, siteCity: string | null): boolean {
  const a = normalizeStreet(ourStreet), b = normalizeStreet(siteStreet);
  const ca = (ourCity ?? "").toLowerCase().replace(/[^a-z0-9]/g, ""), cb = (siteCity ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return !!a && !!b && !!ca && ca === cb && streetsMatch(a, b);
}


/**
 * A site that is read again re-derives its verdicts from scratch, so a verdict from an older (buggier) run cannot linger:
 * Overture's confirmed/conflicting marks on the fields we check go back to unverified (a locked value is never touched).
 */
async function resetVerdicts(db: Db, businessId: number, locIds: number[], contactIds: number[]) {
  const scope = sql`((entity_type = 'business' AND entity_id = ${businessId} AND field = 'name')
    ${locIds.length ? sql`OR (entity_type = 'location' AND field IN ('address_line', 'operating_status') AND entity_id IN (${sql.join(locIds.map((i) => sql`${i}`), sql`, `)}))` : sql``}
    ${contactIds.length ? sql`OR (entity_type = 'contact_point' AND field = 'value' AND entity_id IN (${sql.join(contactIds.map((i) => sql`${i}`), sql`, `)}))` : sql``})`;
  await db.execute(sql`UPDATE field_sources SET status = 'unverified' WHERE source = 'overture' AND is_current AND NOT locked AND status IN ('confirmed', 'conflicting') AND ${scope}`);
  return scope;
}

/** After a re-read: this site's earlier observations of those fields that this read did not produce stop being current (kept as history). */
async function demoteUntouched(db: Db, scope: ReturnType<typeof sql>, touched: Set<string>) {
  const rows = await db.execute<{ id: number; entity_type: string; entity_id: number; field: string; value: string | null }>(
    sql`SELECT id, entity_type, entity_id, field, value FROM field_sources WHERE source = 'website' AND is_current AND NOT locked AND ${scope}`);
  const stale = rows.rows.filter((r) => !touched.has(`${r.entity_type}:${r.entity_id}:${r.field}:${r.value}`)).map((r) => r.id);
  if (stale.length) await db.execute(sql`UPDATE field_sources SET is_current = false WHERE id IN (${sql.join(stale.map((i) => sql`${i}`), sql`, `)})`);
}

/** The same website observation seen again with a different verdict: update its status and make it the current one. */
async function restate(db: Db, o: { entityType: string; entityId: number; field: string; value: string | null; sourceUrl: string; status: FieldStatus }) {
  const [row] = (await db.execute<{ id: number }>(sql`SELECT id FROM field_sources WHERE entity_type = ${o.entityType} AND entity_id = ${o.entityId} AND field = ${o.field} AND source = 'website' AND source_url = ${o.sourceUrl} AND value IS NOT DISTINCT FROM ${o.value} AND NOT locked`)).rows;
  if (!row) return;
  await db.execute(sql`UPDATE field_sources SET status = ${o.status} WHERE id = ${row.id}`);
  const lock = (await db.execute(sql`SELECT 1 FROM field_sources WHERE entity_type = ${o.entityType} AND entity_id = ${o.entityId} AND field = ${o.field} AND locked AND is_current`)).rows.length;
  if (lock) return;
  await db.execute(sql`UPDATE field_sources SET is_current = false WHERE entity_type = ${o.entityType} AND entity_id = ${o.entityId} AND field = ${o.field} AND source = 'website' AND is_current AND NOT locked AND id <> ${row.id}`);
  await db.execute(sql`UPDATE field_sources SET is_current = true WHERE id = ${row.id}`);
}

export type ApplySummary = {
  businessId: number; outcome: string; detail: string | null; pagesRead: number; requests: number;
  name: { verdict: FieldStatus; siteValue: string | null };
  address: { verdict: FieldStatus; siteValue: string | null };
  phone: { verdict: FieldStatus; confirmed: string[]; added: string[] };
  email: { confirmed: string[]; added: string[] };
  socials: string[]; people: { name: string; role: string; url: string }[];
  status: string | null; type: string; typeReason: string; typeChanged: boolean; typeLocked: boolean;
};

/** Mark the Overture observation of a field (never a locked one) as confirmed/conflicting. */
async function markOverture(db: Db, entityType: "business" | "location" | "contact_point", entityId: number, field: string, status: FieldStatus) {
  await db
    .update(fieldSources)
    .set({ status })
    .where(and(eq(fieldSources.entityType, entityType), eq(fieldSources.entityId, entityId), eq(fieldSources.field, field), eq(fieldSources.source, "overture"), eq(fieldSources.isCurrent, true), eq(fieldSources.locked, false)));
}

const words = (s: string) => new Set(s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/['’]/g, "").replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean));
const ROLE_OK = /(owner|founder|director|ceo|president)/i;

/**
 * Location status is a field like any other: a manual (locked) status is never replaced, the scraped one becomes a suggestion.
 * Returns true when the status was applied.
 */
async function setStatus(db: Db, locationId: number, status: (typeof locations.$inferInsert)["status"] & string, sourceUrl: string): Promise<boolean> {
  const r = await recordObservation(db, { entityType: "location", entityId: locationId, field: "status", value: status, source: "website", sourceUrl, status: "confirmed" });
  if (r === "suggested") return false;
  await db.update(locations).set({ status }).where(eq(locations.id, locationId));
  return true;
}

export async function applySite(db: Db, ctx: Ctx, site: SiteResult | null, skip?: string): Promise<ApplySummary> {
  const pages = site?.pages ?? [];
  const outcome = site ? site.outcome : (skip ?? "no_website");
  const sum: ApplySummary = {
    businessId: ctx.businessId, outcome, detail: site?.detail ?? skip ?? null, pagesRead: pages.length, requests: site?.requests ?? 0,
    name: { verdict: "unverified", siteValue: null }, address: { verdict: "unverified", siteValue: null },
    phone: { verdict: "unverified", confirmed: [], added: [] }, email: { confirmed: [], added: [] },
    socials: [], people: [], status: null, type: ctx.currentType, typeReason: "", typeChanged: false, typeLocked: false,
  };
  const home = pages[0]?.url ?? site?.website ?? ctx.website ?? "";
  const urlOf = (pick: (p: (typeof pages)[number]) => string[], v: string) => pages.find((p) => pick(p).includes(v))?.url ?? home;
  const live = ctx.locations.filter((l) => l.collapsedInto === null); // distinct places
  const single = live.length === 1;
  const touched = new Set<string>();
  const obs = async (entityType: "business" | "location" | "contact_point" | "person" | "social_link", entityId: number, field: string, value: string, sourceUrl: string, status: FieldStatus) => {
    touched.add(`${entityType}:${entityId}:${field}:${value}`);
    const r = await recordObservation(db, { entityType, entityId, field, value, source: "website", sourceUrl, status });
    if (r === "unchanged") await restate(db, { entityType, entityId, field, value, sourceUrl, status });
    return r;
  };

  if (site) {
    await recordObservation(db, { entityType: "business", entityId: ctx.businessId, field: "website_status", value: `${site.outcome}${site.detail ? `: ${site.detail}` : ""}`, source: "website", sourceUrl: site.website, status: site.outcome === "ok" ? "confirmed" : "unverified" });
  }

  if (site && pages.length) {
    const verdictScope = await resetVerdicts(db, ctx.businessId, live.map((l) => l.id), ctx.contacts.map((c) => c.id));
    // ---------------- name
    const titleParts = pages.flatMap((p) => (p.title ?? "").split(/\s[|\-–—•:]\s/));
    const strong = pages.flatMap((p) => [...p.schemaNames, p.siteName ?? ""]).filter(Boolean);
    const all = [...strong, ...pages.map((p) => p.h1 ?? ""), ...titleParts].map((s) => s.trim()).filter((s) => s.length > 1 && s.length < 120);
    let best = { v: "", sim: 0 };
    for (const c of all) {
      const sim = nameSimilarity(c, ctx.name, ctx.locality, ctx.locality);
      if (sim > best.sim) best = { v: c, sim };
    }
    const head = words(pages.map((p) => `${p.title ?? ""} ${p.h1 ?? ""} ${p.text.slice(0, 4000)}`).join(" "));
    const tokens = [...brandTokens(ctx.name, ctx.locality)];
    const appears = tokens.length > 0 && tokens.every((t) => head.has(t));
    if (best.sim >= 0.5 || appears) {
      sum.name = { verdict: "confirmed", siteValue: best.sim >= 0.5 ? best.v : ctx.name };
      await obs("business", ctx.businessId, "name", sum.name.siteValue!, urlOf(() => [], ""), "confirmed");
      await markOverture(db, "business", ctx.businessId, "name", "confirmed");
    } else if (strong.length) {
      sum.name = { verdict: "conflicting", siteValue: strong[0]! };
      await obs("business", ctx.businessId, "name", strong[0]!, home, "conflicting");
      await markOverture(db, "business", ctx.businessId, "name", "conflicting");
    }

    // ---------------- phones
    const sitePhones = new Set(pages.flatMap((p) => p.phones));
    const strongPhones = [...new Set(pages.flatMap((p) => p.phonesStrong))];
    const have = ctx.contacts.filter((c) => c.type === "phone");
    for (const c of have) {
      if (sitePhones.has(c.value)) {
        sum.phone.confirmed.push(c.value);
        await obs("contact_point", c.id, "value", c.value, urlOf((p) => p.phones, c.value), "confirmed");
        await markOverture(db, "contact_point", c.id, "value", "confirmed");
      }
    }
    if (have.length && !sum.phone.confirmed.length && single && sitePhones.size > 0) {
      sum.phone.verdict = "conflicting";
      for (const c of have) await markOverture(db, "contact_point", c.id, "value", "conflicting");
    } else if (sum.phone.confirmed.length) sum.phone.verdict = "confirmed";

    const haveVals = new Set(have.map((c) => c.value));
    const newPhones = (strongPhones.length ? strongPhones : sitePhones.size === 1 ? [...sitePhones] : []).filter((p) => !haveVals.has(p)).slice(0, 2);
    for (const v of newPhones) {
      const u = urlOf((p) => p.phones, v);
      if (single) {
        const cp = await addContact(db, live[0]!.id, "phone", v);
        await obs("contact_point", cp, "value", v, u, "confirmed");
      } else {
        await obs("business", ctx.businessId, "phone", v, u, "confirmed"); // business-level: which branch it belongs to is not known
      }
      sum.phone.added.push(v);
    }

    // ---------------- emails
    const siteEmails = new Set(pages.flatMap((p) => p.emails));
    const strongEmails = [...new Set(pages.flatMap((p) => p.emailsStrong))];
    const haveE = ctx.contacts.filter((c) => c.type === "email");
    for (const c of haveE) {
      if (siteEmails.has(c.value)) {
        sum.email.confirmed.push(c.value);
        await obs("contact_point", c.id, "value", c.value, urlOf((p) => p.emails, c.value), "confirmed");
        await markOverture(db, "contact_point", c.id, "value", "confirmed");
      }
    }
    const haveEVals = new Set(haveE.map((c) => c.value));
    const newEmails = (strongEmails.length ? strongEmails : siteEmails.size === 1 ? [...siteEmails] : []).filter((e) => !haveEVals.has(e)).slice(0, 2);
    for (const v of newEmails) {
      const u = urlOf((p) => p.emails, v);
      if (single) {
        const cp = await addContact(db, live[0]!.id, "email", v);
        await obs("contact_point", cp, "value", v, u, "confirmed");
      } else {
        await obs("business", ctx.businessId, "email", v, u, "confirmed");
      }
      sum.email.added.push(v);
    }

    // ---------------- address
    const siteAddrs = pages.flatMap((p) => p.addresses.map((a) => ({ a, url: p.url }))).map((x) => ({ ...x, key: addressKey(x.a.street, x.a.postal, x.a.city) })).filter((x) => x.key);
    const keys = new Map(siteAddrs.map((x) => [x.key!, x]));
    let matched = 0;
    let matchedValue: string | null = null;
    for (const l of live) {
      const k = addressKey(l.addressLine, l.postalCode, l.city);
      const hit = k
        ? (keys.get(k) ?? siteAddrs.find((x) => looseSameAddress(k, x.key!)) ?? siteAddrs.find((x) => sameStreetSameCity(l.addressLine, l.city, x.a.street, x.a.city)))
        : undefined;
      if (hit) {
        matchedValue ??= hit.a.street;
        matched++;
        await obs("location", l.id, "address_line", hit.a.street, hit.url, "confirmed");
        await markOverture(db, "location", l.id, "address_line", "confirmed");
      }
    }
    if (matched) sum.address = { verdict: "confirmed", siteValue: matchedValue };
    else if (single && siteAddrs.length) {
      sum.address = { verdict: "conflicting", siteValue: siteAddrs[0]!.a.street };
      await obs("location", live[0]!.id, "address_line", siteAddrs[0]!.a.street, siteAddrs[0]!.url, "conflicting");
      await markOverture(db, "location", live[0]!.id, "address_line", "conflicting");
    }

    await demoteUntouched(db, verdictScope, touched);

    // ---------------- social links found on this business's own website
    for (const s of pages.flatMap((p) => p.socials.map((x) => ({ ...x, url: x.url, page: p.url })))) {
      const ins = await db.insert(socialLinks).values({ businessId: ctx.businessId, platform: s.platform, url: s.url }).onConflictDoNothing().returning({ id: socialLinks.id });
      const id = ins[0]?.id ?? (await db.select({ id: socialLinks.id }).from(socialLinks).where(and(eq(socialLinks.businessId, ctx.businessId), eq(socialLinks.platform, s.platform), eq(socialLinks.url, s.url))))[0]!.id;
      await obs("social_link", id, "url", s.url, s.page, "confirmed");
      if (!sum.socials.includes(s.url)) sum.socials.push(s.url);
    }

    // ---------------- people (role exactly as the source states it)
    const found = [...site.people.map((p) => ({ name: p.name, role: p.role, url: p.url }))];
    for (const p of pages.flatMap((pg) => pg.schemaPeople.map((x) => ({ ...x, url: pg.url })))) {
      if (p.role && ROLE_OK.test(p.role) && /^[A-Z][\w'’.-]+(?: [A-Z][\w'’.-]+){1,3}$/.test(p.name.trim())) found.push({ name: p.name.trim(), role: p.role.trim(), url: p.url });
    }
    for (const p of found) {
      const ins = await db.insert(people).values({ businessId: ctx.businessId, fullName: p.name, role: p.role }).onConflictDoNothing().returning({ id: people.id });
      const id = ins[0]?.id ?? (await db.select({ id: people.id }).from(people).where(and(eq(people.businessId, ctx.businessId), eq(people.fullName, p.name), eq(people.role, p.role))).then((r) => r[0]?.id));
      if (id) { await obs("person", id, "full_name", p.name, p.url, "confirmed"); await obs("person", id, "role", p.role, p.url, "confirmed"); }
      if (!sum.people.some((x) => x.name === p.name && x.role === p.role)) sum.people.push(p);
    }

    // ---------------- is it still open?
    const closed = pages.flatMap((p) => p.closedSignals.map((c) => ({ c, url: p.url })))[0];
    if (closed && single) {
      sum.status = (await setStatus(db, live[0]!.id, "closed", closed.url)) ? "closed" : "closed (suggested; status is set by hand)";
      await obs("location", live[0]!.id, "operating_status", "closed", closed.url, "confirmed");
    } else if (site.outcome === "ok" && sum.name.verdict === "confirmed" && !closed) {
      for (const l of live) {
        if (l.status === "unknown") {
          if (await setStatus(db, l.id, "open", home)) sum.status = "open";
          await obs("location", l.id, "operating_status", "open", home, "confirmed");
        } else if (l.status === "closed") {
          // Overture says permanently closed, the website is live and names the business: a person should look
          await obs("location", l.id, "operating_status", "open", home, "conflicting");
          await markOverture(db, "location", l.id, "operating_status", "conflicting");
          sum.status = "conflict: Overture closed, website live";
        }
      }
    }
  } else if (site && site.outcome === "dead") {
    for (const l of live) if (l.status !== "closed") await setStatus(db, l.id, "dead_website", site.website);
    sum.status = "dead_website";
  } else if (!site && skip === "platform") {
    // the stored "website" is a booking/gift-card/link page. We do not guess the business's real domain.
    for (const l of live) if (l.status !== "closed") await setStatus(db, l.id, "needs_website", ctx.website ?? "");
    sum.status = "needs_website";
  }

  // ---------------- classification (rules; the type is a business field and honours a manual lock)
  const siteText = pages.length ? pages.map((p) => p.text).join(" \n ") : null;
  const ownLoc = live[0];
  const c = classify({
    name: ctx.name, overtureCategory: ctx.overtureCategory, addressLine: ownLoc?.addressLine ?? null, siteText,
    noTextBecause: site ? `website ${site.outcome}${site.detail ? `: ${site.detail}` : ""}` : skip === "platform" ? "the website is a booking/link-page host, not the business's own site" : "no website",
  });
  sum.typeReason = c.reason;
  // "unknown" never overrides an earlier decision (such as a pre-classification) that this run cannot improve on
  // exception: a name that says Academy/School/College/Institute/Training takes a med_spa back to unknown for a person to review
  const demote = !!c.flagged && (ctx.currentType === "med_spa" || ctx.currentType === "surgery_with_med_spa");
  const keepExisting = c.type === "unknown" && ctx.currentType !== "unknown" && !demote;
  if (keepExisting) {
    sum.type = ctx.currentType;
  } else {
    const r = await recordObservation(db, { entityType: "business", entityId: ctx.businessId, field: "business_type", value: c.type, source: pages.length ? "website" : "overture", sourceUrl: pages.length ? home : "", status: pages.length ? "confirmed" : "unverified" });
    if (r === "suggested") {
      sum.typeLocked = true; // a person set this; the classification is kept as a suggestion
    } else {
      await db.update(businesses).set({ businessType: c.type, typeReason: c.reason, updatedAt: new Date() }).where(eq(businesses.id, ctx.businessId));
      sum.typeChanged = c.type !== ctx.currentType;
      sum.type = c.type;
    }
  }
  return sum;
}

async function addContact(db: Db, locationId: number, type: "phone" | "email", value: string): Promise<number> {
  const ins = await db.insert(contactPoints).values({ locationId, type, value }).onConflictDoNothing().returning({ id: contactPoints.id });
  if (ins[0]) return ins[0].id;
  const [row] = await db.select({ id: contactPoints.id }).from(contactPoints).where(and(eq(contactPoints.locationId, locationId), eq(contactPoints.type, type), eq(contactPoints.value, value)));
  return row!.id;
}

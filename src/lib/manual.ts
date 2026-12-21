import { and, eq, sql } from "drizzle-orm";
import type { CountryCode } from "libphonenumber-js";
import type { createDb } from "@/db/client";
import { businesses, contactPoints, duplicateCandidates, fieldSources, locations, people, socialLinks, suggestions } from "@/db/schema";
import { recordObservation } from "@/lib/field-values";
import { cleanCity, normalizeEmail, normalizePhone, ownDomain } from "@/lib/normalize";
import { mergeBusinesses } from "@/pipeline/dedupe/merge";
import { ensureCity, ensureStateRegion } from "@/pipeline/normalize/normalize";

type Db = ReturnType<typeof createDb>["db"];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * Manual add / edit. Every manual value (1) is written to the row the app displays and (2) recorded as a locked
 * "manual" observation through recordObservation, so no pipeline stage can overwrite it; a differing scraped value
 * becomes a pending suggestion. Nothing here deletes: removal is "hidden", and a hidden flag is itself a locked value.
 */
export type Fail = { ok: false; error: string };
export type Ok<T = object> = { ok: true } & T;
const fail = (error: string): Fail => ({ ok: false, error });

export const BUSINESS_TYPES = ["med_spa", "surgery_with_med_spa", "not_relevant", "unknown"] as const;
export const LOCATION_STATUSES = ["open", "closed", "unknown", "no_website", "dead_website", "needs_website"] as const;
type BType = (typeof BUSINESS_TYPES)[number];
type LStatus = (typeof LOCATION_STATUSES)[number];

export type EditTarget =
  | { entityType: "business"; field: "name" | "website" | "business_type" }
  | { entityType: "location"; field: "address_line" | "postal_code" | "status" }
  | { entityType: "contact_point"; field: "value" }
  | { entityType: "person"; field: "full_name" | "role" };

const clean = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, " ").trim();

/** website as typed; a missing scheme gets https:// (not a guess about the domain). */
export function normalizeWebsite(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  const withScheme = /^https?:\/\//i.test(t) ? t : `https://${t}`;
  try {
    const u = new URL(withScheme);
    if (!/^https?:$/.test(u.protocol) || !u.hostname.includes(".")) return null;
    const out = u.toString();
    return u.pathname === "/" && !u.search && !u.hash ? out.replace(/\/$/, "") : out;
  } catch {
    return null;
  }
}

async function countryOfLocation(tx: Db | Tx, locationId: number): Promise<CountryCode> {
  const r = await tx.execute<{ cc: string | null }>(sql`SELECT r.country_code AS cc FROM locations l LEFT JOIN regions r ON r.id = l.city_id WHERE l.id = ${locationId}`);
  return ((r.rows[0]?.cc as CountryCode | null) ?? "US") as CountryCode;
}

/** Validates a value and writes it to the displayed row. Returns the value as stored, or an error. Never guesses. */
async function applyToRow(tx: Tx, t: EditTarget, entityId: number, raw: string): Promise<{ stored: string | null } | Fail> {
  const v = clean(raw);
  if (t.entityType === "business") {
    if (t.field === "name") {
      if (!v) return fail("A business needs a name.");
      if (v.length > 200) return fail("Name is too long (200 characters max).");
      await tx.update(businesses).set({ name: v, updatedAt: new Date() }).where(eq(businesses.id, entityId));
      return { stored: v };
    }
    if (t.field === "website") {
      if (!v) { await tx.update(businesses).set({ website: null, domain: null, updatedAt: new Date() }).where(eq(businesses.id, entityId)); return { stored: null }; }
      const w = normalizeWebsite(v);
      if (!w) return fail(`"${v}" is not a valid website address.`);
      await tx.update(businesses).set({ website: w, domain: ownDomain(w), updatedAt: new Date() }).where(eq(businesses.id, entityId));
      return { stored: w };
    }
    if (!(BUSINESS_TYPES as readonly string[]).includes(v)) return fail(`"${v}" is not a business type.`);
    await tx.update(businesses).set({ businessType: v as BType, typeReason: "Set by hand.", updatedAt: new Date() }).where(eq(businesses.id, entityId));
    return { stored: v };
  }
  if (t.entityType === "location") {
    if (t.field === "status") {
      if (!(LOCATION_STATUSES as readonly string[]).includes(v)) return fail(`"${v}" is not a location status.`);
      await tx.update(locations).set({ status: v as LStatus }).where(eq(locations.id, entityId));
      return { stored: v };
    }
    if (v.length > 200) return fail("Too long.");
    await tx.update(locations).set(t.field === "address_line" ? { addressLine: v || null } : { postalCode: v || null }).where(eq(locations.id, entityId));
    return { stored: v || null };
  }
  if (t.entityType === "contact_point") {
    const [cp] = await tx.select().from(contactPoints).where(eq(contactPoints.id, entityId));
    if (!cp) return fail("Contact not found.");
    const value = cp.type === "phone" ? normalizePhone(v, await countryOfLocation(tx, cp.locationId)) : normalizeEmail(v);
    if (!value) return fail(cp.type === "phone" ? `"${v}" is not a valid phone number.` : `"${v}" is not a valid email address.`);
    const [clash] = await tx.select({ id: contactPoints.id }).from(contactPoints).where(and(eq(contactPoints.locationId, cp.locationId), eq(contactPoints.type, cp.type), eq(contactPoints.value, value)));
    if (clash && clash.id !== entityId) return fail(`This location already has ${value}.`);
    await tx.update(contactPoints).set({ value }).where(eq(contactPoints.id, entityId));
    return { stored: value };
  }
  // person
  if (t.field === "full_name") {
    if (!v) return fail("A person needs a name.");
    await tx.update(people).set({ fullName: v }).where(eq(people.id, entityId));
    return { stored: v };
  }
  await tx.update(people).set({ role: v }).where(eq(people.id, entityId)); // role exactly as typed
  return { stored: v };
}

/** Edit one value by hand: the row changes, the value is recorded as manual and locked. */
export async function manualEdit(db: Db, t: EditTarget, entityId: number, raw: string): Promise<Ok<{ value: string | null }> | Fail> {
  try {
    return await db.transaction(async (tx) => {
      const r = await applyToRow(tx, t, entityId, raw);
      if ("ok" in r) return r;
      await recordObservation(tx as unknown as Db, { entityType: t.entityType, entityId, field: t.field, value: r.stored, source: "manual", status: "manual" });
      return { ok: true as const, value: r.stored };
    });
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

/** Hide (never delete) a business, contact, person or social link. The hidden flag is a locked manual value too. */
export async function setHidden(db: Db, entityType: "business" | "contact_point" | "person" | "social_link", entityId: number, hidden: boolean, reason?: string): Promise<Ok | Fail> {
  return db.transaction(async (tx) => {
    if (entityType === "business") await tx.update(businesses).set({ isHidden: hidden, updatedAt: new Date() }).where(eq(businesses.id, entityId));
    await recordObservation(tx as unknown as Db, { entityType, entityId, field: "hidden", value: hidden ? "true" : "false", source: "manual", status: "manual" });
    // why it was hidden, kept next to the flag (history is kept when it is restored or hidden again for another reason)
    if (reason?.trim()) await recordObservation(tx as unknown as Db, { entityType, entityId, field: "hidden_reason", value: hidden ? reason.trim() : null, source: "manual", status: "manual" });
    return { ok: true as const };
  });
}

export async function addContact(db: Db, locationId: number, type: "phone" | "email", raw: string): Promise<Ok<{ id: number }> | Fail> {
  return db.transaction(async (tx) => {
    const value = type === "phone" ? normalizePhone(clean(raw), await countryOfLocation(tx, locationId)) : normalizeEmail(clean(raw));
    if (!value) return fail(type === "phone" ? `"${clean(raw)}" is not a valid phone number.` : `"${clean(raw)}" is not a valid email address.`);
    await tx.insert(contactPoints).values({ locationId, type, value }).onConflictDoNothing();
    const [cp] = await tx.select().from(contactPoints).where(and(eq(contactPoints.locationId, locationId), eq(contactPoints.type, type), eq(contactPoints.value, value)));
    await recordObservation(tx as unknown as Db, { entityType: "contact_point", entityId: cp!.id, field: "value", value, source: "manual", status: "manual" });
    await recordObservation(tx as unknown as Db, { entityType: "contact_point", entityId: cp!.id, field: "hidden", value: "false", source: "manual", status: "manual" });
    return { ok: true as const, id: cp!.id };
  });
}

export async function addPerson(db: Db, businessId: number, fullName: string, role: string): Promise<Ok<{ id: number }> | Fail> {
  const name = clean(fullName);
  if (!name) return fail("A person needs a name.");
  return db.transaction(async (tx) => {
    const r = clean(role); // exactly as typed; empty means "not stated"
    await tx.insert(people).values({ businessId, fullName: name, role: r }).onConflictDoNothing();
    const [p] = await tx.select().from(people).where(and(eq(people.businessId, businessId), sql`lower(${people.fullName}) = lower(${name})`, eq(people.role, r)));
    await recordObservation(tx as unknown as Db, { entityType: "person", entityId: p!.id, field: "full_name", value: name, source: "manual", status: "manual" });
    await recordObservation(tx as unknown as Db, { entityType: "person", entityId: p!.id, field: "role", value: r, source: "manual", status: "manual" });
    await recordObservation(tx as unknown as Db, { entityType: "person", entityId: p!.id, field: "hidden", value: "false", source: "manual", status: "manual" });
    return { ok: true as const, id: p!.id };
  });
}

export async function addSocialLink(db: Db, businessId: number, platform: string, url: string): Promise<Ok | Fail> {
  const w = normalizeWebsite(url);
  if (!w) return fail(`"${url}" is not a valid link.`);
  return db.transaction(async (tx) => {
    await tx.insert(socialLinks).values({ businessId, platform: clean(platform).toLowerCase() || "other", url: w }).onConflictDoNothing();
    const [s] = await tx.select().from(socialLinks).where(and(eq(socialLinks.businessId, businessId), eq(socialLinks.url, w)));
    await recordObservation(tx as unknown as Db, { entityType: "social_link", entityId: s!.id, field: "url", value: w, source: "manual", status: "manual" });
    return { ok: true as const };
  });
}

// ---------- add a business by hand ----------
export type NewBusiness = {
  name: string; countryCode: string; stateCode: string; city: string;
  addressLine?: string; postalCode?: string; website?: string; phone?: string; email?: string;
  businessType?: string; allowDuplicate?: boolean;
};
export type Similar = { id: number; name: string; why: string };

export async function addBusiness(db: Db, n: NewBusiness): Promise<Ok<{ id: number; locationId: number }> | (Fail & { similar?: Similar[] })> {
  const name = clean(n.name);
  if (!name) return fail("A business needs a name.");
  const city = n.city ? cleanCity(clean(n.city)) : "";
  if (!city) return fail("Choose a city.");
  const cc = n.countryCode.toUpperCase();
  let website: string | null = null;
  if (clean(n.website)) {
    website = normalizeWebsite(n.website!);
    if (!website) return fail(`"${n.website}" is not a valid website address.`);
  }
  const phone = clean(n.phone) ? normalizePhone(clean(n.phone), cc as CountryCode) : null;
  if (clean(n.phone) && !phone) return fail(`"${clean(n.phone)}" is not a valid phone number.`);
  const email = clean(n.email) ? normalizeEmail(clean(n.email)) : null;
  if (clean(n.email) && !email) return fail(`"${clean(n.email)}" is not a valid email address.`);
  const type = clean(n.businessType) || "unknown";
  if (!(BUSINESS_TYPES as readonly string[]).includes(type)) return fail(`"${type}" is not a business type.`);

  let stateId: number;
  try { stateId = await ensureStateRegion(db, cc, clean(n.stateCode)); } catch { return fail(`Unknown state/region "${n.stateCode}" for ${cc}.`); }

  const domain = ownDomain(website);
  if (!n.allowDuplicate) {
    const r = await db.execute<{ id: number; name: string; why: string }>(sql`
      SELECT b.id, b.name, CASE WHEN ${domain}::text IS NOT NULL AND b.domain = ${domain} THEN 'same website' ELSE 'same name in this city' END AS why
      FROM businesses b JOIN locations l ON l.business_id = b.id JOIN regions c ON c.id = l.city_id
      WHERE b.merged_into_id IS NULL AND (
        (${domain}::text IS NOT NULL AND b.domain = ${domain}) OR (lower(b.name) = lower(${name}) AND c.parent_id = ${stateId} AND c.name = ${city}))
      LIMIT 5`);
    if (r.rows.length) return { ok: false, error: "Similar businesses already exist. Check them, or add anyway.", similar: r.rows };
  }

  return db.transaction(async (tx) => {
    const cityId = await ensureCity(tx, new Map(), stateId, cc, city);
    const [b] = await tx.insert(businesses).values({ name, website, domain, businessType: type as BType, typeReason: type === "unknown" ? null : "Set by hand.", createdBy: "manual" }).returning({ id: businesses.id });
    const [l] = await tx.insert(locations).values({ businessId: b!.id, cityId, addressLine: clean(n.addressLine) || null, postalCode: clean(n.postalCode) || null, status: website ? "unknown" : "no_website" }).returning({ id: locations.id });
    const t = tx as unknown as Db;
    const obs = (entityType: "business" | "location" | "contact_point", entityId: number, field: string, value: string) =>
      recordObservation(t, { entityType, entityId, field, value, source: "manual", status: "manual" });
    await obs("business", b!.id, "name", name);
    if (website) await obs("business", b!.id, "website", website);
    if (type !== "unknown") await obs("business", b!.id, "business_type", type);
    if (clean(n.addressLine)) await obs("location", l!.id, "address_line", clean(n.addressLine));
    if (clean(n.postalCode)) await obs("location", l!.id, "postal_code", clean(n.postalCode));
    for (const [ct, value] of [["phone", phone], ["email", email]] as const) {
      if (!value) continue;
      const [cp] = await tx.insert(contactPoints).values({ locationId: l!.id, type: ct, value }).returning({ id: contactPoints.id });
      await obs("contact_point", cp!.id, "value", value);
    }
    return { ok: true as const, id: b!.id, locationId: l!.id };
  });
}

// ---------- suggestions ----------
const EDITABLE_FIELDS: Record<string, string[]> = {
  business: ["name", "website", "business_type"],
  location: ["address_line", "postal_code", "status"],
  contact_point: ["value"],
  person: ["full_name", "role"],
};

/**
 * Accept: the scraped value becomes the (locked) manual value and keeps its original source URL as provenance.
 * Reject: the suggestion is closed; the same scraped value is never suggested again (the observation stays on record).
 */
export async function resolveSuggestion(db: Db, suggestionId: number, decision: "accept" | "reject"): Promise<Ok | Fail> {
  return db.transaction(async (tx) => {
    const [s] = await tx.select().from(suggestions).where(eq(suggestions.id, suggestionId));
    if (!s) return fail("Suggestion not found.");
    if (s.state !== "pending") return fail(`Suggestion is already ${s.state}.`);
    const [fs] = await tx.select().from(fieldSources).where(eq(fieldSources.id, s.fieldSourceId));
    if (!fs) return fail("Suggested value not found.");
    if (decision === "accept") {
      let stored = fs.value;
      if (EDITABLE_FIELDS[fs.entityType]?.includes(fs.field)) {
        const r = await applyToRow(tx, { entityType: fs.entityType, field: fs.field } as EditTarget, fs.entityId, fs.value ?? "");
        if ("ok" in r) return r;
        stored = r.stored;
      }
      await recordObservation(tx as unknown as Db, { entityType: fs.entityType, entityId: fs.entityId, field: fs.field, value: stored, source: "manual", sourceUrl: fs.sourceUrl, status: "manual" });
    }
    await tx.update(suggestions).set({ state: decision === "accept" ? "accepted" : "rejected" }).where(eq(suggestions.id, suggestionId));
    return { ok: true as const };
  });
}

// ---------- duplicate review ----------
export async function resolveDuplicate(db: Db, candidateId: number, decision: "merge_into_a" | "merge_into_b" | "keep_separate"): Promise<Ok | Fail> {
  const [c] = await db.select().from(duplicateCandidates).where(eq(duplicateCandidates.id, candidateId));
  if (!c) return fail("Pair not found.");
  if (c.state !== "pending") return fail(`Pair is already ${c.state}.`);
  if (decision === "keep_separate") {
    await db.update(duplicateCandidates).set({ state: "kept_separate" }).where(eq(duplicateCandidates.id, candidateId));
    return { ok: true };
  }
  const [keep, fold] = decision === "merge_into_a" ? [c.businessA, c.businessB] : [c.businessB, c.businessA];
  try {
    await mergeBusinesses(db, fold, keep, { reason: c.reason, score: c.score ?? undefined });
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
  return { ok: true };
}


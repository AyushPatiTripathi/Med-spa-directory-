import { and, asc, eq, isNull } from "drizzle-orm";
import type { CountryCode } from "libphonenumber-js";
import type { createDb } from "@/db/client";
import { businesses, contactPoints, fieldSources, locations, overtureCandidates as oc, regions } from "@/db/schema";
import { cleanCity, normalizeEmail, normalizePhone, ownDomain, pickWebsite, slugify } from "@/lib/normalize";
import { COUNTRY_NAMES, STATE_NAMES } from "./us-states";

type Db = ReturnType<typeof createDb>["db"];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Obs = typeof fieldSources.$inferInsert;

export async function ensureStateRegion(db: Db | Tx, country: string, state: string): Promise<number> {
  const cc = country.toUpperCase();
  const sc = state.toUpperCase();
  const stateName = STATE_NAMES[cc]?.[sc];
  if (!stateName) throw new Error(`No reference name for ${cc}-${sc}`);
  await db
    .insert(regions)
    .values({ type: "country", name: COUNTRY_NAMES[cc]!, countryCode: cc, slug: slugify(cc) })
    .onConflictDoNothing();
  const [country_] = await db.select().from(regions).where(and(eq(regions.type, "country"), eq(regions.countryCode, cc)));
  await db
    .insert(regions)
    .values({ type: "state", name: stateName, countryCode: cc, code: sc, slug: slugify(stateName), parentId: country_!.id })
    .onConflictDoNothing();
  const [st] = await db
    .select()
    .from(regions)
    .where(and(eq(regions.type, "state"), eq(regions.parentId, country_!.id), eq(regions.slug, slugify(stateName))));
  return st!.id;
}

export async function ensureCity(db: Db | Tx, cache: Map<string, number>, stateId: number, countryCode: string, rawCity: string): Promise<number> {
  const name = cleanCity(rawCity);
  const slug = slugify(name);
  const hit = cache.get(slug);
  if (hit) return hit;
  await db.insert(regions).values({ type: "city", name, countryCode, slug, parentId: stateId }).onConflictDoNothing();
  const [row] = await db
    .select({ id: regions.id })
    .from(regions)
    .where(and(eq(regions.type, "city"), eq(regions.parentId, stateId), eq(regions.slug, slug)));
  cache.set(slug, row!.id);
  return row!.id;
}

export type NormalizeResult = {
  candidates: number; businesses: number; locations: number; cities: number; phones: number; emails: number;
  droppedInvalidPhones: number; skippedExisting: number; observations: number;
};

/**
 * Turns unprocessed overture_candidates of one state into businesses + locations + contact points + sourced field values.
 * One candidate -> one business + one location (dedupe later links them via merged_into_id).
 * Safe to run twice: processed candidates are skipped, and an existing location for an Overture id is never recreated.
 * All writes target brand-new entities, so no manual (locked) value can exist for them.
 */
export async function normalizeState(db: Db, opts: { country: string; state: string }): Promise<NormalizeResult> {
  const cc = opts.country.toUpperCase();
  const sc = opts.state.toUpperCase();
  const stateId = await ensureStateRegion(db, cc, sc);
  const cityCache = new Map<string, number>();
  const countCities = async () =>
    (await db.select({ id: regions.id }).from(regions).where(and(eq(regions.type, "city"), eq(regions.parentId, stateId)))).length;
  const citiesBefore = await countCities();

  const out: NormalizeResult = {
    candidates: 0, businesses: 0, locations: 0, cities: 0, phones: 0, emails: 0, droppedInvalidPhones: 0, skippedExisting: 0, observations: 0,
  };

  for (;;) {
    const batch = await db
      .select()
      .from(oc)
      .where(and(eq(oc.countryCode, cc), eq(oc.stateCode, sc), isNull(oc.processedAt)))
      .orderBy(asc(oc.overtureId))
      .limit(200);
    if (!batch.length) break;

    await db.transaction(async (tx) => {
      for (const c of batch) {
        out.candidates++;
        const existing = await tx.select({ id: locations.id }).from(locations).where(eq(locations.overtureId, c.overtureId));
        if (existing.length) {
          out.skippedExisting++;
          await tx.update(oc).set({ processedAt: new Date() }).where(eq(oc.overtureId, c.overtureId));
          continue;
        }
        const website = pickWebsite(c.websites);
        const src = `overture:${c.release}:${c.overtureId}`;
        const cityId = c.locality ? await ensureCity(tx, cityCache, stateId, cc, c.locality) : null;

        const [b] = await tx
          .insert(businesses)
          .values({
            name: c.name.trim(),
            website,
            domain: ownDomain(website),
            businessType: c.preclassType ?? "unknown",
            typeReason: c.preclassReason ?? null,
            createdBy: "pipeline",
          })
          .returning({ id: businesses.id });
        out.businesses++;

        const closed = c.operatingStatus === "permanently_closed";
        const [l] = await tx
          .insert(locations)
          .values({
            businessId: b!.id,
            cityId,
            addressLine: c.addressFreeform,
            postalCode: c.postcode,
            latitude: c.latitude,
            longitude: c.longitude,
            status: closed ? "closed" : website ? "unknown" : "no_website",
            overtureId: c.overtureId,
          })
          .returning({ id: locations.id });
        out.locations++;

        const obs: Obs[] = [];
        const add = (entityType: Obs["entityType"], entityId: number, field: string, value: string | number | null | undefined) => {
          if (value === null || value === undefined || value === "") return;
          obs.push({ entityType, entityId, field, value: String(value), source: "overture", sourceUrl: src, status: "unverified" });
        };
        add("business", b!.id, "name", c.name.trim());
        add("business", b!.id, "website", website);
        add("location", l!.id, "address_line", c.addressFreeform);
        add("location", l!.id, "postal_code", c.postcode);
        add("location", l!.id, "latitude", c.latitude);
        add("location", l!.id, "longitude", c.longitude);
        add("location", l!.id, "operating_status", c.operatingStatus);

        const seen = new Set<string>();
        for (const raw of c.phones) {
          const e164 = normalizePhone(raw, cc as CountryCode);
          if (!e164) { out.droppedInvalidPhones++; continue; }
          if (seen.has(`p${e164}`)) continue;
          seen.add(`p${e164}`);
          const [cp] = await tx.insert(contactPoints).values({ locationId: l!.id, type: "phone", value: e164 }).returning({ id: contactPoints.id });
          add("contact_point", cp!.id, "value", e164);
          out.phones++;
        }
        for (const raw of c.emails) {
          const em = normalizeEmail(raw);
          if (!em || seen.has(`e${em}`)) continue;
          seen.add(`e${em}`);
          const [cp] = await tx.insert(contactPoints).values({ locationId: l!.id, type: "email", value: em }).returning({ id: contactPoints.id });
          add("contact_point", cp!.id, "value", em);
          out.emails++;
        }
        if (obs.length) await tx.insert(fieldSources).values(obs).onConflictDoNothing();
        out.observations += obs.length;
        await tx.update(oc).set({ processedAt: new Date() }).where(eq(oc.overtureId, c.overtureId));
      }
    });
  }
  out.cities = (await countCities()) - citiesBefore;
  return out;
}

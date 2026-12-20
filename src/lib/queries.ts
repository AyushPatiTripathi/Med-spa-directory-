import "server-only";
import pg from "pg";
import { connectionString } from "@/db/client";

const g = globalThis as unknown as { __pool?: pg.Pool };
const pool = (g.__pool ??= new pg.Pool({ connectionString: connectionString("pooled"), max: 5 }));

async function q<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const r = await pool.query(text, params);
  return r.rows as T[];
}

// ---------- filters ----------
export const TYPES = ["med_spa", "surgery_with_med_spa", "not_relevant", "unknown"] as const;
export const STATUSES = ["open", "closed", "unknown", "no_website", "dead_website"] as const;

export type Filters = {
  q?: string;
  type?: string; // "relevant" (default: everything except not_relevant) | "all" | a business_type
  status?: string;
  hasEmail?: boolean;
  hasOwner?: boolean;
  country?: string; // country_code
  state?: string; // state slug
  city?: string; // city slug
  page?: number;
};

export const PAGE_SIZE = 50;

/**
 * Canonical business `c`; `b` ranges over c and every business merged into it; `l` is a location of b.
 * Hidden and merged-away rows never show. Every filter is parameterised.
 */
const FROM = `
  FROM businesses c
  JOIN businesses b ON coalesce(b.merged_into_id, b.id) = c.id
  JOIN locations l ON l.business_id = b.id AND l.merged_into_id IS NULL
  LEFT JOIN regions city ON city.id = l.city_id
  LEFT JOIN regions st ON st.id = city.parent_id
`;

function where(f: Filters) {
  const p: unknown[] = [];
  const w: string[] = ["c.merged_into_id IS NULL", "NOT c.is_hidden"];
  const add = (v: unknown) => (p.push(v), `$${p.length}`);

  const type = f.type ?? "relevant";
  if (type === "relevant") w.push("c.business_type <> 'not_relevant'");
  else if (type !== "all") w.push(`c.business_type = ${add(type)}`);
  if (f.q?.trim()) w.push(`(c.name ILIKE ${add(`%${f.q.trim()}%`)} OR c.domain ILIKE ${add(`%${f.q.trim()}%`)})`);
  if (f.status) w.push(`l.status = ${add(f.status)}`);
  if (f.country) w.push(`st.country_code = ${add(f.country.toUpperCase())}`);
  if (f.state) w.push(`st.slug = ${add(f.state)}`);
  if (f.city) w.push(`city.slug = ${add(f.city)}`);
  if (f.hasEmail)
    w.push(`EXISTS (SELECT 1 FROM contact_points cp JOIN locations l2 ON l2.id = cp.location_id JOIN businesses b2 ON b2.id = l2.business_id
      WHERE cp.type = 'email' AND coalesce(b2.merged_into_id, b2.id) = c.id)`);
  if (f.hasOwner)
    w.push(`EXISTS (SELECT 1 FROM people pe JOIN businesses b3 ON b3.id = pe.business_id
      WHERE coalesce(b3.merged_into_id, b3.id) = c.id AND pe.role ~* '(owner|founder)')`);
  return { sql: w.join(" AND "), p };
}

export type BusinessRow = {
  id: number; name: string; website: string | null; domain: string | null; business_type: string; type_reason: string | null;
  locations: number; cities: string | null; statuses: string | null; has_email: boolean; has_phone: boolean;
};

export async function queryBusinesses(f: Filters, opts: { all?: boolean } = {}) {
  const { sql, p } = where(f);
  const page = Math.max(1, f.page ?? 1);
  const rows = await q<BusinessRow>(
    `SELECT c.id, c.name, c.website, c.domain, c.business_type, c.type_reason,
       count(DISTINCT l.id)::int AS locations,
       string_agg(DISTINCT city.name, ', ') AS cities,
       string_agg(DISTINCT l.status::text, ', ') AS statuses,
       EXISTS (SELECT 1 FROM contact_points cp JOIN locations l2 ON l2.id = cp.location_id JOIN businesses b2 ON b2.id = l2.business_id
               WHERE cp.type='email' AND coalesce(b2.merged_into_id,b2.id)=c.id) AS has_email,
       EXISTS (SELECT 1 FROM contact_points cp JOIN locations l2 ON l2.id = cp.location_id JOIN businesses b2 ON b2.id = l2.business_id
               WHERE cp.type='phone' AND coalesce(b2.merged_into_id,b2.id)=c.id) AS has_phone
     ${FROM} WHERE ${sql}
     GROUP BY c.id ORDER BY lower(c.name), c.id
     ${opts.all ? "" : `LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`}`,
    p,
  );
  const [cnt] = await q<{ n: number }>(`SELECT count(DISTINCT c.id)::int AS n ${FROM} WHERE ${sql}`, p);
  const n = cnt?.n ?? 0;
  return { rows, total: n, page, pages: Math.max(1, Math.ceil(n / PAGE_SIZE)) };
}

// ---------- browse ----------
export type RegionRow = { id: number; name: string; slug: string; code: string | null; country_code: string; n: number };

const COUNT_FILTER = `c.merged_into_id IS NULL AND NOT c.is_hidden AND c.business_type <> 'not_relevant'`;

export const countries = () =>
  q<RegionRow>(
    `SELECT co.id, co.name, co.slug, co.code, co.country_code, count(DISTINCT c.id)::int AS n
     FROM regions co JOIN regions st ON st.parent_id = co.id JOIN regions city ON city.parent_id = st.id
     JOIN locations l ON l.city_id = city.id AND l.merged_into_id IS NULL JOIN businesses b ON b.id = l.business_id
     JOIN businesses c ON c.id = coalesce(b.merged_into_id, b.id)
     WHERE co.type = 'country' AND ${COUNT_FILTER} GROUP BY co.id ORDER BY co.name`,
  );

export const states = (countryCode: string) =>
  q<RegionRow>(
    `SELECT st.id, st.name, st.slug, st.code, st.country_code, count(DISTINCT c.id)::int AS n
     FROM regions st JOIN regions city ON city.parent_id = st.id
     JOIN locations l ON l.city_id = city.id AND l.merged_into_id IS NULL JOIN businesses b ON b.id = l.business_id
     JOIN businesses c ON c.id = coalesce(b.merged_into_id, b.id)
     WHERE st.type = 'state' AND st.country_code = $1 AND ${COUNT_FILTER} GROUP BY st.id ORDER BY st.name`,
    [countryCode.toUpperCase()],
  );

export const cities = (countryCode: string, stateSlug: string) =>
  q<RegionRow>(
    `SELECT city.id, city.name, city.slug, city.code, city.country_code, count(DISTINCT c.id)::int AS n
     FROM regions st JOIN regions city ON city.parent_id = st.id
     JOIN locations l ON l.city_id = city.id AND l.merged_into_id IS NULL JOIN businesses b ON b.id = l.business_id
     JOIN businesses c ON c.id = coalesce(b.merged_into_id, b.id)
     WHERE st.type = 'state' AND st.country_code = $1 AND st.slug = $2 AND ${COUNT_FILTER} GROUP BY city.id ORDER BY city.name`,
    [countryCode.toUpperCase(), stateSlug],
  );

export async function regionName(countryCode: string, stateSlug?: string, citySlug?: string) {
  const rows = await q<{ type: string; name: string; slug: string }>(
    `SELECT r.type::text, r.name, r.slug FROM regions r WHERE r.country_code = $1 AND (
       r.type = 'country' OR ($2::text IS NOT NULL AND r.type = 'state' AND r.slug = $2) OR ($3::text IS NOT NULL AND r.type = 'city' AND r.slug = $3
         AND r.parent_id IN (SELECT id FROM regions WHERE type='state' AND slug = $2 AND country_code = $1)))`,
    [countryCode.toUpperCase(), stateSlug ?? null, citySlug ?? null],
  );
  const by = (t: string) => rows.find((r) => r.type === t)?.name;
  return { country: by("country"), state: by("state"), city: by("city") };
}

// ---------- dashboard ----------
export async function dashboard() {
  const [t] = await q<Record<string, number>>(
    `WITH c AS (SELECT * FROM businesses WHERE merged_into_id IS NULL AND NOT is_hidden),
          rel AS (SELECT * FROM c WHERE business_type <> 'not_relevant'),
          eff AS (SELECT coalesce(b.merged_into_id, b.id) AS cid, l.id AS lid FROM locations l JOIN businesses b ON b.id = l.business_id WHERE l.merged_into_id IS NULL)
     SELECT
       (SELECT count(*) FROM businesses)::int AS records,
       (SELECT count(*) FROM c)::int AS businesses,
       (SELECT count(*) FROM rel)::int AS relevant,
       (SELECT count(*) FROM businesses WHERE merged_into_id IS NOT NULL)::int AS merged_away,
       (SELECT count(*) FROM businesses WHERE is_hidden)::int AS hidden,
       (SELECT count(*) FROM locations)::int AS location_records,
       (SELECT count(*) FROM locations WHERE merged_into_id IS NULL)::int AS locations,
       (SELECT count(*) FROM duplicate_candidates WHERE state = 'pending')::int AS review_duplicates,
       (SELECT count(*) FROM c WHERE business_type = 'unknown')::int AS review_unknown,
       (SELECT count(*) FROM suggestions WHERE state = 'pending')::int AS review_suggestions,
       (SELECT count(*) FROM rel WHERE website IS NOT NULL)::int AS with_website,
       (SELECT count(DISTINCT cid) FROM eff JOIN contact_points cp ON cp.location_id = eff.lid AND cp.type = 'phone' WHERE cid IN (SELECT id FROM rel))::int AS with_phone,
       (SELECT count(DISTINCT cid) FROM eff JOIN contact_points cp ON cp.location_id = eff.lid AND cp.type = 'email' WHERE cid IN (SELECT id FROM rel))::int AS with_email,
       (SELECT count(DISTINCT cid) FROM eff JOIN locations l ON l.id = eff.lid WHERE l.address_line IS NOT NULL AND cid IN (SELECT id FROM rel))::int AS with_address,
       (SELECT count(DISTINCT b.id) FROM people p JOIN businesses b ON b.id = p.business_id WHERE p.role ~* '(owner|founder)')::int AS with_owner`,
  );
  const byType = await q<{ business_type: string; n: number }>(
    `SELECT business_type::text, count(*)::int AS n FROM businesses WHERE merged_into_id IS NULL AND NOT is_hidden GROUP BY 1 ORDER BY 2 DESC`,
  );
  const byStatus = await q<{ status: string; n: number }>(
    `SELECT l.status::text AS status, count(*)::int AS n FROM locations l JOIN businesses b ON b.id = l.business_id
     WHERE b.is_hidden = false AND l.merged_into_id IS NULL GROUP BY 1 ORDER BY 2 DESC`,
  );
  const jobs = await q<{ id: number; stage: string; state: string; total: number; done: number; failed: number; created_at: Date }>(
    `SELECT id, stage::text, state::text, total, done, failed, created_at FROM crawl_jobs ORDER BY id DESC LIMIT 5`,
  );
  return { t: t!, byType, byStatus, jobs };
}

// ---------- detail ----------
export async function businessDetail(id: number) {
  const [biz] = await q<Record<string, unknown>>(`SELECT * FROM businesses WHERE id = $1`, [id]);
  if (!biz) return null;
  const canonicalId = (biz.merged_into_id as number | null) ?? id;
  const merged = await q<{ id: number; name: string }>(`SELECT id, name FROM businesses WHERE merged_into_id = $1 ORDER BY id`, [id]);
  const ids = [id, ...merged.map((m) => m.id)];
  const locs = await q<Record<string, unknown>>(
    `SELECT l.*, city.name AS city_name, st.name AS state_name, st.code AS state_code, b.name AS record_name, b.id AS record_id
     FROM locations l JOIN businesses b ON b.id = l.business_id
     LEFT JOIN regions city ON city.id = l.city_id LEFT JOIN regions st ON st.id = city.parent_id
     WHERE l.business_id = ANY($1) ORDER BY l.id`,
    [ids],
  );
  const locIds = locs.map((l) => l.id as number);
  const contacts = await q<Record<string, unknown>>(
    `SELECT cp.*, coalesce(l.merged_into_id, l.id) AS shown_location_id FROM contact_points cp JOIN locations l ON l.id = cp.location_id
     WHERE cp.location_id = ANY($1) ORDER BY cp.type, cp.id`,
    [locIds],
  );
  const people = await q<Record<string, unknown>>(`SELECT * FROM people WHERE business_id = ANY($1) ORDER BY id`, [ids]);
  const socials = await q<Record<string, unknown>>(`SELECT * FROM social_links WHERE business_id = ANY($1) ORDER BY id`, [ids]);
  const cpIds = contacts.map((c) => c.id as number);
  const personIds = people.map((p) => p.id as number);
  const obs = await q<Record<string, unknown>>(
    `SELECT * FROM field_sources WHERE
       (entity_type = 'business' AND entity_id = ANY($1)) OR (entity_type = 'location' AND entity_id = ANY($2)) OR
       (entity_type = 'contact_point' AND entity_id = ANY($3)) OR (entity_type = 'person' AND entity_id = ANY($4))
     ORDER BY entity_type, entity_id, field, is_current DESC, observed_at DESC`,
    [ids, locIds, cpIds, personIds],
  );
  const dupes = await q<Record<string, unknown>>(
    `SELECT d.id, d.reason::text, d.score, d.state::text, o.id AS other_id, o.name AS other_name
     FROM duplicate_candidates d JOIN businesses o ON o.id = CASE WHEN d.business_a = ANY($1) THEN d.business_b ELSE d.business_a END
     WHERE (d.business_a = ANY($1) OR d.business_b = ANY($1)) AND d.state = 'pending' ORDER BY d.id`,
    [ids],
  );
  const [canon] = canonicalId !== id ? await q<{ id: number; name: string }>(`SELECT id, name FROM businesses WHERE id = $1`, [canonicalId]) : [];
  return { biz, canon: canon ?? null, merged, locs, contacts, people, socials, obs, dupes };
}

// ---------- CSV ----------
/** Contact values whose ONLY source is Apollo are excluded unless includeApollo is set (internal-use-only data). */
export async function exportRows(f: Filters, includeApollo: boolean) {
  const { rows } = await queryBusinesses({ ...f, page: 1 }, { all: true });
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const contacts = await q<{ cid: number; type: string; value: string }>(
    `SELECT coalesce(b.merged_into_id, b.id) AS cid, cp.type::text, cp.value
     FROM contact_points cp JOIN locations l ON l.id = cp.location_id JOIN businesses b ON b.id = l.business_id
     WHERE coalesce(b.merged_into_id, b.id) = ANY($1)
       AND ($2::boolean OR NOT EXISTS (SELECT 1 FROM field_sources fs WHERE fs.entity_type = 'contact_point' AND fs.entity_id = cp.id AND fs.source = 'apollo')
            OR EXISTS (SELECT 1 FROM field_sources fs WHERE fs.entity_type = 'contact_point' AND fs.entity_id = cp.id AND fs.source <> 'apollo'))
     ORDER BY cp.id`,
    [ids, includeApollo],
  );
  const by = new Map<number, { phone: string[]; email: string[] }>();
  for (const c of contacts) {
    const e = by.get(c.cid) ?? { phone: [], email: [] };
    (c.type === "phone" ? e.phone : e.email).push(c.value);
    by.set(c.cid, e);
  }
  return rows.map((r) => ({ ...r, phones: [...new Set(by.get(r.id)?.phone ?? [])].join("; "), emails: [...new Set(by.get(r.id)?.email ?? [])].join("; ") }));
}

import "server-only";
import pg from "pg";
import { connectionString } from "@/db/client";

const g = globalThis as unknown as { __pool?: pg.Pool };
const pool = (g.__pool ??= new pg.Pool({ connectionString: connectionString("pooled"), max: 5 }));

async function q<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  const r = await pool.query(text, params);
  return r.rows as T[];
}


// A contact, person or social link hidden by hand is excluded everywhere it is read (hidden, never deleted).
const visible = (table: string, entity: string) =>
  `(SELECT v.* FROM ${table} v WHERE NOT EXISTS (SELECT 1 FROM field_sources h WHERE h.entity_type = '${entity}' AND h.entity_id = v.id AND h.field = 'hidden' AND h.is_current AND h.value = 'true'))`;
const CP = visible("contact_points", "contact_point");
const PE = visible("people", "person");
const SL = visible("social_links", "social_link");

// ---------- filters ----------
export const TYPES = ["med_spa", "surgery_with_med_spa", "not_relevant", "unknown"] as const;
export const STATUSES = ["open", "closed", "unknown", "no_website", "dead_website", "needs_website"] as const;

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
    w.push(`EXISTS (SELECT 1 FROM ${CP} cp JOIN locations l2 ON l2.id = cp.location_id JOIN businesses b2 ON b2.id = l2.business_id
      WHERE cp.type = 'email' AND coalesce(b2.merged_into_id, b2.id) = c.id)`);
  if (f.hasOwner)
    w.push(`EXISTS (SELECT 1 FROM ${PE} pe JOIN businesses b3 ON b3.id = pe.business_id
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
       EXISTS (SELECT 1 FROM ${CP} cp JOIN locations l2 ON l2.id = cp.location_id JOIN businesses b2 ON b2.id = l2.business_id
               WHERE cp.type='email' AND coalesce(b2.merged_into_id,b2.id)=c.id) AS has_email,
       EXISTS (SELECT 1 FROM ${CP} cp JOIN locations l2 ON l2.id = cp.location_id JOIN businesses b2 ON b2.id = l2.business_id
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
       (SELECT count(*) FROM duplicate_candidates d JOIN businesses ba ON ba.id = d.business_a JOIN businesses bb ON bb.id = d.business_b WHERE d.state = 'pending' AND ba.merged_into_id IS NULL AND bb.merged_into_id IS NULL)::int AS review_duplicates,
       (SELECT count(*) FROM c WHERE business_type = 'unknown')::int AS review_unknown,
       (SELECT count(*) FROM suggestions WHERE state = 'pending')::int AS review_suggestions,
       (SELECT count(*) FROM rel WHERE website IS NOT NULL)::int AS with_website,
       (SELECT count(DISTINCT cid) FROM eff JOIN ${CP} cp ON cp.location_id = eff.lid AND cp.type = 'phone' WHERE cid IN (SELECT id FROM rel))::int AS with_phone,
       (SELECT count(DISTINCT cid) FROM eff JOIN ${CP} cp ON cp.location_id = eff.lid AND cp.type = 'email' WHERE cid IN (SELECT id FROM rel))::int AS with_email,
       (SELECT count(DISTINCT cid) FROM eff JOIN locations l ON l.id = eff.lid WHERE l.address_line IS NOT NULL AND cid IN (SELECT id FROM rel))::int AS with_address,
       (SELECT count(DISTINCT b.id) FROM ${PE} p JOIN businesses b ON b.id = p.business_id WHERE p.role ~* '(owner|founder)')::int AS with_owner`,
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
    `SELECT cp.*, coalesce(l.merged_into_id, l.id) AS shown_location_id FROM ${CP} cp JOIN locations l ON l.id = cp.location_id
     WHERE cp.location_id = ANY($1) ORDER BY cp.type, cp.id`,
    [locIds],
  );
  const people = await q<Record<string, unknown>>(`SELECT * FROM ${PE} pp WHERE business_id = ANY($1) ORDER BY id`, [ids]);
  const socials = await q<Record<string, unknown>>(`SELECT * FROM ${SL} sl WHERE business_id = ANY($1) ORDER BY id`, [ids]);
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
  const suggestions = await reviewSuggestions(100, 0, ids);
  const hidden = {
    contacts: await q<{ id: number; type: string; value: string }>(
      `SELECT cp.id, cp.type::text, cp.value FROM contact_points cp JOIN locations l ON l.id = cp.location_id
       WHERE l.business_id = ANY($1) AND EXISTS (SELECT 1 FROM field_sources h WHERE h.entity_type = 'contact_point' AND h.entity_id = cp.id AND h.field = 'hidden' AND h.is_current AND h.value = 'true')`, [ids]),
    people: await q<{ id: number; full_name: string; role: string }>(
      `SELECT p.id, p.full_name, p.role FROM people p WHERE p.business_id = ANY($1) AND EXISTS (SELECT 1 FROM field_sources h WHERE h.entity_type = 'person' AND h.entity_id = p.id AND h.field = 'hidden' AND h.is_current AND h.value = 'true')`, [ids]),
    socials: await q<{ id: number; platform: string; url: string }>(
      `SELECT s.id, s.platform, s.url FROM social_links s WHERE s.business_id = ANY($1) AND EXISTS (SELECT 1 FROM field_sources h WHERE h.entity_type = 'social_link' AND h.entity_id = s.id AND h.field = 'hidden' AND h.is_current AND h.value = 'true')`, [ids]),
  };
  return { biz, canon: canon ?? null, merged, locs, contacts, people, socials, obs, dupes, suggestions, hidden };
}

// ---------- CSV ----------
/** Contact values whose ONLY source is Apollo are excluded unless includeApollo is set (internal-use-only data). */
export async function exportRows(f: Filters, includeApollo: boolean) {
  const { rows } = await queryBusinesses({ ...f, page: 1 }, { all: true });
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const contacts = await q<{ cid: number; type: string; value: string }>(
    `SELECT coalesce(b.merged_into_id, b.id) AS cid, cp.type::text, cp.value
     FROM ${CP} cp JOIN locations l ON l.id = cp.location_id JOIN businesses b ON b.id = l.business_id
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

// ---------- review queue ----------
export type ReviewTab = "duplicates" | "suggestions" | "types" | "conflicts" | "websites";
const DUP_WHERE = `d.state = 'pending' AND ba.merged_into_id IS NULL AND bb.merged_into_id IS NULL`;

export async function reviewCounts() {
  const [r] = await q<Record<ReviewTab, number>>(
    `SELECT
       (SELECT count(*) FROM duplicate_candidates d JOIN businesses ba ON ba.id = d.business_a JOIN businesses bb ON bb.id = d.business_b WHERE ${DUP_WHERE})::int AS duplicates,
       (SELECT count(*) FROM suggestions WHERE state = 'pending')::int AS suggestions,
       (SELECT count(*) FROM businesses WHERE merged_into_id IS NULL AND NOT is_hidden AND business_type = 'unknown' AND type_reason IS NOT NULL)::int AS types,
       (SELECT count(DISTINCT (entity_type, entity_id, field)) FROM field_sources WHERE is_current AND status = 'conflicting')::int AS conflicts,
       (SELECT count(DISTINCT b.id) FROM businesses b JOIN locations l ON l.business_id = b.id AND l.merged_into_id IS NULL
          WHERE b.merged_into_id IS NULL AND NOT b.is_hidden AND b.business_type <> 'not_relevant' AND l.status IN ('needs_website', 'dead_website'))::int AS websites`,
  );
  return r!;
}

const sideSql = (alias: string) => `(SELECT row_to_json(x) FROM (
  SELECT ${alias}.id, ${alias}.name, ${alias}.website, ${alias}.business_type::text AS type, ${alias}.created_by::text AS created_by,
    (SELECT string_agg(coalesce(l.address_line, '(no address)') || ', ' || coalesce(c.name, ''), ' | ') FROM locations l LEFT JOIN regions c ON c.id = l.city_id WHERE l.business_id = ${alias}.id AND l.merged_into_id IS NULL) AS places,
    (SELECT string_agg(DISTINCT cp.value, ', ') FROM ${CP} cp JOIN locations l ON l.id = cp.location_id WHERE l.business_id = ${alias}.id AND cp.type = 'phone') AS phones) x)`;

export type DupSide = { id: number; name: string; website: string | null; type: string; created_by: string; places: string | null; phones: string | null };
export async function reviewDuplicates(limit: number, offset: number) {
  return q<{ id: number; reason: string; score: number | null; a: DupSide; b: DupSide }>(
    `SELECT d.id, d.reason::text AS reason, d.score, ${sideSql("ba")} AS a, ${sideSql("bb")} AS b
     FROM duplicate_candidates d JOIN businesses ba ON ba.id = d.business_a JOIN businesses bb ON bb.id = d.business_b
     WHERE ${DUP_WHERE} ORDER BY d.score DESC NULLS LAST, d.id LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
}

export async function reviewSuggestions(limit: number, offset: number, businessIds?: number[]) {
  return q<{ id: number; entity_type: string; field: string; suggested: string | null; source: string; source_url: string; current_value: string | null; business_id: number | null; business_name: string | null }>(
    `SELECT s.id, fs.entity_type::text, fs.field, fs.value AS suggested, fs.source::text, fs.source_url, cur.value AS current_value, bid.business_id, b.name AS business_name
     FROM suggestions s JOIN field_sources fs ON fs.id = s.field_source_id
     LEFT JOIN field_sources cur ON cur.entity_type = fs.entity_type AND cur.entity_id = fs.entity_id AND cur.field = fs.field AND cur.is_current AND cur.locked
     CROSS JOIN LATERAL (SELECT CASE fs.entity_type
        WHEN 'business' THEN fs.entity_id
        WHEN 'location' THEN (SELECT business_id FROM locations WHERE id = fs.entity_id)
        WHEN 'contact_point' THEN (SELECT l.business_id FROM contact_points cp JOIN locations l ON l.id = cp.location_id WHERE cp.id = fs.entity_id)
        WHEN 'person' THEN (SELECT business_id FROM people WHERE id = fs.entity_id)
        WHEN 'social_link' THEN (SELECT business_id FROM social_links WHERE id = fs.entity_id) END AS business_id) bid
     LEFT JOIN businesses b ON b.id = bid.business_id
     WHERE s.state = 'pending' ${businessIds ? "AND bid.business_id = ANY($3)" : ""} ORDER BY s.id LIMIT $1 OFFSET $2`,
    businessIds ? [limit, offset, businessIds] : [limit, offset],
  );
}

export async function reviewUnknownTypes(limit: number, offset: number) {
  return q<{ id: number; name: string; website: string | null; type_reason: string; city: string | null; state: string | null }>(
    `SELECT b.id, b.name, b.website, b.type_reason, min(c.name) AS city, min(st.code) AS state
     FROM businesses b LEFT JOIN locations l ON l.business_id = b.id AND l.merged_into_id IS NULL LEFT JOIN regions c ON c.id = l.city_id LEFT JOIN regions st ON st.id = c.parent_id
     WHERE b.merged_into_id IS NULL AND NOT b.is_hidden AND b.business_type = 'unknown' AND b.type_reason IS NOT NULL
     GROUP BY b.id ORDER BY b.id LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
}

export async function reviewConflicts(limit: number, offset: number) {
  return q<{ entity_type: string; entity_id: number; field: string; record_value: string | null; record_source: string; site_value: string | null; site_url: string | null; business_id: number | null; business_name: string | null }>(
    `WITH conf AS (SELECT * FROM field_sources WHERE is_current AND status = 'conflicting')
     SELECT r.entity_type::text, r.entity_id, r.field, r.value AS record_value, r.source::text AS record_source, w.value AS site_value, w.source_url AS site_url, bid.business_id, b.name AS business_name
     FROM conf r LEFT JOIN conf w ON w.entity_type = r.entity_type AND w.entity_id = r.entity_id AND w.field = r.field AND w.source = 'website'
     CROSS JOIN LATERAL (SELECT CASE r.entity_type
        WHEN 'business' THEN r.entity_id
        WHEN 'location' THEN (SELECT business_id FROM locations WHERE id = r.entity_id)
        WHEN 'contact_point' THEN (SELECT l.business_id FROM contact_points cp JOIN locations l ON l.id = cp.location_id WHERE cp.id = r.entity_id)
        WHEN 'person' THEN (SELECT business_id FROM people WHERE id = r.entity_id) END AS business_id) bid
     LEFT JOIN businesses b ON b.id = bid.business_id
     WHERE r.source <> 'website' ORDER BY b.name, r.field LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
}

export async function reviewWebsites(limit: number, offset: number) {
  return q<{ id: number; name: string; website: string | null; status: string; city: string | null; state: string | null }>(
    `SELECT b.id, b.name, b.website, min(l.status::text) AS status, min(c.name) AS city, min(st.code) AS state
     FROM businesses b JOIN locations l ON l.business_id = b.id AND l.merged_into_id IS NULL LEFT JOIN regions c ON c.id = l.city_id LEFT JOIN regions st ON st.id = c.parent_id
     WHERE b.merged_into_id IS NULL AND NOT b.is_hidden AND b.business_type <> 'not_relevant' AND l.status IN ('needs_website', 'dead_website')
     GROUP BY b.id ORDER BY b.id LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
}

// ---------- jobs ----------
export async function jobsList() {
  return q<{ id: number; stage: string; state: string; total: number; done: number; failed: number; pending: number; created_at: Date; started_at: Date | null; finished_at: Date | null; heartbeat_age: number | null; worker_id: string | null; error: string | null; region: string | null }>(
    `SELECT j.id, j.stage::text, j.state::text, j.total, j.done, j.failed,
       (SELECT count(*) FROM job_items i WHERE i.job_id = j.id AND i.state IN ('pending', 'running'))::int AS pending,
       j.created_at, j.started_at, j.finished_at, extract(epoch FROM now() - j.heartbeat_at)::int AS heartbeat_age, j.worker_id, j.error, r.name AS region
     FROM crawl_jobs j LEFT JOIN regions r ON r.id = j.region_id ORDER BY j.id DESC LIMIT 40`,
  );
}

export async function activeWorkerSeen() {
  const [r] = await q<{ n: number }>(`SELECT count(*)::int AS n FROM crawl_jobs WHERE state = 'running' AND heartbeat_at > now() - interval '2 minutes'`);
  return (r?.n ?? 0) > 0;
}

export async function cityNames(countryCode: string, stateCode: string) {
  return q<{ name: string }>(
    `SELECT c.name FROM regions c JOIN regions st ON st.id = c.parent_id WHERE c.type = 'city' AND st.country_code = $1 AND st.code = $2 ORDER BY c.name`,
    [countryCode.toUpperCase(), stateCode.toUpperCase()],
  );
}
export async function stateOptions() {
  return q<{ country_code: string; code: string; name: string; n: number }>(
    `SELECT st.country_code, st.code, st.name, (SELECT count(*) FROM regions c WHERE c.parent_id = st.id)::int AS n FROM regions st WHERE st.type = 'state' AND st.code IS NOT NULL ORDER BY st.country_code, st.name`,
  );
}

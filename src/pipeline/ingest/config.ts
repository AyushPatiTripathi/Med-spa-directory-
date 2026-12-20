/**
 * Ingest filter + per-country region config.
 * Overture stores `addresses[].region` inconsistently: mostly ISO 3166-2
 * ("US-TX", ~98% of Texas rows) and sometimes the bare code ("TX").
 * Both forms must be accepted.
 */

export type Bbox = { xmin: number; ymin: number; xmax: number; ymax: number };

export type CountryConfig = {
  code: "US" | "GB" | "CA";
  /** Every raw `region` spelling accepted for a state code. */
  regionForms: (stateCode: string) => string[];
  /** Optional bounding boxes: a scan optimisation only, region is the authority. */
  stateBbox?: Record<string, Bbox>;
};

const iso = (country: string) => (state: string) => [state, `${country}-${state}`];

export const COUNTRIES: Record<string, CountryConfig> = {
  US: {
    code: "US",
    regionForms: iso("US"),
    // Texas with a margin; Overture rows outside it are not Texas.
    stateBbox: { TX: { xmin: -107.0, ymin: 25.5, xmax: -93.0, ymax: 37.0 } },
  },
  // CA and GB are configured but NOT yet verified against real data (Milestone 7).
  CA: { code: "CA", regionForms: iso("CA") },
  GB: { code: "GB", regionForms: iso("GB") }, // ENG, SCT, WLS, NIR
};

export function getCountry(code: string): CountryConfig {
  const c = COUNTRIES[code.toUpperCase()];
  if (!c) throw new Error(`Unsupported country: ${code}`);
  return c;
}

/** Raw Overture region -> state code, or null when it is not a form we accept. */
export function normalizeRegion(country: string, raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cfg = getCountry(country);
  const v = raw.trim().toUpperCase();
  const prefix = `${cfg.code}-`;
  const code = v.startsWith(prefix) ? v.slice(prefix.length) : v;
  return /^[A-Z]{2,3}$/.test(code) ? code : null;
}

export function matchesRegion(country: string, stateCode: string, raw: string | null | undefined): boolean {
  const cfg = getCountry(country);
  if (!raw) return false;
  return cfg.regionForms(stateCode.toUpperCase()).includes(raw.trim().toUpperCase());
}

// ---------- match rules (A: category, B: name) ----------
export const CATEGORY_MATCH = ["medical_spa", "aesthetic_medicine"] as const;
/** RE2 / JS compatible. Applied to the lower-cased name. */
export const NAME_PATTERN = "med(ical)?[ -]?spa|medispa|aesthetic";
const nameRe = new RegExp(NAME_PATTERN);

export type MatchReason = "category" | "name" | "both";

export function matchReason(taxonomyPrimary: string | null, name: string): MatchReason | null {
  const cat = taxonomyPrimary != null && (CATEGORY_MATCH as readonly string[]).includes(taxonomyPrimary);
  const nm = nameRe.test(name.toLowerCase());
  if (cat && nm) return "both";
  if (cat) return "category";
  if (nm) return "name";
  return null;
}

// ---------- SQL ----------
const RELEASE_RE = /^\d{4}-\d{2}-\d{2}\.\d+$/;

export function overtureSource(release: string): string {
  if (!RELEASE_RE.test(release)) throw new Error(`Bad release id: ${release}`);
  return `read_parquet('s3://overturemaps-us-west-2/release/${release}/theme=places/type=place/*', hive_partitioning=1)`;
}

/** Builds the DuckDB query. Inputs are validated: nothing user-supplied is interpolated raw. */
export function buildIngestSql(opts: { release: string; country: string; state: string; source?: string }): string {
  const cfg = getCountry(opts.country);
  const state = opts.state.toUpperCase();
  if (!/^[A-Z]{2,3}$/.test(state)) throw new Error(`Bad state code: ${opts.state}`);
  const forms = cfg.regionForms(state).map((f) => `'${f}'`).join(", ");
  const bb = cfg.stateBbox?.[state];
  const bboxSql = bb
    ? `AND bbox.xmin > ${bb.xmin} AND bbox.xmax < ${bb.xmax} AND bbox.ymin > ${bb.ymin} AND bbox.ymax < ${bb.ymax}`
    : "";
  const cats = CATEGORY_MATCH.map((c) => `'${c}'`).join(", ");
  return `
SELECT
  id AS overture_id,
  names.primary AS name,
  addresses[1].freeform AS address_freeform,
  addresses[1].locality AS locality,
  addresses[1].postcode AS postcode,
  addresses[1].region AS region_raw,
  (bbox.ymin + bbox.ymax) / 2 AS latitude,
  (bbox.xmin + bbox.xmax) / 2 AS longitude,
  coalesce(websites, []) AS websites,
  coalesce(phones, []) AS phones,
  coalesce(emails, []) AS emails,
  coalesce(socials, []) AS socials,
  taxonomy.primary AS taxonomy_primary,
  coalesce(taxonomy.hierarchy, []) AS taxonomy_hierarchy,
  basic_category,
  operating_status,
  confidence,
  to_json(sources)::VARCHAR AS sources,
  coalesce(taxonomy.primary IN (${cats}), false) AS cat_match,
  regexp_matches(lower(names.primary), '${NAME_PATTERN}') AS name_match
FROM ${opts.source ?? overtureSource(opts.release)}
WHERE addresses[1].country = '${cfg.code}'
  AND addresses[1].region IN (${forms})
  ${bboxSql}
  AND names.primary IS NOT NULL
  AND (coalesce(taxonomy.primary IN (${cats}), false) OR regexp_matches(lower(names.primary), '${NAME_PATTERN}'))
`;
}

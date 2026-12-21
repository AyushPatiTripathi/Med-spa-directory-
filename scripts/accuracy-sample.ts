import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { sql } from "drizzle-orm";
import { createDb } from "@/db/client";
import { CP, PE } from "@/lib/visible";

/**
 * 100 random relevant records for checking by hand. Does NOT compute accuracy: the marks columns are left blank for the reviewer.
 *   npx tsx scripts/accuracy-sample.ts [--n 100] [--seed texas-accuracy-1] [--out .data/accuracy-sample.csv]
 * Random = ordered by md5(seed || id), so the same seed gives the same 100 records.
 * One row per business, using its first distinct place; "places" says how many it has.
 */
const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1]! : d; };
const N = Number(arg("n", "100")), SEED = arg("seed", "texas-accuracy-1"), OUT = arg("out", ".data/accuracy-sample.csv");

const esc = (v: unknown) => { let s = v === null || v === undefined ? "" : String(v); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
type Obs = { entity_id: number; field: string; value: string | null; source: string; status: string; source_url: string; locked: boolean };
const fmt = (o: Obs) => `${o.value ?? "(empty)"} [${o.source}, ${o.status}${o.locked ? ", set by hand" : ""}${o.source_url ? `, ${o.source_url}` : ""}]`;

const { db, pool } = createDb("direct");
const biz = (await db.execute<{ id: number; name: string; website: string | null; type: string; type_reason: string | null; loc_id: number; address_line: string | null; postal_code: string | null; city: string | null; state: string | null; status: string; places: number }>(sql`
  WITH picked AS (
    SELECT b.id FROM businesses b WHERE b.merged_into_id IS NULL AND NOT b.is_hidden AND b.business_type IN ('med_spa', 'surgery_with_med_spa')
    ORDER BY md5(${SEED} || b.id::text) LIMIT ${N})
  SELECT b.id, b.name, b.website, b.business_type::text AS type, b.type_reason, l.id AS loc_id, l.address_line, l.postal_code, c.name AS city, st.code AS state, l.status::text AS status,
    (SELECT count(*) FROM businesses m JOIN locations x ON x.business_id = m.id AND x.merged_into_id IS NULL WHERE coalesce(m.merged_into_id, m.id) = b.id)::int AS places
  FROM picked p JOIN businesses b ON b.id = p.id
  JOIN LATERAL (SELECT x.* FROM locations x JOIN businesses m ON m.id = x.business_id WHERE coalesce(m.merged_into_id, m.id) = b.id AND x.merged_into_id IS NULL ORDER BY x.id LIMIT 1) l ON true
  LEFT JOIN regions c ON c.id = l.city_id LEFT JOIN regions st ON st.id = c.parent_id
  ORDER BY md5(${SEED} || b.id::text)`)).rows;

const ids = biz.map((b) => b.id), locs = biz.map((b) => b.loc_id);
const ANY = (a: number[]) => sql`ANY(ARRAY[${sql.join(a.map((x) => sql`${x}`), sql`, `)}]::int[])`;
const contacts = (await db.execute<{ loc: number; id: number; type: string; value: string }>(sql`SELECT cp.location_id AS loc, cp.id, cp.type::text, cp.value FROM ${sql.raw(CP)} cp WHERE cp.location_id = ${ANY(locs)} ORDER BY cp.id`)).rows;
const persons = (await db.execute<{ business_id: number; id: number; full_name: string; role: string }>(sql`SELECT p.business_id, p.id, p.full_name, p.role FROM ${sql.raw(PE)} p JOIN businesses m ON m.id = p.business_id WHERE coalesce(m.merged_into_id, m.id) = ${ANY(ids)} ORDER BY p.id`)).rows;
const personBiz = (await db.execute<{ pid: number; cid: number }>(sql`SELECT p.id AS pid, coalesce(m.merged_into_id, m.id) AS cid FROM people p JOIN businesses m ON m.id = p.business_id WHERE coalesce(m.merged_into_id, m.id) = ${ANY(ids)}`)).rows;
const cidOf = new Map(personBiz.map((x) => [x.pid, x.cid]));
const obs = (await db.execute<Obs & { entity_type: string }>(sql`
  SELECT entity_type::text, entity_id, field, value, source::text, status::text, source_url, locked FROM field_sources
  WHERE is_current AND (
    (entity_type = 'business' AND entity_id = ${ANY(ids)} AND field IN ('name', 'website_status', 'business_type')) OR
    (entity_type = 'location' AND entity_id = ${ANY(locs)} AND field IN ('address_line', 'status')) OR
    (entity_type = 'contact_point' AND entity_id IN (SELECT id FROM contact_points WHERE location_id = ${ANY(locs)}) AND field = 'value') OR
    (entity_type = 'person' AND entity_id IN (SELECT p.id FROM people p JOIN businesses m ON m.id = p.business_id WHERE coalesce(m.merged_into_id, m.id) = ${ANY(ids)}) AND field IN ('full_name', 'role')))
  ORDER BY CASE source WHEN 'website' THEN 0 WHEN 'manual' THEN 1 ELSE 2 END, id`)).rows;
const of = (t: string, id: number, f?: string) => obs.filter((o) => o.entity_type === t && o.entity_id === id && (!f || o.field === f));

const head = ["business_id", "mark_name_correct (Y/N)", "mark_address_correct (Y/N)", "mark_phone_correct (Y/N)", "mark_email_correct (Y/N/blank)", "mark_owner_correct (Y/N/blank)", "notes",
  "name", "name_sources", "website", "address", "address_sources", "places_for_this_business", "phones", "phone_sources", "emails", "email_sources", "people (name - role)", "people_sources",
  "business_type", "type_reason", "location_status", "website_check"];
const lines = [head.join(",")];
for (const b of biz) {
  const cs = contacts.filter((c) => c.loc === b.loc_id);
  const phones = cs.filter((c) => c.type === "phone"), emails = cs.filter((c) => c.type === "email");
  const ppl = persons.filter((p) => cidOf.get(p.id) === b.id);
  const addr = [b.address_line, [b.city, b.state].filter(Boolean).join(", "), b.postal_code].filter(Boolean).join(", ");
  const ws = of("business", b.id, "website_status")[0];
  lines.push([
    b.id, "", "", "", "", "", "",
    b.name, of("business", b.id, "name").map(fmt).join(" ;; "), b.website, addr, of("location", b.loc_id, "address_line").map(fmt).join(" ;; "), b.places,
    phones.map((c) => c.value).join("; "), phones.flatMap((c) => of("contact_point", c.id, "value")).map(fmt).join(" ;; "),
    emails.map((c) => c.value).join("; "), emails.flatMap((c) => of("contact_point", c.id, "value")).map(fmt).join(" ;; "),
    ppl.map((p) => `${p.full_name} - ${p.role || "role not stated"}`).join("; "), ppl.flatMap((p) => of("person", p.id)).map((o) => `${o.field}: ${fmt(o)}`).join(" ;; "),
    b.type, b.type_reason, b.status, ws?.value ?? "",
  ].map(esc).join(","));
}
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, lines.join("\n") + "\n");
console.log(`wrote ${biz.length} rows to ${OUT} (seed "${SEED}")`);
await pool.end();

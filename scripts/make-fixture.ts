import { DuckDBInstance } from "@duckdb/node-api";

/**
 * Builds tests/fixtures/places.parquet: a tiny file shaped like Overture's places
 * schema (only the columns ingest reads). Regenerate with: npx tsx scripts/make-fixture.ts
 */
const rows = [
  // id, name, primary, region, country, lon, lat, websites, phones, status
  ["fx-1", "Rejen MedSpa", "medical_spa", "US-TX", "US", -97.7, 30.3, ["https://rejen.example"], ["+15125550101"], "open"],
  ["fx-2", "Glow Med Spa", "health_care", "TX", "US", -97.8, 30.2, ["https://glow.example"], ["+15125550102"], "open"],
  ["fx-3", "Biorejuvenate", "medical_spa", "US-TX", "US", -96.9, 32.9, [], [], "permanently_closed"],
  ["fx-4", "Hair Studio", "beauty_salon", "US-TX", "US", -97.5, 30.1, ["https://hair.example"], [], "open"], // no match
  ["fx-5", "Okie Med Spa", "medical_spa", "US-OK", "US", -97.4, 30.4, ["https://okie.example"], [], "open"], // wrong region, Texas coords
  ["fx-6", "Abilene Auto Aesthetics", "auto_detailing", "TX", "US", -99.7, 32.4, [], [], null], // name only, no website
  ["fx-7", "Skin Co", "aesthetic_medicine", "US-TX", "US", -95.4, 29.8, ["https://skin.example"], ["+17135550107"], "temporarily_closed"],
  ["fx-8", "Mexican Med Spa", "medical_spa", "US-TX", "MX", -97.3, 30.0, ["https://mx.example"], [], "open"], // wrong country
] as const;

const hierarchy: Record<string, string[]> = {
  medical_spa: ["lifestyle_services", "wellness_service", "spa", "medical_spa"],
  health_care: ["health_care"],
  beauty_salon: ["lifestyle_services", "personal_or_beauty_service", "beauty_salon"],
  auto_detailing: ["travel_and_transportation", "vehicle_service", "automotive_service", "auto_detailing"],
  aesthetic_medicine: ["health_care", "outpatient_care_facility", "specialized_health_care", "medical_skin_care", "aesthetic_medicine"],
};

const q = (s: string | null) => (s === null ? "NULL" : `'${s.replace(/'/g, "''")}'`);
const arr = (a: readonly string[]) => `[${a.map(q).join(",")}]::VARCHAR[]`;

const select = rows
  .map(
    ([id, name, prim, region, country, lon, lat, sites, phones, status]) => `SELECT
  ${q(id)} AS id,
  {'primary': ${q(name)}, 'common': NULL::MAP(VARCHAR,VARCHAR), 'rules': NULL::STRUCT(variant VARCHAR)[]} AS names,
  [{'freeform': '1 Test St', 'locality': 'Austin', 'postcode': '78701', 'region': ${q(region)}, 'country': ${q(country)}}] AS addresses,
  {'xmin': ${lon}::DOUBLE, 'ymin': ${lat}::DOUBLE, 'xmax': ${lon}::DOUBLE, 'ymax': ${lat}::DOUBLE} AS bbox,
  ${arr(sites)} AS websites, ${arr(phones)} AS phones, []::VARCHAR[] AS emails, []::VARCHAR[] AS socials,
  {'primary': ${q(prim)}, 'hierarchy': ${arr(hierarchy[prim] ?? [prim])}, 'alternates': []::VARCHAR[]} AS taxonomy,
  'wellness_service' AS basic_category, ${q(status)} AS operating_status, 0.9::DOUBLE AS confidence,
  [{'property': '', 'dataset': 'fixture', 'license': 'CDLA-Permissive-2.0', 'record_id': ${q(id)}, 'update_time': '2026-01-01'}] AS sources`,
  )
  .join("\nUNION ALL\n");

const db = await DuckDBInstance.create(":memory:");
const c = await db.connect();
await c.run(`COPY (${select}) TO 'tests/fixtures/places.parquet' (FORMAT parquet)`);
const n = await c.runAndReadAll("SELECT count(*) AS n FROM 'tests/fixtures/places.parquet'");
console.log("fixture rows:", n.getRowObjectsJson()[0]);

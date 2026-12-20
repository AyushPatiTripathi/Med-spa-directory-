import { sql } from "drizzle-orm";
import {
  boolean,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

// ---------- enums ----------
export const regionType = pgEnum("region_type", ["country", "state", "city"]);
export const businessType = pgEnum("business_type", [
  "med_spa",
  "surgery_with_med_spa",
  "not_relevant",
  "unknown",
]);
export const createdBy = pgEnum("created_by", ["pipeline", "manual"]);
export const locationStatus = pgEnum("location_status", [
  "open",
  "closed",
  "unknown",
  "no_website",
  "dead_website",
  "needs_website", // the stored website is a booking, gift-card or link-in-bio page, not the business's own site
]);
export const contactType = pgEnum("contact_type", ["email", "phone"]);
export const entityType = pgEnum("entity_type", [
  "business",
  "location",
  "contact_point",
  "person",
  "social_link",
]);
export const fieldSource = pgEnum("field_source", [
  "overture",
  "foursquare",
  "website",
  "companies_house",
  "npi",
  "apollo",
  "manual",
]);
export const fieldStatus = pgEnum("field_status", [
  "confirmed",
  "conflicting",
  "unverified",
  "manual",
]);
export const suggestionState = pgEnum("suggestion_state", ["pending", "accepted", "rejected"]);
export const pipelineStage = pgEnum("pipeline_stage", [
  "ingest",
  "normalize",
  "crawl",
  "classify",
  "people",
  "apollo",
]);
export const jobState = pgEnum("job_state", ["queued", "running", "done", "failed", "cancelled"]);
export const itemState = pgEnum("item_state", ["pending", "running", "done", "failed", "skipped"]);
export const matchReason = pgEnum("match_reason", ["category", "name", "both"]);
export const duplicateReason = pgEnum("duplicate_reason", ["domain", "phone", "name_address"]);
export const duplicateState = pgEnum("duplicate_state", ["pending", "merged", "kept_separate"]);

const id = () => integer().primaryKey().generatedByDefaultAsIdentity();
const ts = (name: string) => timestamp(name, { withTimezone: true });

// ---------- regions ----------
export const regions = pgTable(
  "regions",
  {
    id: id(),
    parentId: integer("parent_id"),
    type: regionType("type").notNull(),
    name: text("name").notNull(),
    countryCode: text("country_code").notNull(), // US | GB | CA
    code: text("code"), // e.g. TX
    slug: text("slug").notNull(),
  },
  (t) => [
    foreignKey({ columns: [t.parentId], foreignColumns: [t.id] }),
    uniqueIndex("regions_parent_type_slug_uq").on(t.parentId, t.type, t.slug),
    uniqueIndex("regions_country_uq").on(t.countryCode).where(sql`${t.type} = 'country'`),
    index("regions_country_type_idx").on(t.countryCode, t.type),
    index("regions_parent_idx").on(t.parentId),
  ],
);

// ---------- businesses ----------
export const businesses = pgTable(
  "businesses",
  {
    id: id(),
    name: text("name").notNull(),
    website: text("website"),
    domain: text("domain"),
    businessType: businessType("business_type").notNull().default("unknown"),
    typeReason: text("type_reason"),
    isHidden: boolean("is_hidden").notNull().default(false),
    mergedIntoId: integer("merged_into_id"), // addition 5: reversible merges
    createdBy: createdBy("created_by").notNull().default("pipeline"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    foreignKey({ columns: [t.mergedIntoId], foreignColumns: [t.id] }),
    index("businesses_domain_idx").on(t.domain),
    index("businesses_name_trgm_idx").using("gin", sql`lower(${t.name}) gin_trgm_ops`),
    index("businesses_type_hidden_idx").on(t.businessType, t.isHidden),
    index("businesses_merged_into_idx").on(t.mergedIntoId),
  ],
);

// ---------- locations ----------
export const locations = pgTable(
  "locations",
  {
    id: id(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    cityId: integer("city_id").references(() => regions.id),
    addressLine: text("address_line"),
    postalCode: text("postal_code"),
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),
    status: locationStatus("status").notNull().default("unknown"),
    overtureId: text("overture_id"),
    // set when this row is a duplicate record of the SAME place as another location (reversible, nothing deleted)
    mergedIntoId: integer("merged_into_id"),
  },
  (t) => [
    foreignKey({ columns: [t.mergedIntoId], foreignColumns: [t.id] }),
    index("locations_merged_into_idx").on(t.mergedIntoId),
    uniqueIndex("locations_overture_id_uq").on(t.overtureId),
    index("locations_business_idx").on(t.businessId),
    index("locations_city_idx").on(t.cityId),
    index("locations_lat_lon_idx").on(t.latitude, t.longitude),
  ],
);

// ---------- contact points ----------
export const contactPoints = pgTable(
  "contact_points",
  {
    id: id(),
    locationId: integer("location_id")
      .notNull()
      .references(() => locations.id),
    type: contactType("type").notNull(),
    value: text("value").notNull(), // normalized: E.164 phone / lowercase email
  },
  (t) => [
    uniqueIndex("contact_points_loc_type_value_uq").on(t.locationId, t.type, t.value),
    index("contact_points_value_idx").on(t.type, t.value),
  ],
);

// ---------- people ----------
export const people = pgTable(
  "people",
  {
    id: id(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    fullName: text("full_name").notNull(),
    role: text("role").notNull().default(""), // verbatim from the source
  },
  (t) => [
    uniqueIndex("people_business_name_role_uq").on(t.businessId, sql`lower(${t.fullName})`, t.role),
    index("people_business_idx").on(t.businessId),
  ],
);

// ---------- social links ----------
export const socialLinks = pgTable(
  "social_links",
  {
    id: id(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    platform: text("platform").notNull(),
    url: text("url").notNull(),
  },
  (t) => [uniqueIndex("social_links_business_platform_url_uq").on(t.businessId, t.platform, t.url)],
);

// ---------- field sources ----------
export const fieldSources = pgTable(
  "field_sources",
  {
    id: id(),
    entityType: entityType("entity_type").notNull(),
    entityId: integer("entity_id").notNull(), // polymorphic, no FK
    field: text("field").notNull(),
    value: text("value"),
    source: fieldSource("source").notNull(),
    sourceUrl: text("source_url").notNull().default(""),
    status: fieldStatus("status").notNull(),
    observedAt: ts("observed_at").notNull().defaultNow(),
    isCurrent: boolean("is_current").notNull().default(true), // addition 4
    locked: boolean("locked").notNull().default(false), // addition 4: true for manual
  },
  (t) => [
    uniqueIndex("field_sources_obs_uq").on(
      t.entityType,
      t.entityId,
      t.field,
      t.source,
      t.sourceUrl,
      t.value,
    ),
    index("field_sources_entity_field_idx").on(t.entityType, t.entityId, t.field),
    // at most one current locked (manual) value per entity field
    uniqueIndex("field_sources_one_locked_uq")
      .on(t.entityType, t.entityId, t.field)
      .where(sql`${t.locked} AND ${t.isCurrent}`),
    index("field_sources_source_idx").on(t.source),
  ],
);

// ---------- suggestions ----------
export const suggestions = pgTable(
  "suggestions",
  {
    id: id(),
    fieldSourceId: integer("field_source_id")
      .notNull()
      .references(() => fieldSources.id),
    state: suggestionState("state").notNull().default("pending"),
  },
  (t) => [
    uniqueIndex("suggestions_field_source_uq").on(t.fieldSourceId),
    index("suggestions_state_idx").on(t.state),
  ],
);

// ---------- jobs ----------
export const crawlJobs = pgTable(
  "crawl_jobs",
  {
    id: id(),
    regionId: integer("region_id").references(() => regions.id),
    stage: pipelineStage("stage").notNull(),
    state: jobState("state").notNull().default("queued"),
    total: integer("total").notNull().default(0),
    done: integer("done").notNull().default(0),
    failed: integer("failed").notNull().default(0),
    error: text("error"),
    params: jsonb("params"), // addition 3
    heartbeatAt: ts("heartbeat_at"), // addition 3
    workerId: text("worker_id"), // addition 3
    createdAt: ts("created_at").notNull().defaultNow(), // addition 3
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    index("crawl_jobs_state_created_idx").on(t.state, t.createdAt),
    index("crawl_jobs_region_stage_idx").on(t.regionId, t.stage),
  ],
);

export const jobItems = pgTable(
  "job_items",
  {
    id: id(),
    jobId: integer("job_id")
      .notNull()
      .references(() => crawlJobs.id, { onDelete: "cascade" }),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    state: itemState("state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
  },
  (t) => [
    uniqueIndex("job_items_job_business_uq").on(t.jobId, t.businessId),
    index("job_items_job_state_idx").on(t.jobId, t.state),
  ],
);

// ---------- addition 1: Overture staging ----------
export const overtureCandidates = pgTable(
  "overture_candidates",
  {
    overtureId: text("overture_id").primaryKey(),
    release: text("release").notNull(),
    countryCode: text("country_code").notNull(),
    stateCode: text("state_code").notNull(), // normalized, e.g. TX
    regionRaw: text("region_raw"), // as Overture states it: "US-TX" or "TX"
    name: text("name").notNull(),
    addressFreeform: text("address_freeform"),
    locality: text("locality"),
    postcode: text("postcode"),
    latitude: doublePrecision("latitude"),
    longitude: doublePrecision("longitude"),
    websites: text("websites").array().notNull().default(sql`'{}'::text[]`),
    phones: text("phones").array().notNull().default(sql`'{}'::text[]`),
    emails: text("emails").array().notNull().default(sql`'{}'::text[]`),
    socials: text("socials").array().notNull().default(sql`'{}'::text[]`),
    taxonomyPrimary: text("taxonomy_primary"),
    taxonomyHierarchy: text("taxonomy_hierarchy").array().notNull().default(sql`'{}'::text[]`),
    basicCategory: text("basic_category"),
    operatingStatus: text("operating_status"), // open | permanently_closed | temporarily_closed | null
    confidence: doublePrecision("confidence"),
    sources: jsonb("sources"), // Overture attribution: dataset, license, record_id, update_time
    matchReason: matchReason("match_reason").notNull(),
    noWebsite: boolean("no_website").notNull(),
    preclassType: businessType("preclass_type"), // set by the preclassify stage only
    preclassReason: text("preclass_reason"),
    ingestedAt: ts("ingested_at").notNull().defaultNow(),
    processedAt: ts("processed_at"),
  },
  (t) => [
    index("overture_candidates_state_idx").on(t.countryCode, t.stateCode),
    index("overture_candidates_match_idx").on(t.matchReason),
    index("overture_candidates_unprocessed_idx").on(t.processedAt),
  ],
);

// ---------- addition 2: dedupe review ----------
export const duplicateCandidates = pgTable(
  "duplicate_candidates",
  {
    id: id(),
    businessA: integer("business_a")
      .notNull()
      .references(() => businesses.id),
    businessB: integer("business_b")
      .notNull()
      .references(() => businesses.id),
    reason: duplicateReason("reason").notNull(),
    score: doublePrecision("score"),
    state: duplicateState("state").notNull().default("pending"),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("duplicate_candidates_pair_uq").on(t.businessA, t.businessB),
    index("duplicate_candidates_state_idx").on(t.state),
  ],
);

// ---------- Milestone 6: Apollo credit ledger ----------
// Every Apollo API call (including refused and rate-limited ones) is one row. Credits are computed from Apollo's documented
// pricing rules, not reported by Apollo, so check the total against Apollo's own usage page.
export const apolloLedger = pgTable(
  "apollo_ledger",
  {
    id: id(),
    businessId: integer("business_id").references(() => businesses.id),
    endpoint: text("endpoint").notNull(), // e.g. mixed_people/api_search, people/match
    creditsUsed: integer("credits_used").notNull().default(0),
    outcome: text("outcome").notNull(), // ok | no_match | rate_limited | refused | error
    httpStatus: integer("http_status"),
    ref: text("ref"), // Apollo person/org id when there is one
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [index("apollo_ledger_business_idx").on(t.businessId, t.endpoint), index("apollo_ledger_created_idx").on(t.createdAt)],
);

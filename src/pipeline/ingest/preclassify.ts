/**
 * Pre-classification of name-only matches (match_reason = 'name').
 * A name-only row whose taxonomy is clearly unrelated is marked not_relevant.
 * Uses any element of taxonomy.hierarchy (which includes the primary category).
 * Rows matched by category are never touched. Rule-based, no model calls.
 */
export const UNRELATED_GROUPS: Record<string, string[]> = {
  automotive: ["vehicle_service"],
  construction: ["home_service", "building_supply_store"],
  education: ["education"],
  financial: ["financial_service"],
  "eyelash/nail": ["eyelash_service", "nail_salon"],
  "real estate": ["real_estate_service"],
};

/** Education categories only count when the NAME also says it is a school ("aesthetic" alone is not enough). */
export const EDUCATION_NAME = /\b(academy|school|college|institute|training)\b/i;

export type Preclass = { type: "not_relevant"; reason: string } | null;

export function preclassify(row: {
  name: string;
  matchReason: "category" | "name" | "both";
  taxonomyHierarchy: string[];
  taxonomyPrimary: string | null;
}): Preclass {
  if (row.matchReason !== "name") return null;
  const elems = new Set([...(row.taxonomyHierarchy ?? []), ...(row.taxonomyPrimary ? [row.taxonomyPrimary] : [])]);
  for (const [group, cats] of Object.entries(UNRELATED_GROUPS)) {
    const hit = cats.find((c) => elems.has(c));
    if (hit && group === "education" && !EDUCATION_NAME.test(row.name)) continue;
    if (hit) {
      return {
        type: "not_relevant",
        reason: `Name matched but the Overture category is unrelated (${group}: ${hit}, primary ${row.taxonomyPrimary ?? "none"}).`,
      };
    }
  }
  return null;
}

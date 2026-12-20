import { describe, expect, it } from "vitest";
import { preclassify } from "@/pipeline/ingest/preclassify";

const row = (matchReason: "category" | "name" | "both", primary: string | null, hierarchy: string[], name = "Glow Aesthetics Academy") => ({
  name,
  matchReason,
  taxonomyPrimary: primary,
  taxonomyHierarchy: hierarchy,
});

describe("preclassify name-only matches", () => {
  it.each([
    ["auto_detailing", ["travel_and_transportation", "vehicle_service", "automotive_service", "auto_detailing"]],
    ["solar_installation", ["services_and_business", "home_service", "solar_installation"]],
    ["building_supply_store", ["shopping", "specialty_store", "hardware_home_and_garden_store", "building_supply_store"]],
    ["cosmetology_school", ["education", "place_of_learning", "specialty_school", "cosmetology_school"]],
    ["financial_service", ["services_and_business", "financial_service"]],
    ["eyelash_service", ["lifestyle_services", "personal_or_beauty_service", "eyelash_service"]],
    ["nail_salon", ["lifestyle_services", "personal_or_beauty_service", "nail_salon"]],
    ["real_estate_agent", ["services_and_business", "real_estate_service", "real_estate_agent"]],
  ])("%s -> not_relevant with a reason", (primary, h) => {
    const p = preclassify(row("name", primary, h));
    expect(p?.type).toBe("not_relevant");
    expect(p?.reason.length).toBeGreaterThan(10);
  });

  it("leaves related categories alone", () => {
    expect(preclassify(row("name", "health_care", ["health_care"]))).toBeNull();
    expect(preclassify(row("name", "spa", ["lifestyle_services", "wellness_service", "spa"]))).toBeNull();
    expect(preclassify(row("name", "permanent_makeup", ["lifestyle_services", "personal_or_beauty_service", "skin_care_and_makeup", "permanent_makeup"]))).toBeNull();
    expect(preclassify(row("name", null, []))).toBeNull();
  });

  it("never touches category matches", () => {
    expect(preclassify(row("category", "medical_spa", ["lifestyle_services", "wellness_service", "spa", "medical_spa"]))).toBeNull();
    expect(preclassify(row("both", "medical_spa", ["services_and_business", "home_service"]))).toBeNull();
  });
});

describe("education needs a school word in the name", () => {
  const edu = ["education", "place_of_learning", "specialty_school", "cosmetology_school"];
  it.each(["Texas Aesthetics Academy", "Aesthetic Learning Institute", "Dermology College of Aesthetics", "Beauty School of Austin", "Injector Training Co"])(
    "%s -> not_relevant",
    (name) => expect(preclassify(row("name", "cosmetology_school", edu, name))?.type).toBe("not_relevant"),
  );
  it.each(["Aesthetic Next", "Artistry Medical Aesthetics", "Moammar Global Aesthetics", "Medical Aesthetics Education"])(
    "%s (education category, no school word) stays for review",
    (name) => expect(preclassify(row("name", "school", edu, name))).toBeNull(),
  );
  it("other groups are unaffected by the name rule", () => {
    expect(preclassify(row("name", "nail_salon", ["lifestyle_services", "personal_or_beauty_service", "nail_salon"], "Aesthetic Nails"))?.type).toBe("not_relevant");
  });
});

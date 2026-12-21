import { describe, expect, it } from "vitest";
import { classify } from "@/pipeline/classify/rules";

const base = { overtureCategory: "medical_spa", addressLine: "1 Main St" };
const pad = " Welcome to our practice in Austin Texas. We care about every patient and offer a relaxing experience. ".repeat(3);

describe("classify (rules, no model)", () => {
  it("med spa: several med-aesthetic service groups on the website", () => {
    const c = classify({ ...base, name: "Glow Med Spa", siteText: `Botox, dermal fillers, microneedling and laser hair removal. Our Medical Director is on site.${pad}` });
    expect(c.type).toBe("med_spa");
    expect(c.reason).toMatch(/botox/);
    expect(c.reason).toMatch(/Medical oversight/);
  });
  it("surgery with med spa: surgery wording plus med-aesthetic services", () => {
    const c = classify({ ...base, name: "Lone Star Plastic Surgery", siteText: `Board-certified plastic surgeon. Rhinoplasty, liposuction and tummy tuck. Our med spa offers Botox and fillers.${pad}` });
    expect(c.type).toBe("surgery_with_med_spa");
  });
  it("an 'aesthetic' name alone is NOT enough: no website text -> unknown", () => {
    const c = classify({ ...base, name: "Elite Aesthetics Med Spa", siteText: null, noTextBecause: "no website" });
    expect(c.type).toBe("unknown");
    expect(c.reason).toMatch(/no website/);
  });
  it("an 'aesthetic' name with a website that is not a med spa is not a med spa", () => {
    const c = classify({ overtureCategory: "optometrist", addressLine: null, name: "Aesthetic Eye Center", siteText: `LASIK and cataract surgery by our ophthalmologists. Comprehensive eye exams and glaucoma care.${pad}` });
    expect(c.type).toBe("not_relevant");
    expect(c.reason).toMatch(/eye care/);
  });
  it("salt spa without medical services is not relevant", () => {
    const c = classify({ overtureCategory: "spa", addressLine: null, name: "Salt Aesthetics", siteText: `Our salt cave offers halotherapy and himalayan salt sessions for relaxation.${pad}` });
    expect(c.type).toBe("not_relevant");
  });
  it("a cosmetology school is not relevant", () => {
    const c = classify({ overtureCategory: "cosmetology_school", addressLine: null, name: "X Aesthetics Academy", siteText: `Enroll today. Tuition and financial aid available for students in our cosmetology program.${pad}` });
    expect(c.type).toBe("not_relevant");
  });
  it("one service group is not enough to decide", () => {
    const c = classify({ ...base, name: "Pure Spa", siteText: `Relaxing facials and massage. We also offer Botox.${pad}` });
    expect(c.type).toBe("unknown");
  });
  it("individual practitioners go to review even when their site is full of med services", () => {
    const c = classify({ ...base, name: "Erica Campos, RN", siteText: `Botox, fillers, microneedling and laser treatments.${pad}` });
    expect(c.type).toBe("unknown");
    expect(c.reason).toMatch(/individual practitioner/);
  });
  it("a business inside another business goes to review", () => {
    const c = classify({ ...base, name: "Massage Works (located inside Main Street Gym)", siteText: `Botox, fillers and laser hair removal.${pad}` });
    expect(c.type).toBe("unknown");
    expect(c.reason).toMatch(/inside another business/);
  });
  it("too little text -> unknown with the reason", () => {
    expect(classify({ ...base, name: "A", siteText: "Coming soon", noTextBecause: "site has no readable text" }).reason).toMatch(/no readable text/);
  });
});

describe("training providers are sent to review, not classified from the crawl alone", () => {
  const services = `Botox, dermal fillers, microneedling and laser hair removal. Our Medical Director supervises every treatment.${pad}`;
  for (const name of ["Texas Laser and Aesthetics Training Academy", "Ogle School", "Austin Community College Aesthetics", "Skin Institute of Texas", "Injector Training Co"]) {
    it(`"${name}" stays unknown with the reason, and is flagged`, () => {
      const c = classify({ ...base, name, siteText: services });
      expect(c.type).toBe("unknown");
      expect(c.flagged).toBe(true);
      expect(c.reason).toMatch(/may be a training provider/);
    });
  }
  it("a name that only contains such letters is not flagged (Schooley, Trainingham)", () => {
    expect(classify({ ...base, name: "Schooley Med Spa", siteText: services }).type).toBe("med_spa");
    expect(classify({ ...base, name: "Glow Med Spa", siteText: services }).flagged).toBeUndefined();
  });
  it("with no website text it is unknown and flagged too", () => {
    const c = classify({ ...base, name: "Elite Beauty Academy", siteText: null, noTextBecause: "no website" });
    expect(c).toMatchObject({ type: "unknown", flagged: true });
  });
});

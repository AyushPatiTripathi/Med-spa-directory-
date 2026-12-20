import { describe, expect, it } from "vitest";
import { extractPeople } from "@/pipeline/crawl/people";

const names = (html: string) => extractPeople(html, "https://x.example/team").map((p) => `${p.name} | ${p.role}`);

describe("extractPeople", () => {
  it("name and title in one block", () => {
    expect(names(`<p>Jane Roe, MD | Owner & Medical Director</p>`)).toContain("Jane Roe | Owner & Medical Director");
  });
  it("keeps the role EXACTLY as written; a medical director is not an owner", () => {
    const r = extractPeople(`<h3>Dr. Sam Patel</h3><p>Medical Director</p>`, "u");
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ name: "Sam Patel", role: "Medical Director" });
    expect(r.some((p) => /owner/i.test(p.role))).toBe(false);
  });
  it("heading above a title-only block", () => {
    expect(names(`<div class="card"><h4>Maria Gonzalez, RN</h4><span>Founder</span></div>`)).toContain("Maria Gonzalez | Founder");
  });
  it("'Owner: Name' and sentences", () => {
    expect(names(`<p>Owner: Chris Lee</p>`)).toContain("Chris Lee | Owner");
    expect(names(`<p>Ashley Morgan is the founder and CEO of Radiance Skin.</p>`).join()).toMatch(/Ashley Morgan \| founder and CEO/i);
  });
  it("co-founders", () => {
    const n = names(`<li>Taylor Brooks - Co-Founder</li><li>Jordan Kim - Co-Founder</li>`);
    expect(n).toEqual(expect.arrayContaining(["Taylor Brooks | Co-Founder", "Jordan Kim | Co-Founder"]));
  });
  it("does not turn headings, services or places into people", () => {
    const html = `<h2>Our Team</h2><h3>Meet The Owner</h3><p>Owner</p><h3>Botox Filler</h3><p>Medical Director</p><p>Austin Texas</p><p>Contact Us | Owner</p>`;
    expect(names(html)).toEqual([]);
  });
  it("no title, no person", () => expect(names(`<h3>Jane Roe</h3><p>Esthetician</p><p>Nurse Injector</p>`)).toEqual([]));
  it("every name and role appears literally in the page", () => {
    const html = `<div><h3>Priya Shah, NP</h3><p>Owner and Founder</p></div>`;
    const text = html.replace(/<[^>]+>/g, " ");
    for (const p of extractPeople(html, "u")) {
      expect(text).toContain(p.name);
      expect(text.toLowerCase()).toContain(p.role.toLowerCase());
    }
  });
});

describe("name hygiene (found in the 50-record run)", () => {
  it("does not read a job title as a person", () => {
    expect(extractPeople(`<html><body><h3>Nail Artist</h3><p>Owner &amp; Nurse Injector</p></body></html>`, "https://x.test/")).toEqual([]);
  });
  it("does not read a possessive as a person", () => {
    expect(extractPeople(`<html><body><p>Marissa Escobar's Medical Director oversight</p></body></html>`, "https://x.test/").map((p) => p.name)).not.toContain("Marissa Escobar's");
  });
});

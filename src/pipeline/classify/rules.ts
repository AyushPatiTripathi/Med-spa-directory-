/**
 * Rule-based classifier. No model calls. An "aesthetic" in the name is never enough: a type other than
 * `unknown` needs evidence from the business's own website, and the reason names that evidence.
 */
export type BusinessType = "med_spa" | "surgery_with_med_spa" | "not_relevant" | "unknown";

export type ClassifyInput = {
  name: string;
  overtureCategory: string | null;
  addressLine: string | null;
  /** Visible text of the pages crawled, or null when there is no usable website text. */
  siteText: string | null;
  /** Why there is no site text, for the reason string. */
  noTextBecause?: string;
};

/** `flagged`: held back for a person by the name alone; the pipeline may move a med_spa back to unknown for it. */
export type Classification = { type: BusinessType; reason: string; signals: Record<string, string[]>; flagged?: boolean };

const A = (...r: RegExp[]) => r;
const MED_AESTHETIC: Record<string, RegExp[]> = {
  neurotoxin: A(/\bbotox\b/i, /\bdysport\b/i, /\bxeomin\b/i, /\bjeuveau\b/i, /\bdaxxify\b/i, /\bneuromodulator/i),
  filler: A(/\b(?:dermal |lip |cheek )?fillers?\b/i, /\bjuv[eé]derm\b/i, /\brestylane\b/i, /\bsculptra\b/i, /\bradiesse\b/i),
  injectables: A(/\binjectables?\b/i, /\bkybella\b/i),
  laser: A(/\blaser hair removal\b/i, /\bipl\b/i, /\bphotofacial\b/i, /\bco2 laser\b/i, /\bfraxel\b/i, /\blaser (?:skin|resurfacing|treatments?)\b/i, /\btattoo removal\b/i),
  contouring: A(/\bcoolsculpting\b/i, /\bemsculpt\b/i, /\bbody contouring\b/i, /\bfat reduction\b/i, /\bultherapy\b/i, /\bmorpheus8?\b/i),
  skin: A(/\bmicroneedling\b/i, /\bchemical peels?\b/i, /\bprp\b/i, /\bhydrafacial\b/i, /\bdermaplaning\b/i, /\bpdo threads?\b/i),
  weight_or_iv: A(/\bsemaglutide\b/i, /\btirzepatide\b/i, /\bmedical weight loss\b/i, /\biv (?:therapy|drips?|infusions?)\b/i, /\bhormone (?:therapy|replacement)\b/i, /\bbhrt\b/i),
};
const OVERSIGHT = A(/\bmedical director\b/i, /\bsupervising physician\b/i, /\bboard[- ]certified\b/i, /\bnurse practitioner\b/i, /\bphysician\b/i, /\bm\.?d\.?\b/, /\bregistered nurse\b/i, /\blicensed medical\b/i);
const SURGERY = A(
  /\bplastic surg(?:ery|eon|eons)\b/i, /\bcosmetic surg(?:ery|eon|eons)\b/i, /\brhinoplasty\b/i, /\bbreast augmentation\b/i, /\bliposuction\b/i,
  /\btummy tuck\b/i, /\babdominoplasty\b/i, /\bface ?lift\b/i, /\bblepharoplasty\b/i, /\bmommy makeover\b/i, /\boperating room\b/i, /\bsurgical (?:center|facility|suite)\b/i,
);
const NON: Record<string, { rx: RegExp[]; need: number }> = {
  "eye care": { rx: A(/\blasik\b/i, /\bcataract/i, /\bophthalm/i, /\boptometr/i, /\beye exams?\b/i, /\bglaucoma\b/i), need: 2 },
  dental: { rx: A(/\bdentist/i, /\bdental\b/i, /\borthodont/i, /\bteeth whitening\b/i, /\bimplant dentistry\b/i), need: 3 },
  "salt spa": { rx: A(/\bsalt (?:cave|room|therapy|spa)\b/i, /\bhalotherapy\b/i, /\bhimalayan salt\b/i), need: 2 },
  school: { rx: A(/\btuition\b/i, /\benroll(?:ment)?\b/i, /\bfinancial aid\b/i, /\bcosmetology (?:school|program|license)\b/i, /\bcertification (?:course|program)\b/i, /\bstudents?\b/i), need: 3 },
  "hair or nail salon": { rx: A(/\bmanicures?\b/i, /\bpedicures?\b/i, /\bhair color\b/i, /\bhaircuts?\b/i, /\bblowouts?\b/i), need: 3 },
};

const PRACTITIONER_NAME = /,\s*(?:RN|NP|APRN|FNP(?:-C)?|AGNP|PA-C|MSN|DNP|MD|DO|LVN|CRNA)\b|^Dr\.?\s/;
/** A name that says "training provider": the website's services say what is taught, not that the business treats patients. */
const TRAINING_NAME = /\b(academy|school|college|institute|training)\b/gi;
const INSIDE_ADDR = /\b(?:inside|located (?:in|inside|within)|within)\b/i;

function hits(text: string, rxs: RegExp[]): string[] {
  return rxs.map((r) => r.exec(text)?.[0]).filter((x): x is string => !!x);
}

export function classify(i: ClassifyInput): Classification {
  const signals: Record<string, string[]> = {};
  const lookslikePractitioner = PRACTITIONER_NAME.test(i.name.trim());
  const insideOther = INSIDE_ADDR.test(i.addressLine ?? "") || /\b(?:inside|located (?:in|inside))\b/i.test(i.name);

  // individuals and businesses inside another business are reviewed by a person, whatever the website says
  const review: string[] = [];
  if (lookslikePractitioner) review.push("the name looks like an individual practitioner");
  if (insideOther) review.push("it appears to operate inside another business");
  const training = [...new Set([...i.name.matchAll(TRAINING_NAME)].map((m) => m[0]))].join('", "');
  if (training) review.push(`the name contains "${training}", so it may be a training provider, not a treatment business`);

  if (!i.siteText || i.siteText.length < 120) {
    const why = i.noTextBecause ?? "no website text available";
    const extra = review.length ? `; ${review.join("; ")}` : "";
    return { type: "unknown", reason: `Not enough evidence (${why})${extra}. Overture category: ${i.overtureCategory ?? "none"}.`, signals, flagged: !!training };
  }

  const text = i.siteText;
  const med: string[] = [];
  const groups: string[] = [];
  for (const [g, rx] of Object.entries(MED_AESTHETIC)) {
    const h = hits(text, rx);
    if (h.length) { groups.push(g); med.push(...h.map((x) => x.toLowerCase())); }
  }
  const medDistinct = [...new Set(med)];
  const oversight = [...new Set(hits(text, OVERSIGHT).map((x) => x.toLowerCase()))];
  const surgery = [...new Set(hits(text, SURGERY).map((x) => x.toLowerCase()))];
  signals.medical_aesthetic = medDistinct;
  signals.oversight = oversight;
  signals.surgery = surgery;

  const nonHits: [string, string[]][] = [];
  for (const [label, { rx, need }] of Object.entries(NON)) {
    const h = [...new Set(hits(text, rx).map((x) => x.toLowerCase()))];
    if (h.length >= need) nonHits.push([label, h]);
  }
  if (nonHits.length) signals.not_med_spa = nonHits.flatMap(([l, h]) => h.map((x) => `${l}: ${x}`));

  const ev = (xs: string[]) => xs.slice(0, 6).join(", ");
  const suffix = review.length ? ` Flagged for review: ${review.join("; ")}.` : "";

  // clear non-med-spa content (a school's tuition and enrolment pages) still decides "not_relevant" when the name alone is what flagged it
  const nameOnly = !!training && review.length === 1;
  if (review.length && !(nameOnly && nonHits.length && groups.length < 2)) {
    return { type: "unknown", reason: `Website mentions ${medDistinct.length} med-aesthetic service(s) but ${review.join("; ")}.`, signals, flagged: !!training };
  }
  if (nonHits.length && groups.length < 2) {
    return { type: "not_relevant", reason: `Website content is ${nonHits.map(([l]) => l).join(" / ")} (${ev(nonHits.flatMap(([, h]) => h))}) with ${groups.length} med-aesthetic service group(s).`, signals };
  }
  if (surgery.length >= 2 && groups.length >= 1) {
    return { type: "surgery_with_med_spa", reason: `Website offers surgery (${ev(surgery)}) and med-aesthetic services (${ev(medDistinct)}).${suffix}`, signals };
  }
  if (groups.length >= 2) {
    const o = oversight.length ? ` Medical oversight: ${ev(oversight)}.` : " No medical-oversight wording found.";
    return { type: "med_spa", reason: `Website offers ${groups.length} med-aesthetic service groups (${ev(medDistinct)}).${o}`, signals };
  }
  if (surgery.length >= 2) {
    return { type: "unknown", reason: `Surgery practice (${ev(surgery)}) with only ${groups.length} med-aesthetic service group(s): needs review.`, signals };
  }
  return {
    type: "unknown",
    reason: `Only ${groups.length} med-aesthetic service group(s) found on the website (${ev(medDistinct) || "none"}); not enough to decide. Overture category: ${i.overtureCategory ?? "none"}.`,
    signals,
  };
}

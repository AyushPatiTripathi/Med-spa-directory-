import * as cheerio from "cheerio";

/**
 * People named with an ownership or leadership title on a business's own pages.
 * Precision over recall: a name is only returned next to an explicit title, and the role is the source's own words.
 * A medical director or company director is NOT an owner: the role string is kept exactly as written.
 */
export type PersonFact = { name: string; role: string; evidence: string; url: string };

const ROLE_WORD =
  /\b(co-?founder|founder|co-?owner|owner|proprietor|medical director|managing director|clinical director|executive director|director|ceo|chief executive officer|president)\b/i;

const STOP = new Set(
  `our meet the team about contact us home welcome services service medical director owner founder co-founder cofounder ceo president
   spa med medspa aesthetics aesthetic wellness clinic center centre skin laser beauty botox filler fillers book now call email
   facial facials body face hair care health surgery surgeon plastic cosmetic dermatology provider providers staff leadership
   why choose your my we are and for with from this that more read view learn gallery before after reviews review blog shop
   texas austin dallas houston san antonio fort worth paso plano frisco mckinney round rock katy spring woodlands tx
   llc inc pllc pc pa md do np rn dnp msn bsn aprn fnp pharmd monday tuesday wednesday thursday friday saturday sunday
   artist nail nails nurse injector injectors esthetician aesthetician practitioner therapist stylist technician specialist assistant manager coordinator receptionist oversight supervising
   founder's owner's director's chief executive officer managing clinical executive`.split(/\s+/),
);

const CRED = String.raw`(?:,?\s*(?:MD|M\.D\.|DO|D\.O\.|NP|RN|DNP|MSN|BSN|APRN|FNP-C|FNP|AGNP|PA-C|PA|PharmD|DDS|DMD|LVN|CRNA|FACS|MBA|RN-BSN|NP-C|BC)\b\.?)*`;
const NAME = String.raw`(?:Dr\.?\s+)?[A-Z][a-zA-Z'’\-]{1,20}(?:\s+[A-Z]\.)?(?:\s+(?:[A-Z][a-zA-Z'’\-]{1,24})){1,2}`;
const NAME_RE = new RegExp(`(${NAME})(${CRED})`, "g");

function cleanName(raw: string): string | null {
  const n = raw.replace(/^Dr\.?\s+/, "").replace(/\s+/g, " ").trim();
  const tokens = n.split(" ");
  if (tokens.length < 2 || tokens.length > 4 || n.length > 40) return null;
  for (const t of tokens) {
    if (!/^[A-Z][a-zA-Z'’.\-]*$/.test(t) || /['’]s$/i.test(t)) return null; // possessives ("Marissa Escobar's") are not names
    if (STOP.has(t.toLowerCase().replace(/\.$/, ""))) return null;
  }
  return n;
}

const SEP = /\s*(?:\||•|·|–|—|\s-\s|:|\n)\s*/;

/** Role phrase containing the title keyword, trimmed of the name and credentials, as written. */
function roleFrom(segment: string): string | null {
  const m = ROLE_WORD.exec(segment);
  if (!m) return null;
  // extend over "Owner & Founder", "Founder and CEO", "Medical Director of X" (short) but stop at sentence punctuation
  const start = segment.search(/\b(co-?founder|founder|co-?owner|owner|proprietor|medical director|managing director|clinical director|executive director|director|ceo|chief executive officer|president)\b/i);
  let role = segment.slice(start).split(/[.;!?()]|\bat\b|\bof\b(?!\s+(?:operations|marketing|nursing|clinical|medical|aesthetics|patient))/i)[0] ?? "";
  role = role.replace(/\s+/g, " ").replace(/[,&\s]+$/, "").trim();
  if (!role || role.length > 60) return null;
  return role;
}

export function extractPeople(html: string, url: string): PersonFact[] {
  const $ = cheerio.load(html);
  $("script, style, noscript, svg, template, nav, footer").remove();
  const found = new Map<string, PersonFact>();
  const add = (rawName: string, role: string | null, evidence: string) => {
    const name = cleanName(rawName);
    if (!name || !role) return;
    const key = `${name.toLowerCase()}|${role.toLowerCase()}`;
    if (!found.has(key)) found.set(key, { name, role, evidence: evidence.replace(/\s+/g, " ").trim().slice(0, 160), url });
  };

  const blocks = $("h1, h2, h3, h4, h5, h6, p, li, div, span, strong, b, td, figcaption, dt, dd").filter((_, el) => {
    const $el = $(el);
    if ($el.find("h1, h2, h3, h4, h5, h6, p, li, div, table").length) return false; // leaf-ish blocks only
    const t = $el.text().replace(/\s+/g, " ").trim();
    return t.length > 3 && t.length <= 200;
  });

  blocks.each((_, el) => {
    const $el = $(el);
    const text = $el.text().replace(/\s+/g, " ").trim();
    if (!ROLE_WORD.test(text)) return;

    // 1) name and title in the same block: "Jane Roe, MD | Owner & Medical Director" / "Owner: Jane Roe"
    const segments = text.split(SEP).filter(Boolean);
    let named = false;
    for (const seg of segments) {
      const role = roleFrom(seg);
      if (!role) continue;
      // name in the other segments, or in the same segment before the role ("Jane Roe, Owner")
      const pool = segments.filter((s) => s !== seg).concat([seg.slice(0, seg.search(ROLE_WORD))]);
      for (const p of pool) {
        for (const m of p.matchAll(NAME_RE)) {
          if (cleanName(m[1]!)) { add(m[1]!, role, text); named = true; }
        }
      }
    }
    if (named) return;

    // 2) title alone in a block: the person is the heading/strong text just above it ("Jane Roe" / "Owner")
    if (text.length <= 60) {
      const role = roleFrom(text);
      if (!role) return;
      const prev = $el.prevAll("h1, h2, h3, h4, h5, h6, strong, b, p, div, span").first();
      const parentPrev = !prev.length ? $el.parent().prevAll("h1, h2, h3, h4, h5, h6, strong, b, p, div").first() : prev;
      for (const cand of [prev, parentPrev]) {
        const t = cand.text().replace(/\s+/g, " ").trim();
        if (t && t.length <= 50) {
          const m = new RegExp(`^(${NAME})${CRED}$`).exec(t);
          if (m && cleanName(m[1]!)) { add(m[1]!, role, `${t} / ${text}`); return; }
        }
      }
    }
  });

  // 3) sentences: "Jane Roe is the owner of ...", "Meet Jane Roe, our founder"
  const body = $("body").text().replace(/\s+/g, " ");
  const S1 = new RegExp(`(${NAME})${CRED}\\s*(?:,|is|serves as|is our|is the|—|-)\\s*(?:the\\s+|our\\s+|a\\s+)?((?:co-?)?(?:founder|owner)(?:\\s*(?:&|and)\\s*(?:ceo|owner|founder|medical director|president))?)\\b`, "g");
  for (const m of body.matchAll(S1)) add(m[1]!, m[2]!.trim(), m[0]);
  return [...found.values()].slice(0, 12);
}

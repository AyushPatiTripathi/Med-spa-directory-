import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js/max";
import { getDomain } from "tldts";

/** E.164, or null when the number is not valid for the country. Never guesses digits. */
export function normalizePhone(raw: string | null | undefined, country: CountryCode): string | null {
  if (!raw) return null;
  const p = parsePhoneNumberFromString(raw.trim(), country);
  return p && p.isValid() ? p.number : null;
}

export function normalizeEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim().toLowerCase().replace(/^mailto:/, "");
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) ? v : null;
}

/** Hosts that are platforms, not the business's own site. They never drive matching. */
const PLATFORM_DOMAINS = new Set([
  "facebook.com", "instagram.com", "linktr.ee", "google.com", "business.site", "yelp.com", "tiktok.com",
  "twitter.com", "x.com", "youtube.com", "linkedin.com", "vagaro.com", "booksy.com", "squareup.com", "square.site",
  "wixsite.com", "wix.com", "weebly.com", "godaddysites.com", "mindbodyonline.com", "schedulicity.com",
  "glossgenius.com", "setmore.com", "carrd.co", "negosyo.com", "myshopify.com", "tumblr.com", "wordpress.com",
  "blogspot.com", "genbook.com", "styleseat.com", "fresha.com", "acuityscheduling.com",
  // seen shared by dozens of unrelated Texas med spas (booking, payments, software, vendors, link tools)
  "withcherry.com", "prospyrmed.com", "myaestheticrecord.com", "janeapp.com", "as.me", "joinblvd.com", "zenoti.com", "pocketsuite.io",
  "skinbetter.pro", "bit.ly", "carecredit.com", "hydrinity.com", "mangomint.com", "podium.com", "repeatmd.app",
  "heygoldie.com", "squarespace.com", "circadiaretailer.com", "joinmoxie.com", "canva.site", "colorescience.com",
  "portraitcare.com", "bio.site",
]);

export function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`);
    return u.hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/** Registrable domain (eg glow.example) or null. */
export function normalizeDomain(url: string | null | undefined): string | null {
  const h = hostOf(url);
  return h ? (getDomain(h) ?? null) : null;
}

export function isPlatformDomain(domain: string | null): boolean {
  return domain !== null && PLATFORM_DOMAINS.has(domain);
}

/** Domain usable for matching: registrable and not a platform. */
export function ownDomain(url: string | null | undefined): string | null {
  const d = normalizeDomain(url);
  return d && !isPlatformDomain(d) ? d : null;
}

/** First website that parses as a URL, as stored (https scheme added when missing). */
export function pickWebsite(urls: string[]): string | null {
  for (const raw of urls) {
    if (!hostOf(raw)) continue;
    const t = raw.trim();
    return /^[a-z]+:\/\//i.test(t) ? t : `https://${t}`;
  }
  return null;
}

const ABBR: Record<string, string> = {
  street: "st", avenue: "ave", boulevard: "blvd", drive: "dr", road: "rd", lane: "ln", court: "ct", highway: "hwy",
  parkway: "pkwy", place: "pl", circle: "cir", north: "n", south: "s", east: "e", west: "w",
  northeast: "ne", northwest: "nw", southeast: "se", southwest: "sw", freeway: "fwy", trail: "trl", square: "sq",
  saint: "st", mount: "mt", fort: "ft",
};
const UNIT = /\b(?:ste|suite|unit|apt|apartment|bldg|building|fl|floor|rm|room|office|ofc)\s*[\w-]+\b|#\s*[\w-]+/g;

/**
 * Road names that are written several ways for the same road, rewritten to one form BEFORE punctuation is stripped:
 * "Hwy 71", "TX-71", "State Hwy 71", "State Highway 71" -> "hwy 71"; "US-190" / "US Hwy 190" -> "us hwy 190";
 * "FM 1189" / "Farm to Market Road 1189" -> "fm 1189"; "RR 620" / "Ranch Road 620" -> "ranch rd 620".
 */
function canonicalRoads(s: string): string {
  return s
    .replace(/\b(?:u\.?\s?s\.?)(?:\s*(?:hwy|highway))?[\s.-]*(?=\d)/g, "us hwy ")
    .replace(/\b(?:(?:texas\s+)?state\s+(?:hwy|highway)|tx|texas|sh|st\s+hwy|hwy|highway)\.?[\s-]*(?=\d)/g, "hwy ")
    .replace(/\b(?:farm[\s-]+to[\s-]+market(?:\s+(?:road|rd))?|f\.?m\.?)[\s.-]*(?=\d)/g, "fm ")
    .replace(/\b(?:ranch(?:\s+(?:road|rd))?|r\.?r\.?)[\s.-]*(?=\d)/g, "ranch rd ")
    .replace(/(\d)\s?([nsew])\b(?!\s*[a-z]{2,})/g, "$1 $2"); // "190W" -> "190 w"
}

/** Street part of an address in a comparable form, units removed. Null when there is no street number. */
export function normalizeStreet(freeform: string | null | undefined): string | null {
  if (!freeform) return null;
  let s = freeform.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
  s = (s.split(",")[0] ?? s).replace(UNIT, " ");
  s = canonicalRoads(s).replace(/[^a-z0-9 ]/g, " ");
  const out = s
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => ABBR[t] ?? t)
    .join(" ");
  return /\d/.test(out) ? out : null;
}

/** Key for "same place": street + 5-digit postcode (or locality when there is no postcode). */
export function addressKey(freeform: string | null, postcode: string | null, locality: string | null): string | null {
  const street = normalizeStreet(freeform);
  if (!street) return null;
  const pc = (postcode ?? "").replace(/\D/g, "").slice(0, 5);
  const place = pc || (locality ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return place ? `${street}|${place}` : null;
}

// ---------- names ----------
const LEGAL = new Set(["llc", "inc", "pllc", "pc", "pa", "ltd", "corp", "co", "lp", "llp", "dba"]);
/** Words that say what the business is, not which business it is. */
const GENERIC = new Set([
  "med", "medical", "medspa", "medispa", "spa", "aesthetic", "aesthetics", "esthetic", "esthetics", "wellness",
  "clinic", "center", "centre", "studio", "and", "the", "of", "by", "at", "institute", "laser", "skin", "care",
  "beauty", "salon", "body", "health", "rejuvenation", "cosmetic", "cosmetics",
]);

function words(s: string): string[] {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** Lower-cased, punctuation-free, legal suffixes removed. */
export function normalizeName(name: string): string {
  return words(name)
    .filter((w) => !LEGAL.has(w))
    .join(" ");
}

/** Distinctive tokens: generic words, legal suffixes and the place's own city name removed. */
export function brandTokens(name: string, locality?: string | null): Set<string> {
  const loc = new Set(words(locality ?? ""));
  const all = words(name).filter((w) => !LEGAL.has(w));
  const brand = all.filter((w) => !GENERIC.has(w) && !loc.has(w));
  return new Set(brand.length ? brand : all);
}

/** 0..1 similarity by distinctive tokens (Jaccard; one token set inside the other counts as at least 0.9). */
export function nameSimilarity(a: string, b: string, localityA?: string | null, localityB?: string | null): number {
  const na = normalizeName(a);
  if (na && na === normalizeName(b)) return 1;
  const A = brandTokens(a, localityA);
  const B = brandTokens(b, localityB);
  if (!A.size || !B.size) return 0;
  const inter = [...A].filter((t) => B.has(t)).length;
  if (!inter) return 0;
  const j = inter / (A.size + B.size - inter);
  return inter === Math.min(A.size, B.size) ? Math.max(j, 0.9) : j;
}

export function slugify(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** City display name: trimmed; re-cased only when the source is all upper or all lower case. */
export function cleanCity(raw: string): string {
  const s = raw.trim().replace(/\s+/g, " ");
  if (s === s.toUpperCase() || s === s.toLowerCase()) {
    return s.toLowerCase().replace(/(^|[\s-])([a-z])/g, (_m, p: string, c: string) => p + c.toUpperCase());
  }
  return s;
}

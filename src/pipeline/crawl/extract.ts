import * as cheerio from "cheerio";
import type { CountryCode } from "libphonenumber-js";
import { normalizeEmail, normalizePhone, hostOf } from "@/lib/normalize";

/** Facts read from ONE page. Every value is literally present in that page's HTML. Nothing is inferred or generated. */
export type PageFacts = {
  url: string;
  title: string | null;
  siteName: string | null; // og:site_name
  h1: string | null;
  schemaNames: string[]; // JSON-LD organisation/business names
  phones: string[]; // E.164, valid only (all sources)
  emails: string[]; // lower-case (all sources)
  phonesStrong: string[]; // from tel: links and JSON-LD: deliberately published as contact details
  emailsStrong: string[]; // from mailto:, JSON-LD and Cloudflare-protected links
  addresses: SiteAddress[];
  socials: { platform: string; url: string }[];
  text: string; // visible text, whitespace-collapsed, capped
  closedSignals: string[]; // phrases that say the business has closed
  deadSignals: string[]; // parked / for-sale / default-host pages
  needsJs: boolean; // almost no text but a JS app shell: a headless browser would be needed
  schemaPeople: { name: string; role: string | null }[];
};

export type SiteAddress = { street: string; city: string | null; state: string | null; postal: string | null; raw: string };

const TEXT_CAP = 40_000;

const SOCIAL_HOSTS: Record<string, string> = {
  "facebook.com": "facebook", "fb.com": "facebook", "instagram.com": "instagram", "tiktok.com": "tiktok",
  "youtube.com": "youtube", "linkedin.com": "linkedin", "twitter.com": "x", "x.com": "x", "pinterest.com": "pinterest",
};
const SOCIAL_BAD_PATH = /^\/(sharer|share|intent|plugins|dialog|login|tr|policies|help|about|legal|explore|reel|p|hashtag|watch|embed|signup)(\/|$|\.php)/i;

/** A social profile URL in canonical form, or null when it is a share/login/post link. */
export function socialProfile(href: string): { platform: string; url: string } | null {
  let u: URL;
  try { u = new URL(href); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^(www|m|mobile|web)\./, "");
  const platform = SOCIAL_HOSTS[host];
  if (!platform) return null;
  const path = u.pathname.replace(/\/+$/, "");
  if (!path || SOCIAL_BAD_PATH.test(path)) return null;
  if (platform === "facebook" && u.pathname.startsWith("/profile.php")) {
    const id = u.searchParams.get("id");
    return id ? { platform, url: `https://www.facebook.com/profile.php?id=${id}` } : null;
  }
  return { platform, url: `https://${host === "fb.com" ? "facebook.com" : host}${path}` };
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const JUNK_EMAIL = /(@(example|domain|email|yourdomain|sentry|wixpress|sentry-next)\.|\.(png|jpe?g|gif|webp|svg|css|js)$|^(name|your|you|user|test|email)@|noreply|no-reply|@2x)/i;
const PHONE_RE = /(?:\+?1[\s.\-–]?)?\(?\b\d{3}\)?[\s.\-–]?\d{3}[\s.\-–]?\d{4}\b/g;

const CLOSED = [
  /permanently closed/i, /\bwe (?:have|'ve|’ve) closed\b/i, /\bwe are (?:now |permanently )?closed\b/i, /\bhas (?:permanently )?closed\b/i,
  /\bno longer (?:open|in business|operating|accepting)\b/i, /\bclosed (?:its|our) doors\b/i, /\bceased operations\b/i,
  /\bbusiness (?:is|has been) closed\b/i, /\bclosing (?:its|our) doors\b/i, /\bout of business\b/i,
];
const DEAD = [
  /this domain (?:is|may be) for sale/i, /buy this domain/i, /domain (?:name )?is parked/i, /this domain has expired/i,
  /\bparked (?:free )?(?:courtesy )?(?:of|by)\b/i, /account suspended/i, /default web page/i, /index of \//i,
  /\bsedo\b.*domain/i, /related searches/i,
];

function decodeCf(hex: string): string | null {
  try {
    const k = parseInt(hex.slice(0, 2), 16);
    let out = "";
    for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ k);
    return out;
  } catch { return null; }
}


const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", eacute: "é" };
/** Decode HTML entities left in text (JSON-LD is read raw, so "&amp;" arrives as written). Runs twice for "&amp;amp;". */
export function decodeEntities(v: string): string {
  const once = (x: string) => x
    .replace(/&#(\d{1,6});/g, (_, n: string) => String.fromCodePoint(Math.min(Number(n), 0x10ffff)))
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, n: string) => String.fromCodePoint(Math.min(parseInt(n, 16), 0x10ffff)))
    .replace(/&([a-z]+);/gi, (m, n: string) => NAMED[n.toLowerCase()] ?? m);
  return once(once(v));
}
function decodeDeep(v: unknown): unknown {
  if (typeof v === "string") return decodeEntities(v);
  if (Array.isArray(v)) return v.map(decodeDeep);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, decodeDeep(x)]));
  return v;
}

function asArray<T>(v: T | T[] | undefined | null): T[] { return v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]; }

function jsonLdNodes($: cheerio.CheerioAPI): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const walk = (n: unknown) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (n && typeof n === "object") {
      out.push(n as Record<string, unknown>);
      const g = (n as Record<string, unknown>)["@graph"];
      if (g) walk(g);
    }
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try { walk(decodeDeep(JSON.parse($(el).contents().text()))); } catch { /* malformed JSON-LD is ignored */ }
  });
  return out;
}
const typeOf = (n: Record<string, unknown>) => asArray(n["@type"] as string | string[]).map(String);
const BUSINESS_TYPE = /(LocalBusiness|MedicalBusiness|MedicalClinic|HealthAndBeautyBusiness|DaySpa|BeautySalon|Physician|Dermatology|Organization|Store|Hospital|HealthClub)/;

const UNIT_PART = String.raw`(?:,\s*(?:[Bb]ldg|[Bb]uilding|BLDG|BUILDING|[Ss]uite|SUITE|[Ss]te|STE|[Uu]nit|UNIT|[Ff]loor|FLOOR|[Ff]l|[Aa]pt|APT|[Rr]oom|[Rr]m|#)\.?\s*#?[A-Za-z0-9-]{1,8})*`;
// a street number has at most 5 digits and does not start in the middle of a longer number or word
const US_ADDR = new RegExp(String.raw`(?<![\dA-Za-z])(\d{1,5}[A-Za-z]?(?:-[A-Za-z0-9]{1,3})?\s+[A-Za-z0-9.'#&\-\s]{3,70}?)${UNIT_PART}[,\s]+([A-Za-z.'\-\s]{2,30}?)[,\s]+([A-Z]{2})[,\s]+(\d{5})(?:-\d{4})?`, "g");

/** A street found in free text must contain a street-type word, so "402 Flower Mound" is not read as a street. */
const STREET_TYPE = /\b(st|street|rd|road|ave|avenue|blvd|boulevard|dr|drive|ln|lane|hwy|highway|pkwy|parkway|way|ct|court|cir|circle|pl|place|trl|trail|expy|expressway|fwy|freeway|loop|pike|plaza|plz|sq|square|terrace|ter|row|run|crossing|xing|bend|pass|path|park|ridge|center)\b|\bUS[\s-]?\d|\bFM\s*\d|\bRR\s*\d|\bhighway\b/i;
/** A number just before a road name is part of the road ("FM 1960", "Highway 290"), not a street number. */
const ROUTE_WORD = /^(fm|rr|sh|us|tx|hwy|highway|road|rd|route|rte|i|ih|loop|state|farm|ranch|county|co|cr|spur|interstate|bypass|market)$/i;
const PAGE_TEXT = /\b(book|shop|now|find us|call|hours?|open|follow|contact|location|appointments?|schedule|menu|login|cart|copyright)\b/i;

/**
 * The street of an address read from free text. The text before the street can leak into the match ("2440 430 E Lamar Blvd",
 * "99 Shop now Find Us Katy Med Tech Spa 25145 Star Ln"), so the street starts at the LAST plausible street number that is
 * followed by a street-type word. Returns null when no such start exists: a missing address is better than a wrong one.
 */
export function cleanStreet(raw: string): string | null {
  // letters glued to a number ("Spa25145") are split first
  const s = raw.replace(/([A-Za-z])(\d{3,})/g, "$1 $2").replace(/\s+/g, " ").trim().replace(/^[\s,.:|-]+/, "");
  const starts: number[] = [];
  for (const m of s.matchAll(/(?<![\dA-Za-z-])\d{1,5}[A-Za-z]?(?:-[A-Za-z0-9]{1,3})?(?=\s+[A-Za-z0-9])/g)) starts.push(m.index!);
  for (let i = starts.length - 1; i >= 0; i--) {
    const cand = s.slice(starts[i]!);
    const before = s.slice(0, starts[i]!).trim().split(" ").pop() ?? "";
    if (ROUTE_WORD.test(before)) continue;
    if (!STREET_TYPE.test(cand)) continue;
    if (PAGE_TEXT.test(cand)) continue;
    // a street that is not the last candidate was preceded by junk; that is the point
    return cand;
  }
  return null;
}

export function extractPage(html: string, url: string, country: CountryCode = "US"): PageFacts {
  const $ = cheerio.load(html);
  const ld = jsonLdNodes($);

  // ----- text (visible only)
  const $t = cheerio.load(html);
  $t("script, style, noscript, svg, template, iframe, head").remove();
  const text = $t("body").text().replace(/\s+/g, " ").trim().slice(0, TEXT_CAP);

  // ----- JSON-LD
  const schemaNames: string[] = [];
  const phones = new Set<string>();
  const emails = new Set<string>();
  const phonesStrong = new Set<string>();
  const emailsStrong = new Set<string>();
  const addresses: SiteAddress[] = [];
  const socials = new Map<string, { platform: string; url: string }>();
  const schemaPeople: { name: string; role: string | null }[] = [];
  const addPhone = (raw: string, strong = false) => { const p = normalizePhone(raw, country); if (p) { phones.add(p); if (strong) phonesStrong.add(p); } };
  const addEmail = (raw: string, strong = false) => { const e = normalizeEmail(raw); if (e && !JUNK_EMAIL.test(e)) { emails.add(e); if (strong) emailsStrong.add(e); } };
  const addSocial = (href: string) => { const s = socialProfile(href); if (s) socials.set(s.url.toLowerCase(), s); };

  for (const n of ld) {
    const types = typeOf(n);
    if (types.some((t) => /^Person$/.test(t)) && typeof n.name === "string") {
      schemaPeople.push({ name: n.name, role: typeof n.jobTitle === "string" ? n.jobTitle : null });
    }
    if (!types.some((t) => BUSINESS_TYPE.test(t))) continue;
    if (typeof n.name === "string") schemaNames.push(n.name.trim());
    asArray(n.telephone as string | string[]).forEach((t) => typeof t === "string" && addPhone(t, true));
    asArray(n.email as string | string[]).forEach((e) => typeof e === "string" && addEmail(e, true));
    asArray(n.sameAs as string | string[]).forEach((s) => typeof s === "string" && addSocial(s));
    for (const a of asArray(n.address as Record<string, unknown> | Record<string, unknown>[])) {
      if (a && typeof a === "object" && typeof a.streetAddress === "string") {
        const street = a.streetAddress.trim();
        addresses.push({
          street, city: typeof a.addressLocality === "string" ? a.addressLocality : null,
          state: typeof a.addressRegion === "string" ? a.addressRegion : null,
          postal: typeof a.postalCode === "string" ? a.postalCode : null, raw: street,
        });
      }
    }
    for (const key of ["founder", "founders", "employee", "member"] as const) {
      for (const p of asArray(n[key] as Record<string, unknown> | Record<string, unknown>[])) {
        if (p && typeof p === "object" && typeof p.name === "string") {
          schemaPeople.push({ name: p.name, role: typeof p.jobTitle === "string" ? p.jobTitle : key === "founder" || key === "founders" ? "Founder" : null });
        }
      }
    }
  }

  // ----- links
  $("a[href]").each((_, el) => {
    const href = ($(el).attr("href") ?? "").trim();
    if (!href) return;
    if (/^tel:/i.test(href)) { addPhone(decodeURIComponent(href.replace(/^tel:/i, "")), true); return; }
    if (/^mailto:/i.test(href)) { addEmail(decodeURIComponent(href.replace(/^mailto:/i, "").split("?")[0] ?? ""), true); return; }
    try { addSocial(new URL(href, url).toString()); } catch { /* ignore */ }
  });
  $("[data-cfemail]").each((_, el) => { const d = decodeCf($(el).attr("data-cfemail") ?? ""); if (d) addEmail(d, true); });
  $('a[href*="email-protection#"]').each((_, el) => { const h = $(el).attr("href")?.split("#")[1]; const d = h ? decodeCf(h) : null; if (d) addEmail(d, true); });

  // ----- plain text
  for (const m of text.matchAll(PHONE_RE)) addPhone(m[0]);
  for (const m of text.matchAll(EMAIL_RE)) addEmail(m[0]);

  // ----- addresses: <address> blocks and "123 Main St, City, TX 78701" in text
  const seenAddr = new Set(addresses.map((a) => a.street.toLowerCase()));
  const addrTexts = [
    ...$("address").map((_, el) => $(el).text().replace(/\s+/g, " ").trim()).get(),
    text,
  ];
  for (const t of addrTexts) {
    for (const m of t.matchAll(US_ADDR)) {
      const street = cleanStreet(m[1]!);
      if (!street || seenAddr.has(street.toLowerCase())) continue;
      seenAddr.add(street.toLowerCase());
      addresses.push({ street, city: m[2]!.trim(), state: m[3]!, postal: m[4]!, raw: m[0].trim() });
    }
  }

  const lower = text.toLowerCase();
  const closedSignals = CLOSED.map((r) => r.exec(text)?.[0]).filter((x): x is string => !!x);
  const deadSignals = DEAD.map((r) => r.exec(lower)?.[0]).filter((x): x is string => !!x);
  const scripts = $("script[src]").length + $("script:not([src])").length;
  const shell = $("#root, #__next, #app, #__nuxt, [ng-app], app-root").length > 0;

  return {
    url,
    title: $("title").first().text().replace(/\s+/g, " ").trim() || null,
    siteName: $('meta[property="og:site_name"]').attr("content")?.trim() || null,
    h1: $("h1").first().text().replace(/\s+/g, " ").trim() || null,
    schemaNames: [...new Set(schemaNames)],
    phones: [...phones],
    emails: [...emails],
    phonesStrong: [...phonesStrong],
    emailsStrong: [...emailsStrong],
    addresses,
    socials: [...socials.values()],
    text,
    closedSignals,
    deadSignals,
    needsJs: text.length < 250 && (shell || scripts >= 4),
    schemaPeople,
  };
}

/** Same-site pages worth visiting after the home page: contact, about, team. Ranked, deduplicated, capped. */
export function discoverLinks(html: string, baseUrl: string, max = 4): string[] {
  const $ = cheerio.load(html);
  const base = new URL(baseUrl);
  const baseHost = base.hostname.replace(/^www\./, "");
  const KEYS: [RegExp, number][] = [
    [/\b(contact|contact-us|get-in-touch|location|locations|visit)\b/i, 5],
    [/\b(team|our-team|meet|staff|providers?|doctors?|physicians?|clinicians?|injectors?|leadership|our-people)\b/i, 4],
    [/\b(about|about-us|our-story|who-we-are|our-practice)\b/i, 3],
  ];
  const scored = new Map<string, number>();
  $("a[href]").each((_, el) => {
    const href = ($(el).attr("href") ?? "").trim();
    if (!href || /^(mailto:|tel:|javascript:|#)/i.test(href)) return;
    let u: URL;
    try { u = new URL(href, base); } catch { return; }
    if (!/^https?:$/.test(u.protocol) || u.hostname.replace(/^www\./, "") !== baseHost) return;
    if (/\.(pdf|jpe?g|png|gif|webp|svg|zip|mp4|docx?)$/i.test(u.pathname)) return;
    u.hash = "";
    u.search = "";
    const key = u.toString().replace(/\/$/, "");
    if (key === base.toString().replace(/\/$/, "")) return;
    const hay = `${u.pathname} ${$(el).text()}`.slice(0, 200);
    let s = 0;
    for (const [re, w] of KEYS) if (re.test(hay)) s = Math.max(s, w);
    if (u.pathname.split("/").filter(Boolean).length > 3) s -= 1; // deep pages are rarely the one we want
    if (s > 0) scored.set(key, Math.max(scored.get(key) ?? 0, s));
  });
  return [...scored.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length).slice(0, max).map(([u]) => u);
}

export { hostOf };

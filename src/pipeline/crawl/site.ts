import type { CountryCode } from "libphonenumber-js";
import { discoverLinks, extractPage, type PageFacts } from "./extract";
import type { PoliteFetcher } from "./fetcher";
import { extractPeople, type PersonFact } from "./people";

export type SiteOutcome =
  | "ok" // pages read
  | "dead" // the site is gone: DNS failure, connection refused, or the home page is 404/410
  | "parked" // domain parked / for sale / default host page
  | "unreachable" // blocked, timing out, 5xx, TLS problem: NOT proof the business is gone
  | "robots" // robots.txt forbids our crawler
  | "js_required"; // the page is an empty JS shell; needs a headless browser

export type SiteResult = {
  website: string;
  outcome: SiteOutcome;
  detail: string | null;
  pages: PageFacts[];
  people: PersonFact[];
  requests: number;
};

const MAX_PAGES = 5;

/** Home page + up to 4 contact/about/team pages of ONE site. Never throws. */
export async function crawlSite(realFetcher: PoliteFetcher, website: string, country: CountryCode = "US"): Promise<SiteResult> {
  // count THIS site's requests only (the fetcher is shared, so its global counter also includes sites crawled at the same time)
  let own = 0;
  const fetcher = { get: (u: string) => { own++; return realFetcher.get(u); } };
  const done = (outcome: SiteOutcome, detail0: string | null, pages: PageFacts[] = [], people: PersonFact[] = []): SiteResult => ({
    website, outcome, detail: detail0 ?? note, pages, people, requests: own,
  });

  let home = await fetcher.get(website);
  if (!home.ok && ["tls", "refused", "timeout"].includes(home.error ?? "")) {
    // some small sites only answer on the other scheme
    const alt = website.startsWith("https://") ? website.replace(/^https:/, "http:") : website.replace(/^http:/, "https:");
    const second = await fetcher.get(alt);
    if (second.ok) home = second;
  }
  let note: string | null = null;
  if (!home.ok && home.error === "http" && (home.status === 404 || home.status === 410)) {
    // a stored deep link (a booking or landing page) can be gone while the site is fine: try the site root before calling it dead
    const u = new URL(website);
    if (u.pathname.replace(/\/+$/, "") !== "") {
      const root = await fetcher.get(`${u.origin}/`);
      if (root.ok) { note = `deep link ${home.status}; read the site root instead`; home = root; }
    }
  }
  if (!home.ok) {
    const e = home.error ?? "other";
    const detail = `${e}${home.status ? ` ${home.status}` : ""}${home.detail ? ` (${home.detail})` : ""}`;
    if (e === "robots") return done("robots", detail);
    if (e === "dns" || e === "refused") return done("dead", detail);
    if (e === "http" && (home.status === 404 || home.status === 410)) return done("dead", detail);
    return done("unreachable", detail);
  }

  const homeFacts = extractPage(home.html!, home.url, country);
  const pages: PageFacts[] = [homeFacts];
  const people: PersonFact[] = [...extractPeople(home.html!, home.url)];

  if (homeFacts.deadSignals.length && homeFacts.text.length < 1500) return done("parked", homeFacts.deadSignals.join("; "), pages);
  if (homeFacts.needsJs) return done("js_required", "home page is an empty JavaScript shell", pages);

  const links = discoverLinks(home.html!, home.url, MAX_PAGES - 1);
  for (const link of links) {
    const r = await fetcher.get(link);
    if (!r.ok) continue; // a missing /team page is normal
    pages.push(extractPage(r.html!, r.url, country));
    people.push(...extractPeople(r.html!, r.url));
  }
  // same person and role found on several pages: keep the first
  const seen = new Set<string>();
  const unique = people.filter((p) => {
    const k = `${p.name.toLowerCase()}|${p.role.toLowerCase()}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
  return done("ok", null, pages, unique);
}

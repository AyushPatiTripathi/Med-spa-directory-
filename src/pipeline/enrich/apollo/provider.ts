import type { Candidate, EnrichmentProvider, EnrichOutcome, Target, Tier } from "../provider";
import { ApolloClient } from "./client";

/** Titles worth keeping from a search: people who own or lead the business. Stored exactly as Apollo states them. */
export const OWNERISH = /\b(owner|co-?owner|founder|co-?founder|ceo|chief executive|president|proprietor|partner|principal|managing (?:director|partner))\b/i;

type SearchPerson = { id?: string; first_name?: string | null; last_name?: string | null; last_name_obfuscated?: string | null; title?: string | null };
type SearchResponse = { people?: SearchPerson[] };
type MatchResponse = { person?: { id?: string; email?: string | null; email_status?: string | null; title?: string | null } | null; match_confidence?: string | null };

const realEmail = (e: string | null | undefined) => (e && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) && !/not_unlocked|email_not/i.test(e) ? e.trim().toLowerCase() : null);
const cleanPart = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();

/**
 * Apollo, used the cheap way round:
 *  free  - POST mixed_people/api_search by the business's own domain and owner-type seniority. 0 credits per Apollo's docs.
 *          Returns names and titles, never emails.
 *  paid  - POST people/match with a person we already know (name + domain). At most 1 credit; only requested when an email is
 *          missing. We never ask for mobile numbers (+8 credits) or personal emails.
 * Nothing is guessed: a person is only a candidate when Apollo returns a first and a last name and an owner-type title.
 */
export class ApolloProvider implements EnrichmentProvider {
  readonly id = "apollo" as const;
  constructor(private client: ApolloClient) {}

  estimate(t: Target) {
    if (!t.domain) return { unreachable: t.website ? "website is a booking/link page, not the business's own domain" : "no website, so no domain to look up" };
    const needsSearch = t.missingOwner || (t.missingEmail && t.knownOwners.length === 0);
    return { freeCalls: needsSearch ? 1 : 0, paidCalls: t.missingEmail ? 1 : 0, maxCredits: t.missingEmail ? 1 : 0 };
  }

  async enrich(t: Target, tier: Tier): Promise<EnrichOutcome> {
    const out: EnrichOutcome = { candidates: [], calls: 0, stop: null, note: "" };
    if (!t.domain) { out.note = "no own domain"; return out; }

    if (tier === "free") {
      if (!(t.missingOwner || (t.missingEmail && t.knownOwners.length === 0))) { out.note = "nothing to search for"; return out; }
      const r = await this.client.call<SearchResponse>({
        method: "POST", endpoint: "mixed_people/api_search", businessId: t.businessId, maxCredits: 0,
        body: { q_organization_domains_list: [t.domain], person_seniorities: ["owner", "founder", "c_suite", "partner"], per_page: 10, page: 1 },
        creditsFor: () => 0, matched: (j) => (j.people?.length ?? 0) > 0,
      });
      out.calls++;
      if (!r.ok) return { ...out, stop: r.kind === "refused" ? "refused" : r.kind === "budget" ? "budget" : r.kind === "rate_limit" ? "rate_limit" : null, note: r.message };
      let skipped = 0;
      for (const p of r.json.people ?? []) {
        const first = cleanPart(p.first_name), last = cleanPart(p.last_name), title = cleanPart(p.title);
        if (!first || !last || /[*•]/.test(last) || !title || !OWNERISH.test(title)) { skipped++; continue; } // never guess a name or a role
        out.candidates.push({ kind: "person", fullName: `${first} ${last}`, role: title, ref: `apollo:mixed_people/api_search:${p.id ?? "unknown"}` });
        if (out.candidates.length >= 3) break;
      }
      out.note = `${r.json.people?.length ?? 0} returned, ${out.candidates.length} kept${skipped ? `, ${skipped} skipped (no full name or not an owner-type title)` : ""}`;
      return out;
    }

    // paid tier: one email lookup for the best-known owner
    if (!t.missingEmail) { out.note = "email already present"; return out; }
    const who = t.knownOwners.find((p) => p.fullName.trim().split(/\s+/).length >= 2);
    if (!who) { out.note = "no known owner name to look up"; return out; }
    const [first, ...rest] = who.fullName.trim().split(/\s+/);
    const r = await this.client.call<MatchResponse>({
      method: "POST", endpoint: "people/match", businessId: t.businessId, maxCredits: 1,
      body: { first_name: first, last_name: rest.join(" "), domain: t.domain }, // no reveal_personal_emails, no reveal_phone_number
      // documented: charged when credit-consuming data is found; we count 1 whenever a person came back, which can only over-count
      creditsFor: (j) => (j.person && j.match_confidence !== "none" ? 1 : 0),
      refFor: (j) => j.person?.id ?? null, matched: (j) => !!j.person && j.match_confidence !== "none",
    });
    out.calls++;
    if (!r.ok) return { ...out, stop: r.kind === "refused" ? "refused" : r.kind === "budget" ? "budget" : r.kind === "rate_limit" ? "rate_limit" : null, note: r.message };
    const email = realEmail(r.json.person?.email);
    if (email) out.candidates.push({ kind: "email", value: email, forPerson: who.fullName, ref: `apollo:people/match:${r.json.person?.id ?? "unknown"}#${r.json.person?.email_status ?? "status-unknown"}` });
    out.note = email ? `email found (${r.json.person?.email_status ?? "status unknown"})` : `no email returned (match ${r.json.match_confidence ?? "unknown"})`;
    return out;
  }
}
export type { Candidate };

/**
 * Enrichment providers fill gaps (an owner's name, an email) that the open data and the business's own website did not.
 * A provider turns one business into *candidate values*; nothing here writes to the database. Candidates are applied by
 * apply.ts, which only ever adds values tagged with the provider as their source, as unverified, through recordObservation
 * (so a manual value is never overwritten and a differing value becomes a suggestion). Other sources can be added later as
 * further implementations, each under its own terms.
 */
export type Target = {
  businessId: number;
  name: string;
  website: string | null;
  domain: string | null; // the business's OWN domain; null for booking/link pages and for no website
  missingOwner: boolean;
  missingEmail: boolean;
  confidence: number | null; // Overture confidence, best across its places
  /** people already known (any source) with an owner-type role: usable to look up an email without a search */
  knownOwners: { fullName: string; role: string }[];
};

export type Candidate =
  | { kind: "person"; fullName: string; role: string; ref: string } // role exactly as the provider states it
  | { kind: "email"; value: string; forPerson: string | null; ref: string };

/** "free" tier: calls that cost no credits. "paid" tier: calls that can cost credits (each one is checked against the budget). */
export type Tier = "free" | "paid";

export type Stop = "budget" | "refused" | "rate_limit" | null;
export type EnrichOutcome = { candidates: Candidate[]; calls: number; stop: Stop; note: string };

export interface EnrichmentProvider {
  readonly id: "apollo";
  /** What this target would cost if enriched. No network. null = cannot be enriched by this provider (and why). */
  estimate(t: Target): { freeCalls: number; paidCalls: number; maxCredits: number } | { unreachable: string };
  enrich(t: Target, tier: Tier): Promise<EnrichOutcome>;
}

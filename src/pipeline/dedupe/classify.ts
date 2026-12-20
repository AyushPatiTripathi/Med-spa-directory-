import { brandTokens, nameSimilarity } from "@/lib/normalize";

export type DedupeNode = {
  id: number;
  name: string;
  locality: string | null;
  domain: string | null; // own domain only (platform hosts are null)
  phones: string[]; // E.164
  addrKey: string | null;
  createdBy: "pipeline" | "manual";
  businessType: string;
  matchReason: "category" | "name" | "both" | null;
  hasWebsite: boolean;
  confidence: number | null;
  closed: boolean;
};

export type Evidence = { sameAddr: boolean; sameDomain: boolean; samePhone: boolean; sim: number };
export type PairDecision =
  | { action: "merge"; reason: "domain" | "phone" | "name_address"; score: number; sameLocation: boolean }
  | { action: "review"; reason: "domain" | "phone" | "name_address"; score: number }
  | { action: "none" };

/** Name similarity at or above which two names count as the same business. */
export const STRONG = 0.85;
/** Name similarity at or above which a shared address/phone/domain makes names plausibly the same. */
export const WEAK = 0.5;

export function evidence(a: DedupeNode, b: DedupeNode): Evidence {
  return {
    sameAddr: a.addrKey !== null && a.addrKey === b.addrKey,
    sameDomain: a.domain !== null && a.domain === b.domain,
    samePhone: a.phones.some((p) => b.phones.includes(p)),
    sim: nameSimilarity(a.name, b.name, a.locality, b.locality),
  };
}

/**
 * Decision for one pair. Only high-confidence pairs merge; everything uncertain goes to review.
 *  merge  : same address + same-brand name; same address + shared domain/phone + similar name;
 *           same domain + same-brand name at different addresses (a multi-location business).
 *  review : same domain or phone with different names; similar name at the same address;
 *           same phone at a different address; any pair involving a manual record or different types.
 */
export function decidePair(a: DedupeNode, b: DedupeNode): PairDecision {
  const e = evidence(a, b);
  if (!e.sameAddr && !e.sameDomain && !e.samePhone) return { action: "none" };

  const reason: "domain" | "phone" | "name_address" = e.sameAddr && e.sim >= WEAK && !(e.sameDomain || e.samePhone)
    ? "name_address"
    : e.sameDomain
      ? "domain"
      : e.samePhone
        ? "phone"
        : "name_address";

  let want: "merge" | "review" | "none" = "none";
  if (e.sameAddr) {
    if (e.sim >= STRONG) want = "merge";
    else if ((e.sameDomain || e.samePhone) && e.sim >= WEAK) want = "merge";
    else if (e.sim > 0 || e.sameDomain || e.samePhone) want = "review"; // any shared distinctive word at one address
  } else if (e.sameDomain) {
    want = e.sim >= STRONG ? "merge" : "review";
  } else if (e.samePhone) {
    want = "review";
  }
  if (want === "none") return { action: "none" };

  // never auto-merge manual records or records of different classes
  if (want === "merge" && (a.createdBy === "manual" || b.createdBy === "manual" || a.businessType !== b.businessType)) want = "review";

  return want === "merge"
    ? { action: "merge", reason, score: e.sim, sameLocation: e.sameAddr }
    : { action: "review", reason, score: e.sim };
}

/** Which node of a merged cluster survives: has a website, matched by category, open, higher confidence, lowest id. */
export function pickCanonical(nodes: DedupeNode[]): DedupeNode {
  const rank = (n: DedupeNode) =>
    [
      n.createdBy === "manual" ? 1 : 0,
      n.hasWebsite ? 1 : 0,
      n.matchReason === "both" ? 3 : n.matchReason === "category" ? 2 : n.matchReason === "name" ? 1 : 0,
      n.closed ? 0 : 1,
      n.confidence ?? 0,
    ];
  return [...nodes].sort((x, y) => {
    const rx = rank(x);
    const ry = rank(y);
    for (let i = 0; i < rx.length; i++) if (rx[i] !== ry[i]) return ry[i]! - rx[i]!;
    return x.id - y.id;
  })[0]!;
}

/**
 * Domains that look like a shared platform rather than one business's own site:
 * shared by >= minGroup businesses, but no brand word is common to at least half of them.
 * (A chain shares its brand word; a booking or payments vendor does not.)
 */
export function detectSharedDomains(nodes: DedupeNode[], minGroup = 5): Set<string> {
  const byDomain = new Map<string, DedupeNode[]>();
  for (const n of nodes) if (n.domain) byDomain.set(n.domain, [...(byDomain.get(n.domain) ?? []), n]);
  const out = new Set<string>();
  for (const [domain, group] of byDomain) {
    if (group.length < minGroup) continue;
    const freq = new Map<string, number>();
    for (const n of group) for (const t of brandTokens(n.name, n.locality)) freq.set(t, (freq.get(t) ?? 0) + 1);
    const top = Math.max(0, ...freq.values());
    if (top / group.length < 0.5) out.add(domain);
  }
  return out;
}

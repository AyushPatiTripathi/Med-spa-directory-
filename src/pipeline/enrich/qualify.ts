import { sql } from "drizzle-orm";
import type { createDb } from "@/db/client";
import { CP, PE } from "@/lib/visible";
import type { EnrichmentProvider, Target } from "./provider";

type Db = ReturnType<typeof createDb>["db"];

const OWNER_SQL = "(owner|founder)"; // what counts as "has an owner" (same as the dashboard)
const LOOKUP_SQL = "(owner|co-?owner|founder|co-?founder|ceo|chief executive|president|proprietor|partner|principal)"; // who we may look an email up for

/**
 * Qualifying businesses: canonical, visible, relevant (med_spa or surgery_with_med_spa), and missing an owner or an email.
 * Ranked by Overture confidence (best across its places), then website present, then id. Deterministic.
 */
export async function qualifying(db: Db, o: { limit?: number } = {}): Promise<Target[]> {
  const r = await db.execute<{ id: number; name: string; website: string | null; domain: string | null; confidence: number | null; has_owner: boolean; has_email: boolean; owners: { fullName: string; role: string }[] }>(sql.raw(`
    WITH canon AS (
      SELECT b.id, b.name, b.website, b.domain FROM businesses b
      WHERE b.merged_into_id IS NULL AND NOT b.is_hidden AND b.business_type IN ('med_spa', 'surgery_with_med_spa')
        AND b.name !~* '\\y(academy|school|college|institute|training)\\y' -- training providers are not asked about; a person decides
    ), eff AS (
      SELECT c.id AS cid, l.id AS lid, l.overture_id FROM canon c
      JOIN businesses m ON coalesce(m.merged_into_id, m.id) = c.id
      JOIN locations l ON l.business_id = m.id AND l.merged_into_id IS NULL
    ), conf AS (
      SELECT eff.cid, max(oc.confidence) AS confidence FROM eff JOIN overture_candidates oc ON oc.overture_id = eff.overture_id GROUP BY eff.cid
    ), emails AS (
      SELECT DISTINCT eff.cid FROM eff JOIN ${CP} cp ON cp.location_id = eff.lid AND cp.type = 'email'
    ), owners AS (
      SELECT c.id AS cid, bool_or(p.role ~* '${OWNER_SQL}') AS has_owner,
             coalesce(json_agg(json_build_object('fullName', p.full_name, 'role', p.role) ORDER BY p.id) FILTER (WHERE p.role ~* '${LOOKUP_SQL}'), '[]'::json) AS owners
      FROM canon c JOIN businesses m ON coalesce(m.merged_into_id, m.id) = c.id JOIN ${PE} p ON p.business_id = m.id GROUP BY c.id
    )
    SELECT c.id, c.name, c.website, c.domain, conf.confidence,
           coalesce(owners.has_owner, false) AS has_owner, (emails.cid IS NOT NULL) AS has_email, coalesce(owners.owners, '[]'::json) AS owners
    FROM canon c LEFT JOIN conf ON conf.cid = c.id LEFT JOIN emails ON emails.cid = c.id LEFT JOIN owners ON owners.cid = c.id
    WHERE NOT coalesce(owners.has_owner, false) OR emails.cid IS NULL
    ORDER BY conf.confidence DESC NULLS LAST, (c.website IS NOT NULL) DESC, c.id
    ${o.limit ? `LIMIT ${Math.floor(o.limit)}` : ""}`));
  return r.rows.map((x) => ({
    businessId: x.id, name: x.name, website: x.website, domain: x.domain, confidence: x.confidence,
    missingOwner: !x.has_owner, missingEmail: !x.has_email, knownOwners: x.owners,
  }));
}

export type Plan = {
  qualifying: number; missingOwnerOnly: number; missingEmailOnly: number; missingBoth: number;
  reachable: number; unreachable: { noWebsite: number; bookingOrLinkPage: number };
  pass1: { businesses: number; calls: number; credits: 0 };
  pass2: { businessesAtMost: number; maxCredits: number; ownerAlreadyKnown: number; needSearchFirst: number };
  confidence: { withValue: number; without: number; min: number | null; max: number | null };
  budget: { budget: number; spent: number; remaining: number };
  secondsAtOurPace: number;
  order: { rank: number; id: number; name: string; confidence: number | null; website: boolean; missing: string; reachable: boolean }[];
};

/** The dry run. No network, no writes. */
export function buildPlan(targets: Target[], provider: EnrichmentProvider, budget: { budget: number; spent: number }, o: { minIntervalMs?: number; sample?: number; searched?: Set<number>; matched?: Set<number> } = {}): Plan {
  const p: Plan = {
    qualifying: targets.length, missingOwnerOnly: 0, missingEmailOnly: 0, missingBoth: 0, reachable: 0, unreachable: { noWebsite: 0, bookingOrLinkPage: 0 },
    pass1: { businesses: 0, calls: 0, credits: 0 }, pass2: { businessesAtMost: 0, maxCredits: 0, ownerAlreadyKnown: 0, needSearchFirst: 0 },
    confidence: { withValue: 0, without: 0, min: null, max: null }, budget: { ...budget, remaining: Math.max(0, budget.budget - budget.spent) }, secondsAtOurPace: 0, order: [],
  };
  let calls = 0;
  targets.forEach((t, i) => {
    if (t.missingOwner && t.missingEmail) p.missingBoth++; else if (t.missingOwner) p.missingOwnerOnly++; else p.missingEmailOnly++;
    if (t.confidence === null) p.confidence.without++; else {
      p.confidence.withValue++;
      p.confidence.min = p.confidence.min === null ? t.confidence : Math.min(p.confidence.min, t.confidence);
      p.confidence.max = p.confidence.max === null ? t.confidence : Math.max(p.confidence.max, t.confidence);
    }
    const e = provider.estimate(t);
    if ("unreachable" in e) {
      if (t.website) p.unreachable.bookingOrLinkPage++; else p.unreachable.noWebsite++;
    } else {
      p.reachable++;
      if (e.freeCalls && !o.searched?.has(t.businessId)) { p.pass1.businesses++; p.pass1.calls++; calls++; }
      if (e.paidCalls && !o.matched?.has(t.businessId)) {
        p.pass2.businessesAtMost++; p.pass2.maxCredits += e.maxCredits; calls++;
        if (t.knownOwners.length) p.pass2.ownerAlreadyKnown++; else p.pass2.needSearchFirst++;
      }
    }
    if (i < (o.sample ?? 15)) p.order.push({ rank: i + 1, id: t.businessId, name: t.name, confidence: t.confidence, website: !!t.website, reachable: !("unreachable" in e), missing: [t.missingOwner && "owner", t.missingEmail && "email"].filter(Boolean).join(" + ") });
  });
  p.secondsAtOurPace = Math.round((calls * (o.minIntervalMs ?? 1200)) / 1000);
  return p;
}

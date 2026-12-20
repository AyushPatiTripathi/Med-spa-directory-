import type { createDb } from "@/db/client";
import { applyCandidates } from "./apply";
import type { Ledger } from "./ledger";
import type { EnrichmentProvider, Stop, Target } from "./provider";
import { qualifying } from "./qualify";

type Db = ReturnType<typeof createDb>["db"];

export type RunSummary = {
  pass1: { tried: number; peopleAdded: number }; pass2: { tried: number; emailsAdded: number };
  stoppedBy: Stop; message: string; creditsThisRun: number; callsThisRun: number;
};

/**
 * A spending run (only started after the user approves the dry-run numbers).
 * Cheapest call first: pass 1 makes the zero-credit searches for every qualifying business in rank order; pass 2 then spends
 * credits on email lookups, best-ranked first, until the budget is reached. Safe to run twice: businesses already called
 * (per the ledger) are skipped. A refusal, a long rate limit or the budget stops the whole run.
 */
export async function runEnrichment(db: Db, o: { provider: EnrichmentProvider; ledger: Ledger; limit?: number; log?: (m: string) => void; shouldStop?: () => boolean }): Promise<RunSummary> {
  const log = o.log ?? (() => {});
  const sum: RunSummary = { pass1: { tried: 0, peopleAdded: 0 }, pass2: { tried: 0, emailsAdded: 0 }, stoppedBy: null, message: "", creditsThisRun: 0, callsThisRun: 0 };
  const before = await o.ledger.spent();
  const finish = async (): Promise<RunSummary> => { sum.creditsThisRun = (await o.ledger.spent()) - before; return sum; };

  const searched = await o.ledger.alreadyCalled("mixed_people/api_search");
  let targets = await qualifying(db, { limit: o.limit });
  for (const t of targets) {
    if (o.shouldStop?.()) { sum.message = "stopped by request"; return finish(); }
    const e = o.provider.estimate(t);
    if ("unreachable" in e || !e.freeCalls || searched.has(t.businessId)) continue;
    const out = await o.provider.enrich(t, "free");
    sum.pass1.tried++; sum.callsThisRun += out.calls;
    const r = await applyCandidates(db, t.businessId, out.candidates);
    sum.pass1.peopleAdded += r.people;
    log(`#${t.businessId} ${t.name.slice(0, 36)}: ${out.note}`);
    if (out.stop) { sum.stoppedBy = out.stop; sum.message = out.note; return finish(); }
  }

  // people found in pass 1 are now in the database: reload so pass 2 can look their emails up
  const matched = await o.ledger.alreadyCalled("people/match");
  targets = await qualifying(db, { limit: o.limit });
  for (const t of targets as Target[]) {
    if (o.shouldStop?.()) { sum.message = "stopped by request"; return finish(); }
    if (!t.domain || !t.missingEmail || !t.knownOwners.length || matched.has(t.businessId)) continue;
    const out = await o.provider.enrich(t, "paid");
    sum.pass2.tried++; sum.callsThisRun += out.calls;
    const r = await applyCandidates(db, t.businessId, out.candidates);
    sum.pass2.emailsAdded += r.emails;
    log(`#${t.businessId} ${t.name.slice(0, 36)}: ${out.note}`);
    if (out.stop) { sum.stoppedBy = out.stop; sum.message = out.note; return finish(); }
  }
  sum.message = "finished";
  return finish();
}

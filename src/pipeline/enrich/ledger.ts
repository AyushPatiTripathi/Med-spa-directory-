import { eq, sql } from "drizzle-orm";
import type { createDb } from "@/db/client";
import { apolloLedger } from "@/db/schema";

type Db = ReturnType<typeof createDb>["db"];

export type LedgerRow = { businessId: number | null; endpoint: string; creditsUsed: number; outcome: "ok" | "no_match" | "rate_limited" | "refused" | "error"; httpStatus: number | null; ref?: string | null };

/**
 * The credit ledger and the hard budget. The budget (APOLLO_CREDIT_BUDGET) caps the ledger total across ALL runs, not per run.
 * Calls are made one at a time, so the ledger is exact enough to stop before the budget is exceeded:
 * a paid call is only allowed when (spent + the most that call can cost) fits in the budget.
 */
export class Ledger {
  constructor(private db: Db, readonly budget: number) {}

  static budgetFromEnv(): number {
    const n = Number(process.env.APOLLO_CREDIT_BUDGET);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; // unset or 0 = no paid call is ever made
  }

  async spent(): Promise<number> {
    const [r] = await this.db.select({ n: sql<number>`coalesce(sum(${apolloLedger.creditsUsed}), 0)::int` }).from(apolloLedger);
    return r?.n ?? 0;
  }
  async remaining(): Promise<number> {
    return Math.max(0, this.budget - (await this.spent()));
  }
  /** Zero-credit calls are always allowed. */
  async canSpend(maxCredits: number): Promise<boolean> {
    return maxCredits <= 0 || (await this.remaining()) >= maxCredits;
  }
  async record(row: LedgerRow): Promise<void> {
    await this.db.insert(apolloLedger).values({ ...row, ref: row.ref ?? null });
  }
  /** Businesses that already had this endpoint called with a usable answer, so a re-run never repeats a call. */
  async alreadyCalled(endpoint: string): Promise<Set<number>> {
    const r = await this.db.execute<{ business_id: number }>(sql`SELECT DISTINCT business_id FROM apollo_ledger WHERE endpoint = ${endpoint} AND outcome IN ('ok', 'no_match') AND business_id IS NOT NULL`);
    return new Set(r.rows.map((x) => x.business_id));
  }
  async summary() {
    const r = await this.db.execute<{ endpoint: string; calls: number; credits: number }>(sql`SELECT endpoint, count(*)::int AS calls, coalesce(sum(credits_used), 0)::int AS credits FROM apollo_ledger GROUP BY 1 ORDER BY 1`);
    return r.rows;
  }
  async forBusiness(businessId: number) {
    return this.db.select().from(apolloLedger).where(eq(apolloLedger.businessId, businessId));
  }
}

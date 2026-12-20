import "dotenv/config";
import { eq } from "drizzle-orm";
import { createDb } from "@/db/client";
import { businesses } from "@/db/schema";
import { ownDomain } from "@/lib/normalize";

/**
 * Recomputes businesses.domain from businesses.website with the current platform list.
 * Only touches pipeline-created rows. Run after changing PLATFORM_DOMAINS: npx tsx scripts/refresh-domains.ts
 */
const { db, pool } = createDb("direct");
let changed = 0;
for (const b of await db.select().from(businesses).where(eq(businesses.createdBy, "pipeline"))) {
  const d = ownDomain(b.website);
  if (d !== b.domain) {
    await db.update(businesses).set({ domain: d }).where(eq(businesses.id, b.id));
    changed++;
  }
}
await pool.end();
console.log(JSON.stringify({ domainsChanged: changed }));

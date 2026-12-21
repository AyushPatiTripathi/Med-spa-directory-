/**
 * Hide businesses whose own website has been hijacked or is spam: a gambling-spam name (SLOT GACOR, TOTO TOGEL, ...)
 * or an Indonesian/Vietnamese street address. Nothing is deleted; each business is hidden with a saved reason
 * (field "hidden_reason") and can be restored from its page.
 *
 *   npx tsx scripts/hide-spam-domains.ts            # list what would be hidden
 *   npx tsx scripts/hide-spam-domains.ts --apply    # hide them
 */
import "dotenv/config";
import { createDb } from "@/db/client";
import { sql } from "drizzle-orm";
import { setHidden } from "@/lib/manual";

const SPAM_NAME = "(toto|slot|gacor|judi|warung|odds|togel|casino|poker|goldbet|gamstop|pragmatic|maxwin|bet[0-9]{2,})";
const FOREIGN_ADDR = "((^|[ ,])(jl\\.|jalan)\\s|vi[eệ]t nam|h[oồ] ch[ií] minh|ph[uư][oờ]ng|qu[aậ]n \\d|nguy[eễ]n|[ĐđƠơƯư])";

async function main() {
  const apply = process.argv.includes("--apply");
  const { db, pool } = createDb("direct");
  const rows = await db.execute<{ id: number; name: string; website: string | null; evidence: string; kind: string }>(sql.raw(`
    SELECT b.id, b.name, b.website, n.value AS evidence, 'spam name' AS kind
    FROM field_sources n JOIN businesses b ON b.id = n.entity_id
    WHERE n.entity_type = 'business' AND n.field = 'name' AND n.source = 'website' AND n.is_current
      AND n.value ~* '${SPAM_NAME}' AND NOT b.is_hidden AND b.merged_into_id IS NULL
    UNION
    SELECT b.id, b.name, b.website, a.value, 'foreign address'
    FROM field_sources a JOIN locations l ON l.id = a.entity_id JOIN businesses b ON b.id = l.business_id
    WHERE a.entity_type = 'location' AND a.field = 'address_line' AND a.source = 'website' AND a.is_current
      AND a.value ~* '${FOREIGN_ADDR}' AND NOT b.is_hidden AND b.merged_into_id IS NULL
    ORDER BY 1`));
  const seen = new Set<number>();
  for (const r of rows.rows) {
    const dup = seen.has(r.id);
    seen.add(r.id);
    console.log(`${String(r.id).padStart(5)}  ${r.name}  |  ${r.kind}: ${r.evidence.slice(0, 60)}  |  ${r.website}${dup ? "  (also matched above)" : ""}`);
  }
  console.log(`\n${seen.size} businesses ${apply ? "being hidden" : "would be hidden (dry run; pass --apply)"}`);
  if (apply) {
    const byId = new Map<number, string[]>();
    for (const r of rows.rows) byId.set(r.id, [...(byId.get(r.id) ?? []), `${r.kind}: "${r.evidence.slice(0, 80)}"`]);
    for (const [id, ev] of byId) {
      const r = await setHidden(db, "business", id, true, `Hijacked or spam website (${ev.join("; ")}) found by the 2026-12 Texas crawl. Hidden, not deleted; restore from the business page if the business is real and the site is fixed.`);
      if (!("ok" in r) || !r.ok) console.log(`  could not hide ${id}`);
    }
  }
  await pool.end();
}
main().catch((e) => { console.error(e); process.exit(1); });

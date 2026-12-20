import { exportRows } from "@/lib/queries";
import { parseFilters } from "@/components/ui";

export const dynamic = "force-dynamic";

const cell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : String(v);
  // neutralise spreadsheet formula injection, then quote
  // (E.164 phone lists such as "+15125550100; +15125550101" are plain data and stay untouched)
  const isPhones = /^\+\d{6,15}(; \+\d{6,15})*$/.test(s);
  const safe = !isPhones && /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** CSV of the filtered list. Same query as the screen. Apollo-only contact values are excluded unless ?includeApollo=1. */
export async function GET(req: Request) {
  const sp = Object.fromEntries(new URL(req.url).searchParams.entries());
  const f = parseFilters(sp);
  const rows = await exportRows(f, sp.includeApollo === "1");
  const cols = ["id", "name", "business_type", "type_reason", "website", "domain", "cities", "locations", "statuses", "phones", "emails"] as const;
  const body = [cols.join(","), ...rows.map((r) => cols.map((c) => cell((r as Record<string, unknown>)[c])).join(","))].join("\n");
  return new Response(body + "\n", {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="med-spas.csv"' },
  });
}

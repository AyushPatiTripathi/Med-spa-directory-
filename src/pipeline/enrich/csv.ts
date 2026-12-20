import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { sql } from "drizzle-orm";
import type { createDb } from "@/db/client";
import { normalizeEmail } from "@/lib/normalize";
import { applyCandidates } from "./apply";
import type { Candidate, Target } from "./provider";

type Db = ReturnType<typeof createDb>["db"];

/**
 * Fallback when the Apollo API is refused: export the qualifying businesses, look them up in Apollo's own app by hand,
 * and import the results. Imported values get exactly the same treatment as API ones (source apollo, unverified, additive).
 */
const q = (v: unknown) => { const s = v === null || v === undefined ? "" : String(v); return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; };
const esc = (v: unknown) => { const s = q(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

export async function exportTargets(db: Db, targets: Target[], path: string) {
  const ids = targets.map((t) => t.businessId);
  const where = ids.length ? await db.execute<{ id: number; city: string | null; state: string | null }>(sql`
    SELECT b.id, min(c.name) AS city, min(st.code) AS state FROM businesses b
    JOIN locations l ON l.business_id = b.id AND l.merged_into_id IS NULL LEFT JOIN regions c ON c.id = l.city_id LEFT JOIN regions st ON st.id = c.parent_id
    WHERE b.id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)}) GROUP BY b.id`) : { rows: [] };
  const w = new Map(where.rows.map((r) => [r.id, r]));
  const head = ["business_id", "name", "website", "domain", "city", "state", "missing", "first_name", "last_name", "title", "email"];
  const lines = [head.join(",")];
  for (const t of targets) {
    const p = w.get(t.businessId);
    lines.push([t.businessId, t.name, t.website, t.domain, p?.city, p?.state, [t.missingOwner && "owner", t.missingEmail && "email"].filter(Boolean).join("+"), "", "", "", ""].map(esc).join(","));
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join("\n") + "\n");
  return targets.length;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ""; let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQ) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else inQ = false; } else cell += ch; }
    else if (ch === '"') inQ = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); cell = ""; if (row.some((c) => c !== "")) rows.push(row); row = []; }
    else cell += ch;
  }
  row.push(cell); if (row.some((c) => c !== "")) rows.push(row);
  return rows;
}

export type ImportResult = { rows: number; people: number; emails: number; skipped: { line: number; why: string }[] };

/** Columns used: business_id, first_name, last_name, title, email. Anything missing stays empty. */
export async function importCsv(db: Db, path: string): Promise<ImportResult> {
  const [head, ...body] = parseCsv(readFileSync(path, "utf8"));
  const col = (n: string) => head?.indexOf(n) ?? -1;
  const [iId, iF, iL, iT, iE] = ["business_id", "first_name", "last_name", "title", "email"].map(col) as [number, number, number, number, number];
  if (iId < 0) throw new Error("The CSV needs a business_id column");
  const res: ImportResult = { rows: 0, people: 0, emails: 0, skipped: [] };
  const ref = `apollo:csv:${basename(path)}`;
  for (const [n, r] of body.entries()) {
    const line = n + 2, id = Number(r[iId]);
    if (!Number.isInteger(id)) { res.skipped.push({ line, why: "business_id is not a number" }); continue; }
    const first = (r[iF] ?? "").trim(), last = (r[iL] ?? "").trim(), title = (r[iT] ?? "").trim(), emailRaw = (r[iE] ?? "").trim();
    const c: Candidate[] = [];
    if (first && last && title) c.push({ kind: "person", fullName: `${first} ${last}`, role: title, ref });
    else if (first || last || title) res.skipped.push({ line, why: "person needs first name, last name and title; not saved" });
    if (emailRaw) {
      const e = normalizeEmail(emailRaw);
      if (e) c.push({ kind: "email", value: e, forPerson: first && last ? `${first} ${last}` : null, ref });
      else res.skipped.push({ line, why: `"${emailRaw}" is not a valid email` });
    }
    if (!c.length) continue;
    res.rows++;
    const a = await applyCandidates(db, id, c);
    res.people += a.people; res.emails += a.emails;
    for (const s of a.skipped) res.skipped.push({ line, why: s });
  }
  return res;
}

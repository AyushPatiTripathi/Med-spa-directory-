import Link from "next/link";
import { reviewCounts, STATUSES, TYPES, type BusinessRow, type Filters } from "@/lib/queries";

export const typeLabel: Record<string, string> = {
  med_spa: "Med spa",
  surgery_with_med_spa: "Surgery + med spa",
  not_relevant: "Not relevant",
  unknown: "Unknown",
};

const typeColor: Record<string, string> = {
  med_spa: "bg-emerald-100 text-emerald-800",
  surgery_with_med_spa: "bg-sky-100 text-sky-800",
  not_relevant: "bg-neutral-200 text-neutral-700",
  unknown: "bg-amber-100 text-amber-800",
};

export function TypeBadge({ type }: { type: string }) {
  return <span className={`rounded px-2 py-0.5 text-xs font-medium ${typeColor[type] ?? "bg-neutral-100"}`}>{typeLabel[type] ?? type}</span>;
}

const fieldColor: Record<string, string> = {
  confirmed: "bg-emerald-100 text-emerald-800",
  conflicting: "bg-red-100 text-red-800",
  unverified: "bg-amber-100 text-amber-800",
  manual: "bg-violet-100 text-violet-800",
};
export function StatusBadge({ status }: { status: string }) {
  return <span className={`rounded px-2 py-0.5 text-xs font-medium ${fieldColor[status] ?? "bg-neutral-100"}`}>{status}</span>;
}

export async function Nav() {
  const link = "px-3 py-2 text-sm hover:bg-neutral-100 rounded";
  const c = await reviewCounts();
  const review = c.duplicates + c.suggestions + c.types + c.conflicts + c.websites;
  return (
    <nav className="border-b border-neutral-200 bg-white">
      <div className="mx-auto flex max-w-6xl items-center gap-1 px-4 py-2">
        <Link href="/" className="mr-4 font-semibold">Med Spa Directory</Link>
        <Link className={link} href="/">Dashboard</Link>
        <Link className={link} href="/browse">Browse</Link>
        <Link className={link} href="/businesses">All businesses</Link>
        <Link className={link} href="/review">Review{review ? <span className="ml-1 rounded bg-amber-100 px-1.5 text-xs text-amber-800">{review.toLocaleString()}</span> : null}</Link>
        <Link className={link} href="/jobs">Jobs</Link>
        <Link className={`${link} ml-auto border border-neutral-300`} href="/add">+ Add business</Link>
      </div>
    </nav>
  );
}

/** Result of the last action, carried in the URL (?error= / ?note=). */
export function Notice({ sp }: { sp: Record<string, string | string[] | undefined> }) {
  const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const error = one(sp.error), note = one(sp.note);
  if (!error && !note) return null;
  return (
    <div className={`mb-4 rounded border px-3 py-2 text-sm ${error ? "border-red-200 bg-red-50 text-red-800" : "border-emerald-200 bg-emerald-50 text-emerald-800"}`} role="status">
      {error ?? note}
    </div>
  );
}

export const btn = "rounded border border-neutral-300 px-2 py-1 text-xs hover:bg-neutral-100";
export const btnPrimary = "rounded bg-neutral-900 px-2 py-1 text-xs text-white hover:bg-neutral-700";
export const input = "rounded border border-neutral-300 px-2 py-1 text-sm";

export function Page({ title, crumbs, children }: { title: string; crumbs?: { href?: string; label: string }[]; children: React.ReactNode }) {
  return (
    <>
      <Nav />
      <main className="mx-auto max-w-6xl px-4 py-6">
        {crumbs && (
          <div className="mb-2 text-sm text-neutral-500">
            {crumbs.map((c, i) => (
              <span key={i}>
                {i > 0 && " / "}
                {c.href ? <Link className="underline" href={c.href}>{c.label}</Link> : c.label}
              </span>
            ))}
          </div>
        )}
        <h1 className="mb-4 text-2xl font-semibold">{title}</h1>
        {children}
      </main>
    </>
  );
}

export function qs(f: Filters, extra: Record<string, string | number | undefined> = {}) {
  const p = new URLSearchParams();
  const set = (k: string, v: unknown) => v !== undefined && v !== "" && v !== false && p.set(k, String(v === true ? "1" : v));
  set("q", f.q);
  set("type", f.type && f.type !== "relevant" ? f.type : undefined);
  set("status", f.status);
  set("hasEmail", f.hasEmail);
  set("hasOwner", f.hasOwner);
  set("country", f.country);
  set("state", f.state);
  set("city", f.city);
  for (const [k, v] of Object.entries(extra)) set(k, v);
  const s = p.toString();
  return s ? `?${s}` : "";
}

export function parseFilters(sp: Record<string, string | string[] | undefined>, fixed: Partial<Filters> = {}): Filters {
  const one = (k: string) => (Array.isArray(sp[k]) ? sp[k]![0] : (sp[k] as string | undefined));
  return {
    q: one("q") || undefined,
    type: one("type") || undefined,
    status: one("status") || undefined,
    hasEmail: one("hasEmail") === "1",
    hasOwner: one("hasOwner") === "1",
    country: one("country") || undefined,
    state: one("state") || undefined,
    city: one("city") || undefined,
    page: Number(one("page") ?? 1) || 1,
    ...fixed,
  };
}

/** GET form: filters live in the URL so lists are linkable and exportable. */
export function FilterForm({ f, action, hidden = {} }: { f: Filters; action: string; hidden?: Record<string, string> }) {
  const input = "rounded border border-neutral-300 px-2 py-1 text-sm";
  return (
    <form action={action} className="mb-4 flex flex-wrap items-end gap-3 rounded border border-neutral-200 bg-neutral-50 p-3">
      {Object.entries(hidden).map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
      <label className="text-xs text-neutral-600">Search<br /><input name="q" defaultValue={f.q} placeholder="name or domain" className={input} /></label>
      <label className="text-xs text-neutral-600">Type<br />
        <select name="type" defaultValue={f.type ?? "relevant"} className={input}>
          <option value="relevant">Relevant + unknown</option>
          <option value="all">All (incl. not relevant)</option>
          {TYPES.map((t) => <option key={t} value={t}>{typeLabel[t]}</option>)}
        </select>
      </label>
      <label className="text-xs text-neutral-600">Location status<br />
        <select name="status" defaultValue={f.status ?? ""} className={input}>
          <option value="">Any</option>
          {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
      </label>
      <label className="flex items-center gap-1 text-sm"><input type="checkbox" name="hasEmail" value="1" defaultChecked={f.hasEmail} /> Has email</label>
      <label className="flex items-center gap-1 text-sm"><input type="checkbox" name="hasOwner" value="1" defaultChecked={f.hasOwner} /> Has owner</label>
      <button className="rounded bg-neutral-900 px-3 py-1.5 text-sm text-white">Apply</button>
      <Link href={action} className="text-sm text-neutral-500 underline">Reset</Link>
    </form>
  );
}

export function BusinessTable({ rows }: { rows: BusinessRow[] }) {
  if (!rows.length) return <p className="text-neutral-500">No businesses match these filters.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="border-b border-neutral-300 text-xs uppercase text-neutral-500">
          <tr><th className="py-2 pr-3">Name</th><th className="pr-3">Type</th><th className="pr-3">City</th><th className="pr-3">Loc.</th><th className="pr-3">Status</th><th className="pr-3">Phone</th><th className="pr-3">Email</th><th>Website</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-neutral-100 align-top">
              <td className="py-2 pr-3"><Link className="font-medium underline" href={`/business/${r.id}`}>{r.name}</Link></td>
              <td className="pr-3"><TypeBadge type={r.business_type} /></td>
              <td className="pr-3">{r.cities}</td>
              <td className="pr-3">{r.locations}</td>
              <td className="pr-3 text-xs">{r.statuses}</td>
              <td className="pr-3">{r.has_phone ? "yes" : <span className="text-neutral-400">-</span>}</td>
              <td className="pr-3">{r.has_email ? "yes" : <span className="text-neutral-400">-</span>}</td>
              <td className="max-w-48 truncate">{r.website ? <a className="underline" href={r.website} rel="noreferrer noopener" target="_blank">{r.domain ?? r.website}</a> : <span className="text-neutral-400">none</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Pager({ f, page, pages, total, base }: { f: Filters; page: number; pages: number; total: number; base: string }) {
  return (
    <div className="mt-4 flex items-center gap-3 text-sm">
      <span>{total.toLocaleString()} businesses</span>
      {page > 1 && <Link className="underline" href={`${base}${qs(f, { page: page - 1 })}`}>Prev</Link>}
      <span className="text-neutral-500">Page {page} of {pages}</span>
      {page < pages && <Link className="underline" href={`${base}${qs(f, { page: page + 1 })}`}>Next</Link>}
      <a className="ml-auto underline" href={`/api/export${qs(f)}`}>Download CSV of this filtered list</a>
    </div>
  );
}

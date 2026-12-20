import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { businessDetail } from "@/lib/queries";
import { Page, StatusBadge, TypeBadge } from "@/components/ui";

export const dynamic = "force-dynamic";

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
const date = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : s(v));

export default async function BusinessPage({ params }: { params: Promise<{ id: string }> }) {
  const { id: raw } = await params;
  const id = Number(raw);
  if (!Number.isInteger(id)) notFound();
  const d = await businessDetail(id);
  if (!d) notFound();
  if (d.canon) redirect(`/business/${d.canon.id}`); // a merged-away record shows its canonical business

  const { biz, merged, locs: allLocs, contacts, people, socials, obs, dupes } = d;
  const locs = allLocs.filter((l) => l.merged_into_id === null); // places; duplicate records of a place sit under it
  const dupRecords = (lid: unknown) => allLocs.filter((l) => l.merged_into_id === lid);
  const th = "py-1.5 pr-3 text-left text-xs font-medium uppercase text-neutral-500";
  const td = "py-1.5 pr-3 align-top";
  const h2 = "mb-2 mt-8 text-lg font-semibold";

  const obsFor = (type: string, ids: number[]) => obs.filter((o) => o.entity_type === type && ids.includes(o.entity_id as number));
  const labelFor = (o: Row) => {
    if (o.entity_type === "business") return "business";
    if (o.entity_type === "location") {
      const l = locs.find((x) => x.id === o.entity_id);
      return `location: ${s(l?.address_line) ?? `#${o.entity_id}`}`;
    }
    if (o.entity_type === "contact_point") {
      const c = contacts.find((x) => x.id === o.entity_id);
      return `${s(c?.type) ?? "contact"}`;
    }
    return String(o.entity_type);
  };
  const allObs = [
    ...obsFor("business", [id, ...merged.map((m) => m.id)]),
    ...obsFor("location", allLocs.map((l) => l.id as number)),
    ...obsFor("contact_point", contacts.map((c) => c.id as number)),
    ...obsFor("person", people.map((p) => p.id as number)),
  ];

  return (
    <Page title={String(biz.name)} crumbs={[{ href: "/businesses", label: "Businesses" }, { label: String(biz.name) }]}>
      <div className="flex flex-wrap items-center gap-3">
        <TypeBadge type={String(biz.business_type)} />
        {biz.is_hidden ? <span className="rounded bg-neutral-800 px-2 py-0.5 text-xs text-white">hidden</span> : null}
        {s(biz.website) ? <a className="text-sm underline" href={String(biz.website)} rel="noreferrer noopener" target="_blank">{String(biz.website)}</a> : <span className="text-sm text-neutral-500">no website</span>}
      </div>
      {s(biz.type_reason) && <p className="mt-2 text-sm text-neutral-600">Why this type: {String(biz.type_reason)}</p>}
      <p className="mt-1 text-xs text-neutral-400">Editing in place arrives in Milestone 5; values here are read-only.</p>

      <h2 className={h2}>Locations ({locs.length}){allLocs.length !== locs.length ? <span className="ml-2 text-xs font-normal text-neutral-500">{allLocs.length - locs.length} duplicate record(s) of the same place collapsed</span> : null}</h2>
      <table className="w-full text-sm">
        <thead><tr><th className={th}>Address</th><th className={th}>City</th><th className={th}>Status</th><th className={th}>Phone</th><th className={th}>Email</th><th className={th}>Record</th></tr></thead>
        <tbody>
          {locs.map((l) => {
            const cs = contacts.filter((c) => c.shown_location_id === l.id);
            const list = (t: string) => cs.filter((c) => c.type === t).map((c) => String(c.value));
            return (
              <tr key={String(l.id)} className="border-t border-neutral-100">
                <td className={td}>{s(l.address_line) ?? <span className="text-neutral-400">-</span>}{s(l.postal_code) ? `, ${l.postal_code}` : ""}</td>
                <td className={td}>{s(l.city_name)}{s(l.state_code) ? `, ${l.state_code}` : ""}</td>
                <td className={td}>{String(l.status)}</td>
                <td className={td}>{list("phone").join(", ") || <span className="text-neutral-400">-</span>}</td>
                <td className={td}>{list("email").join(", ") || <span className="text-neutral-400">-</span>}</td>
                <td className={`${td} text-xs text-neutral-500`}>
                  {l.record_id === id ? "this record" : <Link className="underline" href={`/business/${l.record_id}`}>{String(l.record_name)}</Link>}
                  {dupRecords(l.id).length > 0 && <div>+ {dupRecords(l.id).length} duplicate record(s) of this place: {dupRecords(l.id).map((x) => String(x.record_name)).join("; ")}</div>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <h2 className={h2}>People ({people.length})</h2>
      {people.length ? (
        <ul className="text-sm">{people.map((p) => <li key={String(p.id)}>{String(p.full_name)} <span className="text-neutral-500">- {s(p.role) ?? "role not stated"}</span></li>)}</ul>
      ) : <p className="text-sm text-neutral-500">None found yet. Missing means empty; the crawler (Milestone 4) fills this from the business's own website.</p>}

      <h2 className={h2}>Social links ({socials.length})</h2>
      {socials.length ? (
        <ul className="text-sm">{socials.map((x) => <li key={String(x.id)}>{String(x.platform)}: <a className="underline" href={String(x.url)} rel="noreferrer noopener" target="_blank">{String(x.url)}</a></li>)}</ul>
      ) : <p className="text-sm text-neutral-500">None. Links are only saved when found on the business's own website.</p>}

      {merged.length > 0 && (
        <>
          <h2 className={h2}>Merged records ({merged.length})</h2>
          <p className="mb-1 text-xs text-neutral-500">These records were merged into this business. Nothing was deleted; a merge can be reversed.</p>
          <ul className="text-sm">{merged.map((m) => <li key={m.id}>#{m.id} {m.name}</li>)}</ul>
        </>
      )}

      {dupes.length > 0 && (
        <>
          <h2 className={h2}>Possible duplicates awaiting review ({dupes.length})</h2>
          <ul className="text-sm">{dupes.map((x) => <li key={String(x.id)}><Link className="underline" href={`/business/${x.other_id}`}>{String(x.other_name)}</Link> <span className="text-neutral-500">({String(x.reason)}, score {x.score === null ? "-" : Number(x.score).toFixed(2)})</span></li>)}</ul>
        </>
      )}

      <h2 className={h2}>Every value, with its source</h2>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr><th className={th}>Applies to</th><th className={th}>Field</th><th className={th}>Value</th><th className={th}>Status</th><th className={th}>Source</th><th className={th}>Source URL / ref</th><th className={th}>Seen</th></tr></thead>
          <tbody>
            {allObs.map((o) => (
              <tr key={String(o.id)} className={`border-t border-neutral-100 ${o.is_current ? "" : "text-neutral-400"}`}>
                <td className={td}>{labelFor(o)}</td>
                <td className={td}>{String(o.field)}</td>
                <td className={td}>{s(o.value) ?? <span className="text-neutral-400">empty</span>}</td>
                <td className={td}><StatusBadge status={String(o.status)} />{o.locked ? " 🔒" : ""}{o.is_current ? "" : " (superseded)"}</td>
                <td className={td}>{String(o.source)}</td>
                <td className={`${td} max-w-64 truncate text-xs`}>{s(o.source_url) ?? "-"}</td>
                <td className={`${td} tabular-nums`}>{date(o.observed_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Page>
  );
}

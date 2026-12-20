import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { addContactAction, addPersonAction, addSocialAction, decideSuggestion, setHiddenAction, unmergeAction } from "@/app/actions";
import { Editable } from "@/components/edit";
import { btn, btnPrimary, input, Notice, Page, StatusBadge, TypeBadge, typeLabel } from "@/components/ui";
import { businessDetail } from "@/lib/queries";

export const dynamic = "force-dynamic";

type Row = Record<string, unknown>;
const s = (v: unknown) => (v === null || v === undefined || v === "" ? null : String(v));
const date = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : s(v));

export default async function BusinessPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { id: raw } = await params;
  const sp = await searchParams;
  const id = Number(raw);
  if (!Number.isInteger(id)) notFound();
  const d = await businessDetail(id);
  if (!d) notFound();
  if (d.canon) redirect(`/business/${d.canon.id}`); // a merged-away record shows its canonical business

  const { biz, merged, locs: allLocs, contacts, people, socials, obs, dupes, suggestions, hidden } = d;
  const here = `/business/${id}`;
  const locked = (type: string, eid: unknown, field: string) => obs.some((o) => o.entity_type === type && o.entity_id === eid && o.field === field && o.is_current && o.locked);
  const TYPE_OPTS = (["unknown", "med_spa", "surgery_with_med_spa", "not_relevant"] as const).map((t) => ({ value: t, label: typeLabel[t] ?? t }));
  const STATUS_OPTS = (["unknown", "open", "closed", "no_website", "dead_website", "needs_website"] as const).map((t) => ({ value: t, label: t }));
  const hideForm = (entityType: string, entityId: unknown, hide: boolean) => (
    <form action={setHiddenAction} className="inline">
      <input type="hidden" name="entityType" value={entityType} /><input type="hidden" name="entityId" value={String(entityId)} />
      <input type="hidden" name="hidden" value={String(hide)} /><input type="hidden" name="back" value={here} />
      <button className="text-xs text-neutral-500 underline">{hide ? "hide" : "restore"}</button>
    </form>
  );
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
      <Notice sp={sp} />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
        <span className="text-neutral-500">Name</span><Editable entityType="business" entityId={id} field="name" value={String(biz.name)} back={here} locked={locked("business", id, "name")} />
        <span className="text-neutral-500">Type</span><span className="inline-flex items-center gap-2"><TypeBadge type={String(biz.business_type)} /><Editable entityType="business" entityId={id} field="business_type" value={String(biz.business_type)} options={TYPE_OPTS} back={here} locked={locked("business", id, "business_type")} /></span>
        <span className="text-neutral-500">Website</span><Editable entityType="business" entityId={id} field="website" value={s(biz.website)} placeholder="no website" back={here} locked={locked("business", id, "website")} />
        {s(biz.website) && <a className="text-xs underline" href={String(biz.website)} rel="noreferrer noopener" target="_blank">open</a>}
        {biz.is_hidden ? <span className="rounded bg-neutral-800 px-2 py-0.5 text-xs text-white">hidden</span> : null}
        <span className="ml-auto">{hideForm("business", id, !biz.is_hidden)}</span>
      </div>
      {s(biz.type_reason) && <p className="mt-2 text-sm text-neutral-600">Why this type: {String(biz.type_reason)}</p>}
      {biz.created_by === "manual" && <p className="mt-1 text-xs text-violet-700">Added by hand.</p>}
      <p className="mt-1 text-xs text-neutral-400">Values set by hand (🔒) are locked: crawls and imports cannot overwrite them. A different scraped value appears below as a suggestion.</p>

      {suggestions.length > 0 && (
        <>
          <h2 className={h2}>Suggestions ({suggestions.length})</h2>
          <table className="w-full text-sm"><tbody>{suggestions.map((x) => (
            <tr key={x.id} className="border-t border-neutral-100">
              <td className={td}>{x.entity_type}.{x.field}</td>
              <td className={td}>yours: <b>{x.current_value ?? "empty"}</b></td>
              <td className={td}>scraped: <b>{x.suggested ?? "empty"}</b> <span className="text-xs text-neutral-500">({x.source}{x.source_url ? ` · ${x.source_url}` : ""})</span></td>
              <td className={`${td} whitespace-nowrap`}>
                {(["accept", "reject"] as const).map((dec) => (
                  <form key={dec} action={decideSuggestion} className="mr-1 inline"><input type="hidden" name="suggestionId" value={x.id} /><input type="hidden" name="decision" value={dec} /><input type="hidden" name="back" value={here} /><button className={dec === "accept" ? btnPrimary : btn}>{dec === "accept" ? "Accept" : "Reject"}</button></form>
                ))}
              </td>
            </tr>))}</tbody></table>
        </>
      )}

      <h2 className={h2}>Locations ({locs.length}){allLocs.length !== locs.length ? <span className="ml-2 text-xs font-normal text-neutral-500">{allLocs.length - locs.length} duplicate record(s) of the same place collapsed</span> : null}</h2>
      <table className="w-full text-sm">
        <thead><tr><th className={th}>Address</th><th className={th}>City</th><th className={th}>Status</th><th className={th}>Phone</th><th className={th}>Email</th><th className={th}>Record</th></tr></thead>
        <tbody>
          {locs.map((l) => {
            const cs = contacts.filter((c) => c.shown_location_id === l.id);
            const list = (t: string) => cs.filter((c) => c.type === t);
            const contactCell = (t: "phone" | "email") => (
              <>
                {list(t).map((c) => (
                  <div key={String(c.id)} className="flex items-baseline gap-2"><Editable entityType="contact_point" entityId={c.id as number} field="value" value={String(c.value)} back={here} locked={locked("contact_point", c.id, "value")} />{hideForm("contact_point", c.id, true)}</div>
                ))}
                {list(t).length === 0 && <span className="text-neutral-400">-</span>}
                <details><summary className="cursor-pointer text-xs text-neutral-500 underline">add</summary>
                  <form action={addContactAction} className="mt-1 flex gap-1"><input type="hidden" name="locationId" value={String(l.id)} /><input type="hidden" name="type" value={t} /><input type="hidden" name="back" value={here} /><input name="value" className={`${input} w-44`} placeholder={t === "phone" ? "(512) 555-0100" : "name@example.com"} /><button className={btnPrimary}>Add</button></form>
                </details>
              </>
            );
            return (
              <tr key={String(l.id)} className="border-t border-neutral-100">
                <td className={td}>
                  <Editable entityType="location" entityId={l.id as number} field="address_line" value={s(l.address_line)} back={here} locked={locked("location", l.id, "address_line")} />
                  <div className="mt-0.5 text-xs text-neutral-500">ZIP/postcode: <Editable entityType="location" entityId={l.id as number} field="postal_code" value={s(l.postal_code)} back={here} locked={locked("location", l.id, "postal_code")} /></div>
                </td>
                <td className={td}>{s(l.city_name)}{s(l.state_code) ? `, ${l.state_code}` : ""}</td>
                <td className={td}><Editable entityType="location" entityId={l.id as number} field="status" value={String(l.status)} options={STATUS_OPTS} back={here} locked={locked("location", l.id, "status")} /></td>
                <td className={td}>{contactCell("phone")}</td>
                <td className={td}>{contactCell("email")}</td>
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
        <ul className="text-sm">{people.map((p) => (
          <li key={String(p.id)} className="flex flex-wrap items-baseline gap-2 py-0.5">
            <Editable entityType="person" entityId={p.id as number} field="full_name" value={String(p.full_name)} back={here} locked={locked("person", p.id, "full_name")} />
            <span className="text-neutral-500">-</span>
            <Editable entityType="person" entityId={p.id as number} field="role" value={s(p.role)} placeholder="role not stated" back={here} locked={locked("person", p.id, "role")} />
            {hideForm("person", p.id, true)}
          </li>))}</ul>
      ) : <p className="text-sm text-neutral-500">None found. Missing means empty; names come only from the business&apos;s own website or from you.</p>}
      <details className="mt-2"><summary className="cursor-pointer text-sm underline">Add a person</summary>
        <form action={addPersonAction} className="mt-1 flex flex-wrap gap-2"><input type="hidden" name="businessId" value={id} /><input type="hidden" name="back" value={here} />
          <input name="fullName" required placeholder="Full name" className={input} /><input name="role" placeholder="Role, exactly as stated (e.g. Owner)" className={`${input} w-72`} /><button className={btnPrimary}>Add</button></form>
      </details>

      <h2 className={h2}>Social links ({socials.length})</h2>
      {socials.length ? (
        <ul className="text-sm">{socials.map((x) => <li key={String(x.id)}>{String(x.platform)}: <a className="underline" href={String(x.url)} rel="noreferrer noopener" target="_blank">{String(x.url)}</a> {hideForm("social_link", x.id, true)}</li>)}</ul>
      ) : <p className="text-sm text-neutral-500">None. Links are only saved when found on the business&apos;s own website, or added by you.</p>}
      <details className="mt-2"><summary className="cursor-pointer text-sm underline">Add a link</summary>
        <form action={addSocialAction} className="mt-1 flex flex-wrap gap-2"><input type="hidden" name="businessId" value={id} /><input type="hidden" name="back" value={here} />
          <input name="platform" placeholder="instagram, facebook..." className={input} /><input name="url" required placeholder="https://..." className={`${input} w-72`} /><button className={btnPrimary}>Add</button></form>
      </details>

      {(hidden.contacts.length + hidden.people.length + hidden.socials.length) > 0 && (
        <>
          <h2 className={h2}>Hidden by hand</h2>
          <ul className="text-sm">
            {hidden.contacts.map((c) => <li key={`c${c.id}`}>{c.type}: {c.value} {hideForm("contact_point", c.id, false)}</li>)}
            {hidden.people.map((p) => <li key={`p${p.id}`}>{p.full_name} - {p.role || "role not stated"} {hideForm("person", p.id, false)}</li>)}
            {hidden.socials.map((x) => <li key={`s${x.id}`}>{x.platform}: {x.url} {hideForm("social_link", x.id, false)}</li>)}
          </ul>
        </>
      )}

      {merged.length > 0 && (
        <>
          <h2 className={h2}>Merged records ({merged.length})</h2>
          <p className="mb-1 text-xs text-neutral-500">These records were merged into this business. Nothing was deleted; a merge can be reversed.</p>
          <ul className="text-sm">{merged.map((m) => (
            <li key={m.id} className="py-0.5">#{m.id} {m.name}{" "}
              <form action={unmergeAction} className="inline"><input type="hidden" name="businessId" value={m.id} /><input type="hidden" name="back" value={here} /><button className={btn}>Undo merge</button></form>
            </li>))}</ul>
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

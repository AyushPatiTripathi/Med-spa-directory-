import Link from "next/link";
import { decideDuplicate, decideSuggestion, setTypeAction, setWebsiteAction } from "@/app/actions";
import { btn, btnPrimary, input, Notice, Page, StatusBadge, TypeBadge, typeLabel } from "@/components/ui";
import { reviewConflicts, reviewCounts, reviewDuplicates, reviewSuggestions, reviewUnknownTypes, reviewWebsites, type DupSide, type ReviewTab } from "@/lib/queries";

export const dynamic = "force-dynamic";
const SIZE = 25;
const TABS: { key: ReviewTab; label: string; help: string }[] = [
  { key: "duplicates", label: "Possible duplicates", help: "Pairs the dedupe stage was not sure about. Nothing here was merged automatically. A merge can be reversed from the business page." },
  { key: "suggestions", label: "Suggestions", help: "A scraped value that differs from a value you set by hand. Your value stays; accept only if the scraped one is better." },
  { key: "types", label: "Unknown type", help: "The classifier could not decide (for example an individual practitioner, or a site with too little text). Setting a type here locks it." },
  { key: "conflicts", label: "Conflicts", help: "The website disagrees with the record. Open the business to correct the value by hand." },
  { key: "websites", label: "Needs a website", help: "The stored website is a booking or link page, or is dead. Paste the real website; the next crawl will verify it. No domain is ever guessed." },
];

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function Side({ s }: { s: DupSide }) {
  return (
    <div className="min-w-0 flex-1 rounded border border-neutral-200 p-3 text-sm">
      <Link className="font-medium underline" href={`/business/${s.id}`}>{s.name}</Link> <TypeBadge type={s.type} />
      {s.created_by === "manual" && <span className="ml-1 text-xs text-violet-700">added by hand</span>}
      <div className="mt-1 break-words text-neutral-600">{s.website ?? <span className="text-neutral-400">no website</span>}</div>
      <div className="mt-1 text-neutral-600">{s.places ?? <span className="text-neutral-400">no place</span>}</div>
      <div className="text-neutral-600">{s.phones ?? <span className="text-neutral-400">no phone</span>}</div>
    </div>
  );
}

export default async function ReviewPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const tab = (TABS.find((t) => t.key === one(sp.tab))?.key ?? "duplicates") as ReviewTab;
  const page = Math.max(1, Number(one(sp.page)) || 1);
  const counts = await reviewCounts();
  const total = counts[tab];
  const pages = Math.max(1, Math.ceil(total / SIZE));
  const offset = (page - 1) * SIZE;
  const here = `/review?tab=${tab}&page=${page}`;
  const th = "py-1.5 pr-3 text-left text-xs font-medium uppercase text-neutral-500";
  const td = "py-2 pr-3 align-top";
  const back = <input type="hidden" name="back" value={here} />;

  return (
    <Page title="Review queue">
      <Notice sp={sp} />
      <div className="mb-3 flex flex-wrap gap-2">
        {TABS.map((t) => (
          <Link key={t.key} href={`/review?tab=${t.key}`} className={`rounded border px-3 py-1.5 text-sm ${t.key === tab ? "border-neutral-900 bg-neutral-900 text-white" : "border-neutral-300 hover:bg-neutral-100"}`}>
            {t.label} <span className="ml-1 tabular-nums opacity-70">{counts[t.key].toLocaleString()}</span>
          </Link>
        ))}
      </div>
      <p className="mb-4 text-sm text-neutral-600">{TABS.find((t) => t.key === tab)!.help}</p>

      {tab === "duplicates" && (await reviewDuplicates(SIZE, offset)).map((d) => (
        <div key={d.id} className="mb-4">
          <div className="mb-1 text-xs text-neutral-500">Matched on <b>{d.reason.replace("_", " + ")}</b>, score {d.score === null ? "-" : d.score.toFixed(2)}</div>
          <div className="flex gap-3"><Side s={d.a} /><Side s={d.b} /></div>
          <div className="mt-2 flex flex-wrap gap-2">
            {(["merge_into_a", "merge_into_b", "keep_separate"] as const).map((dec) => (
              <form key={dec} action={decideDuplicate}>
                <input type="hidden" name="candidateId" value={d.id} /><input type="hidden" name="decision" value={dec} />{back}
                <button className={dec === "keep_separate" ? btn : btnPrimary}>{dec === "merge_into_a" ? `Merge into “${d.a.name.slice(0, 28)}”` : dec === "merge_into_b" ? `Merge into “${d.b.name.slice(0, 28)}”` : "Keep separate"}</button>
              </form>
            ))}
          </div>
        </div>
      ))}

      {tab === "suggestions" && (
        <table className="w-full text-sm"><thead><tr><th className={th}>Business</th><th className={th}>Field</th><th className={th}>Your value (locked)</th><th className={th}>Scraped value</th><th className={th}>Source</th><th /></tr></thead>
          <tbody>{(await reviewSuggestions(SIZE, offset)).map((x) => (
            <tr key={x.id} className="border-t border-neutral-100">
              <td className={td}>{x.business_id ? <Link className="underline" href={`/business/${x.business_id}`}>{x.business_name}</Link> : "-"}</td>
              <td className={td}>{x.entity_type}.{x.field}</td>
              <td className={td}>{x.current_value ?? <span className="text-neutral-400">empty</span>}</td>
              <td className={td}>{x.suggested ?? <span className="text-neutral-400">empty</span>}</td>
              <td className={`${td} max-w-56 truncate text-xs`}>{x.source}{x.source_url ? ` · ${x.source_url}` : ""}</td>
              <td className={`${td} whitespace-nowrap`}>
                {(["accept", "reject"] as const).map((dec) => (
                  <form key={dec} action={decideSuggestion} className="mr-1 inline">
                    <input type="hidden" name="suggestionId" value={x.id} /><input type="hidden" name="decision" value={dec} />{back}
                    <button className={dec === "accept" ? btnPrimary : btn}>{dec === "accept" ? "Accept" : "Reject"}</button>
                  </form>
                ))}
              </td>
            </tr>))}</tbody></table>
      )}

      {tab === "types" && (
        <table className="w-full text-sm"><thead><tr><th className={th}>Business</th><th className={th}>Where</th><th className={th}>Why it is unknown</th><th className={th}>Set type</th></tr></thead>
          <tbody>{(await reviewUnknownTypes(SIZE, offset)).map((x) => (
            <tr key={x.id} className="border-t border-neutral-100">
              <td className={td}><Link className="underline" href={`/business/${x.id}`}>{x.name}</Link>{x.website && <div className="max-w-56 truncate text-xs text-neutral-500">{x.website}</div>}</td>
              <td className={td}>{x.city}{x.state ? `, ${x.state}` : ""}</td>
              <td className={`${td} max-w-sm text-xs text-neutral-600`}>{x.type_reason}</td>
              <td className={`${td} whitespace-nowrap`}>
                {(["med_spa", "surgery_with_med_spa", "not_relevant"] as const).map((t) => (
                  <form key={t} action={setTypeAction} className="mr-1 inline">
                    <input type="hidden" name="businessId" value={x.id} /><input type="hidden" name="type" value={t} />{back}
                    <button className={btn}>{typeLabel[t]}</button>
                  </form>
                ))}
              </td>
            </tr>))}</tbody></table>
      )}

      {tab === "conflicts" && (
        <table className="w-full text-sm"><thead><tr><th className={th}>Business</th><th className={th}>Field</th><th className={th}>Record says</th><th className={th}>Website says</th></tr></thead>
          <tbody>{(await reviewConflicts(SIZE, offset)).map((x, i) => (
            <tr key={i} className="border-t border-neutral-100">
              <td className={td}>{x.business_id ? <Link className="underline" href={`/business/${x.business_id}`}>{x.business_name}</Link> : "-"}</td>
              <td className={td}>{x.entity_type}.{x.field} <StatusBadge status="conflicting" /></td>
              <td className={td}>{x.record_value ?? "-"} <span className="text-xs text-neutral-500">({x.record_source})</span></td>
              <td className={td}>{x.site_value ?? <span className="text-neutral-400">-</span>}{x.site_url && <div className="max-w-56 truncate text-xs text-neutral-500">{x.site_url}</div>}</td>
            </tr>))}</tbody></table>
      )}

      {tab === "websites" && (
        <table className="w-full text-sm"><thead><tr><th className={th}>Business</th><th className={th}>Where</th><th className={th}>Status</th><th className={th}>Stored website</th><th className={th}>Real website</th></tr></thead>
          <tbody>{(await reviewWebsites(SIZE, offset)).map((x) => (
            <tr key={x.id} className="border-t border-neutral-100">
              <td className={td}><Link className="underline" href={`/business/${x.id}`}>{x.name}</Link></td>
              <td className={td}>{x.city}{x.state ? `, ${x.state}` : ""}</td>
              <td className={td}>{x.status}</td>
              <td className={`${td} max-w-56 truncate text-xs`}>{x.website ?? "-"}</td>
              <td className={td}>
                <form action={setWebsiteAction} className="flex gap-1">
                  <input type="hidden" name="businessId" value={x.id} />{back}
                  <input name="website" placeholder="https://..." className={`${input} w-52`} />
                  <button className={btnPrimary}>Save</button>
                </form>
              </td>
            </tr>))}</tbody></table>
      )}

      {total === 0 && <p className="text-sm text-neutral-500">Nothing to review here.</p>}
      {pages > 1 && (
        <div className="mt-4 flex items-center gap-3 text-sm">
          {page > 1 && <Link className="underline" href={`/review?tab=${tab}&page=${page - 1}`}>Previous</Link>}
          <span className="text-neutral-500">Page {page} of {pages}</span>
          {page < pages && <Link className="underline" href={`/review?tab=${tab}&page=${page + 1}`}>Next</Link>}
        </div>
      )}
    </Page>
  );
}

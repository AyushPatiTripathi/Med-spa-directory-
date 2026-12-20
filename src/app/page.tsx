import Link from "next/link";
import { dashboard } from "@/lib/queries";
import { Page, typeLabel } from "@/components/ui";

export const dynamic = "force-dynamic";

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "-");

export default async function Dashboard() {
  const { t, byType, byStatus, jobs } = await dashboard();
  const cov = [
    ["Website", t.with_website],
    ["Address", t.with_address],
    ["Phone", t.with_phone],
    ["Email", t.with_email],
    ["Owner / founder", t.with_owner],
  ] as const;
  const card = "rounded border border-neutral-200 p-4";
  return (
    <Page title="Dashboard">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className={card}><div className="text-2xl font-semibold">{t.businesses?.toLocaleString()}</div><div className="text-sm text-neutral-500">businesses (after merges)</div></div>
        <div className={card}><div className="text-2xl font-semibold">{t.relevant?.toLocaleString()}</div><div className="text-sm text-neutral-500">excluding not relevant</div></div>
        <div className={card}><div className="text-2xl font-semibold">{t.locations?.toLocaleString()}</div><div className="text-sm text-neutral-500">distinct places ({t.location_records?.toLocaleString()} location records)</div></div>
        <div className={card}><div className="text-2xl font-semibold">{t.merged_away?.toLocaleString()}</div><div className="text-sm text-neutral-500">records merged into another</div></div>
      </div>

      <h2 className="mb-2 mt-8 text-lg font-semibold">Coverage (relevant businesses)</h2>
      <table className="w-full max-w-md text-sm">
        <tbody>
          {cov.map(([label, n]) => (
            <tr key={label} className="border-b border-neutral-100">
              <td className="py-1.5">{label}</td>
              <td className="text-right tabular-nums">{n?.toLocaleString()}</td>
              <td className="w-16 text-right tabular-nums text-neutral-500">{pct(n ?? 0, t.relevant ?? 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-1 text-xs text-neutral-500">Owner coverage is zero until the crawl and people stages run (Milestone 4).</p>

      <div className="mt-8 grid gap-8 md:grid-cols-2">
        <div>
          <h2 className="mb-2 text-lg font-semibold">By type</h2>
          <table className="w-full text-sm"><tbody>
            {byType.map((r) => <tr key={r.business_type} className="border-b border-neutral-100"><td className="py-1.5">{typeLabel[r.business_type] ?? r.business_type}</td><td className="text-right tabular-nums">{r.n.toLocaleString()}</td></tr>)}
          </tbody></table>
        </div>
        <div>
          <h2 className="mb-2 text-lg font-semibold">Location status</h2>
          <table className="w-full text-sm"><tbody>
            {byStatus.map((r) => <tr key={r.status} className="border-b border-neutral-100"><td className="py-1.5">{r.status}</td><td className="text-right tabular-nums">{r.n.toLocaleString()}</td></tr>)}
          </tbody></table>
        </div>
      </div>

      <h2 className="mb-2 mt-8 text-lg font-semibold">Needs review</h2>
      <ul className="text-sm">
        <li><Link className="underline" href="/review?tab=duplicates">{t.review_duplicates?.toLocaleString()} possible duplicates</Link></li>
        <li><Link className="underline" href="/review?tab=types">{t.review_unknown?.toLocaleString()} businesses classified unknown</Link> <span className="text-neutral-500">(only those the classifier explained appear in the queue)</span></li>
        <li><Link className="underline" href="/review?tab=suggestions">{t.review_suggestions?.toLocaleString()} pending suggestions</Link></li>
      </ul>
      <p className="mt-1 text-xs text-neutral-500">The review queue itself is built in Milestone 5.</p>

      <h2 className="mb-2 mt-8 text-lg font-semibold">Jobs</h2>
      {jobs.length ? (
        <table className="w-full max-w-xl text-sm"><tbody>
          {jobs.map((j) => <tr key={j.id} className="border-b border-neutral-100"><td className="py-1.5">#{j.id} {j.stage}</td><td>{j.state}</td><td className="text-right tabular-nums">{j.done}/{j.total} ({j.failed} failed)</td></tr>)}
        </tbody></table>
      ) : (
        <p className="text-sm text-neutral-500">No jobs yet. Job controls arrive in Milestone 5; stages currently run from the command line.</p>
      )}
      <p className="mt-8 text-sm"><Link className="underline" href="/browse">Browse by country, state and city</Link></p>
    </Page>
  );
}

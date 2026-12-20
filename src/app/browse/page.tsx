import Link from "next/link";
import { countries } from "@/lib/queries";
import { Page } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function Browse() {
  const rows = await countries();
  return (
    <Page title="Browse" crumbs={[{ label: "Countries" }]}>
      {rows.length ? (
        <ul className="divide-y divide-neutral-100">
          {rows.map((r) => (
            <li key={r.id} className="flex justify-between py-2">
              <Link className="underline" href={`/browse/${r.country_code}`}>{r.name}</Link>
              <span className="tabular-nums text-neutral-500">{r.n.toLocaleString()}</span>
            </li>
          ))}
        </ul>
      ) : <p className="text-neutral-500">No data yet. Run the ingest and normalize stages.</p>}
    </Page>
  );
}

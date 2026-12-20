import Link from "next/link";
import { regionName, states } from "@/lib/queries";
import { Page } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function Country({ params }: { params: Promise<{ country: string }> }) {
  const { country } = await params;
  const [rows, names] = await Promise.all([states(country), regionName(country)]);
  return (
    <Page title={names.country ?? country.toUpperCase()} crumbs={[{ href: "/browse", label: "Countries" }, { label: names.country ?? country }]}>
      <ul className="divide-y divide-neutral-100">
        {rows.map((r) => (
          <li key={r.id} className="flex justify-between py-2">
            <Link className="underline" href={`/browse/${country}/${r.slug}`}>{r.name}</Link>
            <span className="tabular-nums text-neutral-500">{r.n.toLocaleString()}</span>
          </li>
        ))}
      </ul>
      {!rows.length && <p className="text-neutral-500">No states with data.</p>}
    </Page>
  );
}

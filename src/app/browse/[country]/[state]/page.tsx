import Link from "next/link";
import { cities, regionName } from "@/lib/queries";
import { Page } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function State({ params }: { params: Promise<{ country: string; state: string }> }) {
  const { country, state } = await params;
  const [rows, names] = await Promise.all([cities(country, state), regionName(country, state)]);
  const total = rows.reduce((a, r) => a + r.n, 0);
  return (
    <Page
      title={names.state ?? state}
      crumbs={[{ href: "/browse", label: "Countries" }, { href: `/browse/${country}`, label: names.country ?? country }, { label: names.state ?? state }]}
    >
      <p className="mb-3 text-sm">
        <Link className="underline" href={`/businesses?country=${country.toUpperCase()}&state=${state}`}>All {total.toLocaleString()}+ in {names.state} with search and filters</Link>
        <span className="text-neutral-500"> (a business with branches in several cities counts once per city below)</span>
      </p>
      <ul className="grid gap-x-8 md:grid-cols-2">
        {rows.map((r) => (
          <li key={r.id} className="flex justify-between border-b border-neutral-100 py-1.5">
            <Link className="underline" href={`/browse/${country}/${state}/${r.slug}`}>{r.name}</Link>
            <span className="tabular-nums text-neutral-500">{r.n.toLocaleString()}</span>
          </li>
        ))}
      </ul>
    </Page>
  );
}

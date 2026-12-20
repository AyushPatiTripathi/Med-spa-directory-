import { queryBusinesses, regionName } from "@/lib/queries";
import { BusinessTable, FilterForm, Page, Pager, parseFilters } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function City({
  params, searchParams,
}: { params: Promise<{ country: string; state: string; city: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { country, state, city } = await params;
  const f = parseFilters(await searchParams, { country: country.toUpperCase(), state, city });
  const [res, names] = await Promise.all([queryBusinesses(f), regionName(country, state, city)]);
  const base = `/browse/${country}/${state}/${city}`;
  return (
    <Page
      title={`${names.city ?? city}, ${names.state ?? state}`}
      crumbs={[
        { href: "/browse", label: "Countries" }, { href: `/browse/${country}`, label: names.country ?? country },
        { href: `/browse/${country}/${state}`, label: names.state ?? state }, { label: names.city ?? city },
      ]}
    >
      <FilterForm f={f} action={base} />
      <BusinessTable rows={res.rows} />
      <Pager f={f} page={res.page} pages={res.pages} total={res.total} base={base} />
    </Page>
  );
}

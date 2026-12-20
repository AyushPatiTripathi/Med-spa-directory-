import { queryBusinesses } from "@/lib/queries";
import { BusinessTable, FilterForm, Page, Pager, parseFilters } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function Businesses({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const f = parseFilters(await searchParams);
  const res = await queryBusinesses(f);
  const hidden: Record<string, string> = {};
  if (f.country) hidden.country = f.country;
  if (f.state) hidden.state = f.state;
  if (f.city) hidden.city = f.city;
  return (
    <Page title="All businesses" crumbs={[{ label: f.state ? `${f.country ?? ""} ${f.state}` : "All regions" }]}>
      <FilterForm f={f} action="/businesses" hidden={hidden} />
      <BusinessTable rows={res.rows} />
      <Pager f={f} page={res.page} pages={res.pages} total={res.total} base="/businesses" />
    </Page>
  );
}

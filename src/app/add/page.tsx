import Link from "next/link";
import { addBusinessAction } from "@/app/actions";
import { btnPrimary, input, Notice, Page, typeLabel } from "@/components/ui";
import { COUNTRY_NAMES, STATE_NAMES } from "@/pipeline/normalize/us-states";

export const dynamic = "force-dynamic";
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function AddPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const v = (k: string) => one(sp[k]);
  const similar = v("similar") ? v("similar").split("||").map((x) => { const i = x.indexOf(":"); return { id: x.slice(0, i), label: x.slice(i + 1) }; }) : [];
  const lab = "flex flex-col gap-1 text-sm";
  return (
    <Page title="Add a business">
      <Notice sp={sp} />
      <p className="mb-4 max-w-2xl text-sm text-neutral-600">
        Everything you enter is saved as set by hand and locked: crawls and imports can never overwrite it; a different scraped value shows up as a suggestion in the review queue.
        Leave a field empty if you do not know it. Nothing is filled in for you.
      </p>
      {similar.length > 0 && (
        <div className="mb-4 max-w-2xl rounded border border-amber-200 bg-amber-50 p-3 text-sm">
          Similar businesses already exist:
          <ul className="mt-1 list-disc pl-5">{similar.map((s) => <li key={s.id}><Link className="underline" href={`/business/${s.id}`}>{s.label}</Link></li>)}</ul>
          If yours is a different business, tick &ldquo;add anyway&rdquo; below and submit again.
        </div>
      )}
      <form action={addBusinessAction} className="grid max-w-2xl grid-cols-2 gap-4">
        <label className={`${lab} col-span-2`}>Name *<input name="name" required defaultValue={v("name")} className={input} /></label>
        <label className={lab}>Country and state / province / nation *
          <select name="region" defaultValue={v("region") || "US:TX"} className={input}>
            {Object.entries(STATE_NAMES).flatMap(([c, m]) => Object.entries(m).map(([code, name]) => <option key={`${c}${code}`} value={`${c}:${code}`}>{name} ({COUNTRY_NAMES[c] ?? c})</option>))}
          </select>
        </label>
        <label className={lab}>City *<input name="city" required defaultValue={v("city")} className={input} /></label>
        <label className={lab}>Type
          <select name="businessType" defaultValue={v("businessType") || "unknown"} className={input}>{(["unknown", "med_spa", "surgery_with_med_spa", "not_relevant"] as const).map((t) => <option key={t} value={t}>{typeLabel[t]}</option>)}</select>
        </label>
        <label className={`${lab} col-span-2`}>Street address<input name="addressLine" defaultValue={v("addressLine")} className={input} /></label>
        <label className={lab}>Postal code<input name="postalCode" defaultValue={v("postalCode")} className={input} /></label>
        <label className={lab}>Website<input name="website" defaultValue={v("website")} placeholder="https://" className={input} /></label>
        <label className={lab}>Phone<input name="phone" defaultValue={v("phone")} className={input} /></label>
        <label className={lab}>Email<input name="email" defaultValue={v("email")} className={input} /></label>
        <label className="col-span-2 text-sm"><input type="checkbox" name="allowDuplicate" /> Add anyway, even if a similar business exists</label>
        <div className="col-span-2"><button className={btnPrimary}>Add business</button></div>
      </form>
    </Page>
  );
}

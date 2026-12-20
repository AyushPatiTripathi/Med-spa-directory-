import { createJobAction, resumeJobAction, stopJobAction } from "@/app/actions";
import { btn, btnPrimary, input, Notice, Page, typeLabel } from "@/components/ui";
import { activeWorkerSeen, jobsList, stateOptions } from "@/lib/queries";

export const dynamic = "force-dynamic";

const when = (d: Date | null) => (d ? new Date(d).toISOString().replace("T", " ").slice(0, 16) : "-");
const stateColor: Record<string, string> = { queued: "bg-amber-100 text-amber-800", running: "bg-sky-100 text-sky-800", done: "bg-emerald-100 text-emerald-800", failed: "bg-red-100 text-red-800", cancelled: "bg-neutral-200 text-neutral-700" };

export default async function JobsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const [jobs, states, alive] = await Promise.all([jobsList(), stateOptions(), activeWorkerSeen()]);
  const th = "py-1.5 pr-3 text-left text-xs font-medium uppercase text-neutral-500";
  const td = "py-2 pr-3 align-top";
  const queued = jobs.filter((j) => j.state === "queued").length;
  return (
    <Page title="Jobs">
      <Notice sp={sp} />
      <p className="mb-4 text-sm text-neutral-600">
        A job crawls each business&apos;s own website once and, in the same pass, verifies its values, classifies it and looks for people.
        Jobs wait in the database; the <b>worker</b> runs them. Start it in a terminal with <code className="rounded bg-neutral-100 px-1">npm run worker</code> and leave it running.
        {queued > 0 && !alive && <span className="ml-1 font-medium text-amber-700">{queued} job(s) are queued and no worker has reported in recently.</span>}
      </p>

      <h2 className="mb-2 text-lg font-semibold">New crawl job</h2>
      <form action={createJobAction} className="mb-8 flex flex-wrap items-end gap-4 rounded border border-neutral-200 p-3 text-sm">
        <label className="flex flex-col gap-1">Region
          <select name="region" className={input} defaultValue="US:TX">
            {states.map((s) => <option key={`${s.country_code}${s.code}`} value={`${s.country_code}:${s.code}`}>{s.name} ({s.country_code}, {s.n} cities)</option>)}
          </select>
        </label>
        <fieldset className="flex flex-col gap-1"><legend className="mb-1">Types</legend>
          <div className="flex gap-3">{(["med_spa", "surgery_with_med_spa", "unknown"] as const).map((t) => <label key={t}><input type="checkbox" name="types" value={t} defaultChecked /> {typeLabel[t]}</label>)}</div>
        </fieldset>
        <label className="flex flex-col gap-1">Max businesses<input name="limit" type="number" min={1} max={50000} defaultValue={500} className={`${input} w-28`} /></label>
        <div className="flex flex-col gap-1">
          <label><input type="checkbox" name="onlyUncrawled" defaultChecked /> only businesses not crawled yet</label>
          <label><input type="checkbox" name="includeNoWebsite" /> include businesses without a website</label>
        </div>
        <button className={btnPrimary}>Queue job</button>
      </form>

      <h2 className="mb-2 text-lg font-semibold">Jobs</h2>
      <table className="w-full text-sm">
        <thead><tr><th className={th}>#</th><th className={th}>Stage</th><th className={th}>Region</th><th className={th}>State</th><th className={th}>Progress</th><th className={th}>Created</th><th className={th}>Worker</th><th /></tr></thead>
        <tbody>
          {jobs.map((j) => (
            <tr key={j.id} className="border-t border-neutral-100">
              <td className={`${td} tabular-nums`}>{j.id}</td>
              <td className={td}>{j.stage}</td>
              <td className={td}>{j.region ?? "-"}</td>
              <td className={td}><span className={`rounded px-2 py-0.5 text-xs font-medium ${stateColor[j.state] ?? ""}`}>{j.state}</span>{j.error && <div className="max-w-48 truncate text-xs text-red-700">{j.error}</div>}</td>
              <td className={`${td} tabular-nums`}>
                {j.done.toLocaleString()} / {j.total.toLocaleString()}{j.failed > 0 && <span className="ml-1 text-red-700">({j.failed} failed)</span>}
                <div className="mt-1 h-1.5 w-32 rounded bg-neutral-100"><div className="h-1.5 rounded bg-emerald-500" style={{ width: `${j.total ? Math.round((j.done / j.total) * 100) : 0}%` }} /></div>
              </td>
              <td className={`${td} text-xs tabular-nums`}>{when(j.created_at)}</td>
              <td className={`${td} text-xs text-neutral-500`}>{j.worker_id ?? "-"}{j.state === "running" && j.heartbeat_age !== null && <div>last seen {j.heartbeat_age}s ago</div>}</td>
              <td className={`${td} whitespace-nowrap`}>
                {(j.state === "queued" || j.state === "running") && (
                  <form action={stopJobAction} className="inline"><input type="hidden" name="jobId" value={j.id} /><input type="hidden" name="back" value="/jobs" /><button className={btn}>Stop</button></form>
                )}
                {(j.state === "cancelled" || j.state === "failed" || j.state === "done") && j.pending > 0 && (
                  <form action={resumeJobAction} className="inline"><input type="hidden" name="jobId" value={j.id} /><input type="hidden" name="retryFailed" value="false" /><input type="hidden" name="back" value="/jobs" /><button className={btn}>Resume</button></form>
                )}
                {(j.state === "failed" || (j.state === "done" && j.failed > 0)) && (
                  <form action={resumeJobAction} className="ml-1 inline"><input type="hidden" name="jobId" value={j.id} /><input type="hidden" name="retryFailed" value="true" /><input type="hidden" name="back" value="/jobs" /><button className={btn}>Retry failed</button></form>
                )}
              </td>
            </tr>
          ))}
          {jobs.length === 0 && <tr><td colSpan={8} className="py-4 text-neutral-500">No jobs yet.</td></tr>}
        </tbody>
      </table>
    </Page>
  );
}

import { editField } from "@/app/actions";
import { btnPrimary, input } from "@/components/ui";

/** A value with a small "edit" control. Manual values show a lock: the pipeline cannot overwrite them. */
export function Editable({ entityType, entityId, field, value, back, locked, options, placeholder }: {
  entityType: string; entityId: number; field: string; value: string | null; back: string; locked?: boolean;
  options?: { value: string; label: string }[]; placeholder?: string;
}) {
  return (
    <span className="inline-flex flex-wrap items-baseline gap-2">
      <span>{value || <span className="text-neutral-400">{placeholder ?? "-"}</span>}</span>
      {locked && <span title="Set by hand: locked against the pipeline" className="text-xs">🔒</span>}
      <details className="inline">
        <summary className="cursor-pointer text-xs text-neutral-500 underline">edit</summary>
        <form action={editField} className="mt-1 flex items-center gap-2">
          <input type="hidden" name="entityType" value={entityType} />
          <input type="hidden" name="entityId" value={entityId} />
          <input type="hidden" name="field" value={field} />
          <input type="hidden" name="back" value={back} />
          {options ? (
            <select name="value" defaultValue={value ?? ""} className={input}>{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
          ) : (
            <input name="value" defaultValue={value ?? ""} className={`${input} w-64`} />
          )}
          <button className={btnPrimary}>Save</button>
        </form>
      </details>
    </span>
  );
}

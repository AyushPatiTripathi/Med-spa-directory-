"use server";

import { sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createCrawlJobFromScope, requeueJob, stopJob } from "@/lib/jobs";
import { addBusiness, addContact, addPerson, addSocialLink, manualEdit, resolveDuplicate, resolveSuggestion, setHidden, type EditTarget } from "@/lib/manual";
import { webDb as db } from "@/lib/web-db";

const str = (f: FormData, k: string) => String(f.get(k) ?? "");
const num = (f: FormData, k: string) => Number(f.get(k));

/** Only same-site relative paths; anything else goes home. */
function safeBack(raw: string): string {
  return raw.startsWith("/") && !raw.startsWith("//") ? raw : "/";
}
function back(f: FormData, result: { ok: boolean; error?: string }, note?: string): never {
  const path = safeBack(str(f, "back"));
  revalidatePath(path);
  revalidatePath("/review");
  const u = new URL(path, "http://x");
  u.searchParams.delete("error");
  u.searchParams.delete("note");
  if (!result.ok) u.searchParams.set("error", result.error ?? "Something went wrong.");
  else if (note) u.searchParams.set("note", note);
  redirect(u.pathname + u.search);
}

export async function editField(f: FormData) {
  const r = await manualEdit(db, { entityType: str(f, "entityType"), field: str(f, "field") } as EditTarget, num(f, "entityId"), str(f, "value"));
  back(f, r, "Saved. This value is now set by hand and locked against the pipeline.");
}

export async function setHiddenAction(f: FormData) {
  const type = str(f, "entityType") as "business" | "contact_point" | "person" | "social_link";
  const hidden = str(f, "hidden") === "true";
  const r = await setHidden(db, type, num(f, "entityId"), hidden);
  back(f, r, hidden ? "Hidden (nothing was deleted)." : "Restored.");
}

export async function addContactAction(f: FormData) {
  back(f, await addContact(db, num(f, "locationId"), str(f, "type") === "email" ? "email" : "phone", str(f, "value")), "Contact added.");
}
export async function addPersonAction(f: FormData) {
  back(f, await addPerson(db, num(f, "businessId"), str(f, "fullName"), str(f, "role")), "Person added.");
}
export async function addSocialAction(f: FormData) {
  back(f, await addSocialLink(db, num(f, "businessId"), str(f, "platform"), str(f, "url")), "Link added.");
}

export async function decideSuggestion(f: FormData) {
  const d = str(f, "decision") === "accept" ? "accept" : "reject";
  back(f, await resolveSuggestion(db, num(f, "suggestionId"), d), d === "accept" ? "Accepted and locked." : "Rejected.");
}

export async function decideDuplicate(f: FormData) {
  const d = str(f, "decision");
  const decision = d === "merge_into_a" || d === "merge_into_b" ? d : "keep_separate";
  back(f, await resolveDuplicate(db, num(f, "candidateId"), decision), decision === "keep_separate" ? "Kept separate." : "Merged. This can be reversed from the business page.");
}

export async function setTypeAction(f: FormData) {
  back(f, await manualEdit(db, { entityType: "business", field: "business_type" }, num(f, "businessId"), str(f, "type")), "Type set by hand.");
}

/** Sets the website by hand; the location then leaves needs_website/dead_website so the next crawl can read the real site. */
export async function setWebsiteAction(f: FormData) {
  const id = num(f, "businessId");
  const r = await manualEdit(db, { entityType: "business", field: "website" }, id, str(f, "website"));
  if (r.ok) {
    await db.execute(sql`UPDATE locations l SET status = 'unknown'
      WHERE l.business_id = ${id} AND l.merged_into_id IS NULL AND l.status IN ('needs_website', 'dead_website', 'no_website')
        AND NOT EXISTS (SELECT 1 FROM field_sources f WHERE f.entity_type = 'location' AND f.entity_id = l.id AND f.field = 'status' AND f.locked AND f.is_current)`);
  }
  back(f, r, "Website saved. Queue a crawl to verify it.");
}

export async function addBusinessAction(f: FormData) {
  const input = {
    name: str(f, "name"), countryCode: str(f, "region").split(":")[0] ?? "", stateCode: str(f, "region").split(":")[1] ?? "", city: str(f, "city"),
    addressLine: str(f, "addressLine"), postalCode: str(f, "postalCode"), website: str(f, "website"),
    phone: str(f, "phone"), email: str(f, "email"), businessType: str(f, "businessType") || "unknown", allowDuplicate: str(f, "allowDuplicate") === "on",
  };
  const r = await addBusiness(db, input);
  if (r.ok) redirect(`/business/${r.id}?note=${encodeURIComponent("Added. Every value is set by hand and locked.")}`);
  const u = new URLSearchParams(Object.entries({ ...input, region: str(f, "region") }).filter(([k, v]) => v && !["allowDuplicate", "countryCode", "stateCode"].includes(k)).map(([k, v]) => [k, String(v)]));
  u.set("error", r.error);
  if ("similar" in r && r.similar) u.set("similar", r.similar.map((x) => `${x.id}:${x.name} (${x.why})`).join("||"));
  redirect(`/add?${u.toString()}`);
}

export async function createJobAction(f: FormData) {
  const r = await createCrawlJobFromScope(db, {
    countryCode: str(f, "region").split(":")[0] ?? "", stateCode: str(f, "region").split(":")[1] || undefined,
    onlyUncrawled: str(f, "onlyUncrawled") === "on", types: f.getAll("types").map(String), includeNoWebsite: str(f, "includeNoWebsite") === "on",
    limit: Number(str(f, "limit")) || undefined,
  });
  back({ get: () => "/jobs" } as unknown as FormData, r.ok ? { ok: true } : r, r.ok ? `Job ${r.jobId} queued with ${r.total} businesses. Start the worker to run it.` : undefined);
}

export async function stopJobAction(f: FormData) {
  const ok = await stopJob(db, num(f, "jobId"));
  back(f, ok ? { ok: true } : { ok: false, error: "That job is not queued or running." }, "Stopping. The worker finishes the items it is on, then stops.");
}
export async function resumeJobAction(f: FormData) {
  const retry = str(f, "retryFailed") === "true";
  const ok = await requeueJob(db, num(f, "jobId"), retry);
  back(f, ok ? { ok: true } : { ok: false, error: "That job cannot be resumed." }, retry ? "Queued again, including failed items." : "Queued again. Finished items are not repeated.");
}

export async function unmergeAction(f: FormData) {
  const { unmergeBusiness } = await import("@/pipeline/dedupe/merge");
  try {
    await unmergeBusiness(db, num(f, "businessId"));
  } catch (e) {
    back(f, { ok: false, error: e instanceof Error ? e.message : String(e) });
  }
  back(f, { ok: true }, "Merge undone. The record is its own business again.");
}

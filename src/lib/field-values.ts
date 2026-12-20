import { and, eq, ne, sql } from "drizzle-orm";
import type { createDb } from "@/db/client";
import { fieldSources, suggestions } from "@/db/schema";

type Db = ReturnType<typeof createDb>["db"];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type Observation = {
  entityType: (typeof fieldSources.$inferInsert)["entityType"];
  entityId: number;
  field: string;
  value: string | null;
  source: (typeof fieldSources.$inferInsert)["source"];
  sourceUrl?: string;
  status: (typeof fieldSources.$inferInsert)["status"];
};

export type ObservationResult = "recorded" | "unchanged" | "suggested";

/**
 * The ONLY write path pipeline stages use for field values.
 * - A manual value is locked: it is never replaced by a pipeline stage.
 *   A differing pipeline value is stored as a non-current observation plus a pending suggestion.
 * - A manual write replaces the previous current value (kept as history) and locks the field.
 * - Re-recording an identical observation is a no-op.
 */
export async function recordObservation(db: Db, o: Observation): Promise<ObservationResult> {
  return db.transaction(async (tx: Tx) => {
    const sourceUrl = o.sourceUrl ?? "";
    const scope = and(
      eq(fieldSources.entityType, o.entityType),
      eq(fieldSources.entityId, o.entityId),
      eq(fieldSources.field, o.field),
    );

    // serialise writers on the same entity field
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${o.entityType}:${o.entityId}:${o.field}`}))`);

    if (o.source === "manual") {
      await tx.update(fieldSources).set({ isCurrent: false }).where(and(scope, eq(fieldSources.isCurrent, true)));
      await tx
        .insert(fieldSources)
        .values({ ...o, sourceUrl, status: "manual", locked: true, isCurrent: true })
        .onConflictDoUpdate({
          target: [fieldSources.entityType, fieldSources.entityId, fieldSources.field, fieldSources.source, fieldSources.sourceUrl, fieldSources.value],
          set: { isCurrent: true, locked: true, status: "manual", observedAt: sql`now()` },
        });
      return "recorded";
    }

    const [lock] = await tx
      .select()
      .from(fieldSources)
      .where(and(scope, eq(fieldSources.locked, true), eq(fieldSources.isCurrent, true)));

    const inserted = await tx
      .insert(fieldSources)
      .values({ ...o, sourceUrl, isCurrent: !lock, locked: false })
      .onConflictDoNothing()
      .returning({ id: fieldSources.id });

    if (lock) {
      if (lock.value === o.value) return "unchanged";
      const id = inserted[0]?.id;
      if (id !== undefined) await tx.insert(suggestions).values({ fieldSourceId: id }).onConflictDoNothing();
      return "suggested";
    }
    if (!inserted.length) return "unchanged";
    // newer value from the same source supersedes that source's older current value
    await tx
      .update(fieldSources)
      .set({ isCurrent: false })
      .where(
        and(scope, eq(fieldSources.source, o.source), eq(fieldSources.isCurrent, true), eq(fieldSources.locked, false), ne(fieldSources.id, inserted[0]!.id)),
      );
    return "recorded";
  });
}

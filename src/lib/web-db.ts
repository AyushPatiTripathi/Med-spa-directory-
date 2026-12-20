import "server-only";
import { createDb } from "@/db/client";

// one pooled drizzle connection for the web app's writes (server actions)
const g = globalThis as unknown as { __webDb?: ReturnType<typeof createDb> };
export const webDb = (g.__webDb ??= createDb("pooled")).db;

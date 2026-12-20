import "dotenv/config";
import { createDb } from "@/db/client";
import { ApolloClient } from "./apollo/client";
import { ApolloProvider } from "./apollo/provider";
import { exportTargets, importCsv } from "./csv";
import { Ledger } from "./ledger";
import { buildPlan, qualifying } from "./qualify";
import { runEnrichment } from "./run";

/**
 *   npm run stage:apollo                          dry run (default): numbers only, NO Apollo calls, nothing written
 *   npm run stage:apollo -- --csv-out file.csv    also write the qualifying list as CSV (the fallback if the API is refused)
 *   npm run stage:apollo -- import file.csv       import results looked up by hand
 *   npm run stage:apollo -- run --spend           real calls. Needs APOLLO_API_KEY and APOLLO_CREDIT_BUDGET. Only after approval.
 */
const args = process.argv.slice(2);
const flag = (n: string) => { const i = args.indexOf(`--${n}`); return i > -1 ? args[i + 1] : undefined; };
const cmd = ["run", "import"].includes(args[0] ?? "") ? args[0]! : "dry-run";
const { db, pool } = createDb("direct");
const ledger = new Ledger(db, Ledger.budgetFromEnv());

try {
  if (cmd === "import") {
    const file = args[1];
    if (!file) throw new Error("usage: stage:apollo -- import <file.csv>");
    console.log(JSON.stringify(await importCsv(db, file), null, 1));
  } else if (cmd === "run") {
    if (!args.includes("--spend")) throw new Error("A real run needs the explicit --spend flag (after you have approved the dry run).");
    if (!process.env.APOLLO_API_KEY) throw new Error("APOLLO_API_KEY is not set in .env");
    if (ledger.budget <= 0) console.log("APOLLO_CREDIT_BUDGET is not set: only the zero-credit searches will run; no paid call will be made.");
    const provider = new ApolloProvider(new ApolloClient({ apiKey: process.env.APOLLO_API_KEY, ledger, log: (m) => console.log(m) }));
    const s = await runEnrichment(db, { provider, ledger, limit: Number(flag("limit")) || undefined, log: (m) => console.log(m) });
    console.log(JSON.stringify({ ...s, ledger: await ledger.summary(), spentTotal: await ledger.spent(), budget: ledger.budget }, null, 1));
    if (s.stoppedBy === "refused") console.log("Apollo refused the request. Use the CSV route: stage:apollo -- --csv-out file.csv, look the list up in Apollo, then stage:apollo -- import file.csv");
  } else {
    const provider = new ApolloProvider(new ApolloClient({ apiKey: "dry-run-never-used", ledger }));
    const targets = await qualifying(db);
    const plan = buildPlan(targets, provider, { budget: ledger.budget, spent: await ledger.spent() }, { searched: await ledger.alreadyCalled("mixed_people/api_search"), matched: await ledger.alreadyCalled("people/match") });
    console.log(JSON.stringify(plan, null, 1));
    const out = flag("csv-out");
    if (out) console.log(`wrote ${await exportTargets(db, targets, out)} rows to ${out}`);
    console.log("DRY RUN: no Apollo calls were made and nothing was written.");
  }
} finally {
  await pool.end();
}

import "dotenv/config";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb } from "./client";

// Usage: npm run db:migrate [-- --url <connection string>]   (default: DATABASE_URL_DIRECT)
const i = process.argv.indexOf("--url");
const { db, pool } = createDb("direct", i > -1 ? process.argv[i + 1] : undefined);
await migrate(db, { migrationsFolder: "./drizzle" });
await pool.end();
console.log("migrations applied");

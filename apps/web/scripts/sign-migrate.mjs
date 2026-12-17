// Brings the contracts (e-signature) database up to date: applies the SQL in ./drizzle-sign to SIGN_DATABASE_URL.
// Usage: SIGN_DATABASE_URL=postgres://... node scripts/sign-migrate.mjs
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const url = process.env.SIGN_DATABASE_URL;
if (!url) {
  console.error("Set SIGN_DATABASE_URL first.");
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, ssl: /sslmode=(require|verify)/.test(url) || /neon\.tech/.test(url) ? { rejectUnauthorized: false } : undefined });
try {
  await migrate(drizzle(pool), { migrationsFolder: "./drizzle-sign" });
  console.log("Contracts database is up to date.");
} finally {
  await pool.end();
}

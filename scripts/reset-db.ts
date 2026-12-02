// Wipe a database back to an empty shop, keeping only the admin accounts.
//
// Usage (dry run first: prints what would be deleted, changes nothing):
//   RESET_DATABASE_URL='postgresql://…' npm run db:reset
//   RESET_DATABASE_URL='postgresql://…' npm run db:reset -- --execute
//   RESET_DATABASE_URL='postgresql://…' npm run db:reset -- --execute --keep-config
//
// Clearing demo data only (keeps every user and all configuration):
//   RESET_DATABASE_URL='postgresql://…' npm run db:clear-demo
//   RESET_DATABASE_URL='postgresql://…' npm run db:clear-demo -- --execute
// (= db:reset with --keep-users --keep-config)
//
// Kept:
//   - users whose role includes "admin", with their login accounts and sessions
//   - with --keep-users: every user, account, session and pending verification
//   - `branches` (every location-bound row points at it)
//   - the `drizzle` schema (migration history); the table structure itself
//   - with --keep-config: shop_settings, services, product_categories, expense_categories
// Deleted: everything else in the public schema (customers, stock, sales,
// payments, expenses, audit log, counters, non-admin staff, rate limits…).
// Counters restart, so the next sale number starts again from 1.
//
// The URL is never read from .env.local on purpose: it points at the dev
// branch, and a reset must name its target explicitly. Use the direct
// (unpooled) URL. Afterwards run `npm run db:seed` against the same database to
// recreate settings, services and categories (unless --keep-config was used).
//
// Before running against production, take a Neon snapshot or note the time:
// Neon's point-in-time restore is the only way back.
import { createInterface } from "node:readline/promises";
import { Pool } from "@neondatabase/serverless";

/** Public tables that are never wiped. */
const ALWAYS_KEEP = ["user", "account", "session", "branches"];
/** Configuration tables kept with --keep-config. */
const CONFIG_TABLES = ["shop_settings", "services", "product_categories", "expense_categories"];
const IS_ADMIN = `'admin' = ANY(string_to_array(replace(coalesce(role, ''), ' ', ''), ','))`;

const args = new Set(process.argv.slice(2));
const execute = args.has("--execute");
const keepConfig = args.has("--keep-config");
const keepUsers = args.has("--keep-users");

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

async function main() {
  const url = process.env.RESET_DATABASE_URL;
  if (!url) throw new Error("RESET_DATABASE_URL is not set (the URL is never taken from .env.local)");
  const { hostname, pathname } = new URL(url);
  const target = `${hostname}${pathname}`;

  const pool = new Pool({ connectionString: url });
  try {
    const keep = new Set([...ALWAYS_KEEP, ...(keepUsers ? ["verification"] : []), ...(keepConfig ? CONFIG_TABLES : [])]);
    const { rows: tables } = await pool.query<{ name: string }>(
      `select table_name as name from information_schema.tables
       where table_schema = 'public' and table_type = 'BASE TABLE' order by table_name`,
    );
    const wipe = tables.map((t) => t.name).filter((t) => !keep.has(t));

    const { rows: users } = await pool.query<{ username: string | null; email: string; role: string | null; admin: boolean }>(
      `select username, email, role, ${IS_ADMIN} as admin from "user" order by created_at`,
    );
    const kept = keepUsers ? users : users.filter((u) => u.admin);
    const others = keepUsers ? [] : users.filter((u) => !u.admin);
    if (!users.some((u) => u.admin)) throw new Error("No admin user found: refusing to reset (nobody could log in afterwards)");

    console.log(`\nTarget: ${target}`);
    console.log(`Users kept (${kept.length}): ${kept.map((u) => `${u.username ?? u.email} [${u.role}]`).join(", ")}`);
    console.log(`Users deleted (${others.length}): ${others.map((u) => `${u.username ?? u.email} [${u.role}]`).join(", ") || "none"}`);
    console.log(`Kept tables: ${[...keep].filter((t) => tables.some((x) => x.name === t)).join(", ")}`);
    console.log("Tables emptied:");
    for (const t of wipe) {
      const { rows } = await pool.query<{ n: string }>(`select count(*) as n from ${quote(t)}`);
      console.log(`  ${t.padEnd(24)} ${rows[0]!.n} rows`);
    }

    if (!execute) {
      console.log("\nDry run: nothing changed. Re-run with --execute to reset.");
      return;
    }

    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`\nThis permanently deletes the data above. Type the host "${hostname}" to confirm: `);
    rl.close();
    if (answer.trim() !== hostname) {
      console.log("Confirmation did not match: nothing changed.");
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("begin");
      if (wipe.length) await client.query(`truncate ${wipe.map(quote).join(", ")} restart identity`);
      // session/account rows of non-admins go with them (on delete cascade).
      const deleted = keepUsers ? 0 : ((await client.query(`delete from "user" where not (${IS_ADMIN})`)).rowCount ?? 0);
      await client.query("commit");
      console.log(`\nDone: ${wipe.length} tables emptied, ${deleted} users deleted.`);
      if (!keepConfig) console.log("Next: run `npm run db:seed` against this database to recreate settings, services and categories.");
    } catch (err) {
      await client.query("rollback");
      throw err;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[reset] failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});

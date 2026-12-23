import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { env } from "./env.js";
import * as schema from "../db/schema.js";

const { Pool } = pg;

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: env.DB_POOL_MAX,
  idleTimeoutMillis: env.DB_IDLE_TIMEOUT_MS,
  connectionTimeoutMillis: env.DB_CONNECTION_TIMEOUT_MS,
  ...(env.DB_SSL && { ssl: { rejectUnauthorized: false } }),
});

pool.on("error", (err) => {
  console.error("Unexpected PostgreSQL pool error:", err);
});

/**
 * Dedicated Drizzle ORM database instance configured with full StarPay & Better Auth schema
 */
export const db = drizzle(pool, { schema });

/**
 * Universal query helper for PostgreSQL
 */
export async function query(text, params = []) {
  return pool.query(text, params);
}

/**
 * Backwards compatibility alias for query
 */
export const executeQuery = query;

/**
 * Verifies PostgreSQL connectivity for health checks.
 */
export async function checkDatabaseHealth() {
  await pool.query("SELECT 1;");
}

/**
 * Verifies the database schema is migrated before the API starts serving traffic.
 * Schema changes belong in Drizzle migrations (`npm run db:migrate`), never in app startup code.
 * In development only, pre-approves a local test email for the crypto-only signup flow.
 */
export async function initializeDatabase() {
  const client = await pool.connect();
  try {
    const { rows } = await client.query(`
      SELECT
        to_regclass('public.crypto_whitelist') IS NOT NULL AS has_whitelist,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'electronic_journal_events' AND column_name = 'hash'
        ) AND to_regclass('public.z_reports') IS NOT NULL AND to_regclass('public.pos_device_tokens') IS NOT NULL AND to_regclass('public."twoFactor"') IS NOT NULL AND to_regclass('public.team_members') IS NOT NULL AND to_regclass('public.payment_intents') IS NOT NULL AND to_regclass('public.subscriptions') IS NOT NULL AND to_regclass('public.stock_movements') IS NOT NULL AND to_regclass('public.product_links') IS NOT NULL AND to_regclass('public.merchant_settings') IS NOT NULL AND to_regclass('public.skat_fiscal_audit_logs') IS NOT NULL
          AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'notifications' AND column_name = 'emailed_at')
          AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'merchant_settings' AND column_name = 'require_team_2fa')
          AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'pos_transactions' AND column_name = 'checkout_fingerprint')
          AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'accounting_deliveries' AND column_name = 'external_id')
          AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'accounting_deliveries' AND column_name = 'book_idempotency_key')
          AND to_regclass('public.push_deliveries') IS NOT NULL AND to_regclass('public.platform_members') IS NOT NULL AND to_regclass('public.merchant_status_history') IS NOT NULL AND to_regclass('public.accounting_deliveries') IS NOT NULL AND to_regclass('public.cash_movements') IS NOT NULL AND to_regclass('public.device_logs') IS NOT NULL
          AND position('partially_refunded' in pg_get_functiondef(to_regproc('starpay_pos_transactions_guard'))) > 0 AS has_latest_migration;
    `);
    const { has_whitelist: hasWhitelist, has_latest_migration: hasLatestMigration } = rows[0];
    if (!hasWhitelist || !hasLatestMigration) {
      throw new Error(
        "Database schema is not up to date. Run `npm run db:migrate` (or `npm run docker:migrate`) before starting the API."
      );
    }

    if (env.NODE_ENV === "development") {
      await client.query(
        `INSERT INTO crypto_whitelist (email, merchant_name, notes)
         VALUES ('crypto@starpay.com', 'StarPay Crypto (dev)', 'Development-only test entry')
         ON CONFLICT (email) DO NOTHING;`
      );
    }
  } finally {
    client.release();
  }
}

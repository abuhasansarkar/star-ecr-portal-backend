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
 * Initializes required tables that are outside Better Auth's standard schema,
 * such as the pre-approved crypto merchant whitelist.
 */
export async function initializeDatabase() {
  const client = await pool.connect();
  try {
    // 1. Create crypto whitelist table (PostgreSQL syntax)
    await client.query(`
      CREATE TABLE IF NOT EXISTS crypto_whitelist (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        merchant_name VARCHAR(255),
        is_active BOOLEAN DEFAULT TRUE,
        notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );
    `);

    // 2. Ensure newly added merchant user columns exist on pre-existing databases
    await client.query(`
      DO $$
      BEGIN
        IF to_regclass('public."user"') IS NOT NULL THEN
          ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "mobileNo" text;
          ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "countryCode" varchar(2);
        END IF;
      END $$;
    `);

    // 3. Pre-seed default authorized crypto merchants if table is empty
    const { rowCount } = await client.query("SELECT id FROM crypto_whitelist LIMIT 1;");
    if (rowCount === 0) {
      await client.query(`
        INSERT INTO crypto_whitelist (email, merchant_name, notes)
        VALUES 
          ('crypto@starpay.com', 'StarPay Crypto Ventures', 'Default authorized crypto merchant'),
          ('merchant@binance.com', 'Binance Merchant Partner', 'Pre-approved crypto merchant');
      `);
      console.log("Initialized crypto_whitelist table in PostgreSQL with default pre-approved entries.");
    }
  } finally {
    client.release();
  }
}

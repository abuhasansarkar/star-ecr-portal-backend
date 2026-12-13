#!/usr/bin/env node
/**
 * Signs transactions that were recorded before SAF-T signatures existed (one-time, pre-go-live).
 *
 *   npm run saft:backfill-signatures                 # all merchants
 *   npm run saft:backfill-signatures -- <merchantId> # one merchant
 *
 * SKAT requires signing when a sale is completed. Re-signing old sales is only acceptable before the
 * system is used for real fiscal sales, so production needs --pre-go-live.
 */
import { db, pool } from "../src/config/db.js";
import { env } from "../src/config/env.js";
import { backfillSaftSignatures } from "../src/utils/saftBackfill.js";

const args = process.argv.slice(2);
const merchantIds = args.filter((a) => !a.startsWith("--"));

if (env.NODE_ENV === "production" && !args.includes("--pre-go-live")) {
  console.error("Refusing to re-sign fiscal transactions in production. Pass --pre-go-live only if no real sales were recorded yet.");
  process.exit(1);
}

try {
  const result = await db.transaction((tx) => backfillSaftSignatures(tx, { merchantIds: merchantIds.length ? merchantIds : null }));
  console.log(
    result.signed
      ? `Signed ${result.signed} transaction(s) in ${result.chains} register chain(s) for ${result.merchants} merchant(s).`
      : "All transactions already have a SAF-T signature."
  );
} catch (error) {
  console.error("SAF-T signature backfill failed:", error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}

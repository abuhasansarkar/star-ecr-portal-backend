// Creates the first Super Admin. Run it against the intended database only.
//   npm run platform:bootstrap -- --email you@company.dk --name "Your Name"   (new or existing dedicated account)
//   npm run platform:bootstrap -- <verified-user-id>                          (existing dedicated account)
import crypto from "node:crypto";
import { parseArgs } from "node:util";
import { auth } from "../src/config/auth.js";
import { pool } from "../src/config/db.js";
import { transaction } from "../src/services/platformPolicy.js";

const USAGE = 'Usage: npm run platform:bootstrap -- --email <address> [--name "Full Name"]   or   -- <verified-user-id>';

async function provision(id, { createdNow }) {
  await transaction(async (db) => {
    await db.query("SELECT pg_advisory_xact_lock(hashtext('platform-staff'))");
    if ((await db.query("SELECT 1 FROM platform_members WHERE role='super_admin'")).rowCount) throw new Error("Super Admin already provisioned.");
    // Whoever runs this has chosen the address; the password is set with a code sent to it.
    if (createdNow) await db.query(`UPDATE "user" SET "emailVerified"=true WHERE id=$1`, [id]);
    const { rows: [staff] } = await db.query(
      `SELECT id FROM "user" WHERE id=$1 AND "emailVerified"
       AND (role='admin' OR (role='merchant' AND cvr IS NULL))
       AND NOT EXISTS (SELECT 1 FROM pos_registers WHERE merchant_id=$1)
       AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE merchant_id=$1)
       FOR UPDATE`,
      [id]
    );
    if (!staff) throw new Error("A dedicated, verified StarPay account (without a company) is required.");
    await db.query(`UPDATE "user" SET role='admin' WHERE id=$1`, [id]);
    await db.query(
      `INSERT INTO platform_members(user_id,role) VALUES($1,'super_admin') ON CONFLICT(user_id)
       DO UPDATE SET role='super_admin', active=true, deactivated_at=NULL, updated_at=now()`,
      [id]
    );
    await db.query("INSERT INTO platform_audit_logs(actor_id,actor_role,action,target) VALUES($1,'bootstrap','first_super_admin',$1)", [id]);
  });
}

/** The account with this email, created when there is none. Sign-up itself always asks for a CVR. */
async function accountFor(email, name) {
  const { rows: [existing] } = await pool.query('SELECT id FROM "user" WHERE lower(email)=$1', [email]);
  if (existing) return { id: existing.id, createdNow: false };
  // Nobody ever sees this password: the person chooses their own under "Forgot password".
  const password = crypto.randomBytes(32).toString("base64url");
  const { user } = await auth.api.signUpEmail({ body: { email, password, name } });
  return { id: user.id, createdNow: true };
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { email: { type: "string" }, name: { type: "string" } } });
  const email = values.email?.trim().toLowerCase();
  if (email ? !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || positionals.length : positionals.length !== 1) throw new Error(USAGE);
  if (email && (await pool.query("SELECT 1 FROM platform_members WHERE role='super_admin'")).rowCount) throw new Error("Super Admin already provisioned.");
  const account = email ? await accountFor(email, values.name?.trim() || "StarPay Admin") : { id: positionals[0], createdNow: false };
  try {
    await provision(account.id, account);
  } catch (error) {
    if (account.createdNow) await pool.query(`DELETE FROM "user" WHERE id=$1 AND role='merchant'`, [account.id]);
    throw error;
  }
  console.log(
    account.createdNow
      ? `Super Admin created for ${email}. Open the portal, choose "Forgot password", and set a password with the code sent to that address.`
      : "Initial membership provisioned. Sign in again at /login."
  );
  console.log("Two-factor sign-in is optional but strongly recommended (Security, top right).");
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}

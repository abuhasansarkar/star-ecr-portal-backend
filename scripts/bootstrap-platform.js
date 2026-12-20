// Run against the intended database only after verifying the dedicated staff identity.
import {pool} from "../src/config/db.js";
import {transaction} from "../src/services/platformPolicy.js";
const id=process.argv[2];
try {
  if(!id) throw Error("Usage: npm run platform:bootstrap -- <verified-user-id>");
  await transaction(async db=>{
    await db.query("SELECT pg_advisory_xact_lock(hashtext('platform-staff'))");
    if((await db.query("SELECT 1 FROM platform_members WHERE role='super_admin'")).rowCount)
      throw Error("Super Admin already provisioned.");
    const {rows:[staff]}=await db.query(`SELECT id FROM "user" WHERE id=$1 AND "emailVerified"
      AND (role='admin' OR (role='merchant' AND cvr IS NULL))
      AND NOT EXISTS (SELECT 1 FROM pos_registers WHERE merchant_id=$1)
      AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE merchant_id=$1)
      FOR UPDATE`,[id]);
    if(!staff)throw Error("A dedicated, verified StarPay account is required.");
    await db.query(`UPDATE "user" SET role='admin' WHERE id=$1`,[id]);
    await db.query(`INSERT INTO platform_members(user_id,role) VALUES($1,'super_admin') ON CONFLICT(user_id)
      DO UPDATE SET role='super_admin', active=true, deactivated_at=NULL, updated_at=now()`,[id]);
    await db.query("INSERT INTO platform_audit_logs(actor_id,actor_role,action,target) VALUES($1,'bootstrap','first_super_admin',$1)",[id]);
  });
  console.log("Initial membership provisioned. Sign in again at /login. Two-factor sign-in is optional but strongly recommended (Security, top right).");
} finally {await pool.end();}

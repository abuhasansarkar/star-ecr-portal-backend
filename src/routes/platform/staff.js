import { pool } from "../../config/db.js";
import { AUDIT_SCOPE, audit, permissions, PLATFORM_ROLES, transaction } from "../../services/platformPolicy.js";
import { inviteStaff } from "../../services/platformStaff.service.js";
import { emailAddress } from "./merchants.js";
import { fail, filter, filterOption, has, like, maybeOne, one, option, paged, period, reason, rows, uuid } from "./shared.js";

const STATUS = `CASE WHEN p.deactivated_at IS NOT NULL THEN 'deactivated' WHEN NOT p.active THEN 'suspended'
  WHEN coalesce(u."twoFactorEnabled",false) AND u."emailVerified" THEN 'active' ELSE 'pending_setup' END`;
const STAFF = `SELECT p.user_id AS id,u.name,u.email,p.role,${STATUS} AS status,coalesce(u."twoFactorEnabled",false) AS two_factor,u."lastLoginAt" AS last_login,
  p.created_at,i.name AS invited_by,
  (SELECT count(*) FROM support_tickets t WHERE t.assigned_to=p.user_id AND t.status NOT IN ('resolved','closed'))::int AS open_tickets
  FROM platform_members p JOIN "user" u ON u.id=p.user_id LEFT JOIN "user" i ON i.id=p.invited_by`;
const AUDIT = `SELECT a.id,a.action,a.category,a.actor_id,u.name AS actor,a.actor_role,a.merchant_id,m."companyName" AS company,a.target,a.reason,a.details,
  a.previous_values,a.updated_values,a.request_id,a.result,a.created_at
  FROM platform_audit_logs a LEFT JOIN "user" u ON u.id=a.actor_id LEFT JOIN "user" m ON m.id=a.merchant_id`;

/** SQL condition ($1, $2) for the audit records a role may read, with its parameters. */
export function auditScope(req) {
  const scope = has(req, "audit_all") ? {} : AUDIT_SCOPE[req.platform.role];
  return {
    sql: "($1::text[] IS NULL OR a.category=ANY($1::text[])) AND ($2::text IS NULL OR a.actor_id=$2)",
    params: [scope.categories ?? null, scope.own ? req.user.id : null],
  };
}

/** What each change does to a membership; `from` is the state it may start in. */
const CHANGES = {
  suspend: { from: ["active", "pending_setup"], set: "active=false" },
  reactivate: { from: ["suspended", "deactivated"], set: "active=true,deactivated_at=NULL" },
  deactivate: { from: ["active", "pending_setup", "suspended"], set: "active=false,deactivated_at=now()" },
};

export function staffRoutes(_admin, { get, post, patch }) {
  get("/permissions", "staff", () => ({ roles: permissions, auditScope: AUDIT_SCOPE }));

  get("/platform-users", "staff", (req) =>
    paged(
      pool,
      req,
      `SELECT * FROM (${STAFF}) s WHERE concat_ws(' ',name,email) ILIKE $1 AND ($2='' OR role=$2) AND ($3='' OR status=$3)`,
      [like(filter(req, "q")), filterOption(req, "role", PLATFORM_ROLES), filterOption(req, "status", ["active", "pending_setup", "suspended", "deactivated"])],
      "(status='deactivated'), lower(name), id"
    )
  );
  get("/platform-users/:id", "staff", async (req) => ({
    ...(await one(pool, `SELECT * FROM (${STAFF}) s WHERE id=$1`, [req.params.id])),
    activity: await rows(pool, `${AUDIT} WHERE a.actor_id=$1 OR (a.target=$1 AND a.category='administration') ORDER BY a.id DESC LIMIT 50`, [req.params.id]),
  }));

  post("/platform-users/invite", "staff", (req) => inviteStaff(req, { email: emailAddress(req.body.email), role: option(req.body.role, PLATFORM_ROLES) }));

  get("/invitations", "staff", (req) =>
    paged(
      pool,
      req,
      `SELECT * FROM (SELECT v.id,v.email,v.role,v.created_at,v.expires_at,v.accepted_at,u.name AS invited_by,
       CASE WHEN v.accepted_at IS NOT NULL THEN 'accepted' WHEN v.revoked_at IS NOT NULL THEN 'revoked' WHEN v.expires_at<=now() THEN 'expired' ELSE 'invited' END AS status
       FROM platform_invitations v LEFT JOIN "user" u ON u.id=v.invited_by) i WHERE ($1='' OR status=$1)`,
      [filterOption(req, "status", ["invited", "accepted", "revoked", "expired"])],
      "created_at DESC, id"
    )
  );
  post("/invitations/:id/revoke", "staff", (req) =>
    transaction(async (db) => {
      const row = await maybeOne(db, "UPDATE platform_invitations SET revoked_at=now() WHERE id=$1 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id,email", [
        uuid(req.params.id),
      ]);
      if (!row) fail("Only a pending invitation can be revoked.", 409);
      await audit(db, req, "invitation_revoked", { target: row.email });
      return { id: row.id };
    })
  );

  /** One change at a time across all staff, so two Super Admins can never remove each other. */
  const change = (action) => (req) =>
    transaction(async (db) => {
      const id = req.params.id;
      const why = reason(req);
      if (id === req.user.id) fail("A different Super Admin must change your membership.", 403);
      await db.query("SELECT pg_advisory_xact_lock(hashtext('platform-staff'))");
      if (!(await maybeOne(db, "SELECT 1 FROM platform_members WHERE active AND role='super_admin' AND user_id=$1", [req.user.id]))) {
        fail("Your own access has changed.", 403);
      }
      const member = await one(db, `SELECT p.role,${STATUS} AS status FROM platform_members p JOIN "user" u ON u.id=p.user_id WHERE p.user_id=$1 FOR UPDATE OF p`, [id]);
      let after;
      if (action === "role") {
        after = { role: option(req.body.role, PLATFORM_ROLES) };
        if (after.role === member.role) fail("This person already has that role.", 409);
        await db.query("UPDATE platform_members SET role=$2,updated_at=now() WHERE user_id=$1", [id, after.role]);
      } else {
        const { from, set } = CHANGES[action];
        if (!from.includes(member.status)) fail(`This account is ${member.status.replace("_", " ")}, so it cannot be changed this way.`, 409);
        after = await one(db, `UPDATE platform_members SET ${set},updated_at=now() WHERE user_id=$1 RETURNING active`, [id]);
      }
      // Whatever they had open under the old access ends now; a role change also needs a new sign-in.
      await db.query("UPDATE support_access_requests SET ended_at=now(),outcome='ended' WHERE agent_id=$1 AND ended_at IS NULL", [id]);
      await db.query('DELETE FROM session WHERE "userId"=$1', [id]);
      if (action !== "reactivate") {
        await db.query("UPDATE platform_invitations SET revoked_at=now() WHERE invited_by=$1 AND accepted_at IS NULL AND revoked_at IS NULL", [id]);
      }
      // Open tickets of someone who left go back to the queue.
      if (action === "deactivate") {
        await db.query(
          "UPDATE support_tickets SET assigned_to=NULL,status=CASE WHEN escalated_to IS NULL THEN 'open' ELSE status END,updated_at=now() WHERE assigned_to=$1 AND status NOT IN ('resolved','closed')",
          [id]
        );
      }
      await audit(db, req, `staff_${action}`, { target: id, reason: why, before: { role: member.role, status: member.status }, after });
      return after;
    });
  patch("/platform-users/:id/role", "staff", change("role"));
  for (const action of Object.keys(CHANGES)) post(`/platform-users/:id/${action}`, "staff", change(action));

  get("/audit-logs", "audit", async (req) => {
    const scope = auditScope(req);
    const range = filter(req, "from") || filter(req, "to") ? await period(req) : null;
    return paged(
      pool,
      req,
      `${AUDIT} WHERE ${scope.sql} AND ($3='' OR a.category=$3) AND ($4='' OR a.result=$4) AND ($5='' OR a.merchant_id=$5) AND ($6='' OR a.actor_id=$6)
       AND concat_ws(' ',a.action,a.target,a.reason,a.request_id,u.name,m."companyName") ILIKE $7
       AND ($8::timestamptz IS NULL OR a.created_at>=$8) AND ($9::timestamptz IS NULL OR a.created_at<$9)`,
      [
        ...scope.params,
        filterOption(req, "category", ["operations", "support", "finance", "compliance", "administration"]),
        filterOption(req, "result", ["success", "denied", "failed"]),
        filter(req, "merchant"),
        filter(req, "actor"),
        like(filter(req, "q")),
        range?.start ?? null,
        range?.end ?? null,
      ],
      "id DESC"
    );
  });
}

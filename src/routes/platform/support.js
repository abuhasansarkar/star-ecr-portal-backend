import { raw } from "express";
import { pool } from "../../config/db.js";
import { audit, platformOnly, transaction } from "../../services/platformPolicy.js";
import { getSettings } from "../../services/platformSettings.js";
import { REGISTERS } from "./devices.js";
import { loadMerchant } from "./merchants.js";
import { fail, filter, filterOption, handle, has, like, maybeOne, notifyMerchant, one, option, paged, reason, rows, text, uuid } from "./shared.js";

const CATEGORIES = ["account", "device", "product", "payment", "receipt", "subscription", "compliance", "other"];
const STATUSES = ["open", "assigned", "in_progress", "waiting_for_merchant", "waiting_for_provider", "escalated", "resolved", "closed"];
const PRIORITIES = ["low", "normal", "high", "urgent"];
const DONE = ["resolved", "closed"];
const OPEN = `t.status NOT IN ('resolved','closed')`;
const id = (req) => uuid(req.params.id);

const TICKETS = `SELECT t.id,t.ticket_number,t.merchant_id,t.subject,t.category,t.priority,t.status,t.assigned_to,t.escalated_to,t.last_reply_by,
  t.created_at,t.updated_at,t.resolved_at,t.branch_id,t.register_id,t.transaction_id,
  u."companyName" AS company,a.name AS agent,b.name AS branch,r.name AS register,x.receipt_number AS receipt
  FROM support_tickets t JOIN "user" u ON u.id=t.merchant_id LEFT JOIN "user" a ON a.id=t.assigned_to
  LEFT JOIN branches b ON b.id=t.branch_id LEFT JOIN pos_registers r ON r.id=t.register_id LEFT JOIN pos_transactions x ON x.id=t.transaction_id`;

/**
 * Which tickets the caller may open. Owners: their own. Support, Admin and Super Admin: all.
 * Finance and Compliance: assigned to them, or escalated to their team. `$1` is the user, `$2` the role.
 */
const scope = (req) => (!req.platform ? "t.merchant_id=$1 AND $2::text IS NOT NULL" : has(req, "tickets_all") ? "$1::text IS NOT NULL AND $2::text IS NOT NULL" : "(t.assigned_to=$1 OR t.escalated_to=$2)");
const scopeParams = (req) => [req.user.id, req.platform?.role ?? "merchant"];
const byPriority = "CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END";

async function ticket(db, req, { lock = false } = {}) {
  const found = await maybeOne(db, `${TICKETS} WHERE ${scope(req)} AND t.id=$3`, [...scopeParams(req), id(req)]);
  if (!found) fail("Ticket not found.", 404);
  if (!lock) return found;
  // Lock, then use the fresh row: a colleague may have changed it in between.
  return { ...found, ...(await one(db, "SELECT status,priority,assigned_to,escalated_to FROM support_tickets WHERE id=$1 FOR UPDATE", [found.id])) };
}

/** Ends every pending or running access on a ticket (closed, reassigned, resolved). */
async function endGrants(db, ticketId) {
  await db.query("UPDATE support_access_requests SET ended_at=now(),outcome='ended' WHERE ticket_id=$1 AND ended_at IS NULL", [ticketId]);
}

const GRANTS = `SELECT g.id,g.ticket_id,t.ticket_number,t.subject,t.merchant_id,m."companyName" AS company,g.agent_id,u.name AS agent,p.role AS agent_role,
  g.reason,g.requested_at,g.approved_at,g.first_viewed_at,g.expires_at,g.ended_at,
  CASE WHEN g.ended_at IS NULL AND g.expires_at<=now() THEN 'expired' ELSE g.outcome END AS status
  FROM support_access_requests g JOIN support_tickets t ON t.id=g.ticket_id JOIN "user" u ON u.id=g.agent_id
  JOIN "user" m ON m.id=t.merchant_id LEFT JOIN platform_members p ON p.user_id=g.agent_id`;

/** The merchant's own branch, register or receipt; anything else is refused as unknown. */
async function ownRecord(db, table, merchantId, recordId) {
  if (recordId === undefined || recordId === null || recordId === "") return null;
  return (await one(db, `SELECT id FROM ${table} WHERE id=$1 AND merchant_id=$2`, [uuid(recordId), merchantId])).id;
}

/** Endpoints that merchants and staff share; only the ticket scope and what they may change differ. */
function sharedRoutes(router) {
  router.get("/tickets/:id", handle(async (req) => {
    const found = await ticket(pool, req);
    const messages = await rows(
      pool,
      `SELECT m.id,m.created_at,m.body,m.internal,u.name,m.author_id<>$3 AS staff FROM support_messages m LEFT JOIN "user" u ON u.id=m.author_id
       WHERE m.ticket_id=$1 AND ($2 OR NOT m.internal) ORDER BY m.created_at`,
      [found.id, Boolean(req.platform), found.merchant_id]
    );
    const grants = await rows(pool, `${GRANTS} WHERE g.ticket_id=$1 ORDER BY g.requested_at DESC LIMIT 20`, [found.id]);
    const attachments = await rows(pool, "SELECT id,mime,created_at,author_id<>$2 AS staff FROM support_attachments WHERE ticket_id=$1 ORDER BY created_at", [found.id, found.merchant_id]);
    return { ...found, messages, grants, attachments };
  }));

  router.post("/tickets/:id/messages", handle((req) =>
    transaction(async (db) => {
      const t = await ticket(db, req, { lock: true });
      const internal = req.body.internal === true;
      if (!req.platform && internal) fail("Staff only.", 403);
      if (t.status === "closed") fail("Reopen the ticket first.", 409);
      const message = await one(db, "INSERT INTO support_messages(ticket_id,author_id,body,internal) VALUES($1,$2,$3,$4) RETURNING id", [t.id, req.user.id, text(req.body.message, 4000), internal]);
      if (!internal) {
        // The conversation moves the ticket on by itself: a merchant's answer ends the waiting.
        const next = req.platform ? (["open", "assigned"].includes(t.status) && t.assigned_to ? "in_progress" : t.status) : t.status === "waiting_for_merchant" ? "in_progress" : t.status;
        await db.query("UPDATE support_tickets SET updated_at=now(),last_reply_by=$2,status=$3 WHERE id=$1", [t.id, req.platform ? "staff" : "merchant", next]);
        if (req.platform) await notifyMerchant(db, t.merchant_id, "New reply from StarPay support", t.subject);
      }
      await audit(db, req, internal ? "internal_note" : "ticket_reply", { merchant: t.merchant_id, target: t.id });
      return message;
    })
  ));

  router.patch("/tickets/:id", handle((req) =>
    transaction(async (db) => {
      const t = await ticket(db, req, { lock: true });
      let status = option(req.body.status ?? t.status, STATUSES);
      const priority = option(req.body.priority ?? t.priority, PRIORITIES);
      if (!req.platform && (!["open", "closed"].includes(status) || priority !== t.priority)) fail("Staff only.", 403);
      // For the merchant "open" means reopen; it must not take a ticket away from the team working on it.
      if (!req.platform && status === "open" && t.status !== "open" && !DONE.includes(t.status)) fail("This ticket is already open.", 409);
      if (status === "escalated" && t.status !== "escalated") fail("Choose the team to escalate to.", 400);
      // A reopened ticket goes back to the agent who had it.
      if (status === "open" && DONE.includes(t.status) && t.assigned_to) status = "assigned";
      if (DONE.includes(status)) await endGrants(db, t.id);
      await db.query(
        `UPDATE support_tickets SET status=$1,priority=$2,updated_at=now(),
         resolved_at=CASE WHEN $4 THEN coalesce(resolved_at,now()) ELSE NULL END,
         escalated_to=CASE WHEN $1='escalated' THEN escalated_to ELSE NULL END WHERE id=$3`,
        [status, priority, t.id, DONE.includes(status)]
      );
      if (req.platform && status !== t.status) {
        await notifyMerchant(db, t.merchant_id, status === "resolved" ? "Your support ticket is resolved" : "Your support ticket has a new status", t.subject);
      }
      await audit(db, req, "ticket_updated", { merchant: t.merchant_id, target: t.id, before: { status: t.status, priority: t.priority }, after: { status, priority } });
      return { status, priority };
    })
  ));

  const screenshots = raw({ type: ["image/png", "image/jpeg", "image/webp"], limit: "10mb" });
  router.post("/tickets/:id/attachments", screenshots, handle((req) =>
    transaction(async (db) => {
      const t = await ticket(db, req, { lock: true });
      if (DONE.includes(t.status)) fail("Reopen the ticket first.", 409);
      const body = req.body;
      if (!Buffer.isBuffer(body) || body.length < 12) fail("Choose a PNG, JPEG or WebP image.");
      // The content decides the type, not the header the browser sent.
      const type =
        body.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? "image/png"
          : body.subarray(0, 3).toString("hex") === "ffd8ff" ? "image/jpeg"
            : body.toString("ascii", 0, 4) === "RIFF" && body.toString("ascii", 8, 12) === "WEBP" ? "image/webp"
              : null;
      if (!type || type !== req.get("content-type")) fail("Image type mismatch.");
      const [{ count }] = await rows(db, "SELECT count(*)::int FROM support_attachments WHERE ticket_id=$1", [t.id]);
      if (count >= 20) fail("A ticket can have up to 20 screenshots.", 409);
      const file = await one(db, "INSERT INTO support_attachments(ticket_id,author_id,mime,content) VALUES($1,$2,$3,$4) RETURNING id", [t.id, req.user.id, type, body]);
      await audit(db, req, "support_attachment", { merchant: t.merchant_id, target: t.id, details: { attachment: file.id } });
      return file;
    })
  ));
  router.get("/tickets/:id/attachments/:file", async (req, res) => {
    const t = await ticket(pool, req);
    const file = await one(pool, "SELECT mime,content FROM support_attachments WHERE ticket_id=$1 AND id=$2", [t.id, uuid(req.params.file)]);
    res
      .set({ "Cache-Control": "private, no-store", "Content-Disposition": `attachment; filename="screenshot.${file.mime.split("/")[1]}"` })
      .type(file.mime)
      .send(Buffer.from(file.content));
  });
}

/** approve / reject / revoke by the owner, end by the agent. One statement, so a race has one winner. */
function decide(router, action) {
  const approve = action === "approve";
  const pending = approve || action === "reject";
  const staff = action === "end";
  const outcome = { approve: "approved", reject: "rejected", revoke: "revoked", end: "ended" }[action];
  router.post(`${pending ? "/access-requests" : "/access-sessions"}/:id/${action}`, handle((req) =>
    transaction(async (db) => {
      const { support_access_minutes: minutes } = await getSettings(db);
      const grant = await maybeOne(
        db,
        `UPDATE support_access_requests g SET outcome=$1,
           approved_at=CASE WHEN $2 THEN now() ELSE approved_at END,
           expires_at=CASE WHEN $2 THEN now()+make_interval(mins=>$6::int) ELSE expires_at END,
           ended_at=CASE WHEN $2 THEN NULL ELSE now() END
         FROM support_tickets t WHERE g.ticket_id=t.id AND t.assigned_to=g.agent_id AND ${OPEN}
           AND g.id=$3 AND ${staff ? "g.agent_id" : "t.merchant_id"}=$4 AND g.outcome=$5 AND g.expires_at>now() AND g.ended_at IS NULL
         RETURNING g.id,g.expires_at,g.agent_id,t.merchant_id,t.id AS ticket_id,t.subject`,
        [outcome, approve, id(req), req.user.id, pending ? "pending" : "approved", minutes]
      );
      if (!grant) fail("This access request is no longer active.", 404);
      if (staff) await notifyMerchant(db, grant.merchant_id, "Support access ended", grant.subject);
      await audit(db, req, staff ? "support_session_ended" : `support_access_${outcome}`, { merchant: grant.merchant_id, target: grant.ticket_id, details: { session: grant.id, agent: grant.agent_id } });
      return { id: grant.id, status: outcome, expires_at: grant.expires_at };
    })
  ));
}

export function merchantSupportRoutes(router) {
  router.get("/tickets", handle((req) =>
    paged(
      pool,
      req,
      `${TICKETS} WHERE ${scope(req)} AND ($3='' OR ($3='open' AND ${OPEN}) OR ($3='done' AND NOT ${OPEN}))`,
      [...scopeParams(req), filterOption(req, "view", ["open", "done"])],
      "updated_at DESC, id"
    )
  ));
  /** What a ticket can be about: the owner's branches, registers and latest receipts. */
  router.get("/options", handle(async (req) => ({
    branches: await rows(pool, "SELECT id,name FROM branches WHERE merchant_id=$1 AND active ORDER BY name", [req.user.id]),
    registers: await rows(pool, "SELECT id,name,terminal_id,branch_id FROM pos_registers WHERE merchant_id=$1 ORDER BY name LIMIT 200", [req.user.id]),
    transactions: await rows(pool, "SELECT id,receipt_number,transaction_datetime,gross_amount_ore,is_training FROM pos_transactions WHERE merchant_id=$1 ORDER BY transaction_datetime DESC LIMIT 30", [req.user.id]),
  })));
  router.post("/tickets", handle((req) =>
    transaction(async (db) => {
      const subject = text(req.body.subject, 200, "Enter a subject.");
      const message = text(req.body.message, 4000, "Describe the problem.");
      const category = option(req.body.category, CATEGORIES);
      const created = await one(
        db,
        `INSERT INTO support_tickets(merchant_id,subject,category,branch_id,register_id,transaction_id) VALUES($1,$2,$3,$4,$5,$6)
         RETURNING id,ticket_number,status`,
        [
          req.user.id, subject, category,
          await ownRecord(db, "branches", req.user.id, req.body.branchId),
          await ownRecord(db, "pos_registers", req.user.id, req.body.registerId),
          await ownRecord(db, "pos_transactions", req.user.id, req.body.transactionId),
        ]
      );
      await db.query("INSERT INTO support_messages(ticket_id,author_id,body) VALUES($1,$2,$3)", [created.id, req.user.id, message]);
      await audit(db, req, "ticket_created", { merchant: req.user.id, target: created.id, details: { category } });
      return created;
    })
  ));
  router.get("/access-requests", handle((req) => rows(pool, `${GRANTS} WHERE t.merchant_id=$1 ORDER BY g.requested_at DESC LIMIT 100`, [req.user.id])));
  for (const action of ["approve", "reject", "revoke"]) decide(router, action);
  sharedRoutes(router);
}

/**
 * What an agent sees during an approved session, one module at a time. Read-only and limited to what
 * the owner agreed to: no credentials, no card data, customers masked, no export.
 */
const VIEWS = {
  overview: async (db, merchant) => {
    const { id: _id, company, cvr, country, branches, devices, subscription, plan, verification, account_status, lifecycle, last_activity } = await loadMerchant(db, merchant);
    return { company, cvr, country, branches, devices, subscription, plan, verification, account_status, lifecycle, last_activity };
  },
  products: (db, merchant) =>
    rows(db, "SELECT name,product_code,barcode,sale_price_ore,tax_rate_bps,is_active,version,updated_at FROM products WHERE merchant_id=$1 AND deleted_at IS NULL ORDER BY name LIMIT 200", [merchant]),
  inventory: (db, merchant) =>
    rows(db, "SELECT name,product_code,stock_quantity_milli,low_stock_threshold_milli,critical_stock_threshold_milli,stock_updated_at FROM products WHERE merchant_id=$1 AND deleted_at IS NULL AND track_stock ORDER BY stock_quantity_milli,name LIMIT 200", [merchant]),
  devices: async (db, merchant) =>
    rows(db, `SELECT name,branch,terminal_id,model,app_version,connection,sync,pending,failed,last_heartbeat_at,last_sync,last_z_report FROM (${REGISTERS}) r WHERE merchant_id=$2 ORDER BY name LIMIT 200`, [(await getSettings(db)).device_offline_minutes, merchant]),
  transactions: (db, merchant) =>
    rows(
      db,
      `SELECT t.receipt_number,t.status,t.is_training,t.transaction_datetime,r.name AS register,
       (SELECT string_agg(DISTINCT p.status,', ') FROM payment_intents p WHERE p.transaction_id=t.id) AS card_status
       FROM pos_transactions t LEFT JOIN pos_registers r ON r.id=t.device_id WHERE t.merchant_id=$1 ORDER BY t.transaction_datetime DESC LIMIT 100`,
      [merchant]
    ),
  customers: (db, merchant) =>
    rows(
      db,
      `SELECT customer_number,left(name,1)||'***' AS name,CASE WHEN email IS NULL THEN NULL ELSE left(email,1)||'***' END AS email,
       CASE WHEN phone IS NULL THEN NULL ELSE '***'||right(phone,2) END AS phone,points_balance,visit_count FROM customers
       WHERE merchant_id=$1 AND anonymized_at IS NULL ORDER BY created_at DESC LIMIT 100`,
      [merchant]
    ),
  settings: async (db, merchant) => ({
    ...(await maybeOne(db, "SELECT low_margin_pct,require_team_2fa,block_other_branch_login FROM merchant_settings WHERE merchant_id=$1", [merchant])),
    payment_methods: await rows(db, "SELECT description AS name,code,is_active FROM payment_methods WHERE merchant_id=$1 ORDER BY description", [merchant]),
    taxes: await rows(db, "SELECT name,rate_bps,is_active FROM taxes WHERE merchant_id=$1 ORDER BY rate_bps DESC", [merchant]),
  }),
};

export function staffSupportRoutes(router) {
  router.get("/tickets", handle((req) =>
    paged(
      pool,
      req,
      `${TICKETS} WHERE ${scope(req)} AND ($3='' OR t.merchant_id=$3) AND ($4='' OR t.status=$4) AND ($5='' OR t.priority=$5) AND ($6='' OR t.category=$6)
       AND ($7='' OR ($7='open' AND ${OPEN}) OR ($7='done' AND NOT ${OPEN}) OR ($7='mine' AND t.assigned_to=$1 AND ${OPEN}) OR ($7='unassigned' AND t.assigned_to IS NULL AND ${OPEN}))
       AND concat_ws(' ',t.ticket_number,t.subject,u."companyName") ILIKE $8`,
      [
        ...scopeParams(req), filter(req, "merchant"), filterOption(req, "status", STATUSES), filterOption(req, "priority", PRIORITIES),
        filterOption(req, "category", CATEGORIES), filterOption(req, "view", ["open", "done", "mine", "unassigned"]), like(filter(req, "q")),
      ],
      `(status IN ('resolved','closed')), ${byPriority}, updated_at DESC, id`
    )
  ));
  /** Small numbers for the console menu. */
  router.get("/counts", handle(async (req) =>
    one(
      pool,
      `SELECT count(*) FILTER (WHERE t.assigned_to=$1)::int AS mine, count(*) FILTER (WHERE t.assigned_to=$1 AND t.last_reply_by='merchant')::int AS awaiting_reply,
       count(*) FILTER (WHERE t.assigned_to IS NULL)::int AS unassigned, count(*)::int AS open FROM support_tickets t WHERE ${scope(req)} AND ${OPEN}`,
      scopeParams(req)
    )
  ));
  router.get("/agents", handle((req) => {
    if (!has(req, "tickets_all")) fail("Your platform role does not include this action.", 403);
    return rows(pool, `SELECT p.user_id AS id,u.name,p.role FROM platform_members p JOIN "user" u ON u.id=p.user_id WHERE p.active ORDER BY u.name`);
  }));
  router.post("/tickets/:id/assign", platformOnly("tickets_all"), handle((req) =>
    transaction(async (db) => {
      const t = await ticket(db, req, { lock: true });
      const agent = await one(db, `SELECT p.user_id,p.role,u.name FROM platform_members p JOIN "user" u ON u.id=p.user_id WHERE p.active AND p.user_id=$1`, [text(req.body.agent)]);
      if (DONE.includes(t.status)) fail("Reopen the ticket before assigning it.", 409);
      if (agent.user_id === t.assigned_to) return { agent: agent.user_id };
      await endGrants(db, t.id);
      await db.query("UPDATE support_tickets SET assigned_to=$1,status=CASE WHEN status='open' THEN 'assigned' ELSE status END,updated_at=now() WHERE id=$2", [agent.user_id, t.id]);
      await audit(db, req, "ticket_assigned", { merchant: t.merchant_id, target: t.id, before: { agent: t.assigned_to }, after: { agent: agent.user_id } });
      return { agent: agent.user_id };
    })
  ));
  router.post("/tickets/:id/escalate", platformOnly("tickets_all"), handle((req) =>
    transaction(async (db) => {
      const t = await ticket(db, req, { lock: true });
      const team = option(req.body.team, ["finance", "compliance"]);
      if (DONE.includes(t.status)) fail("Reopen the ticket first.", 409);
      const note = text(req.body.note, 4000, "Tell the team what you need.");
      await db.query("UPDATE support_tickets SET escalated_to=$1,status='escalated',updated_at=now() WHERE id=$2", [team, t.id]);
      await db.query("INSERT INTO support_messages(ticket_id,author_id,body,internal) VALUES($1,$2,$3,true)", [t.id, req.user.id, note]);
      await audit(db, req, "ticket_escalated", { merchant: t.merchant_id, target: t.id, before: { status: t.status, team: t.escalated_to }, after: { status: "escalated", team } });
      return { team };
    })
  ));
  router.post("/tickets/:id/access-request", platformOnly("assist"), handle((req) =>
    transaction(async (db) => {
      const t = await ticket(db, req, { lock: true });
      if (t.assigned_to !== req.user.id || DONE.includes(t.status)) fail("An active ticket assigned to you is required.", 403);
      const why = reason(req);
      const { support_request_hours: hours } = await getSettings(db);
      await endGrants(db, t.id);
      const grant = await one(
        db,
        "INSERT INTO support_access_requests(ticket_id,agent_id,reason,expires_at) VALUES($1,$2,$3,now()+make_interval(hours=>$4::int)) RETURNING id,expires_at",
        [t.id, req.user.id, why, hours]
      );
      await notifyMerchant(db, t.merchant_id, "StarPay asks to see your data", `${req.user.name}: ${why}`);
      await audit(db, req, "support_access_requested", { merchant: t.merchant_id, target: t.id, reason: why, details: { session: grant.id } });
      return grant;
    })
  ));
  /** Own sessions; Super Admins and Admins can also see the whole team's (never open them). */
  router.get("/access-sessions", platformOnly("assist"), handle((req) =>
    rows(
      pool,
      `SELECT * FROM (${GRANTS}) s WHERE ($1 OR agent_id=$2) AND ($3='' OR status=$3) ORDER BY requested_at DESC LIMIT 100`,
      [has(req, "activate"), req.user.id, filterOption(req, "status", ["pending", "approved", "rejected", "revoked", "expired", "ended"])]
    )
  ));
  decide(router, "end");
  router.get("/access-sessions/:id/:module", platformOnly("assist"), handle((req) =>
    transaction(async (db) => {
      const name = req.params.module;
      if (!Object.hasOwn(VIEWS, name)) fail("This information is not part of support access.", 404);
      // Checked on every module: approved, not ended or expired, same agent, ticket still theirs and open.
      const grant = await maybeOne(
        db,
        `SELECT g.id,g.ticket_id,g.first_viewed_at,g.expires_at,t.merchant_id,u."companyName" AS company FROM support_access_requests g
         JOIN support_tickets t ON t.id=g.ticket_id JOIN "user" u ON u.id=t.merchant_id
         WHERE g.id=$1 AND g.agent_id=$2 AND t.assigned_to=g.agent_id AND g.ended_at IS NULL AND g.outcome='approved' AND g.expires_at>now() AND ${OPEN} FOR UPDATE OF g`,
        [id(req), req.user.id]
      );
      if (!grant) fail("Support access has ended.", 404);
      const details = { session: grant.id, module: name };
      if (!grant.first_viewed_at) {
        await db.query("UPDATE support_access_requests SET first_viewed_at=now() WHERE id=$1", [grant.id]);
        await audit(db, req, "support_session_started", { merchant: grant.merchant_id, target: grant.ticket_id, details });
      }
      await audit(db, req, "support_view", { merchant: grant.merchant_id, target: grant.ticket_id, details });
      return { module: name, company: grant.company, expiresAt: grant.expires_at, data: await VIEWS[name](db, grant.merchant_id) };
    })
  ));
  sharedRoutes(router);
}

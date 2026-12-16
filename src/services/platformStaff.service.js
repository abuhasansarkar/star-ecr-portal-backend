import crypto from "node:crypto";
import { auth } from "../config/auth.js";
import { pool } from "../config/db.js";
import { env } from "../config/env.js";
import { isMailerConfigured, sendMail } from "../config/mailer.js";
import { ApiError } from "../utils/ApiError.js";
import { errorFields, log } from "../utils/logger.js";
import { audit, transaction } from "./platformPolicy.js";

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");
const ROLE_NAMES = { super_admin: "Super Admin", admin: "Admin", support: "Support Agent", finance: "Finance", compliance: "Compliance" };

/** A dedicated login: verified, without a company, registers or a subscription of its own. */
const DEDICATED = `u."emailVerified" AND u.role='merchant' AND u.cvr IS NULL
  AND NOT EXISTS(SELECT 1 FROM pos_registers x WHERE x.merchant_id=u.id) AND NOT EXISTS(SELECT 1 FROM subscriptions x WHERE x.merchant_id=u.id)`;

export async function inviteStaff(req, { email, role }) {
  if (!isMailerConfigured()) throw new ApiError(503, "Configure email delivery first.");
  const { rows: [existing] } = await pool.query(`SELECT u.role,(${DEDICATED}) AS dedicated FROM "user" u WHERE lower(u.email)=$1`, [email]);
  if (existing?.role === "admin") throw new ApiError(409, "This person already has a platform account.");
  if (existing && !existing.dedicated) throw new ApiError(409, "This email belongs to a merchant or team login. Use a separate staff email.");

  const token = crypto.randomBytes(32).toString("base64url");
  const invitation = await transaction(async (db) => {
    // A new invitation to the same address replaces the older ones.
    await db.query("UPDATE platform_invitations SET revoked_at=now() WHERE email=$1 AND accepted_at IS NULL AND revoked_at IS NULL", [email]);
    const { rows: [row] } = await db.query(
      "INSERT INTO platform_invitations(email,role,invited_by,token_hash) VALUES($1,$2,$3,$4) RETURNING id,email,role,expires_at",
      [email, role, req.user.id, sha256(token)]
    );
    await audit(db, req, "staff_invited", { target: email, after: { role } });
    return row;
  });
  const link = `${env.CLIENT_URL.replace(/\/+$/, "")}/platform-invite?token=${encodeURIComponent(token)}`;
  const lines = [
    `Du er inviteret til StarPays platform som ${ROLE_NAMES[role]}.`,
    "Opret din adgang her (gyldig i 48 timer):",
    link,
    "Hvis du ikke forventede denne mail, kan du ignorere den.",
  ];
  try {
    const { delivered } = await sendMail({
      to: email,
      subject: "Invitation til StarPay Platform",
      text: lines.join("\n\n"),
      html: `<p>${lines[0]}</p><p>${lines[1]}</p><p><a href="${link}">${link}</a></p><p>${lines[3]}</p>`,
    });
    if (!delivered) throw new Error("not delivered");
  } catch (error) {
    // The link exists only in that email, so the invitation is withdrawn with it.
    await pool.query("UPDATE platform_invitations SET revoked_at=now() WHERE id=$1", [invitation.id]);
    log("warn", "Staff invitation email failed", { invitationId: invitation.id, ...errorFields(error) });
    throw new ApiError(502, "The invitation email could not be sent, so no invitation was created. Please try again shortly.");
  }
  return invitation;
}

async function usableInvitation(token) {
  const { rows: [row] } = await pool.query("SELECT * FROM platform_invitations WHERE token_hash=$1", [sha256(token)]);
  if (!row) throw new ApiError(404, "This invitation link is not valid.");
  if (row.accepted_at) throw new ApiError(410, "This invitation has already been used. Sign in instead.");
  if (row.revoked_at) throw new ApiError(410, "This invitation was withdrawn. Ask for a new one.");
  if (new Date(row.expires_at).getTime() <= Date.now()) throw new ApiError(410, "This invitation has expired. Ask for a new one.");
  return row;
}

/** Only reveals something to whoever holds the secret link. */
export async function lookupStaffInvitation(token) {
  const invitation = await usableInvitation(token);
  const { rowCount } = await pool.query('SELECT 1 FROM "user" WHERE lower(email)=$1', [invitation.email]);
  return { email: invitation.email, role: invitation.role, expiresAt: invitation.expires_at, hasAccount: rowCount > 0 };
}

/** Uses the invitation once, makes the person staff and signs out every older session. */
async function join(db, invitation, user) {
  const { rowCount } = await db.query(
    "UPDATE platform_invitations SET accepted_at=now() WHERE id=$1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>now()",
    [invitation.id]
  );
  if (!rowCount) throw new ApiError(410, "This invitation has already been used.");
  await db.query("INSERT INTO platform_members(user_id,role,invited_by) VALUES($1,$2,$3)", [user.id, invitation.role, invitation.invited_by]);
  await db.query(`UPDATE "user" SET role='admin',"emailVerified"=true,"updatedAt"=now() WHERE id=$1`, [user.id]);
  await db.query('DELETE FROM session WHERE "userId"=$1', [user.id]);
  await audit(db, { user, platform: { role: invitation.role } }, "invitation_accepted", { target: user.id, after: { role: invitation.role } });
  return { email: invitation.email, role: invitation.role };
}

/** The link proved the email address, so the invited person only chooses a name and a password. */
export async function acceptStaffInvitation({ token, name, password }) {
  const invitation = await usableInvitation(token);
  const { rowCount } = await pool.query('SELECT 1 FROM "user" WHERE lower(email)=$1', [invitation.email]);
  if (rowCount) throw new ApiError(409, "This email already has a StarPay account. Sign in and open the invitation link again.");
  let created;
  try {
    created = (await auth.api.signUpEmail({ body: { email: invitation.email, password, name } }))?.user;
    if (!created?.id) throw new Error("Account could not be created.");
    return await transaction((db) => join(db, invitation, { id: created.id }));
  } catch (error) {
    if (created?.id) await pool.query(`DELETE FROM "user" WHERE id=$1 AND role='merchant'`, [created.id]).catch(() => {});
    if (error instanceof ApiError) throw error;
    throw new ApiError(400, error?.body?.message || "Could not create your account.");
  }
}

/** For someone already signed in with the invited, dedicated address. */
export async function acceptStaffInvitationSignedIn(req, token) {
  if (req.actor) throw new ApiError(403, "Use a dedicated staff account.");
  const invitation = await usableInvitation(token);
  return transaction(async (db) => {
    const { rows: [user] } = await db.query(`SELECT u.id,lower(u.email) AS email FROM "user" u WHERE u.id=$1 AND ${DEDICATED} FOR UPDATE`, [req.user.id]);
    if (!user || user.email !== invitation.email) throw new ApiError(403, "Sign in with the invited email on an account without a company.");
    return join(db, invitation, user);
  });
}

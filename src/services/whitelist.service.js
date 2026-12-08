import { db } from "../config/db.js";
import { cryptoWhitelist } from "../db/schema.js";
import { eq, and, desc, sql } from "drizzle-orm";
import { recordConfigAudit } from "../utils/audit.js";

/**
 * The whitelist lets StarPay admins approve a business that has no Danish CVR (signs up with
 * CVR 00000000). Each entry is a know-your-business record: country, national registration
 * number, evidence notes, and which admin approved it when.
 */
const entryFields = {
  id: cryptoWhitelist.id,
  email: cryptoWhitelist.email,
  merchantName: cryptoWhitelist.merchantName,
  notes: cryptoWhitelist.notes,
  country: cryptoWhitelist.country,
  registrationNumber: cryptoWhitelist.registrationNumber,
  approvedByUserId: cryptoWhitelist.approvedByUserId,
  approvedAt: cryptoWhitelist.approvedAt,
  isActive: cryptoWhitelist.isActive,
  createdAt: cryptoWhitelist.createdAt,
};

/**
 * Whitelist changes are platform decisions, not a merchant's own setup, so they are logged in the
 * acting admin's activity log. Without an admin (scripts, seeding) there is no one to file it under.
 */
async function auditWhitelist(actorUserId, entityId, action, oldValues, newValues) {
  if (!actorUserId) return;
  await recordConfigAudit(db, { merchantId: actorUserId, actorUserId, entityType: "crypto_whitelist", entityId: String(entityId), action, oldValues, newValues });
}

/**
 * Checks if a given email is approved for signup without a Danish CVR.
 */
export async function isEmailWhitelisted(email) {
  if (!email) return false;
  const normalizedEmail = email.trim().toLowerCase();

  const rows = await db
    .select({ id: cryptoWhitelist.id })
    .from(cryptoWhitelist)
    .where(and(sql`LOWER(${cryptoWhitelist.email}) = ${normalizedEmail}`, eq(cryptoWhitelist.isActive, true)))
    .limit(1);

  return rows.length > 0;
}

/**
 * Approves (or re-approves) an email for signup without a Danish CVR.
 */
export async function addToWhitelist({ email, merchantName, notes = "", country, registrationNumber, approvedByUserId = null }) {
  const normalizedEmail = email.trim().toLowerCase();
  const approval = {
    merchantName,
    notes,
    country: country ? country.toUpperCase() : null,
    registrationNumber: registrationNumber || null,
    approvedByUserId,
    approvedAt: new Date(),
  };

  const [entry] = await db
    .insert(cryptoWhitelist)
    .values({ email: normalizedEmail, ...approval })
    .onConflictDoUpdate({
      target: cryptoWhitelist.email,
      set: { ...approval, isActive: true, updatedAt: new Date() },
    })
    .returning(entryFields);

  await auditWhitelist(approvedByUserId, entry.id, "create", null, entry);
  return entry;
}

/**
 * Retrieves all approved entries, newest first.
 */
export async function getWhitelistedEmails() {
  return db.select(entryFields).from(cryptoWhitelist).orderBy(desc(cryptoWhitelist.createdAt));
}

/**
 * Updates an existing entry by ID (activate/deactivate, or correct the business details).
 */
export async function updateWhitelistEntry(id, { isActive, merchantName, notes, country, registrationNumber }, actorUserId = null) {
  const before = await db.select().from(cryptoWhitelist).where(eq(cryptoWhitelist.id, id)).limit(1);
  if (!before.length) return null;

  const patch = { updatedAt: new Date() };
  if (typeof isActive === "boolean") patch.isActive = isActive;
  if (typeof merchantName === "string") patch.merchantName = merchantName;
  if (typeof notes === "string") patch.notes = notes;
  if (typeof country === "string") patch.country = country.toUpperCase();
  if (typeof registrationNumber === "string") patch.registrationNumber = registrationNumber;

  const [updated] = await db.update(cryptoWhitelist).set(patch).where(eq(cryptoWhitelist.id, id)).returning(entryFields);

  await auditWhitelist(actorUserId, id, "update", before[0], updated);
  return updated || null;
}

/**
 * Deletes an entry by ID.
 */
export async function deleteWhitelistEntry(id, actorUserId = null) {
  const before = await db.select().from(cryptoWhitelist).where(eq(cryptoWhitelist.id, id)).limit(1);
  if (!before.length) return null;

  const [deleted] = await db.delete(cryptoWhitelist).where(eq(cryptoWhitelist.id, id)).returning({ id: cryptoWhitelist.id });

  await auditWhitelist(actorUserId, id, "delete", before[0], null);
  return deleted || null;
}

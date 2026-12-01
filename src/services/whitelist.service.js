import { db } from "../config/db.js";
import { cryptoWhitelist } from "../db/schema.js";
import { eq, and, desc, sql } from "drizzle-orm";

/**
 * Checks if a given email is whitelisted for crypto-only registration.
 */
export async function isEmailWhitelisted(email) {
  if (!email) return false;
  const normalizedEmail = email.trim().toLowerCase();

  const rows = await db
    .select({
      id: cryptoWhitelist.id,
      email: cryptoWhitelist.email,
      merchantName: cryptoWhitelist.merchantName,
      isActive: cryptoWhitelist.isActive,
    })
    .from(cryptoWhitelist)
    .where(
      and(
        sql`LOWER(${cryptoWhitelist.email}) = ${normalizedEmail}`,
        eq(cryptoWhitelist.isActive, true)
      )
    )
    .limit(1);

  return rows.length > 0;
}

/**
 * Adds an email to the crypto whitelist.
 */
export async function addToWhitelist({ email, merchantName, notes = "" }) {
  const normalizedEmail = email.trim().toLowerCase();

  const [entry] = await db
    .insert(cryptoWhitelist)
    .values({
      email: normalizedEmail,
      merchantName,
      notes,
    })
    .onConflictDoUpdate({
      target: cryptoWhitelist.email,
      set: {
        isActive: true,
        merchantName,
        notes,
        updatedAt: new Date(),
      },
    })
    .returning({
      id: cryptoWhitelist.id,
      email: cryptoWhitelist.email,
      merchantName: cryptoWhitelist.merchantName,
      notes: cryptoWhitelist.notes,
      isActive: cryptoWhitelist.isActive,
      createdAt: cryptoWhitelist.createdAt,
    });

  return entry;
}

/**
 * Retrieves all whitelisted crypto emails.
 */
export async function getWhitelistedEmails() {
  return db
    .select({
      id: cryptoWhitelist.id,
      email: cryptoWhitelist.email,
      merchantName: cryptoWhitelist.merchantName,
      notes: cryptoWhitelist.notes,
      isActive: cryptoWhitelist.isActive,
      createdAt: cryptoWhitelist.createdAt,
    })
    .from(cryptoWhitelist)
    .orderBy(desc(cryptoWhitelist.createdAt));
}

/**
 * Updates an existing crypto whitelist entry by ID.
 */
export async function updateWhitelistEntry(id, { isActive, merchantName, notes }) {
  const patch = { updatedAt: new Date() };
  if (typeof isActive === "boolean") patch.isActive = isActive;
  if (typeof merchantName === "string") patch.merchantName = merchantName;
  if (typeof notes === "string") patch.notes = notes;

  const [updated] = await db
    .update(cryptoWhitelist)
    .set(patch)
    .where(eq(cryptoWhitelist.id, id))
    .returning({
      id: cryptoWhitelist.id,
      email: cryptoWhitelist.email,
      merchantName: cryptoWhitelist.merchantName,
      notes: cryptoWhitelist.notes,
      isActive: cryptoWhitelist.isActive,
      createdAt: cryptoWhitelist.createdAt,
    });

  return updated || null;
}

/**
 * Deletes a crypto whitelist entry by ID.
 */
export async function deleteWhitelistEntry(id) {
  const [deleted] = await db
    .delete(cryptoWhitelist)
    .where(eq(cryptoWhitelist.id, id))
    .returning({ id: cryptoWhitelist.id });

  return deleted || null;
}

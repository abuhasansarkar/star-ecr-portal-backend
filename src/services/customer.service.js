import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { configAuditLogs, customers, loyaltyLedger, loyaltySettings, posTransactions, transactionLines } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { recordConfigAudit } from "../utils/audit.js";
import { oreToDkk } from "../utils/pricing.js";
import { assertStaffRolePermission } from "./branch.service.js";

const ANONYMISED_NAME = "Anonymised customer";

function serializeCustomer(c) {
  return {
    id: c.id,
    customerNumber: c.customerNumber,
    name: c.name,
    email: c.email,
    phone: c.phone,
    notes: c.notes,
    marketingConsent: c.marketingConsent,
    marketingConsentAt: c.marketingConsentAt,
    pointsBalance: c.pointsBalance,
    totalSpent: oreToDkk(Number(c.totalSpentOre)),
    visitCount: c.visitCount,
    lastVisitAt: c.lastVisitAt,
    anonymized: Boolean(c.anonymizedAt),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

function serializeLedger(e) {
  return {
    id: e.id,
    kind: e.kind,
    points: e.points,
    balanceAfter: e.balanceAfter,
    transactionId: e.transactionId,
    reason: e.reason,
    createdAt: e.createdAt,
  };
}

function serializeSettings(s) {
  return {
    enabled: s.enabled,
    pointsPerDkk: s.pointsPerDkkHundredths / 100,
    rewardThresholdPoints: s.rewardThresholdPoints,
    rewardDescription: s.rewardDescription,
    updatedAt: s.updatedAt,
  };
}

const normalizeEmail = (v) => (v ? String(v).trim().toLowerCase() : null);
const normalizePhone = (v) => (v ? String(v).replace(/[\s-]/g, "") : null);

/** Translates the unique-index violations into messages a cashier understands. */
function rethrowUnique(error) {
  const code = error?.code || error?.cause?.code;
  const constraint = error?.constraint || error?.cause?.constraint || "";
  if (code === "23505") {
    if (constraint.includes("email")) throw new ApiError(409, "A customer with this email already exists.");
    if (constraint.includes("phone")) throw new ApiError(409, "A customer with this phone number already exists.");
    throw new ApiError(409, "This customer already exists.");
  }
  throw error;
}

async function loadCustomer(executor, merchantId, id, { lock = false } = {}) {
  let q = executor
    .select()
    .from(customers)
    .where(and(eq(customers.id, id), eq(customers.merchantId, merchantId)))
    .limit(1);
  if (lock) q = q.for("update");
  const [c] = await q;
  if (!c) throw new ApiError(404, "Customer not found.");
  return c;
}

// ---------------------------------------------------------------------------
// Loyalty settings
// ---------------------------------------------------------------------------

export async function getLoyaltySettings(merchantId, executor = db) {
  const [row] = await executor.select().from(loyaltySettings).where(eq(loyaltySettings.merchantId, merchantId)).limit(1);
  return serializeSettings(row ?? { enabled: false, pointsPerDkkHundredths: 100, rewardThresholdPoints: 500, rewardDescription: "", updatedAt: null });
}

export async function updateLoyaltySettings(merchantId, { enabled, pointsPerDkk, rewardThresholdPoints, rewardDescription }, actorUserId = merchantId) {
  const before = await getLoyaltySettings(merchantId);
  const values = {
    merchantId,
    enabled: enabled ?? before.enabled,
    pointsPerDkkHundredths: Math.round((pointsPerDkk ?? before.pointsPerDkk) * 100),
    rewardThresholdPoints: rewardThresholdPoints ?? before.rewardThresholdPoints,
    rewardDescription: rewardDescription ?? before.rewardDescription,
    updatedAt: new Date(),
  };
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(loyaltySettings)
      .values(values)
      .onConflictDoUpdate({ target: loyaltySettings.merchantId, set: values })
      .returning();
    await recordConfigAudit(tx, { merchantId, actorUserId, entityType: "loyalty_settings", entityId: merchantId, action: "update", oldValues: before, newValues: serializeSettings(row) });
    return serializeSettings(row);
  });
}

// ---------------------------------------------------------------------------
// Customers
// ---------------------------------------------------------------------------

export async function listCustomers(merchantId, { search = "", page = 1, limit = 50, includeAnonymized = false } = {}) {
  const conditions = [eq(customers.merchantId, merchantId)];
  if (!includeAnonymized) conditions.push(isNull(customers.anonymizedAt));
  const term = search.trim();
  if (term) {
    const like = `%${term.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const numeric = /^\d{1,9}$/.test(term) ? Number(term) : null;
    conditions.push(
      or(
        ilike(customers.name, like),
        ilike(customers.email, like),
        ilike(customers.phone, `%${normalizePhone(term).replace(/[%_\\]/g, (c) => `\\${c}`)}%`),
        ...(numeric !== null ? [eq(customers.customerNumber, numeric)] : [])
      )
    );
  }
  const where = and(...conditions);
  const [rows, [{ total }]] = await Promise.all([
    db
      .select()
      .from(customers)
      .where(where)
      .orderBy(desc(customers.lastVisitAt), desc(customers.createdAt))
      .limit(limit)
      .offset((page - 1) * limit),
    db.select({ total: sql`COUNT(*)::int` }).from(customers).where(where),
  ]);
  return { items: rows.map(serializeCustomer), pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
}

export async function createCustomer(merchantId, { name, email, phone, notes, marketingConsent = false }, actorUserId = merchantId) {
  try {
    return await db.transaction(async (tx) => {
      // Gap-free customer numbers per merchant (a cashier can look a customer up by number).
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('customer_seq:' || ${merchantId}))`);
      const [{ next }] = await tx
        .select({ next: sql`COALESCE(MAX(${customers.customerNumber}), 0)::int + 1` })
        .from(customers)
        .where(eq(customers.merchantId, merchantId));
      const [row] = await tx
        .insert(customers)
        .values({
          merchantId,
          customerNumber: next,
          name: name.trim(),
          email: normalizeEmail(email),
          phone: normalizePhone(phone),
          notes: notes?.trim() || "",
          marketingConsent: Boolean(marketingConsent),
          marketingConsentAt: marketingConsent ? new Date() : null,
        })
        .returning();
      await recordConfigAudit(tx, { merchantId, actorUserId, entityType: "customer", entityId: row.id, action: "create", newValues: { customerNumber: row.customerNumber } });
      return serializeCustomer(row);
    });
  } catch (error) {
    rethrowUnique(error);
  }
}

export async function getCustomer(merchantId, id) {
  const c = await loadCustomer(db, merchantId, id);
  const [ledger, receipts] = await Promise.all([
    db.select().from(loyaltyLedger).where(eq(loyaltyLedger.customerId, c.id)).orderBy(desc(loyaltyLedger.createdAt), desc(loyaltyLedger.id)).limit(50),
    db
      .select({
        id: posTransactions.id,
        receiptNumber: posTransactions.receiptNumber,
        transactionDatetime: posTransactions.transactionDatetime,
        grossAmountOre: posTransactions.grossAmountOre,
        roundingOre: posTransactions.roundingOre,
        status: posTransactions.status,
        originalTransactionId: posTransactions.originalTransactionId,
      })
      .from(posTransactions)
      .where(and(eq(posTransactions.merchantId, merchantId), eq(posTransactions.customerId, c.id), eq(posTransactions.isTraining, false)))
      .orderBy(desc(posTransactions.transactionDatetime))
      .limit(20),
  ]);
  return {
    ...serializeCustomer(c),
    ledger: ledger.map(serializeLedger),
    receipts: receipts.map((r) => ({
      id: r.id,
      receiptNumber: r.receiptNumber,
      transactionDatetime: r.transactionDatetime,
      amountDue: oreToDkk(r.grossAmountOre + (r.roundingOre || 0)),
      status: r.status,
      isRefund: Boolean(r.originalTransactionId),
    })),
  };
}

/**
 * Everything stored about one customer, for a GDPR access request (Article 15): profile, consent,
 * the whole points history and every purchase with its lines. Training sales are left out. The
 * download is written to the activity log.
 */
export async function exportCustomerData(merchantId, id, actorUserId = merchantId) {
  const c = await loadCustomer(db, merchantId, id);
  const [ledger, receipts] = await Promise.all([
    db.select().from(loyaltyLedger).where(eq(loyaltyLedger.customerId, c.id)).orderBy(desc(loyaltyLedger.createdAt), desc(loyaltyLedger.id)),
    db
      .select({
        id: posTransactions.id,
        receiptNumber: posTransactions.receiptNumber,
        transactionDatetime: posTransactions.transactionDatetime,
        grossAmountOre: posTransactions.grossAmountOre,
        roundingOre: posTransactions.roundingOre,
        status: posTransactions.status,
        originalTransactionId: posTransactions.originalTransactionId,
      })
      .from(posTransactions)
      .where(and(eq(posTransactions.merchantId, merchantId), eq(posTransactions.customerId, c.id), eq(posTransactions.isTraining, false)))
      .orderBy(desc(posTransactions.transactionDatetime)),
  ]);
  const lines = receipts.length
    ? await db
        .select({
          transactionId: transactionLines.transactionId,
          sequenceNo: transactionLines.sequenceNo,
          productName: transactionLines.productName,
          quantityMilli: transactionLines.quantityMilli,
          lineGrossOre: transactionLines.lineGrossOre,
        })
        .from(transactionLines)
        .where(and(eq(transactionLines.merchantId, merchantId), inArray(transactionLines.transactionId, receipts.map((r) => r.id))))
    : [];
  const linesByTx = new Map();
  for (const l of lines.sort((a, b) => a.sequenceNo - b.sequenceNo)) {
    if (!linesByTx.has(l.transactionId)) linesByTx.set(l.transactionId, []);
    linesByTx.get(l.transactionId).push({ product: l.productName, quantity: l.quantityMilli / 1000, amount: oreToDkk(l.lineGrossOre) });
  }
  await recordConfigAudit(db, {
    merchantId,
    actorUserId,
    entityType: "customer",
    entityId: c.id,
    action: "export",
    newValues: { customerId: c.id, receipts: receipts.length, ledgerEntries: ledger.length },
  });
  return {
    exportedAt: new Date().toISOString(),
    customer: serializeCustomer(c),
    pointsHistory: ledger.map(serializeLedger),
    purchases: receipts.map((r) => ({
      receiptNumber: r.receiptNumber,
      date: r.transactionDatetime,
      amount: oreToDkk(r.grossAmountOre + (r.roundingOre || 0)),
      status: r.status,
      isRefund: Boolean(r.originalTransactionId),
      lines: linesByTx.get(r.id) ?? [],
    })),
  };
}

/** Names of the fields that changed. The audit log never holds the customer's details themselves. */
function changedFields(before, after) {
  return ["name", "email", "phone", "notes", "marketingConsent"].filter((k) => (before[k] ?? "") !== (after[k] ?? ""));
}

export async function updateCustomer(merchantId, id, patch, actorUserId = merchantId) {
  try {
    return await db.transaction(async (tx) => {
      const c = await loadCustomer(tx, merchantId, id, { lock: true });
      if (c.anonymizedAt) throw new ApiError(409, "This customer was erased and can no longer be edited.");
      const set = { updatedAt: new Date() };
      if (patch.name !== undefined) set.name = patch.name.trim();
      if (patch.email !== undefined) set.email = normalizeEmail(patch.email);
      if (patch.phone !== undefined) set.phone = normalizePhone(patch.phone);
      if (patch.notes !== undefined) set.notes = patch.notes?.trim() || "";
      if (patch.marketingConsent !== undefined && patch.marketingConsent !== c.marketingConsent) {
        set.marketingConsent = patch.marketingConsent;
        set.marketingConsentAt = patch.marketingConsent ? new Date() : null;
      }
      const [row] = await tx.update(customers).set(set).where(eq(customers.id, c.id)).returning();
      await recordConfigAudit(tx, { merchantId, actorUserId, entityType: "customer", entityId: c.id, action: "update", newValues: { customerNumber: c.customerNumber, changedFields: changedFields(c, row) } });
      return serializeCustomer(row);
    });
  } catch (error) {
    rethrowUnique(error);
  }
}

/**
 * GDPR erasure: personal data is removed for good, while receipts keep pointing at the (now
 * anonymous) customer so fiscal records stay intact. Remaining points are written off.
 */
export async function anonymizeCustomer(merchantId, id, actorUserId = merchantId) {
  return db.transaction(async (tx) => {
    const c = await loadCustomer(tx, merchantId, id, { lock: true });
    if (c.anonymizedAt) return serializeCustomer(c);
    if (c.pointsBalance !== 0) {
      await tx.insert(loyaltyLedger).values({ merchantId, customerId: c.id, kind: "adjust", points: -c.pointsBalance, balanceAfter: 0, reason: "Customer data erased", createdByUserId: actorUserId });
    }
    const [row] = await tx
      .update(customers)
      .set({ name: ANONYMISED_NAME, email: null, phone: null, notes: "", marketingConsent: false, marketingConsentAt: null, pointsBalance: 0, anonymizedAt: new Date(), updatedAt: new Date() })
      .where(eq(customers.id, c.id))
      .returning();
    // Entries written before the log stopped holding personal data: keep who and when, drop the details.
    await tx
      .update(configAuditLogs)
      .set({ oldValues: null, newValues: JSON.stringify({ customerNumber: c.customerNumber, erased: true }) })
      .where(and(eq(configAuditLogs.merchantId, merchantId), eq(configAuditLogs.entityType, "customer"), eq(configAuditLogs.entityId, String(c.id)), eq(configAuditLogs.action, "update")));
    await recordConfigAudit(tx, { merchantId, actorUserId, entityType: "customer", entityId: c.id, action: "anonymize", newValues: { customerNumber: c.customerNumber } });
    return serializeCustomer(row);
  });
}

async function writeLedger(tx, customer, { kind, points, transactionId = null, reason = null, actorUserId = null }) {
  const balanceAfter = customer.pointsBalance + points;
  await tx.update(customers).set({ pointsBalance: balanceAfter, updatedAt: new Date() }).where(eq(customers.id, customer.id));
  const [entry] = await tx
    .insert(loyaltyLedger)
    .values({ merchantId: customer.merchantId, customerId: customer.id, kind, points, balanceAfter, transactionId, reason, createdByUserId: actorUserId })
    .returning();
  customer.pointsBalance = balanceAfter;
  return serializeLedger(entry);
}

/** Portal: give a reward (redeem) or correct a balance (adjust). */
export async function changePoints(merchantId, id, { kind, points, reason, staffUserId }, actorUserId = merchantId) {
  return db.transaction(async (tx) => {
    // From a till: the staff member's POS role must allow adding/removing customer points.
    await assertStaffRolePermission(tx, merchantId, staffUserId, "customerBalance");
    const c = await loadCustomer(tx, merchantId, id, { lock: true });
    if (c.anonymizedAt) throw new ApiError(409, "This customer was erased.");
    let delta;
    if (kind === "redeem") {
      // A reward costs exactly the threshold and can only be given once it is reached.
      const settings = await getLoyaltySettings(merchantId, tx);
      const cost = settings.rewardThresholdPoints;
      if (!(cost > 0)) throw new ApiError(409, "Set a reward threshold in the loyalty settings first.");
      if (points !== undefined && points !== cost) {
        throw new ApiError(400, `A reward costs exactly ${cost} points.`);
      }
      if (c.pointsBalance < cost) {
        throw new ApiError(409, `The customer has ${c.pointsBalance} points; the reward needs ${cost}.`);
      }
      delta = -cost;
    } else if (kind === "adjust") {
      if (!points) throw new ApiError(400, "A correction cannot be zero.");
      if (!reason?.trim()) throw new ApiError(400, "Give a reason for the correction.");
      delta = points;
    } else {
      throw new ApiError(400, "Unknown points change.");
    }
    const balanceBefore = c.pointsBalance;
    const entry = await writeLedger(tx, c, { kind, points: delta, reason: reason?.trim() || null, actorUserId });
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "customer_points",
      entityId: c.id,
      action: kind,
      oldValues: { customerId: c.id, pointsBalance: balanceBefore },
      newValues: { customerId: c.id, pointsBalance: c.pointsBalance, change: delta, reason: reason?.trim() || null, staffUserId: staffUserId ?? null },
    });
    return { entry, customer: serializeCustomer({ ...c }) };
  });
}

// ---------------------------------------------------------------------------
// Hooks used by sales and refunds (inside their DB transaction)
// ---------------------------------------------------------------------------

/** Validates the customer chosen for a sale. */
export async function assertCustomerForSale(tx, merchantId, customerId) {
  if (!customerId) return null;
  const c = await loadCustomer(tx, merchantId, customerId);
  if (c.anonymizedAt) throw new ApiError(409, "This customer was erased and cannot be added to new sales.");
  return c;
}

/** Live sale: update visit statistics and earn points (floor of amount paid × rate). */
export async function recordCustomerSale(tx, merchantId, { customerId, transactionId, amountDueOre }) {
  const c = await loadCustomer(tx, merchantId, customerId, { lock: true });
  await tx
    .update(customers)
    .set({
      visitCount: sql`${customers.visitCount} + 1`,
      totalSpentOre: sql`${customers.totalSpentOre} + ${amountDueOre}`,
      lastVisitAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(customers.id, c.id));
  const settings = await getLoyaltySettings(merchantId, tx);
  if (!settings.enabled || amountDueOre <= 0) return { pointsEarned: 0 };
  const points = Math.floor((amountDueOre * Math.round(settings.pointsPerDkk * 100)) / 10000);
  if (points <= 0) return { pointsEarned: 0 };
  await writeLedger(tx, c, { kind: "earn", points, transactionId });
  return { pointsEarned: points };
}

/**
 * Refund: take back the share of the points the original sale earned (all that is left when the
 * receipt is now fully refunded). A balance may go negative if the points were already spent;
 * that is shown to the merchant rather than hidden.
 */
export async function reverseCustomerPoints(tx, merchantId, { orig, refundTxId, refundAmountOre, fullyRefunded }) {
  if (!orig.customerId || orig.isTraining) return { pointsReversed: 0 };
  const c = await loadCustomer(tx, merchantId, orig.customerId, { lock: true });
  await tx
    .update(customers)
    .set({ totalSpentOre: sql`GREATEST(${customers.totalSpentOre} - ${refundAmountOre}, 0)`, updatedAt: new Date() })
    .where(eq(customers.id, c.id));

  const refunds = await tx
    .select({ id: posTransactions.id })
    .from(posTransactions)
    .where(and(eq(posTransactions.merchantId, merchantId), eq(posTransactions.originalTransactionId, orig.id)));
  const linkedIds = [orig.id, ...refunds.map((r) => r.id)];
  const entries = await tx
    .select({ kind: loyaltyLedger.kind, points: loyaltyLedger.points })
    .from(loyaltyLedger)
    .where(and(eq(loyaltyLedger.customerId, c.id), inArray(loyaltyLedger.transactionId, linkedIds)));
  const earned = entries.filter((e) => e.kind === "earn").reduce((s, e) => s + e.points, 0);
  const reversed = -entries.filter((e) => e.kind === "reverse").reduce((s, e) => s + e.points, 0);
  const remaining = earned - reversed;
  if (remaining <= 0) return { pointsReversed: 0 };

  const origPaidOre = orig.grossAmountOre + (orig.roundingOre || 0);
  const share = fullyRefunded || origPaidOre <= 0 ? remaining : Math.min(remaining, Math.round((earned * refundAmountOre) / origPaidOre));
  if (share <= 0) return { pointsReversed: 0 };
  await writeLedger(tx, c, { kind: "reverse", points: -share, transactionId: refundTxId, reason: "Refund" });
  return { pointsReversed: share };
}

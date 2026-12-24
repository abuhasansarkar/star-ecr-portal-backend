import { isPilotMerchant } from "./pilotPolicy.js";
import { db } from "../config/db.js";
import { paymentIntents, posRegisters } from "../db/schema.js";
import { and, asc, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { ApiError } from "../utils/ApiError.js";
import { env } from "../config/env.js";
import { dkkToOre, oreToDkk } from "../utils/pricing.js";
import { assertMerchantRefsOwned } from "../utils/ownership.js";
import { errorFields, log } from "../utils/logger.js";
import { getPaymentProvider } from "./payments/index.js";

export const CARD_METHOD_CODE = "CARD";
const FINAL = new Set(["approved", "declined", "canceled", "failed", "expired"]);

export function serializeIntent(row) {
  return {
    id: row.id,
    kind: row.kind,
    provider: row.provider,
    providerReference: row.providerReference,
    registerId: row.registerId,
    amount: oreToDkk(row.amountOre),
    currency: row.currency,
    status: row.status,
    isTraining: row.isTraining,
    cardBrand: row.cardBrand,
    maskedPan: row.maskedPan,
    authCode: row.authCode,
    failureReason: row.failureReason,
    transactionId: row.transactionId,
    refundedAmount: oreToDkk(row.refundedOre),
    expiresAt: row.expiresAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
  };
}

/** What the POS/portal needs to know to offer card payments. */
export function getPaymentConfig(merchantId) {
  const provider = getPaymentProvider();
  const liveAllowed = !provider.simulated || (!isPilotMerchant(merchantId) && (env.NODE_ENV !== "production" || env.PAYMENT_SIMULATOR_ALLOW_LIVE));
  return {
    provider: provider.name,
    label: provider.label,
    simulated: Boolean(provider.simulated),
    liveAllowed,
    cardMethodCode: CARD_METHOD_CODE,
    intentTtlSeconds: env.PAYMENT_INTENT_TTL_SECONDS,
    ...(provider.simulated
      ? {
          testAmounts: {
            declineInsufficientFunds: "xx,51",
            declineExpiredCard: "xx,52",
            noCardPresented: "xx,53",
            refundDeclined: "xx,54",
          },
        }
      : {}),
  };
}

export async function createPaymentIntent(merchantId, { amount, isTraining = false, deviceId = null }, actorUserId) {
  const provider = getPaymentProvider();
  if (provider.simulated && !isTraining && (isPilotMerchant(merchantId) || (env.NODE_ENV === "production" && !env.PAYMENT_SIMULATOR_ALLOW_LIVE))) {
    throw new ApiError(
      409,
      "Card payments are in simulation mode on this server, so they can only be used for training sales. Connect a payment provider to take real card payments."
    );
  }
  const amountOre = dkkToOre(amount);
  if (!(amountOre > 0)) throw new ApiError(400, "The card amount must be greater than zero.");
  await assertMerchantRefsOwned(db, merchantId, { deviceId });

  const started = await provider.createPayment({ amountOre, currency: env.DEFAULT_CURRENCY, registerId: deviceId });
  const [row] = await db
    .insert(paymentIntents)
    .values({
      merchantId,
      registerId: deviceId,
      kind: "sale",
      provider: provider.name,
      providerReference: started.providerReference,
      amountOre,
      currency: env.DEFAULT_CURRENCY,
      status: started.status === "approved" ? "approved" : "pending",
      isTraining: Boolean(isTraining),
      createdByUserId: actorUserId || null,
      expiresAt: new Date(Date.now() + env.PAYMENT_INTENT_TTL_SECONDS * 1000),
    })
    .returning();
  return serializeIntent(row);
}

async function loadIntent(merchantId, id, executor = db, { lock = false } = {}) {
  const query = executor
    .select()
    .from(paymentIntents)
    .where(and(eq(paymentIntents.id, id), eq(paymentIntents.merchantId, merchantId)))
    .limit(1);
  const [row] = await (lock ? query.for("update") : query);
  if (!row) throw new ApiError(404, "Card payment not found.");
  return row;
}

function assertDeviceOwnsIntent(row, deviceId) {
  if (deviceId && row.registerId && row.registerId !== deviceId) {
    throw new ApiError(403, "This card payment belongs to another register.");
  }
}

/** Asks the terminal for news on a pending payment and stores the result. */
export async function refreshPaymentIntent(merchantId, id, { deviceId = null } = {}) {
  let row = await loadIntent(merchantId, id);
  assertDeviceOwnsIntent(row, deviceId);
  if (row.status !== "pending") return serializeIntent(row);

  const provider = getPaymentProvider(row.provider);
  let update;
  if (new Date(row.expiresAt).getTime() <= Date.now()) {
    // If the terminal cannot stop the payment it may still go through: then ask what happened to it,
    // and leave it open rather than call a payment expired that took the customer's money.
    const stopped = await provider.cancelPayment(row).catch(() => null);
    const result = stopped ?? (await provider.getPaymentStatus(row).catch(() => null));
    if (!result || (!stopped && result.status === "pending")) return serializeIntent(row);
    update =
      result.status === "approved"
        ? { status: "approved", cardBrand: result.cardBrand ?? null, maskedPan: result.maskedPan ?? null, authCode: result.authCode ?? null, failureReason: null }
        : { status: "expired", failureReason: "No card was presented in time." };
  } else {
    const result = await provider.getPaymentStatus(row);
    if (result.status === "pending") return serializeIntent(row);
    update = {
      status: FINAL.has(result.status) ? result.status : "failed",
      cardBrand: result.cardBrand ?? null,
      maskedPan: result.maskedPan ?? null,
      authCode: result.authCode ?? null,
      failureReason: result.failureReason ?? null,
    };
  }
  // Only move a still-pending row, so a concurrent cancel wins cleanly.
  const [updated] = await db
    .update(paymentIntents)
    .set({ ...update, completedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(paymentIntents.id, row.id), eq(paymentIntents.status, "pending")))
    .returning();
  row = updated || (await loadIntent(merchantId, id));
  return serializeIntent(row);
}

/**
 * Stops a payment the customer has not completed, or releases an approval that never became a sale.
 * The payment stays locked while the provider gives the money back, so a sale that wants to use it
 * waits (claimIntentForSale) and is then refused.
 */
export async function cancelPaymentIntent(merchantId, id, { deviceId = null } = {}) {
  return db.transaction(async (tx) => {
    const row = await loadIntent(merchantId, id, tx, { lock: true });
    assertDeviceOwnsIntent(row, deviceId);
    if (row.kind !== "sale") throw new ApiError(400, "Refunds cannot be canceled.");
    if (row.transactionId) throw new ApiError(409, "This card payment is part of a recorded sale. Refund the sale instead.");
    if (row.status !== "pending" && row.status !== "approved") return serializeIntent(row);

    const provider = getPaymentProvider(row.provider);
    const result = await provider.cancelPayment(row);
    const status = result?.status && result.status !== "canceled" && FINAL.has(result.status) ? result.status : "canceled";
    const [updated] = await tx
      .update(paymentIntents)
      .set({ status, failureReason: status === "canceled" ? "Canceled at the register." : row.failureReason, completedAt: new Date(), updatedAt: new Date() })
      .where(eq(paymentIntents.id, row.id))
      .returning();
    return serializeIntent(updated);
  });
}

const ORPHAN_AFTER_MINUTES = 30;
const ORPHAN_AFTER_DAYS = 7;

/**
 * Background job: gives the money back for approved card payments that never became a sale (the till
 * crashed or lost its connection), and settles pending ones nobody asks about any more.
 *
 * A till that was offline may still hold the sale in its queue, so an approval is only released once its
 * register has been in contact again with an empty queue, or after ORPHAN_AFTER_DAYS days.
 */
export async function releaseOrphanedCardPayments({ limit = 200 } = {}) {
  const rows = await db
    .select({ id: paymentIntents.id, merchantId: paymentIntents.merchantId, status: paymentIntents.status })
    .from(paymentIntents)
    .leftJoin(posRegisters, eq(posRegisters.id, paymentIntents.registerId))
    .where(
      and(
        eq(paymentIntents.kind, "sale"),
        isNull(paymentIntents.transactionId),
        inArray(paymentIntents.status, ["approved", "pending"]),
        lt(paymentIntents.updatedAt, new Date(Date.now() - ORPHAN_AFTER_MINUTES * 60_000)),
        or(
          isNull(paymentIntents.registerId),
          and(sql`${posRegisters.lastHeartbeatAt} > ${paymentIntents.updatedAt} + INTERVAL '10 minutes'`, eq(posRegisters.pendingQueueCount, 0)),
          lt(paymentIntents.updatedAt, new Date(Date.now() - ORPHAN_AFTER_DAYS * 86_400_000))
        )
      )
    )
    .orderBy(asc(paymentIntents.updatedAt))
    .limit(limit);
  let released = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const intent = row.status === "pending" ? await refreshPaymentIntent(row.merchantId, row.id) : await cancelPaymentIntent(row.merchantId, row.id);
      if (intent.status === "canceled" || intent.status === "expired") released++;
    } catch (error) {
      failed++;
      log("warn", "Could not release an unused card payment", { intentId: row.id, ...errorFields(error) });
    }
  }
  return { checked: rows.length, released, failed };
}

export async function listPaymentIntents(merchantId, { limit = 50, review, offset } = {}) {
  const rows = await db
    .select()
    .from(paymentIntents)
    .where(and(
      eq(paymentIntents.merchantId, merchantId),
      review === "unlinked" ? and(
        eq(paymentIntents.kind, "sale"),
        eq(paymentIntents.isTraining, false),
        eq(paymentIntents.status, "approved"),
        isNull(paymentIntents.transactionId)
      ) : undefined
    ))
    .orderBy(desc(paymentIntents.createdAt), desc(paymentIntents.id))
    .offset(Number.isSafeInteger(Number(offset)) && Number(offset) >= 0 ? Number(offset) : 0)
    .limit(Math.min(Math.max(Number(limit) || 50, 1), 200));
  return rows.map(serializeIntent);
}

/**
 * Inside the sale transaction: checks an approved card payment and reserves it for this sale.
 * Called with the merchant's receipt lock held, so two sales can never claim the same approval.
 */
export async function claimIntentForSale(tx, merchantId, { intentId, amountOre, isTraining, deviceId }) {
  const [row] = await tx
    .select()
    .from(paymentIntents)
    .where(and(eq(paymentIntents.id, intentId), eq(paymentIntents.merchantId, merchantId)))
    .for("update")
    .limit(1);
  if (!row) throw new ApiError(404, "Card payment not found.");
  if (row.kind !== "sale") throw new ApiError(400, "A refund cannot pay for a sale.");
  if (row.transactionId) throw new ApiError(409, "This card payment is already used by another sale.");
  if (row.status !== "approved") {
    throw new ApiError(409, row.status === "pending" ? "The card payment is not approved yet." : `The card payment was not approved (${row.status}).`);
  }
  if (row.amountOre !== amountOre) {
    throw new ApiError(400, `The card payment was approved for ${oreToDkk(row.amountOre)} DKK, not ${oreToDkk(amountOre)} DKK.`);
  }
  if (row.isTraining !== Boolean(isTraining)) {
    throw new ApiError(400, row.isTraining ? "A training card payment cannot pay for a live sale." : "A live card payment cannot pay for a training sale.");
  }
  if (row.registerId && deviceId && row.registerId !== deviceId) {
    throw new ApiError(400, "The card payment was taken on another register.");
  }
  return row;
}

export async function attachIntentToSale(tx, intentId, transactionId, paymentMethodId) {
  await tx
    .update(paymentIntents)
    .set({ transactionId, paymentMethodId, updatedAt: new Date() })
    .where(eq(paymentIntents.id, intentId));
}

/** Approved card payments that paid for this sale and can still take money back. */
export async function loadSaleIntents(tx, transactionId) {
  return tx
    .select()
    .from(paymentIntents)
    .where(and(eq(paymentIntents.transactionId, transactionId), eq(paymentIntents.kind, "sale"), eq(paymentIntents.status, "approved")))
    .for("update");
}

/**
 * Sends money back to the card used for the sale. Throws (and so rolls the refund back) when the
 * provider declines, so the receipt never says money went back to a card when it did not.
 */
export async function refundToCard(tx, merchantId, { original, amountOre, transactionId }) {
  const left = original.amountOre - original.refundedOre;
  if (amountOre > left) {
    throw new ApiError(400, `Only ${oreToDkk(left)} DKK can still go back to the card. Refund the rest in cash.`);
  }
  const provider = getPaymentProvider(original.provider);
  const result = await provider.refundPayment({ original, amountOre, reference: transactionId });
  if (result.status !== "approved") {
    throw new ApiError(402, result.failureReason || "The card refund was declined.");
  }
  const [row] = await tx
    .insert(paymentIntents)
    .values({
      merchantId,
      registerId: original.registerId,
      kind: "refund",
      provider: original.provider,
      providerReference: result.providerReference ?? null,
      amountOre,
      currency: original.currency,
      status: "approved",
      isTraining: original.isTraining,
      cardBrand: result.cardBrand ?? original.cardBrand,
      maskedPan: result.maskedPan ?? original.maskedPan,
      authCode: result.authCode ?? null,
      transactionId,
      paymentMethodId: original.paymentMethodId,
      originalIntentId: original.id,
      expiresAt: new Date(),
      completedAt: new Date(),
    })
    .returning();
  await tx
    .update(paymentIntents)
    .set({ refundedOre: original.refundedOre + amountOre, updatedAt: new Date() })
    .where(eq(paymentIntents.id, original.id));
  original.refundedOre += amountOre;
  return row;
}

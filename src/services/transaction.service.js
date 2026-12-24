import { checkoutFingerprint, isPilotMerchant, requirePilotTender, verifyReplay } from "./pilotPolicy.js";
import crypto from "crypto";
import { db } from "../config/db.js";
import {
  user as userTable,
  branches,
  posRegisters,
  posStaffAccounts,
  posStaffSessions,
  taxes,
  products,
  paymentMethods,
  posTransactions,
  transactionLines,
  transactionPayments,
  electronicJournalEvents,
  shifts,
  syncOutboundQueue,
  productLinks,
} from "../db/schema.js";
import { eq, and, gte, lte, desc, asc, inArray, isNull, sql } from "drizzle-orm";
import { ApiError } from "../utils/ApiError.js";
import { env } from "../config/env.js";
import {
  dkkToOre,
  oreToDkk,
  taxRateToBps,
  bpsToTaxRate,
  calculateProductMetrics,
  roundToCashOre,
} from "../utils/pricing.js";
import { assertMerchantRefsOwned } from "../utils/ownership.js";
import { appendJournalEvent } from "../utils/journal.js";
import { signPosTransaction } from "../utils/saftSignature.js";
import { ensureDefaultPaymentMethods, assertStaffRolePermission, isStaffSessionExpired, STAFF_SESSION_MAX_HOURS } from "./branch.service.js";
import {
  CARD_METHOD_CODE,
  claimIntentForSale,
  attachIntentToSale,
  loadSaleIntents,
  refundToCard,
} from "./payment.service.js";
import { applyReceiptStock } from "./inventory.service.js";
import { assertCustomerForSale, recordCustomerSale, reverseCustomerPoints } from "./customer.service.js";

function serializeTransaction(txRow, lines = undefined, payments = undefined) {
  const result = {
    id: txRow.id,
    branchId: txRow.branchId,
    deviceId: txRow.deviceId,
    staffUserId: txRow.staffUserId,
    shiftId: txRow.shiftId,
    staffSessionId: txRow.staffSessionId,
    receiptNumber: txRow.receiptNumber,
    transactionDatetime: txRow.transactionDatetime,
    netAmount: oreToDkk(txRow.netAmountOre),
    totalVatAmount: oreToDkk(txRow.totalVatAmountOre),
    grossAmount: oreToDkk(txRow.grossAmountOre),
    rounding: oreToDkk(txRow.roundingOre || 0),
    amountDue: oreToDkk(txRow.grossAmountOre + (txRow.roundingOre || 0)),
    clientTransactionId: txRow.clientTransactionId ?? null,
    status: txRow.status,
    originalTransactionId: txRow.originalTransactionId,
    customerReference: txRow.customerReference,
    customerId: txRow.customerId ?? null,
    isTraining: txRow.isTraining,
    createdAt: txRow.createdAt,
  };

  if (lines !== undefined) {
    result.lines = lines.map((l) => ({
      id: l.id,
      sequenceNo: l.sequenceNo,
      parentLineId: l.parentLineId ?? null,
      productId: l.productId,
      productCode: l.productCode,
      productName: l.productName,
      quantity: l.quantityMilli / 1000,
      unitPriceExVat: oreToDkk(l.unitPriceExVatOre),
      lineDiscount: oreToDkk(l.lineDiscountOre),
      lineNetAmount: oreToDkk(l.lineNetOre),
      lineVatRate: bpsToTaxRate(l.lineVatRateBps),
      lineVatAmount: oreToDkk(l.lineVatOre),
      lineGrossAmount: oreToDkk(l.lineGrossOre),
    }));
  }

  if (payments !== undefined) {
    result.payments = payments.map((p) => ({
      id: p.id,
      paymentMethodId: p.paymentMethodId,
      amount: oreToDkk(p.amountOre),
      currency: p.currency,
      externalReference: p.externalReference,
      isChange: p.isChange,
    }));
  }

  return result;
}

const MAX_RECEIPT_ORE = 2_147_483_647;

export async function lockMerchantReceipts(tx, merchantId) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('receipt_seq:' || ${merchantId}))`);
}

/**
 * Next gap-free receipt number. Training receipts have their own sequence so they never
 * consume (or leave gaps in) the real fiscal receipt numbering.
 */
// One receipt series per merchant, training receipts included: SAF-T needs nr to be unique and
// sequential per CVR. Training receipts are marked as training on the receipt and in the export.
async function nextReceiptNumber(tx, merchantId) {
  await lockMerchantReceipts(tx, merchantId);
  const [maxReceiptRow] = await tx
    .select({ maxNo: sql`COALESCE(MAX(${posTransactions.receiptNumber}), 0)::int` })
    .from(posTransactions)
    .where(eq(posTransactions.merchantId, merchantId));
  return (maxReceiptRow?.maxNo || 0) + 1;
}

async function loadTransactionDetail(executor, txRow) {
  const [lines, payments] = await Promise.all([
    executor
      .select()
      .from(transactionLines)
      .where(eq(transactionLines.transactionId, txRow.id))
      .orderBy(asc(transactionLines.sequenceNo)),
    executor.select().from(transactionPayments).where(eq(transactionPayments.transactionId, txRow.id)),
  ]);
  return serializeTransaction(txRow, lines, payments);
}

// The shift is locked (shared) until the sale is saved: closeShift takes it FOR UPDATE, so the cash of a
// sale or refund is either in the count or refused, never added to a shift that was closed meanwhile.
async function assertShiftOpen(tx, merchantId, shiftId) {
  if (!shiftId) return;
  const [shiftRow] = await tx
    .select({ endTime: shifts.endTime })
    .from(shifts)
    .where(and(eq(shifts.id, shiftId), eq(shifts.merchantId, merchantId)))
    .for("share")
    .limit(1);
  if (shiftRow?.endTime) {
    throw new ApiError(409, "Selected shift is already closed. Open a new shift before recording sales.");
  }
}

/**
 * A till books on its own register's open shift, so its cash lands in its own drawer: another
 * register's shift is refused, and without a shiftId the open one is used. Null when none is open.
 */
async function tillShift(tx, merchantId, deviceId, shiftId) {
  const [open] = await tx
    .select({ id: shifts.id })
    .from(shifts)
    .where(and(eq(shifts.merchantId, merchantId), eq(shifts.deviceId, deviceId), isNull(shifts.endTime)))
    .for("share")
    .limit(1);
  if (shiftId && shiftId !== open?.id) {
    throw new ApiError(409, "This is not the open shift of this register. Send this register's own shift, or leave shiftId out.");
  }
  return open?.id ?? null;
}

const noDrawer = () =>
  new ApiError(409, "Open a shift on this register before taking in or paying out cash.", [{ code: "SHIFT_REQUIRED_FOR_CASH" }]);

async function validateActiveStaffSession(tx, merchantId, staffSessionId, staffUserId, deviceId) {
  if (!staffSessionId) return;

  const [sessionRow] = await tx
    .select()
    .from(posStaffSessions)
    .where(and(eq(posStaffSessions.id, staffSessionId), eq(posStaffSessions.merchantId, merchantId)))
    .limit(1);

  if (!sessionRow) {
    throw new ApiError(404, "Selected staff session does not exist for this merchant.");
  }
  if (sessionRow.logoutTime) {
    throw new ApiError(409, "Selected staff session has already ended.");
  }
  if (isStaffSessionExpired(sessionRow)) {
    throw new ApiError(401, `Selected staff session expired after ${STAFF_SESSION_MAX_HOURS} hours. Sign in again.`);
  }
  if (staffUserId && sessionRow.staffUserId !== staffUserId) {
    throw new ApiError(400, "Selected staff session does not belong to staffUserId.");
  }
  if (deviceId && sessionRow.deviceId && sessionRow.deviceId !== deviceId) {
    throw new ApiError(400, "Selected staff session belongs to a different POS register.");
  }
}

/**
 * Adds linked products (bottle deposit, packaging) after the line they belong to, with the same
 * quantity, at their own catalog price. A till that adds them itself marks them with
 * `linkedFromLineNo`; those are kept as sent and not added twice. Returns the lines to price, each
 * with `payloadNo` (1-based position in the request, if any) and `parentPayloadNo`.
 */
async function expandLinkedLines(tx, merchantId, requestLines) {
  requestLines.forEach((line, idx) => {
    const parentNo = line.linkedFromLineNo;
    if (parentNo === undefined) return;
    const parent = requestLines[parentNo - 1];
    if (!parent || parentNo === idx + 1 || parent.linkedFromLineNo !== undefined) {
      throw new ApiError(400, `Line ${idx + 1}: linkedFromLineNo must point to another, non-linked line of this sale.`);
    }
  });
  const parentProductIds = [...new Set(requestLines.filter((l) => l.productId && l.linkedFromLineNo === undefined).map((l) => l.productId))];
  const linksByParent = new Map();
  if (parentProductIds.length) {
    const rows = await tx
      .select({ productId: productLinks.productId, linkedProductId: productLinks.linkedProductId })
      .from(productLinks)
      .where(and(eq(productLinks.merchantId, merchantId), inArray(productLinks.productId, parentProductIds)))
      .orderBy(asc(productLinks.sort));
    for (const r of rows) {
      if (!linksByParent.has(r.productId)) linksByParent.set(r.productId, []);
      linksByParent.get(r.productId).push(r.linkedProductId);
    }
  }
  const out = [];
  requestLines.forEach((line, idx) => {
    const payloadNo = idx + 1;
    out.push({ ...line, payloadNo, parentPayloadNo: line.linkedFromLineNo ?? null });
    if (!line.productId || line.linkedFromLineNo !== undefined) return;
    const sentByTill = new Set(requestLines.filter((l) => l.linkedFromLineNo === payloadNo).map((l) => l.productId));
    for (const linkedProductId of linksByParent.get(line.productId) ?? []) {
      if (sentByTill.has(linkedProductId)) continue;
      out.push({ productId: linkedProductId, quantity: line.quantity, discount: 0, autoLinked: true, payloadNo: null, parentPayloadNo: payloadNo });
    }
  });
  return out;
}

/**
 * A repeated idempotency key must carry the same sale. Otherwise the till would be told "already
 * recorded" for goods that were never recorded.
 */
async function assertSameSale(tx, existingTx, payload) {
  const conflict = () => new ApiError(409, "This idempotency key was already used for a different sale. Use a new key for each sale.");
  if (existingTx.originalTransactionId) throw conflict();
  const stored = await tx
    .select({ productId: transactionLines.productId, quantityMilli: transactionLines.quantityMilli, parentLineId: transactionLines.parentLineId })
    .from(transactionLines)
    .where(eq(transactionLines.transactionId, existingTx.id));
  const key = (productId, milli) => `${productId ?? "-"}:${milli}`;
  const own = stored.filter((l) => !l.parentLineId).map((l) => key(l.productId, l.quantityMilli)).sort();
  const sent = payload.lines.filter((l) => l.linkedFromLineNo === undefined).map((l) => key(l.productId, Math.round(l.quantity * 1000))).sort();
  if (own.join("|") !== sent.join("|")) throw conflict();
}

export async function createPosTransaction(merchantId, payload, { fromTill = false } = {}) {
  await ensureDefaultPaymentMethods(merchantId);
  // Taken from the request as sent, before the server fills in the till's shift, so a resend matches.
  const fingerprint = payload.clientTransactionId && isPilotMerchant(merchantId) ? checkoutFingerprint(payload) : null;

  return db.transaction(async (tx) => {
    // Serialize per merchant first so the idempotency check and receipt numbering are race-free.
    await lockMerchantReceipts(tx, merchantId);

    if (payload.clientTransactionId) {
      const [existingTx] = await tx
        .select()
        .from(posTransactions)
        .where(
          and(
            eq(posTransactions.merchantId, merchantId),
            eq(posTransactions.clientTransactionId, payload.clientTransactionId)
          )
        )
        .limit(1);
      if (existingTx) {
        verifyReplay(existingTx, payload);
        await assertSameSale(tx, existingTx, payload);
        return { ...(await loadTransactionDetail(tx, existingTx)), idempotentReplay: true };
      }
    }

    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('platform:' || ${merchantId}::text))`);
    const restriction = await tx.execute(sql`SELECT updated_at FROM merchant_account_status WHERE merchant_id=${merchantId} AND status <> 'active'`);
    const suspendedAt = restriction.rows[0]?.updated_at;
    if (suspendedAt && (!payload.payments?.length || payload.payments.some(p => !p.paymentIntentId))) {
      throw new ApiError(403, "New sales are paused. Contact StarPay support.");
    }

    await assertMerchantRefsOwned(tx, merchantId, {
      branchId: payload.branchId,
      deviceId: payload.deviceId,
      staffUserId: payload.staffUserId,
      shiftId: payload.shiftId,
      staffSessionId: payload.staffSessionId,
    });

    await validateActiveStaffSession(
      tx,
      merchantId,
      payload.staffSessionId,
      payload.staffUserId,
      payload.deviceId
    );
    await assertShiftOpen(tx, merchantId, payload.shiftId);
    if (fromTill && payload.deviceId) payload.shiftId = await tillShift(tx, merchantId, payload.deviceId, payload.shiftId);
    await assertCustomerForSale(tx, merchantId, payload.customerId);

    if (payload.staffUserId) {
      await assertStaffRolePermission(tx, merchantId, payload.staffUserId, "sale");
    }

    const saleLines = await expandLinkedLines(tx, merchantId, payload.lines);
    const productIds = [...new Set(saleLines.map((l) => l.productId).filter(Boolean))];
    const productMap = new Map();
    if (productIds.length > 0) {
      const dbProducts = await tx
        .select()
        .from(products)
        .where(and(eq(products.merchantId, merchantId), inArray(products.id, productIds)));
      for (const p of dbProducts) productMap.set(p.id, p);
    }
    if (payload.staffUserId) {
      // A till may send the catalog price along with the product; only another price is an override.
      const hasDiscountOrOverride = payload.lines.some((l) => {
        if ((l.discount ?? 0) > 0) return true;
        const product = l.productId ? productMap.get(l.productId) : null;
        return Boolean(product && l.unitPrice !== undefined && dkkToOre(l.unitPrice) !== product.salePriceOre);
      });
      if (hasDiscountOrOverride) {
        await assertStaffRolePermission(tx, merchantId, payload.staffUserId, "discount");
      }
    }
    // Auto-added products that were deleted or switched off since the link was made are skipped.
    const lines = saleLines.filter((l) => {
      if (!l.autoLinked) return true;
      const p = productMap.get(l.productId);
      return p && !p.deletedAt && p.isActive;
    });
    const lineIdByPayloadNo = new Map();
    const lineIds = lines.map((l) => {
      const id = crypto.randomUUID();
      if (l.payloadNo) lineIdByPayloadNo.set(l.payloadNo, id);
      return id;
    });

    const merchantMethods = await tx
      .select()
      .from(paymentMethods)
      .where(eq(paymentMethods.merchantId, merchantId));
    const methodById = new Map(merchantMethods.map((m) => [m.id, m]));
    const methodByCode = new Map(merchantMethods.map((m) => [m.code.toUpperCase(), m]));

    let totalNetOre = 0;
    let totalVatOre = 0;
    let totalGrossOre = 0;
    const computedLines = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const dbProduct = line.productId ? productMap.get(line.productId) : null;
      if (line.productId && !dbProduct) {
        throw new ApiError(404, `Product ${line.productId} not found for this merchant.`);
      }
      // A till that was offline may still sell a product paused in the meantime; the portal may not.
      if (!fromTill && dbProduct && (dbProduct.deletedAt || !dbProduct.isActive)) {
        throw new ApiError(409, `"${dbProduct.name}" is paused and cannot be sold. Activate it under Products first.`);
      }

      if (dbProduct && (line.vatRate !== undefined || line.isTaxInclusive !== undefined)) {
        throw new ApiError(
          400,
          `Line ${i + 1}: VAT settings for catalog products come from the product and cannot be overridden on the sale.`
        );
      }

      const productName = line.productName || dbProduct?.name;
      if (!productName) {
        throw new ApiError(400, "Each line item requires productId or productName.");
      }

      const vatRateBps =
        line.vatRate !== undefined
          ? taxRateToBps(line.vatRate)
          : dbProduct?.taxRateBps ?? env.DEFAULT_VAT_RATE_BPS;

      const isTaxInclusive =
        line.isTaxInclusive !== undefined
          ? line.isTaxInclusive
          : dbProduct?.isTaxInclusive ?? true;

      const unitInputOre =
        line.unitPrice !== undefined ? dkkToOre(line.unitPrice) : dbProduct?.salePriceOre;
      if (unitInputOre === undefined) {
        throw new ApiError(400, `Line ${i + 1} requires unitPrice or a valid productId.`);
      }

      const metrics = calculateProductMetrics({
        salePriceOre: unitInputOre,
        purchasePriceOre: 0,
        taxRateBps: vatRateBps,
        isTaxInclusive,
      });

      const quantityMilli = Math.round(line.quantity * 1000);
      const lineDiscountOre = dkkToOre(line.discount ?? 0);
      const rawGrossOre = isTaxInclusive
        ? Math.round((unitInputOre * quantityMilli) / 1000)
        : Math.round(Math.round((unitInputOre * quantityMilli) / 1000) * (1 + vatRateBps / 10000));
      if (lineDiscountOre > rawGrossOre) {
        throw new ApiError(400, `Line ${i + 1} discount exceeds line gross total.`);
      }
      const lineGrossOre = rawGrossOre - lineDiscountOre;
      const lineNetOre = Math.round(lineGrossOre / (1 + vatRateBps / 10000));
      const lineVatOre = lineGrossOre - lineNetOre;

      totalNetOre += lineNetOre;
      totalVatOre += lineVatOre;
      totalGrossOre += lineGrossOre;

      computedLines.push({
        id: lineIds[i],
        parentLineId: line.parentPayloadNo ? lineIdByPayloadNo.get(line.parentPayloadNo) ?? null : null,
        merchantId,
        sequenceNo: i + 1,
        productId: dbProduct?.id ?? null,
        productCode: line.productCode || dbProduct?.productCode || dbProduct?.barcode || null,
        productName,
        quantityMilli,
        unitPriceExVatOre: metrics.netPriceOre,
        lineDiscountOre,
        lineNetOre,
        lineVatRateBps: vatRateBps,
        lineVatOre,
        lineGrossOre,
      });
    }

    // Amounts are stored as 32-bit øre (max 21,474,836.47 DKK per receipt).
    if (computedLines.some((l) => Math.abs(l.lineGrossOre) > MAX_RECEIPT_ORE) || Math.abs(totalGrossOre) > MAX_RECEIPT_ORE) {
      throw new ApiError(400, `A single receipt cannot exceed ${oreToDkk(MAX_RECEIPT_ORE)} DKK. Split the sale.`);
    }

    const computedPayments = [];
    const claimedIntents = [];
    let totalTenderedOre = 0;

    for (const p of payload.payments) {
      let method =
        (p.paymentMethodId && methodById.get(p.paymentMethodId)) ||
        (p.paymentMethodCode && methodByCode.get(p.paymentMethodCode.trim().toUpperCase()));
      if (!method && p.paymentIntentId && !p.paymentMethodId && !p.paymentMethodCode) {
        method = methodByCode.get(CARD_METHOD_CODE);
      }
      if (!method) {
        throw new ApiError(400, "Valid paymentMethodId or paymentMethodCode is required.");
      }
      if (!method.isActive) {
        throw new ApiError(409, `The payment method "${method.description || method.code}" is switched off.`);
      }

      const currency = (p.currency || env.DEFAULT_CURRENCY).trim().toUpperCase();
      if (currency !== env.DEFAULT_CURRENCY) {
        throw new ApiError(
          400,
          `Unsupported payment currency '${currency}'. Only ${env.DEFAULT_CURRENCY} is currently supported.`
        );
      }

      const amountOre = dkkToOre(p.amount);
      if (!payload.isTraining && isPilotMerchant(merchantId)) requirePilotTender(method, p);
      let externalReference = p.externalReference || null;
      if (p.paymentIntentId) {
        if (!method.isDigital) throw new ApiError(400, "A card payment must be recorded with a digital payment method (e.g. CARD).");
        if (claimedIntents.some((c) => c.intentId === p.paymentIntentId)) {
          throw new ApiError(400, "The same card payment cannot be used twice in one sale.");
        }
        const intent = await claimIntentForSale(tx, merchantId, {
          intentId: p.paymentIntentId,
          amountOre,
          isTraining: payload.isTraining ?? false,
          deviceId: payload.deviceId ?? null,
        });
        if (!payload.isTraining && isPilotMerchant(merchantId) && intent.provider === "simulated") {
          throw new ApiError(409, "Simulated payments cannot settle a live pilot sale.");
        }
        if (suspendedAt && (intent.createdAt > new Date(suspendedAt) || intent.provider === "simulated" || payload.isTraining)) {
          throw new ApiError(403, "Only earlier real payments can be recovered during suspension.");
        }
        externalReference = intent.providerReference;
        claimedIntents.push({ intentId: intent.id, methodId: method.id, intent });
      }
      totalTenderedOre += amountOre;
      computedPayments.push({
        paymentMethodId: method.id,
        amountOre,
        currency,
        externalReference,
        isChange: false,
      });
    }

    if (totalTenderedOre > MAX_RECEIPT_ORE) {
      throw new ApiError(400, `The amount tendered cannot exceed ${oreToDkk(MAX_RECEIPT_ORE)} DKK.`);
    }

    // Danish cash rounding applies when the whole sale is settled with cash (non-digital) tenders.
    const isAllCash = computedPayments.every((p) => methodById.get(p.paymentMethodId)?.isDigital === false);
    const roundingOre = isAllCash ? roundToCashOre(totalGrossOre) - totalGrossOre : 0;
    const amountDueOre = totalGrossOre + roundingOre;

    if (totalTenderedOre < amountDueOre) {
      throw new ApiError(
        400,
        `Payment total (${oreToDkk(totalTenderedOre)}) is less than the amount due (${oreToDkk(amountDueOre)}${
          roundingOre !== 0 ? `, including ${oreToDkk(roundingOre)} cash rounding` : ""
        }).`
      );
    }

    if (totalTenderedOre > amountDueOre && claimedIntents.length) {
      const cardOre = claimedIntents.reduce((sum, c) => sum + c.intent.amountOre, 0);
      if (cardOre > amountDueOre) {
        throw new ApiError(400, "The card payment is larger than the amount due. Cancel it and charge the exact amount.");
      }
    }

    if (totalTenderedOre > amountDueOre) {
      // Change is paid from the drawer, so it can only come out of cash that was handed over.
      const cashTenderedOre = computedPayments
        .filter((p) => methodById.get(p.paymentMethodId)?.isDigital === false)
        .reduce((sum, p) => sum + p.amountOre, 0);
      if (totalTenderedOre - amountDueOre > cashTenderedOre) {
        throw new ApiError(400, `Only cash can be overpaid. Charge exactly ${oreToDkk(amountDueOre - cashTenderedOre)} DKK with the other payment method.`);
      }
      const cashMethod = methodByCode.get("CASH") || merchantMethods.find((m) => !m.isDigital);
      if (!cashMethod) {
        throw new ApiError(400, "Cannot return cash change without an active non-digital cash payment method.");
      }
      computedPayments.push({
        paymentMethodId: cashMethod.id,
        amountOre: -(totalTenderedOre - amountDueOre),
        currency: env.DEFAULT_CURRENCY,
        externalReference: null,
        isChange: true,
      });
    }

    const isTraining = payload.isTraining ?? false;
    // Cash taken on a till must be counted in a drawer (training receipts move no money).
    if (fromTill && payload.deviceId && !payload.shiftId && !isTraining && computedPayments.some((p) => methodById.get(p.paymentMethodId)?.isDigital === false)) {
      throw noDrawer();
    }
    const receiptNumber = await nextReceiptNumber(tx, merchantId);

    // SAF-T: sign at completion, with the exact id, time and amounts stored on the row.
    const txId = crypto.randomUUID();
    const transactionDatetime = new Date();
    const saftColumns = await signPosTransaction(tx, merchantId, {
      id: txId,
      receiptNumber,
      isTraining,
      transactionDatetime,
      staffUserId: payload.staffUserId ?? null,
      deviceId: payload.deviceId ?? null,
      grossAmountOre: totalGrossOre,
      netAmountOre: totalNetOre,
      originalTransactionId: null,
    });

    const [createdTx] = await tx
      .insert(posTransactions)
      .values({
        id: txId,
        transactionDatetime,
        ...saftColumns,
        merchantId,
        branchId: payload.branchId ?? null,
        deviceId: payload.deviceId ?? null,
        staffUserId: payload.staffUserId ?? null,
        shiftId: payload.shiftId ?? null,
        staffSessionId: payload.staffSessionId ?? null,
        receiptNumber,
        netAmountOre: totalNetOre,
        totalVatAmountOre: totalVatOre,
        grossAmountOre: totalGrossOre,
        roundingOre,
        clientTransactionId: payload.clientTransactionId ?? null,
        checkoutFingerprint: fingerprint,
        status: "completed",
        customerReference: payload.customerReference ?? null,
        customerId: payload.customerId ?? null,
        isTraining,
      })
      .returning();

    const insertedLines = await tx
      .insert(transactionLines)
      .values(computedLines.map((l) => ({ ...l, transactionId: createdTx.id })))
      .returning();

    const insertedPayments = await tx
      .insert(transactionPayments)
      .values(computedPayments.map((p) => ({ ...p, transactionId: createdTx.id })))
      .returning();

    for (const c of claimedIntents) {
      await attachIntentToSale(tx, c.intentId, createdTx.id, c.methodId);
    }

    // Phase 5: live sales take goods off the shelf and earn loyalty points. Training sales do neither.
    let loyalty = null;
    if (!isTraining) {
      await applyReceiptStock(tx, { merchantId, lines: insertedLines, kind: "sale", transactionId: createdTx.id });
      if (createdTx.customerId) {
        loyalty = await recordCustomerSale(tx, merchantId, { customerId: createdTx.customerId, transactionId: createdTx.id, amountDueOre });
      }
    }

    await appendJournalEvent(tx, {
      merchantId,
      branchId: createdTx.branchId,
      deviceId: createdTx.deviceId,
      staffUserId: createdTx.staffUserId,
      staffSessionId: createdTx.staffSessionId,
      eventType: createdTx.isTraining ? "TRAINING_SALE" : "SALE",
      transactionId: createdTx.id,
      data: {
        receiptNumber,
        grossAmount: oreToDkk(totalGrossOre),
        vatAmount: oreToDkk(totalVatOre),
        rounding: oreToDkk(roundingOre),
        ...(claimedIntents.length
          ? {
              cardPayments: claimedIntents.map(({ intent }) => ({
                provider: intent.provider,
                reference: intent.providerReference,
                authCode: intent.authCode,
                amount: oreToDkk(intent.amountOre),
              })),
            }
          : {}),
      },
    });

    return { ...serializeTransaction(createdTx, insertedLines, insertedPayments), ...(loyalty ? { loyalty } : {}) };
  });
}

export async function refundPosTransaction(merchantId, transactionId, payload = {}, { fromTill = false } = {}) {
  // Taken from the request as sent, before the server fills in the till's shift, so a resend matches.
  const fingerprint = payload.clientTransactionId && isPilotMerchant(merchantId) ? checkoutFingerprint(payload) : null;
  return db.transaction(async (tx) => {
    // Same lock as sales and always first: two copies of one refund request are handled one after the
    // other, and refunds with and without a key cannot wait for each other.
    await lockMerchantReceipts(tx, merchantId);
    if (payload.clientTransactionId) {
      const [done] = await tx
        .select()
        .from(posTransactions)
        .where(and(eq(posTransactions.merchantId, merchantId), eq(posTransactions.clientTransactionId, payload.clientTransactionId)))
        .limit(1);
      if (done) {
        verifyReplay(done, payload);
        if (done.originalTransactionId !== transactionId) {
          throw new ApiError(409, "This idempotency key was already used for another receipt. Use a new key for each refund.");
        }
        return { ...(await loadTransactionDetail(tx, done)), idempotentReplay: true };
      }
    }

    await assertMerchantRefsOwned(tx, merchantId, {
      branchId: payload.branchId,
      deviceId: payload.deviceId,
      staffUserId: payload.staffUserId,
      shiftId: payload.shiftId,
      staffSessionId: payload.staffSessionId,
    });

    await validateActiveStaffSession(
      tx,
      merchantId,
      payload.staffSessionId,
      payload.staffUserId,
      payload.deviceId
    );

    await assertShiftOpen(tx, merchantId, payload.shiftId);
    if (fromTill && payload.deviceId) payload.shiftId = await tillShift(tx, merchantId, payload.deviceId, payload.shiftId);

    if (payload.staffUserId) {
      await assertStaffRolePermission(tx, merchantId, payload.staffUserId, "refund");
    }

    const [orig] = await tx
      .select()
      .from(posTransactions)
      .where(and(eq(posTransactions.id, transactionId), eq(posTransactions.merchantId, merchantId)))
      .for("update")
      .limit(1);

    if (!orig) throw new ApiError(404, "Original transaction not found.");
    if (orig.originalTransactionId) throw new ApiError(400, "Cannot refund a refund transaction.");
    if (orig.status === "refunded") throw new ApiError(409, "Transaction has already been refunded.");
    if (orig.status !== "completed" && orig.status !== "partially_refunded") {
      throw new ApiError(400, `Cannot refund transaction with status '${orig.status}'.`);
    }

    const origLines = await tx
      .select()
      .from(transactionLines)
      .where(eq(transactionLines.transactionId, orig.id))
      .orderBy(asc(transactionLines.sequenceNo));
    const origPayments = await tx
      .select()
      .from(transactionPayments)
      .where(eq(transactionPayments.transactionId, orig.id));

    const priorRefunds = await tx
      .select({ id: posTransactions.id })
      .from(posTransactions)
      .where(and(eq(posTransactions.merchantId, merchantId), eq(posTransactions.originalTransactionId, orig.id)));

    const requestedLines = Array.isArray(payload.lines) ? payload.lines : [];
    const isFullMirror = requestedLines.length === 0 && priorRefunds.length === 0 && !payload.refundPaymentMethodCode;

    let plan;
    if (isFullMirror) {
      // Whole receipt, first refund: mirror every line and payment exactly (incl. change and rounding).
      plan = {
        netOre: -orig.netAmountOre,
        vatOre: -orig.totalVatAmountOre,
        grossOre: -orig.grossAmountOre,
        roundingOre: -(orig.roundingOre || 0),
        lines: origLines.map((l) => ({
          source: l,
          quantityMilli: -l.quantityMilli,
          lineDiscountOre: -l.lineDiscountOre,
          lineNetOre: -l.lineNetOre,
          lineVatOre: -l.lineVatOre,
          lineGrossOre: -l.lineGrossOre,
        })),
        payments: origPayments.map((p) => ({
          paymentMethodId: p.paymentMethodId,
          amountOre: -p.amountOre,
          currency: p.currency,
          externalReference: p.externalReference,
          isChange: p.isChange,
        })),
        fullyRefunded: true,
      };
    } else {
      plan = await planPartialRefund(tx, merchantId, { orig, origLines, origPayments, priorRefunds, requestedLines, payload });
    }

    const receiptNumber = await nextReceiptNumber(tx, merchantId);

    // The refund belongs to whoever makes it. Without a staff member it is the merchant's own, never
    // the cashier who made the sale; and a closed shift's cash count must not change afterwards.
    const refundStaffUserId = payload.staffUserId ?? null;
    let refundShiftId = payload.shiftId ?? null;
    // A till always uses its own drawer (set above); only the portal falls back to the sale's open shift.
    if (!refundShiftId && orig.shiftId && !fromTill) {
      const [saleShift] = await tx.select({ endTime: shifts.endTime }).from(shifts).where(eq(shifts.id, orig.shiftId)).for("share").limit(1);
      if (saleShift && !saleShift.endTime) refundShiftId = orig.shiftId;
    }
    if (fromTill && payload.deviceId && !refundShiftId && !orig.isTraining) {
      const ids = [...new Set(plan.payments.filter((p) => p.amountOre !== 0).map((p) => p.paymentMethodId))];
      const cash = ids.length
        ? await tx.select({ id: paymentMethods.id }).from(paymentMethods).where(and(inArray(paymentMethods.id, ids), eq(paymentMethods.isDigital, false))).limit(1)
        : [];
      if (cash.length) throw noDrawer();
    }

    const refundId = crypto.randomUUID();
    const refundDatetime = new Date();
    const refundSaftColumns = await signPosTransaction(tx, merchantId, {
      id: refundId,
      receiptNumber,
      isTraining: orig.isTraining,
      transactionDatetime: refundDatetime,
      staffUserId: refundStaffUserId,
      deviceId: payload.deviceId ?? orig.deviceId,
      grossAmountOre: plan.grossOre,
      netAmountOre: plan.netOre,
      originalTransactionId: orig.id,
    });

    const [refundTx] = await tx
      .insert(posTransactions)
      .values({
        id: refundId,
        transactionDatetime: refundDatetime,
        ...refundSaftColumns,
        merchantId,
        branchId: payload.branchId ?? orig.branchId,
        deviceId: payload.deviceId ?? orig.deviceId,
        staffUserId: refundStaffUserId,
        shiftId: refundShiftId,
        staffSessionId: payload.staffSessionId ?? null,
        clientTransactionId: payload.clientTransactionId ?? null,
        checkoutFingerprint: fingerprint,
        receiptNumber,
        netAmountOre: plan.netOre,
        totalVatAmountOre: plan.vatOre,
        grossAmountOre: plan.grossOre,
        roundingOre: plan.roundingOre,
        status: "completed",
        originalTransactionId: orig.id,
        customerReference: orig.customerReference,
        customerId: orig.customerId ?? null,
        isTraining: orig.isTraining,
      })
      .returning();

    const newStatus = plan.fullyRefunded ? "refunded" : "partially_refunded";
    if (newStatus !== orig.status) {
      await tx.update(posTransactions).set({ status: newStatus }).where(eq(posTransactions.id, orig.id));
    }

    const refundLines = await tx
      .insert(transactionLines)
      .values(
        plan.lines.map(({ source: l, ...amounts }) => ({
          merchantId,
          transactionId: refundTx.id,
          sequenceNo: l.sequenceNo,
          productId: l.productId,
          productCode: l.productCode,
          productName: l.productName,
          unitPriceExVatOre: l.unitPriceExVatOre,
          lineVatRateBps: l.lineVatRateBps,
          ...amounts,
        }))
      )
      .returning();

    // Phase 5: returned goods go back on the shelf (unless restock: false, e.g. damaged goods),
    // and the customer gives back the points this part of the sale earned.
    let loyalty = null;
    if (!orig.isTraining) {
      if (payload.restock !== false) {
        await applyReceiptStock(tx, {
          merchantId,
          lines: plan.lines.map((l) => ({ productId: l.source.productId, quantityMilli: l.quantityMilli })),
          kind: "refund",
          transactionId: refundTx.id,
          reason: payload.reason || null,
        });
      }
      loyalty = await reverseCustomerPoints(tx, merchantId, {
        orig,
        refundTxId: refundTx.id,
        refundAmountOre: -(plan.grossOre + plan.roundingOre),
        fullyRefunded: plan.fullyRefunded,
      });
    }

    // Money that came from an approved card payment goes back through the same provider.
    const cardRefunds = [];
    const saleIntents = await loadSaleIntents(tx, orig.id);
    if (saleIntents.length) {
      const settled = [];
      for (const p of plan.payments) {
        const candidates =
          p.isChange || p.amountOre >= 0
            ? []
            : saleIntents
                .filter((i) => i.paymentMethodId === p.paymentMethodId && (!isFullMirror || i.providerReference === p.externalReference))
                .sort((a, b) => b.amountOre - b.refundedOre - (a.amountOre - a.refundedOre));
        if (!candidates.length) {
          settled.push(p);
          continue;
        }
        // Two cards on one receipt: each card gets back at most what it paid.
        let leftOre = -p.amountOre;
        for (const [i, original] of candidates.entries()) {
          const last = i === candidates.length - 1;
          const takeOre = last ? leftOre : Math.min(leftOre, original.amountOre - original.refundedOre);
          if (takeOre <= 0) continue;
          const refundIntent = await refundToCard(tx, merchantId, { original, amountOre: takeOre, transactionId: refundTx.id });
          settled.push({ ...p, amountOre: -takeOre, externalReference: refundIntent.providerReference });
          cardRefunds.push({ provider: refundIntent.provider, reference: refundIntent.providerReference, amount: oreToDkk(refundIntent.amountOre) });
          leftOre -= takeOre;
          if (leftOre <= 0) break;
        }
      }
      plan.payments = settled;
    }

    const refundPayments = await tx
      .insert(transactionPayments)
      .values(plan.payments.map((p) => ({ transactionId: refundTx.id, ...p })))
      .returning();

    await appendJournalEvent(tx, {
      merchantId,
      branchId: refundTx.branchId,
      deviceId: refundTx.deviceId,
      staffUserId: refundTx.staffUserId,
      staffSessionId: refundTx.staffSessionId,
      eventType: refundTx.isTraining ? "TRAINING_REFUND" : "REFUND",
      transactionId: refundTx.id,
      data: {
        originalTransactionId: orig.id,
        originalReceiptNumber: orig.receiptNumber,
        refundReceiptNumber: receiptNumber,
        partial: !plan.fullyRefunded || priorRefunds.length > 0 || requestedLines.length > 0,
        lines: plan.lines.map((l) => ({ sequenceNo: l.source.sequenceNo, quantity: -l.quantityMilli / 1000, gross: oreToDkk(-l.lineGrossOre) })),
        amount: oreToDkk(plan.grossOre + plan.roundingOre),
        reason: payload.reason || null,
        ...(cardRefunds.length ? { cardRefunds } : {}),
      },
    });

    return { ...serializeTransaction(refundTx, refundLines, refundPayments), ...(loyalty?.pointsReversed ? { loyalty } : {}) };
  });
}

/**
 * Works out a refund of selected lines/quantities (or "everything still refundable" after earlier
 * partial refunds). Amounts are pro-rated in øre; the last unit of a line takes exactly what is
 * left, so a line is never refunded for more or less than it was sold for in total.
 */
async function planPartialRefund(tx, merchantId, { orig, origLines, origPayments, priorRefunds, requestedLines, payload }) {
  const refunded = new Map(); // sequenceNo -> positive totals already refunded
  if (priorRefunds.length) {
    const priorLines = await tx
      .select()
      .from(transactionLines)
      .where(inArray(transactionLines.transactionId, priorRefunds.map((r) => r.id)));
    for (const l of priorLines) {
      const acc = refunded.get(l.sequenceNo) || { qty: 0, net: 0, vat: 0, gross: 0, discount: 0 };
      acc.qty += -l.quantityMilli;
      acc.net += -l.lineNetOre;
      acc.vat += -l.lineVatOre;
      acc.gross += -l.lineGrossOre;
      acc.discount += -l.lineDiscountOre;
      refunded.set(l.sequenceNo, acc);
    }
  }
  const already = (l) => refunded.get(l.sequenceNo) || { qty: 0, net: 0, vat: 0, gross: 0, discount: 0 };
  const remainingMilli = (l) => l.quantityMilli - already(l).qty;

  let requests;
  if (requestedLines.length) {
    const seen = new Set();
    requests = requestedLines.map((r) => {
      if (seen.has(r.lineId)) throw new ApiError(400, "Each receipt line can appear only once in a refund.");
      seen.add(r.lineId);
      const line = origLines.find((l) => l.id === r.lineId);
      if (!line) throw new ApiError(400, "One of the selected lines is not on this receipt.");
      const qtyMilli = Math.round(Number(r.quantity) * 1000);
      if (!(qtyMilli > 0)) throw new ApiError(400, `Refund quantity for ${line.productName} must be greater than zero.`);
      const left = remainingMilli(line);
      if (qtyMilli > left) {
        throw new ApiError(
          400,
          left > 0
            ? `Only ${left / 1000} of ${line.productName} can still be refunded.`
            : `${line.productName} has already been fully refunded.`
        );
      }
      return { line, qtyMilli };
    });
    // A refunded drink takes its auto-added linked lines (bottle deposit) with it, same share.
    for (const req of [...requests]) {
      for (const child of origLines.filter((l) => l.parentLineId === req.line.id)) {
        if (seen.has(child.id)) continue;
        const qtyMilli = Math.min(remainingMilli(child), Math.round((child.quantityMilli * req.qtyMilli) / req.line.quantityMilli));
        if (qtyMilli > 0) {
          seen.add(child.id);
          requests.push({ line: child, qtyMilli });
        }
      }
    }
  } else {
    requests = origLines.filter((l) => remainingMilli(l) > 0).map((l) => ({ line: l, qtyMilli: remainingMilli(l) }));
    if (requests.length === 0) throw new ApiError(409, "Transaction has already been refunded.");
  }

  const lines = requests.map(({ line, qtyMilli }) => {
    const prev = already(line);
    let gross;
    let vat;
    let discount;
    if (qtyMilli === remainingMilli(line)) {
      gross = line.lineGrossOre - prev.gross;
      vat = line.lineVatOre - prev.vat;
      discount = line.lineDiscountOre - prev.discount;
    } else {
      const share = qtyMilli / line.quantityMilli;
      gross = Math.round(line.lineGrossOre * share);
      vat = Math.round(line.lineVatOre * share);
      discount = Math.round(line.lineDiscountOre * share);
    }
    return {
      source: line,
      quantityMilli: -qtyMilli,
      lineDiscountOre: -discount,
      lineNetOre: -(gross - vat),
      lineVatOre: -vat,
      lineGrossOre: -gross,
    };
  });

  const grossOre = lines.reduce((sum, l) => sum + l.lineGrossOre, 0);
  const vatOre = lines.reduce((sum, l) => sum + l.lineVatOre, 0);

  // Money goes back by the requested method, else the main method the customer paid with.
  const methods = await tx
    .select()
    .from(paymentMethods)
    .where(and(eq(paymentMethods.merchantId, merchantId), eq(paymentMethods.isActive, true)));
  let shares; // [{ method, amountOre }], amounts positive
  if (payload.refundPaymentMethodCode) {
    const method = methods.find((m) => m.code === payload.refundPaymentMethodCode.trim().toUpperCase());
    if (!method) throw new ApiError(400, `Payment method '${payload.refundPaymentMethodCode}' is not active for this merchant.`);
    // Cash can always be paid back from the drawer. Money can only go back to a card (or another
    // digital method) the customer paid with, and never more than was paid with it.
    if (method.isDigital) {
      const leftOre = (await refundableByMethod(tx, origPayments, priorRefunds)).get(method.id) || 0;
      if (leftOre <= 0) {
        throw new ApiError(400, `This sale was not paid with ${method.code}, so the refund cannot go to it. Refund in cash or to the method the customer paid with.`);
      }
      if (-grossOre > leftOre) throw new ApiError(400, `At most ${oreToDkk(leftOre)} DKK can go back to ${method.code}. Refund the rest in cash.`);
    }
    shares = [{ method, amountOre: -grossOre }];
  } else {
    shares = await splitRefundByPayment(tx, { origPayments, priorRefunds, methods, amountOre: -grossOre });
  }

  // Cash rounding applies only when all of it is paid back in cash.
  const roundingOre = shares.every((s) => s.method.isDigital === false) ? roundToCashOre(grossOre) - grossOre : 0;
  if (roundingOre) shares[0].amountOre -= roundingOre;
  const fullyRefunded = origLines.every((l) => {
    const req = requests.find((r) => r.line.id === l.id);
    return remainingMilli(l) - (req?.qtyMilli || 0) === 0;
  });

  return {
    netOre: grossOre - vatOre,
    vatOre,
    grossOre,
    roundingOre,
    lines,
    payments: shares.map((s) => ({
      paymentMethodId: s.method.id,
      amountOre: -s.amountOre,
      currency: env.DEFAULT_CURRENCY,
      externalReference: null,
      isChange: false,
    })),
    fullyRefunded,
  };
}

/**
 * Splits a refund over the methods the customer paid with: the method that paid most first, and never
 * more to a method than it paid (less what went back to it before). A receipt paid with 50 DKK by card
 * and 30 DKK in cash can so be refunded with 50 to the card and the rest in cash.
 */
/** Øre still refundable per payment method: what the customer paid with it, less what went back to it before. */
async function refundableByMethod(tx, origPayments, priorRefunds) {
  const paid = new Map();
  const add = (id, ore) => paid.set(id, (paid.get(id) || 0) + ore);
  for (const p of origPayments) add(p.paymentMethodId, p.amountOre); // change is negative cash
  if (priorRefunds.length) {
    const earlier = await tx
      .select({ paymentMethodId: transactionPayments.paymentMethodId, amountOre: transactionPayments.amountOre })
      .from(transactionPayments)
      .where(inArray(transactionPayments.transactionId, priorRefunds.map((r) => r.id)));
    for (const p of earlier) add(p.paymentMethodId, p.amountOre);
  }
  return paid;
}

async function splitRefundByPayment(tx, { origPayments, priorRefunds, methods, amountOre }) {
  const paid = await refundableByMethod(tx, origPayments, priorRefunds); // method id -> øre still refundable to it
  const ranked = [...paid.entries()]
    .map(([id, leftOre]) => ({ method: methods.find((m) => m.id === id), leftOre }))
    .filter((r) => r.method && r.leftOre > 0)
    .sort((a, b) => b.leftOre - a.leftOre);

  const shares = [];
  let restOre = amountOre;
  for (const r of ranked) {
    if (restOre <= 0) break;
    const takeOre = Math.min(restOre, r.leftOre);
    shares.push({ method: r.method, amountOre: takeOre });
    restOre -= takeOre;
  }
  if (restOre > 0 || !shares.length) {
    // Cash rounding, or a method that has been switched off since the sale: the rest is paid in cash.
    const cash = methods.find((m) => m.code === "CASH") || methods.find((m) => !m.isDigital);
    const existing = shares.find((s) => s.method.isDigital === false);
    if (existing) existing.amountOre += restOre;
    else if (cash) shares.push({ method: cash, amountOre: restOre });
    else if (shares.length) shares[0].amountOre += restOre;
    else if (methods[0]) shares.push({ method: methods[0], amountOre: restOre });
    else throw new ApiError(400, "No active payment method is available to pay the refund.");
  }
  return shares;
}

export async function listPosTransactions(merchantId, filters) {
  const { branchId, status, isTraining, from, to, page = 1, limit = 50 } = filters;
  const conditions = [eq(posTransactions.merchantId, merchantId)];
  if (branchId) conditions.push(eq(posTransactions.branchId, branchId));
  if (status) conditions.push(eq(posTransactions.status, status));
  if (isTraining !== undefined) conditions.push(eq(posTransactions.isTraining, isTraining));
  if (from) conditions.push(gte(posTransactions.transactionDatetime, new Date(from)));
  if (to) conditions.push(lte(posTransactions.transactionDatetime, new Date(to)));

  const whereExpr = and(...conditions);
  const offset = (page - 1) * limit;

  const [rows, countRows, summaryRows] = await Promise.all([
    db
      .select()
      .from(posTransactions)
      .where(whereExpr)
      .orderBy(desc(posTransactions.transactionDatetime), desc(posTransactions.receiptNumber))
      .limit(limit)
      .offset(offset),
    // Pagination counts every listed row (training included); the money summary below does not.
    db.select({ count: sql`COUNT(*)::int` }).from(posTransactions).where(whereExpr),
    db
      .select({
        count: sql`COUNT(*)::int`,
        // bigint: a merchant's period total easily exceeds the 32-bit int range (~21.4M DKK).
        totalNetOre: sql`COALESCE(SUM(${posTransactions.netAmountOre}), 0)::bigint`,
        totalVatOre: sql`COALESCE(SUM(${posTransactions.totalVatAmountOre}), 0)::bigint`,
        totalGrossOre: sql`COALESCE(SUM(${posTransactions.grossAmountOre}), 0)::bigint`,
      })
      .from(posTransactions)
      .where(and(...conditions, eq(posTransactions.isTraining, false))),
  ]);

  const s = summaryRows[0] || { count: 0, totalNetOre: 0, totalVatOre: 0, totalGrossOre: 0 };
  const total = countRows[0]?.count ?? 0;

  return {
    items: rows.map((r) => serializeTransaction(r)),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
    summary: {
      transactionCount: s.count,
      totalNetAmount: oreToDkk(Number(s.totalNetOre)),
      totalVatAmount: oreToDkk(Number(s.totalVatOre)),
      totalGrossAmount: oreToDkk(Number(s.totalGrossOre)),
    },
  };
}

export async function getPosTransactionById(merchantId, transactionId) {
  const [txRow] = await db
    .select()
    .from(posTransactions)
    .where(and(eq(posTransactions.id, transactionId), eq(posTransactions.merchantId, merchantId)))
    .limit(1);

  if (!txRow) throw new ApiError(404, "Transaction not found.");

  const detail = await loadTransactionDetail(db, txRow);
  if (txRow.originalTransactionId) return detail;

  // For sales: which refunds exist and how much of each line can still be refunded.
  const refunds = await db
    .select()
    .from(posTransactions)
    .where(and(eq(posTransactions.merchantId, merchantId), eq(posTransactions.originalTransactionId, txRow.id)))
    .orderBy(asc(posTransactions.receiptNumber));
  const refundedMilli = new Map();
  if (refunds.length) {
    const refundLines = await db
      .select({ sequenceNo: transactionLines.sequenceNo, quantityMilli: transactionLines.quantityMilli })
      .from(transactionLines)
      .where(inArray(transactionLines.transactionId, refunds.map((r) => r.id)));
    for (const l of refundLines) refundedMilli.set(l.sequenceNo, (refundedMilli.get(l.sequenceNo) || 0) - l.quantityMilli);
  }
  detail.lines = detail.lines.map((l) => {
    const refundedQuantity = (refundedMilli.get(l.sequenceNo) || 0) / 1000;
    return { ...l, refundedQuantity, refundableQuantity: Math.max(0, Math.round((l.quantity - refundedQuantity) * 1000) / 1000) };
  });
  detail.refunds = refunds.map((r) => ({
    id: r.id,
    receiptNumber: r.receiptNumber,
    transactionDatetime: r.transactionDatetime,
    grossAmount: oreToDkk(r.grossAmountOre),
    amountDue: oreToDkk(r.grossAmountOre + (r.roundingOre || 0)),
  }));
  return detail;
}

// ---------------- Compliance & Outbound Sync ----------------

export async function listElectronicJournalEvents(merchantId, filters) {
  const { branchId, deviceId, eventType, page = 1, limit = 50 } = filters;
  const conditions = [eq(electronicJournalEvents.merchantId, merchantId)];
  if (branchId) conditions.push(eq(electronicJournalEvents.branchId, branchId));
  if (deviceId) conditions.push(eq(electronicJournalEvents.deviceId, deviceId));
  if (eventType) conditions.push(eq(electronicJournalEvents.eventType, eventType));

  const rows = await db
    .select()
    .from(electronicJournalEvents)
    .where(and(...conditions))
    .orderBy(desc(electronicJournalEvents.id))
    .limit(limit)
    .offset((page - 1) * limit);

  return rows;
}

// Danish SAF-T Cash Register export lives in saft.service.js (kept exported here for existing imports).
export { generateSaftExport, getSaftExportDownload, listSaftExports } from "./saft.service.js";

export async function getOutboundSyncQueue(merchantId, { status = "pending", limit = 100 }) {
  return db
    .select()
    .from(syncOutboundQueue)
    .where(and(eq(syncOutboundQueue.merchantId, merchantId), eq(syncOutboundQueue.status, status)))
    .orderBy(asc(syncOutboundQueue.id))
    .limit(limit);
}

export async function ackOutboundSync(merchantId, syncIds) {
  const updated = await db
    .update(syncOutboundQueue)
    .set({ status: "sent", sentAt: new Date() })
    .where(and(eq(syncOutboundQueue.merchantId, merchantId), inArray(syncOutboundQueue.id, syncIds)))
    .returning({ id: syncOutboundQueue.id });

  return { acknowledgedCount: updated.length, ids: updated.map((r) => r.id) };
}

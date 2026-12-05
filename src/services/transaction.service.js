import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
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
  saftExports,
  shifts,
  configAuditLogs,
  syncOutboundQueue,
} from "../db/schema.js";
import { eq, and, gte, lte, desc, asc, inArray, sql } from "drizzle-orm";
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
import { ensureDefaultPaymentMethods, assertStaffRolePermission } from "./branch.service.js";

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
    isTraining: txRow.isTraining,
    createdAt: txRow.createdAt,
  };

  if (lines !== undefined) {
    result.lines = lines.map((l) => ({
      id: l.id,
      sequenceNo: l.sequenceNo,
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

export async function lockMerchantReceipts(tx, merchantId) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('receipt_seq:' || ${merchantId}))`);
}

/**
 * Next gap-free receipt number. Training receipts have their own sequence so they never
 * consume (or leave gaps in) the real fiscal receipt numbering.
 */
async function nextReceiptNumber(tx, merchantId, isTraining) {
  await lockMerchantReceipts(tx, merchantId);
  const [maxReceiptRow] = await tx
    .select({ maxNo: sql`COALESCE(MAX(${posTransactions.receiptNumber}), 0)::int` })
    .from(posTransactions)
    .where(and(eq(posTransactions.merchantId, merchantId), eq(posTransactions.isTraining, Boolean(isTraining))));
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

async function assertShiftOpen(tx, merchantId, shiftId) {
  if (!shiftId) return;
  const [shiftRow] = await tx
    .select({ endTime: shifts.endTime })
    .from(shifts)
    .where(and(eq(shifts.id, shiftId), eq(shifts.merchantId, merchantId)))
    .limit(1);
  if (shiftRow?.endTime) {
    throw new ApiError(409, "Selected shift is already closed. Open a new shift before recording sales.");
  }
}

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
  if (staffUserId && sessionRow.staffUserId !== staffUserId) {
    throw new ApiError(400, "Selected staff session does not belong to staffUserId.");
  }
  if (deviceId && sessionRow.deviceId && sessionRow.deviceId !== deviceId) {
    throw new ApiError(400, "Selected staff session belongs to a different POS register.");
  }
}

export async function createPosTransaction(merchantId, payload) {
  await ensureDefaultPaymentMethods(merchantId);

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
        return { ...(await loadTransactionDetail(tx, existingTx)), idempotentReplay: true };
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

    if (payload.staffUserId) {
      await assertStaffRolePermission(tx, merchantId, payload.staffUserId, "sale");
      const hasDiscountOrOverride = payload.lines.some(
        (l) => (l.discount ?? 0) > 0 || (Boolean(l.productId) && l.unitPrice !== undefined)
      );
      if (hasDiscountOrOverride) {
        await assertStaffRolePermission(tx, merchantId, payload.staffUserId, "discount");
      }
    }

    const productIds = payload.lines.map((l) => l.productId).filter(Boolean);
    const productMap = new Map();
    if (productIds.length > 0) {
      const dbProducts = await tx
        .select()
        .from(products)
        .where(and(eq(products.merchantId, merchantId), inArray(products.id, productIds)));
      for (const p of dbProducts) productMap.set(p.id, p);
    }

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

    for (let i = 0; i < payload.lines.length; i++) {
      const line = payload.lines[i];
      const dbProduct = line.productId ? productMap.get(line.productId) : null;
      if (line.productId && !dbProduct) {
        throw new ApiError(404, `Product ${line.productId} not found for this merchant.`);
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

    const computedPayments = [];
    let totalTenderedOre = 0;

    for (const p of payload.payments) {
      const method =
        (p.paymentMethodId && methodById.get(p.paymentMethodId)) ||
        (p.paymentMethodCode && methodByCode.get(p.paymentMethodCode.trim().toUpperCase()));
      if (!method) {
        throw new ApiError(400, "Valid paymentMethodId or paymentMethodCode is required.");
      }

      const currency = (p.currency || env.DEFAULT_CURRENCY).trim().toUpperCase();
      if (currency !== env.DEFAULT_CURRENCY) {
        throw new ApiError(
          400,
          `Unsupported payment currency '${currency}'. Only ${env.DEFAULT_CURRENCY} is currently supported.`
        );
      }

      const amountOre = dkkToOre(p.amount);
      totalTenderedOre += amountOre;
      computedPayments.push({
        paymentMethodId: method.id,
        amountOre,
        currency,
        externalReference: p.externalReference || null,
        isChange: false,
      });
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

    if (totalTenderedOre > amountDueOre) {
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
    const receiptNumber = await nextReceiptNumber(tx, merchantId, isTraining);

    const [createdTx] = await tx
      .insert(posTransactions)
      .values({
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
        status: "completed",
        customerReference: payload.customerReference ?? null,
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
      },
    });

    return serializeTransaction(createdTx, insertedLines, insertedPayments);
  });
}

export async function refundPosTransaction(merchantId, transactionId, payload = {}) {
  return db.transaction(async (tx) => {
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
    if (orig.status !== "completed") {
      throw new ApiError(400, `Cannot refund transaction with status '${orig.status}'.`);
    }

    const origLines = await tx
      .select()
      .from(transactionLines)
      .where(eq(transactionLines.transactionId, orig.id));
    const origPayments = await tx
      .select()
      .from(transactionPayments)
      .where(eq(transactionPayments.transactionId, orig.id));

    const receiptNumber = await nextReceiptNumber(tx, merchantId, orig.isTraining);

    const [refundTx] = await tx
      .insert(posTransactions)
      .values({
        merchantId,
        branchId: payload.branchId ?? orig.branchId,
        deviceId: payload.deviceId ?? orig.deviceId,
        staffUserId: payload.staffUserId ?? orig.staffUserId,
        shiftId: payload.shiftId ?? orig.shiftId,
        staffSessionId: payload.staffSessionId ?? orig.staffSessionId,
        receiptNumber,
        netAmountOre: -orig.netAmountOre,
        totalVatAmountOre: -orig.totalVatAmountOre,
        grossAmountOre: -orig.grossAmountOre,
        roundingOre: -(orig.roundingOre || 0),
        status: "completed",
        originalTransactionId: orig.id,
        customerReference: orig.customerReference,
        isTraining: orig.isTraining,
      })
      .returning();

    await tx.update(posTransactions).set({ status: "refunded" }).where(eq(posTransactions.id, orig.id));

    const refundLines = await tx
      .insert(transactionLines)
      .values(
        origLines.map((l) => ({
          merchantId,
          transactionId: refundTx.id,
          sequenceNo: l.sequenceNo,
          productId: l.productId,
          productCode: l.productCode,
          productName: l.productName,
          quantityMilli: -l.quantityMilli,
          unitPriceExVatOre: l.unitPriceExVatOre,
          lineDiscountOre: -l.lineDiscountOre,
          lineNetOre: -l.lineNetOre,
          lineVatRateBps: l.lineVatRateBps,
          lineVatOre: -l.lineVatOre,
          lineGrossOre: -l.lineGrossOre,
        }))
      )
      .returning();

    const refundPayments = await tx
      .insert(transactionPayments)
      .values(
        origPayments.map((p) => ({
          transactionId: refundTx.id,
          paymentMethodId: p.paymentMethodId,
          amountOre: -p.amountOre,
          currency: p.currency,
          externalReference: p.externalReference,
          isChange: p.isChange,
        }))
      )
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
        reason: payload.reason || null,
      },
    });

    return serializeTransaction(refundTx, refundLines, refundPayments);
  });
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

  const [rows, summaryRows] = await Promise.all([
    db
      .select()
      .from(posTransactions)
      .where(whereExpr)
      .orderBy(desc(posTransactions.transactionDatetime), desc(posTransactions.receiptNumber))
      .limit(limit)
      .offset(offset),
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

  return {
    items: rows.map((r) => serializeTransaction(r)),
    pagination: {
      page,
      limit,
      total: s.count,
      totalPages: Math.max(1, Math.ceil(s.count / limit)),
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

  return loadTransactionDetail(db, txRow);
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

const SAFT_EXPORT_DIR = path.resolve(env.SAFT_STORAGE_DIR);

function escapeXml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatXmlAmount(ore) {
  return oreToDkk(ore).toFixed(2);
}

function buildSaftXml({
  merchant,
  branchRows,
  registerRows,
  taxRows,
  methodRows,
  staffRows,
  txs,
  linesByTx,
  paymentsByTx,
  exportType,
  start,
  end,
  generatedAt,
  totals,
}) {
  const taxXml = taxRows
    .map(
      (t) => `      <TaxTableEntry>
        <TaxType>VAT</TaxType>
        <TaxCode>${escapeXml(t.code || t.id)}</TaxCode>
        <Description>${escapeXml(t.name)}</Description>
        <TaxPercentage>${bpsToTaxRate(t.rateBps).toFixed(2)}</TaxPercentage>
      </TaxTableEntry>`
    )
    .join("\n");

  const branchXml = branchRows
    .map(
      (b) => `      <Location>
        <LocationID>${escapeXml(b.id)}</LocationID>
        <Name>${escapeXml(b.name)}</Name>
        <StreetAddress>${escapeXml(b.addressStreet || "")}</StreetAddress>
        <PostalCode>${escapeXml(b.addressPostal || "")}</PostalCode>
        <City>${escapeXml(b.addressCity || "")}</City>
      </Location>`
    )
    .join("\n");

  const registerXml = registerRows
    .map(
      (r) => `      <CashRegister>
        <RegisterID>${escapeXml(r.terminalId)}</RegisterID>
        <SerialNumber>${escapeXml(r.serialNumber || r.id)}</SerialNumber>
        <Model>${escapeXml(r.model || "StarPay-ECR")}</Model>
      </CashRegister>`
    )
    .join("\n");

  const methodById = new Map(methodRows.map((m) => [m.id, m]));
  const staffById = new Map(staffRows.map((s) => [s.id, s]));

  const txXml = txs
    .map((t) => {
      const txLines = linesByTx.get(t.id) || [];
      const txPayments = paymentsByTx.get(t.id) || [];
      const staff = t.staffUserId ? staffById.get(t.staffUserId) : null;

      const linesXml = txLines
        .map(
          (l) => `        <Line>
          <LineNumber>${l.sequenceNo}</LineNumber>
          <ProductCode>${escapeXml(l.productCode || l.productId || "")}</ProductCode>
          <ProductDescription>${escapeXml(l.productName)}</ProductDescription>
          <Quantity>${(l.quantityMilli / 1000).toFixed(3)}</Quantity>
          <UnitPriceExVAT>${formatXmlAmount(l.unitPriceExVatOre)}</UnitPriceExVAT>
          <DiscountAmount>${formatXmlAmount(l.lineDiscountOre)}</DiscountAmount>
          <NetAmount>${formatXmlAmount(l.lineNetOre)}</NetAmount>
          <VatRate>${bpsToTaxRate(l.lineVatRateBps).toFixed(2)}</VatRate>
          <VatAmount>${formatXmlAmount(l.lineVatOre)}</VatAmount>
          <GrossAmount>${formatXmlAmount(l.lineGrossOre)}</GrossAmount>
        </Line>`
        )
        .join("\n");

      const paymentsXml = txPayments
        .map((p) => {
          const m = p.paymentMethodId ? methodById.get(p.paymentMethodId) : null;
          return `        <Payment>
          <PaymentType>${escapeXml(m?.code || "UNKNOWN")}</PaymentType>
          <PaidAmount>${formatXmlAmount(p.amountOre)}</PaidAmount>
          <Currency>${escapeXml(p.currency)}</Currency>
          <IsChange>${p.isChange ? "true" : "false"}</IsChange>
        </Payment>`;
        })
        .join("\n");

      return `      <CashTransaction>
        <TransactionID>${escapeXml(t.id)}</TransactionID>
        <ReceiptNumber>${t.receiptNumber}</ReceiptNumber>
        <TransactionDateTime>${t.transactionDatetime.toISOString()}</TransactionDateTime>
        <Status>${escapeXml(t.status)}</Status>
        <OriginalTransactionID>${escapeXml(t.originalTransactionId || "")}</OriginalTransactionID>
        <Cashier>${escapeXml(staff?.username || "")}</Cashier>
        <NetTotal>${formatXmlAmount(t.netAmountOre)}</NetTotal>
        <VatTotal>${formatXmlAmount(t.totalVatAmountOre)}</VatTotal>
        <GrossTotal>${formatXmlAmount(t.grossAmountOre)}</GrossTotal>
        <CashRounding>${formatXmlAmount(t.roundingOre || 0)}</CashRounding>
${linesXml}
${paymentsXml}
      </CashTransaction>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<AuditFile xmlns="urn:StandardAuditFile-Taxation-Financial:DK">
  <Header>
    <AuditFileVersion>${escapeXml(env.SAFT_VERSION)}</AuditFileVersion>
    <AuditFileCountry>DK</AuditFileCountry>
    <AuditFileDateCreated>${generatedAt.toISOString()}</AuditFileDateCreated>
    <ExportType>${escapeXml(exportType)}</ExportType>
    <SoftwareCompanyName>StarPay</SoftwareCompanyName>
    <SoftwareID>StarPay-Portal-Backend</SoftwareID>
    <Company>
      <RegistrationNumber>${escapeXml(merchant?.cvr || "")}</RegistrationNumber>
      <Name>${escapeXml(merchant?.companyName || merchant?.name || "")}</Name>
      <Address>
        <StreetName>${escapeXml([merchant?.addressStreet, merchant?.addressNumber].filter(Boolean).join(" "))}</StreetName>
        <City>${escapeXml(merchant?.city || "")}</City>
        <PostalCode>${escapeXml(merchant?.postCode || "")}</PostalCode>
        <Country>DK</Country>
      </Address>
    </Company>
    <DefaultCurrencyCode>${escapeXml(env.DEFAULT_CURRENCY)}</DefaultCurrencyCode>
    <SelectionCriteria>
      <PeriodStart>${start.toISOString()}</PeriodStart>
      <PeriodEnd>${end.toISOString()}</PeriodEnd>
    </SelectionCriteria>
  </Header>
  <MasterFiles>
    <Locations>
${branchXml}
    </Locations>
    <CashRegisters>
${registerXml}
    </CashRegisters>
    <TaxTable>
${taxXml}
    </TaxTable>
  </MasterFiles>
  <SourceDocuments>
    <CashRegisterTransactions>
      <NumberOfEntries>${txs.length}</NumberOfEntries>
      <TotalNet>${formatXmlAmount(totals.netAmountOre)}</TotalNet>
      <TotalVat>${formatXmlAmount(totals.vatAmountOre)}</TotalVat>
      <TotalGross>${formatXmlAmount(totals.grossAmountOre)}</TotalGross>
${txXml}
    </CashRegisterTransactions>
  </SourceDocuments>
</AuditFile>
`;
}

export async function generateSaftExport(merchantId, { branchId = null, deviceId = null, exportType = "PERIODIC", periodStart, periodEnd }, actorUserId) {
  await assertMerchantRefsOwned(db, merchantId, { branchId, deviceId });

  const start = new Date(periodStart);
  const end = new Date(periodEnd);
  if (start >= end) {
    throw new ApiError(400, "periodStart must be earlier than periodEnd.");
  }

  const conditions = [
    eq(posTransactions.merchantId, merchantId),
    eq(posTransactions.isTraining, false),
    gte(posTransactions.transactionDatetime, start),
    lte(posTransactions.transactionDatetime, end),
  ];
  if (branchId) conditions.push(eq(posTransactions.branchId, branchId));
  if (deviceId) conditions.push(eq(posTransactions.deviceId, deviceId));

  const [txs, [merchant], branchRows, registerRows, taxRows, methodRows, staffRows] = await Promise.all([
    db.select().from(posTransactions).where(and(...conditions)).orderBy(asc(posTransactions.receiptNumber)),
    db.select().from(userTable).where(eq(userTable.id, merchantId)).limit(1),
    db.select().from(branches).where(eq(branches.merchantId, merchantId)),
    db.select().from(posRegisters).where(eq(posRegisters.merchantId, merchantId)),
    db.select().from(taxes).where(eq(taxes.merchantId, merchantId)),
    db.select().from(paymentMethods).where(eq(paymentMethods.merchantId, merchantId)),
    db.select().from(posStaffAccounts).where(eq(posStaffAccounts.merchantId, merchantId)),
  ]);

  const txIds = txs.map((t) => t.id);
  const linesByTx = new Map();
  const paymentsByTx = new Map();
  if (txIds.length > 0) {
    const [allLines, allPayments] = await Promise.all([
      db
        .select()
        .from(transactionLines)
        .where(inArray(transactionLines.transactionId, txIds))
        .orderBy(asc(transactionLines.sequenceNo)),
      db.select().from(transactionPayments).where(inArray(transactionPayments.transactionId, txIds)),
    ]);

    for (const l of allLines) {
      const list = linesByTx.get(l.transactionId) || [];
      list.push(l);
      linesByTx.set(l.transactionId, list);
    }
    for (const p of allPayments) {
      const list = paymentsByTx.get(p.transactionId) || [];
      list.push(p);
      paymentsByTx.set(p.transactionId, list);
    }
  }

  const totals = txs.reduce(
    (acc, t) => {
      acc.netAmountOre += t.netAmountOre;
      acc.vatAmountOre += t.totalVatAmountOre;
      acc.grossAmountOre += t.grossAmountOre;
      return acc;
    },
    { netAmountOre: 0, vatAmountOre: 0, grossAmountOre: 0 }
  );

  const summaryJson = {
    saftVersion: env.SAFT_VERSION,
    currency: env.DEFAULT_CURRENCY,
    transactionCount: txs.length,
    netAmount: oreToDkk(totals.netAmountOre),
    vatAmount: oreToDkk(totals.vatAmountOre),
    grossAmount: oreToDkk(totals.grossAmountOre),
  };

  const generatedAt = new Date();
  const xmlContent = buildSaftXml({
    merchant,
    branchRows,
    registerRows,
    taxRows,
    methodRows,
    staffRows,
    txs,
    linesByTx,
    paymentsByTx,
    exportType,
    start,
    end,
    generatedAt,
    totals,
  });

  const fileHash = crypto.createHash("sha256").update(xmlContent, "utf8").digest("hex");
  const filename = `saft-${merchantId.slice(0, 8)}-${start.toISOString().slice(0, 10)}-${crypto.randomUUID().slice(0, 8)}.xml`;

  await fs.mkdir(SAFT_EXPORT_DIR, { recursive: true });
  await fs.writeFile(path.join(SAFT_EXPORT_DIR, filename), xmlContent, "utf8");

  const [created] = await db
    .insert(saftExports)
    .values({
      merchantId,
      branchId,
      deviceId,
      exportType,
      saftVersion: env.SAFT_VERSION,
      periodStart: start,
      periodEnd: end,
      generatedAt,
      generatedByUserId: actorUserId,
      fileHash,
      filePath: filename,
      summaryJson,
    })
    .returning();

  await appendJournalEvent(db, {
    merchantId,
    branchId,
    deviceId,
    eventType: "SAFT_EXPORT",
    data: {
      exportId: created.id,
      exportType,
      periodStart: start.toISOString(),
      periodEnd: end.toISOString(),
      transactionCount: txs.length,
      fileHash,
    },
  });

  return created;
}

export async function getSaftExportDownload(merchantId, exportId) {
  const [record] = await db
    .select()
    .from(saftExports)
    .where(and(eq(saftExports.id, exportId), eq(saftExports.merchantId, merchantId)))
    .limit(1);

  if (!record || !record.filePath) {
    throw new ApiError(404, "SAF-T export not found.");
  }

  const safeFilename = path.basename(record.filePath);
  const fullPath = path.join(SAFT_EXPORT_DIR, safeFilename);

  try {
    const xml = await fs.readFile(fullPath, "utf8");
    return { filename: safeFilename, xml };
  } catch {
    throw new ApiError(404, "SAF-T export XML file is no longer available on disk.");
  }
}

export async function listSaftExports(merchantId, { page = 1, limit = 100 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
  const safePage = Math.max(Number(page) || 1, 1);
  return db
    .select()
    .from(saftExports)
    .where(eq(saftExports.merchantId, merchantId))
    .orderBy(desc(saftExports.generatedAt))
    .limit(safeLimit)
    .offset((safePage - 1) * safeLimit);
}

export async function listConfigAuditLogs(merchantId, { page = 1, limit = 100 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
  const safePage = Math.max(Number(page) || 1, 1);
  return db
    .select()
    .from(configAuditLogs)
    .where(eq(configAuditLogs.merchantId, merchantId))
    .orderBy(desc(configAuditLogs.id))
    .limit(safeLimit)
    .offset((safePage - 1) * safeLimit);
}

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

/**
 * Sends Z-reports to e-conomic as draft vouchers.
 *
 * A report must never be booked twice, although the answer to a request can get lost. Therefore:
 * - accounting_deliveries has one row per report and agreement, claimed before anything is sent;
 * - the exact request and its Idempotency-Key are stored, and reused while e-conomic remembers the key;
 * - before any second attempt the voucher is looked up in e-conomic by its reference text.
 */
import crypto from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../../config/db.js";
import { accountingConnections, accountingDeliveries, posRegisters, zReports } from "../../db/schema.js";
import { ApiError } from "../../utils/ApiError.js";
import { recordConfigAudit } from "../../utils/audit.js";
import { localDateString } from "../../utils/localDate.js";
import { errorFields, log } from "../../utils/logger.js";
import { createNotification } from "../notification.service.js";
import { ACCOUNTING_PAGE, isEconomicConfigured, loadConnection, recheckRevoked, toApiError, withConnection } from "./connection.js";
import { EconomicError, createVoucher, findOpenYear, findVoucher } from "./economicClient.js";
import { buildLines, buildPayload } from "./voucher.js";

/** A claim older than this was left by a crashed request (the longest attempt takes well under this). */
const CLAIM_TTL_MS = 5 * 60_000;
/** e-conomic remembers an Idempotency-Key for one hour; stop relying on it a little earlier. */
const KEY_TTL_MS = 50 * 60_000;
const MAX_AUTOMATIC_ATTEMPTS = 8;

const d = accountingDeliveries;
const staleClaim = () => new Date(Date.now() - CLAIM_TTL_MS);
const alreadySending = () => new ApiError(409, "This Z-report is already being sent.");

/**
 * Accounting date per report: the local day of its last sale. A Z-report is often made the next morning,
 * and VAT belongs to the period of the sale. `from` shows when one report covers several days.
 */
async function salePeriods(reports) {
  const periods = new Map(reports.map((z) => [z.id, { from: localDateString(z.periodEnd), date: localDateString(z.periodEnd) }]));
  if (!reports.length) return periods;
  const { rows } = await db.execute(sql`
    SELECT z.id, MIN(t.transaction_datetime) AS first_at, MAX(t.transaction_datetime) AS last_at
    FROM z_reports z JOIN pos_transactions t
      ON t.merchant_id = z.merchant_id AND NOT t.is_training AND t.device_id IS NOT DISTINCT FROM z.device_id
     AND t.receipt_number BETWEEN z.from_receipt_number AND z.to_receipt_number
    WHERE z.id IN (${sql.join(reports.map((z) => sql`${z.id}::uuid`), sql`, `)})
    GROUP BY z.id`);
  for (const r of rows) periods.set(r.id, { from: localDateString(new Date(r.first_at)), date: localDateString(new Date(r.last_at)) });
  return periods;
}

/** Z-reports, newest first, with the lines that would be booked and what happened to each. */
export async function listZReportsForAccounting(merchantId, { page = 1, limit = 10 } = {}) {
  const connection = await loadConnection(merchantId);
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({ z: zReports, registerName: posRegisters.name, delivery: d })
      .from(zReports)
      .leftJoin(posRegisters, eq(posRegisters.id, zReports.deviceId))
      .leftJoin(d, and(eq(d.zReportId, zReports.id), eq(d.agreementNumber, connection?.agreementNumber ?? -1)))
      .where(eq(zReports.merchantId, merchantId))
      .orderBy(desc(zReports.createdAt))
      .limit(limit)
      .offset((page - 1) * limit),
    db.select({ total: sql`COUNT(*)::int` }).from(zReports).where(eq(zReports.merchantId, merchantId)),
  ]);
  const periods = await salePeriods(rows.map((r) => r.z));
  return {
    items: rows.map(({ z, registerName, delivery }) => {
      const { lines, problems } = buildLines(z, connection?.mapping);
      const period = periods.get(z.id);
      return {
        id: z.id,
        zNumber: z.zNumber,
        registerName: registerName ?? null,
        createdAt: z.createdAt,
        periodFrom: period.from,
        date: period.date,
        total: (Number(z.grossOre) + Number(z.roundingOre)) / 100,
        lines: lines.map(({ amountOre, ...l }) => ({ ...l, rateBps: l.rateBps ?? null, amount: amountOre / 100 })),
        problems,
        delivery: delivery && {
          status: delivery.status,
          voucherNumber: delivery.voucherNumber,
          journalNumber: delivery.journalNumber,
          error: delivery.lastError,
          sentAt: delivery.sentAt,
          nextAttemptAt: delivery.nextAttemptAt,
        },
      };
    }),
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

/** The claim a running attempt holds: attempts goes up with every claim, so an older one can no longer write. */
const heldBy = (delivery) => and(eq(d.id, delivery.id), eq(d.status, "sending"), eq(d.attempts, delivery.attempts));

/** Takes an existing delivery for one more attempt; null when someone else has it or it was sent meanwhile. */
async function claimAgain(delivery, sentBy = delivery.sentBy) {
  const [claimed] = await db
    .update(d)
    .set({ status: "sending", sentBy, claimedAt: new Date(), attempts: sql`${d.attempts} + 1` })
    .where(
      and(
        eq(d.id, delivery.id),
        eq(d.attempts, delivery.attempts),
        sql`(${d.status} IN ('retry','failed') OR (${d.status} = 'sending' AND ${d.claimedAt} < ${staleClaim()}))`
      )
    )
    .returning();
  return claimed ?? null;
}

const settle = async (delivery, values) => (await db.update(d).set(values).where(heldBy(delivery)).returning())[0] ?? delivery;

/** Also written to the activity log, under the person who pressed "Send", when the background job finished it. */
async function markSent(delivery, voucherNumber) {
  const sent = await settle(delivery, { status: "sent", voucherNumber, sentAt: new Date(), lastError: null, nextAttemptAt: null });
  if (sent.status !== "sent") return sent;
  await recordConfigAudit(db, {
    merchantId: sent.merchantId,
    actorUserId: sent.sentBy,
    entityType: "accounting_delivery",
    entityId: sent.zReportId,
    action: "send",
    newValues: { reference: sent.reference, journalNumber: sent.journalNumber, voucherNumber },
  }).catch((error) => log("error", "Could not log a Z-report sent to e-conomic", { zReportId: sent.zReportId, ...errorFields(error) }));
  return sent;
}

/** "retry" when the outcome is unknown or it may work later, "failed" when someone has to act. */
async function markNotSent(delivery, error) {
  const temporary = !(error instanceof EconomicError) || error.kind === "temporary";
  const again = temporary && delivery.attempts < MAX_AUTOMATIC_ATTEMPTS;
  return settle(delivery, {
    status: again ? "retry" : "failed",
    nextAttemptAt: again ? new Date(Date.now() + delivery.attempts * 5 * 60_000) : null,
    lastError: error instanceof EconomicError ? error.message : "Unexpected error.",
  });
}

/**
 * One attempt for a claimed delivery. On a second attempt (`lookup`) the voucher is searched for first.
 * `rebuilt` is a new request, made after the merchant corrected something.
 */
async function attempt(token, delivery, { lookup = false, rebuilt = null } = {}) {
  let current = delivery;
  try {
    if (lookup) {
      const found = await findVoucher(token, delivery.journalNumber, delivery.payload.accountingYear.year, delivery.reference);
      if (found) return await markSent(delivery, found.voucherNumber);
      if (rebuilt || Date.now() - delivery.keyCreatedAt.getTime() > KEY_TTL_MS) {
        // e-conomic keeps its answer under the old key, also a refusal, so a corrected request needs a new one.
        const [updated] = await db
          .update(d)
          .set({ ...(rebuilt || {}), idempotencyKey: crypto.randomUUID(), keyCreatedAt: new Date() })
          .where(heldBy(delivery))
          .returning();
        if (!updated) throw alreadySending();
        current = updated;
      }
    }
    const { voucherNumber } = await createVoucher(token, current.journalNumber, current.payload, current.idempotencyKey);
    return await markSent(current, voucherNumber);
  } catch (error) {
    await markNotSent(current, error);
    throw error;
  }
}

/** Builds the request for a report, or explains what has to be fixed first. Nothing is stored or sent. */
async function prepare(token, connection, zReport, registerName) {
  const { lines, problems } = buildLines(zReport, connection.mapping);
  if (problems.some((p) => p.code === "empty")) throw new ApiError(409, "This Z-report has no sales to book.");
  if (problems.some((p) => p.code === "unbalanced")) {
    throw new ApiError(409, "Sales and payments on this Z-report do not add up, so it was not sent. Contact StarPay support.");
  }
  if (problems.length) throw new ApiError(409, "Choose e-conomic accounts for everything on this Z-report first.", problems);
  const { date } = (await salePeriods([zReport])).get(zReport.id);
  const year = await findOpenYear(token, date);
  if (!year) throw new ApiError(409, `e-conomic has no open accounting year for ${date}.`);
  const { journalNumber } = connection.mapping;
  const reference = `SP-${zReport.id.replace(/-/g, "").slice(0, 16)}`;
  const label = `StarPay Z-${zReport.zNumber}${registerName ? ` ${registerName}` : ""}`;
  return { journalNumber, reference, payload: buildPayload({ lines, date, year, journalNumber, label, reference }) };
}

/** Sends one Z-report now (the "Send" button). */
export async function sendZReport(merchantId, zReportId, actorUserId) {
  const [row] = await db
    .select({ z: zReports, registerName: posRegisters.name })
    .from(zReports)
    .leftJoin(posRegisters, eq(posRegisters.id, zReports.deviceId))
    .where(and(eq(zReports.id, zReportId), eq(zReports.merchantId, merchantId)))
    .limit(1);
  if (!row) throw new ApiError(404, "Z-report not found.");

  const sent = await withConnection(merchantId, async (token, connection) => {
    const [existing] = await db
      .select()
      .from(d)
      .where(and(eq(d.zReportId, zReportId), eq(d.agreementNumber, connection.agreementNumber)))
      .limit(1);
    if (existing?.status === "sent") throw new ApiError(409, "This Z-report has already been sent to e-conomic.");
    if (existing?.status === "sending" && existing.claimedAt > staleClaim()) throw alreadySending();

    // Outcome unknown: repeat exactly the same request. Refused: build it again with the current choices.
    const repeat = existing && existing.status !== "failed";
    const request = repeat ? null : await prepare(token, connection, row.z, row.registerName);
    if (existing) {
      const claimed = await claimAgain(existing, actorUserId);
      if (!claimed) throw alreadySending();
      return attempt(token, claimed, { lookup: true, rebuilt: request });
    }
    const [created] = await db
      .insert(d)
      .values({
        merchantId,
        zReportId,
        agreementNumber: connection.agreementNumber,
        status: "sending",
        ...request,
        idempotencyKey: crypto.randomUUID(),
        sentBy: actorUserId,
      })
      .onConflictDoNothing()
      .returning();
    if (!created) throw alreadySending();
    return attempt(token, created);
  }).catch((error) => {
    throw toApiError(error);
  });

  return { status: sent.status, voucherNumber: sent.voucherNumber, journalNumber: sent.journalNumber };
}

/** Background job: finishes reports someone already pressed "Send" for. It never sends a new one by itself. */
export async function retryDueDeliveries() {
  const summary = { checked: 0, sent: 0, failed: 0 };
  if (!isEconomicConfigured()) return summary;
  await recheckRevoked();
  const due = await db
    .select({ delivery: d, zNumber: zReports.zNumber })
    .from(d)
    .innerJoin(zReports, eq(zReports.id, d.zReportId))
    .innerJoin(
      accountingConnections,
      and(
        eq(accountingConnections.merchantId, d.merchantId),
        eq(accountingConnections.agreementNumber, d.agreementNumber),
        eq(accountingConnections.status, "active")
      )
    )
    .where(sql`((${d.status} = 'retry' AND ${d.nextAttemptAt} <= NOW()) OR (${d.status} = 'sending' AND ${d.claimedAt} < ${staleClaim()}))`)
    .orderBy(d.claimedAt)
    .limit(20);

  for (const { delivery, zNumber } of due) {
    summary.checked++;
    try {
      await withConnection(delivery.merchantId, async (token, connection) => {
        if (connection.agreementNumber !== delivery.agreementNumber) return;
        const claimed = await claimAgain(delivery);
        if (!claimed) return;
        await attempt(token, claimed, { lookup: true });
        summary.sent++;
      });
    } catch (error) {
      summary.failed++;
      log("warn", "Sending a Z-report to e-conomic failed", { merchantId: delivery.merchantId, zReportId: delivery.zReportId, error: error?.message });
      const [now] = await db.select({ status: d.status, attempts: d.attempts }).from(d).where(eq(d.id, delivery.id));
      if (now?.status === "failed") {
        await createNotification(db, {
          merchantId: delivery.merchantId,
          type: "accounting_failed",
          severity: "warning",
          title: `Z-report ${zNumber} was not sent to e-conomic`,
          body: "Open Taxes & accounts to see why and send it again.",
          link: ACCOUNTING_PAGE,
          data: { zNumber, zReportId: delivery.zReportId },
          dedupeKey: `accounting_failed:${delivery.id}:${now.attempts}`,
        });
      }
      // No answer at all: the rest would only wait for the same timeout and hold up the other jobs.
      if (error instanceof EconomicError && error.kind === "temporary" && !error.status) break;
    }
  }
  return summary;
}

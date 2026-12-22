/**
 * Sends Z-reports to the merchant's bookkeeping as drafts: e-conomic (a finance voucher in a journal) or Dinero
 * (a manual voucher, "finansbilag").
 *
 * A report must never be booked twice, although the answer to a request can get lost. Therefore:
 * - accounting_deliveries has one row per report and set of books, claimed before anything is sent;
 * - e-conomic: the exact request and its Idempotency-Key are stored, and reused while e-conomic remembers the key,
 *   and before any second attempt the voucher is looked up in e-conomic by its reference text;
 * - Dinero has no idempotency key and its drafts cannot be searched. An attempt that may have created the voucher
 *   ("unknown") is therefore never repeated by itself: a person looks in Dinero, then marks the report as sent
 *   (confirmSent) or sends it again (sendZReport with confirmUnknown). Only failures where nothing can have been
 *   created (no connection, 429) are retried automatically.
 */
import crypto from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../config/db.js";
import { accountingConnections, accountingDeliveries, posRegisters, zReports } from "../../db/schema.js";
import { ApiError } from "../../utils/ApiError.js";
import { recordConfigAudit } from "../../utils/audit.js";
import { localDateString } from "../../utils/localDate.js";
import { errorFields, log } from "../../utils/logger.js";
import { createNotification } from "../notification.service.js";
import { ACCOUNTING_PAGE, PROVIDERS, isConfigured, loadConnection, recheckRevoked, toApiError, withConnection } from "./connection.js";
import { createManualVoucher } from "./dineroClient.js";
import { buildDineroPayload } from "./dineroVoucher.js";
import { createVoucher, findOpenYear, findVoucher } from "./economicClient.js";
import { ProviderError } from "./errors.js";
import { buildLines, buildPayload } from "./voucher.js";

/** A claim older than this was left by a crashed request (the longest attempt takes well under this). */
const CLAIM_TTL_MS = 5 * 60_000;
/** e-conomic remembers an Idempotency-Key for one hour; stop relying on it a little earlier. */
const KEY_TTL_MS = 50 * 60_000;
const MAX_AUTOMATIC_ATTEMPTS = 8;

const d = accountingDeliveries;
const label = (provider) => PROVIDERS[provider].label;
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

/** Z-reports, newest first, with the lines that would be booked and what happened to each in these books. */
export async function listZReportsForAccounting(merchantId, provider, { page = 1, limit = 10 } = {}) {
  const row = await loadConnection(merchantId);
  const connection = row?.provider === provider ? row : null;
  const [rows, [{ total }]] = await Promise.all([
    db
      .select({ z: zReports, registerName: posRegisters.name, delivery: d })
      .from(zReports)
      .leftJoin(posRegisters, eq(posRegisters.id, zReports.deviceId))
      .leftJoin(d, and(eq(d.zReportId, zReports.id), eq(d.provider, provider), eq(d.agreementNumber, connection?.agreementNumber ?? -1)))
      .where(eq(zReports.merchantId, merchantId))
      .orderBy(desc(zReports.createdAt))
      .limit(limit)
      .offset((page - 1) * limit),
    db.select({ total: sql`COUNT(*)::int` }).from(zReports).where(eq(zReports.merchantId, merchantId)),
  ]);
  const periods = await salePeriods(rows.map((r) => r.z));
  return {
    items: rows.map(({ z, registerName, delivery }) => {
      const { lines, problems } = buildLines(z, connection?.mapping, { requireJournal: provider === "economic" });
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
          reference: delivery.reference,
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
        sql`(${d.status} IN ('retry','failed','unknown') OR (${d.status} = 'sending' AND ${d.claimedAt} < ${staleClaim()}))`
      )
    )
    .returning();
  return claimed ?? null;
}

const settle = async (delivery, values) => (await db.update(d).set(values).where(heldBy(delivery)).returning())[0] ?? delivery;

/** Also written to the activity log, under the person who pressed "Send", when the background job finished it. */
async function markSent(delivery, { voucherNumber = null, externalId = null } = {}) {
  const sent = await settle(delivery, { status: "sent", voucherNumber, externalId, sentAt: new Date(), lastError: null, nextAttemptAt: null });
  if (sent.status !== "sent") return sent;
  await recordConfigAudit(db, {
    merchantId: sent.merchantId,
    actorUserId: sent.sentBy,
    entityType: "accounting_delivery",
    entityId: sent.zReportId,
    action: "send",
    newValues: {
      provider: label(sent.provider),
      reference: sent.reference,
      ...(sent.journalNumber ? { journalNumber: sent.journalNumber } : {}),
      voucherNumber,
    },
  }).catch((error) => log("error", `Could not log a Z-report sent to ${label(sent.provider)}`, { zReportId: sent.zReportId, ...errorFields(error) }));
  return sent;
}

/**
 * "retry" when it may work later, "failed" when someone has to act, "unknown" (Dinero) when the voucher may exist.
 * e-conomic: an unknown outcome is "retry", because the next attempt looks the voucher up first.
 * Dinero: a refused token (401) means nothing was created, so it is "retry" too: with a new token, or, when the
 * connection is broken, after the merchant connects again (the job only sends over active connections).
 */
async function markNotSent(delivery, error) {
  const known = error instanceof ProviderError;
  const kind = known ? error.kind : delivery.provider === "dinero" ? "unknown" : "temporary";
  const lastError = known ? error.message : "Unexpected error.";
  if (kind === "unknown") return settle(delivery, { status: "unknown", nextAttemptAt: null, lastError });
  const nothingCreated = kind === "temporary" || (kind === "auth" && delivery.provider === "dinero");
  const again = nothingCreated && delivery.attempts < MAX_AUTOMATIC_ATTEMPTS;
  return settle(delivery, {
    status: again ? "retry" : "failed",
    nextAttemptAt: again ? new Date(Date.now() + delivery.attempts * 5 * 60_000) : null,
    lastError,
  });
}

/**
 * e-conomic: one attempt for a claimed delivery. On a second attempt (`lookup`) the voucher is searched for first.
 * `rebuilt` is a new request, made after the merchant corrected something.
 */
async function attemptEconomic(token, delivery, { lookup = false, rebuilt = null } = {}) {
  let current = delivery;
  try {
    if (lookup) {
      const found = await findVoucher(token, delivery.journalNumber, delivery.payload.accountingYear.year, delivery.reference);
      if (found) return await markSent(delivery, { voucherNumber: found.voucherNumber });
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
    return await markSent(current, { voucherNumber });
  } catch (error) {
    await markNotSent(current, error);
    throw error;
  }
}

/**
 * Dinero: one attempt for a claimed delivery. It is only ever called when no earlier attempt can have created the
 * voucher, or after a person has checked Dinero. A crash after the create leaves the claim behind, and the job
 * turns that into "unknown" rather than trying again.
 */
async function attemptDinero(token, delivery, { rebuilt = null } = {}) {
  let current = delivery;
  if (rebuilt) {
    const [updated] = await db.update(d).set(rebuilt).where(heldBy(delivery)).returning();
    if (!updated) throw alreadySending();
    current = updated;
  }
  let created;
  try {
    created = await createManualVoucher(token, current.agreementNumber, current.payload);
  } catch (error) {
    await markNotSent(current, error);
    throw error;
  }
  return markSent(current, { voucherNumber: created.voucherNumber, externalId: created.guid });
}

const attempt = (token, delivery, options) => (delivery.provider === "dinero" ? attemptDinero(token, delivery, options) : attemptEconomic(token, delivery, options));

/** Builds the request for a report, or explains what has to be fixed first. Nothing is stored or sent. */
async function prepare(token, connection, zReport, registerName) {
  const { provider } = connection;
  const { lines, problems } = buildLines(zReport, connection.mapping, { requireJournal: provider === "economic" });
  if (problems.some((p) => p.code === "empty")) throw new ApiError(409, "This Z-report has no sales to book.");
  if (problems.some((p) => p.code === "unbalanced")) {
    throw new ApiError(409, "Sales and payments on this Z-report do not add up, so it was not sent. Contact StarPay support.");
  }
  if (problems.length) throw new ApiError(409, `Choose ${label(provider)} accounts for everything on this Z-report first.`, problems);
  const { date } = (await salePeriods([zReport])).get(zReport.id);
  const reference = `SP-${zReport.id.replace(/-/g, "").slice(0, 16)}`;
  const voucherLabel = `StarPay Z-${zReport.zNumber}${registerName ? ` ${registerName}` : ""}`;
  if (provider === "dinero") {
    return { journalNumber: null, reference, payload: buildDineroPayload({ lines, date, label: voucherLabel, reference }) };
  }
  const year = await findOpenYear(token, date);
  if (!year) throw new ApiError(409, `e-conomic has no open accounting year for ${date}.`);
  const { journalNumber } = connection.mapping;
  return { journalNumber, reference, payload: buildPayload({ lines, date, year, journalNumber, label: voucherLabel, reference }) };
}

/**
 * Sends one Z-report now (the "Send" button). Dinero: when an earlier attempt may have arrived, only a person who has
 * looked in Dinero can send it again (`confirmUnknown`).
 */
export async function sendZReport(merchantId, provider, zReportId, actorUserId, { confirmUnknown = false } = {}) {
  const [row] = await db
    .select({ z: zReports, registerName: posRegisters.name })
    .from(zReports)
    .leftJoin(posRegisters, eq(posRegisters.id, zReports.deviceId))
    .where(and(eq(zReports.id, zReportId), eq(zReports.merchantId, merchantId)))
    .limit(1);
  if (!row) throw new ApiError(404, "Z-report not found.");

  const sent = await withConnection(merchantId, provider, async (token, connection) => {
    const [existing] = await db
      .select()
      .from(d)
      .where(and(eq(d.zReportId, zReportId), eq(d.provider, provider), eq(d.agreementNumber, connection.agreementNumber)))
      .limit(1);
    if (existing?.status === "sent") throw new ApiError(409, `This Z-report has already been sent to ${label(provider)}.`);
    if (existing?.status === "sending" && existing.claimedAt > staleClaim()) throw alreadySending();
    const unsure = provider === "dinero" && ["unknown", "sending"].includes(existing?.status);
    if (unsure && !confirmUnknown) {
      throw new ApiError(409, "StarPay cannot tell whether an earlier attempt reached Dinero. Look for the Z-report in Dinero first.", [{ code: "DINERO_CHECK" }]);
    }

    // e-conomic, outcome unknown: repeat exactly the same request. Refused, or Dinero: build it again with the current choices.
    const repeat = provider === "economic" && existing && existing.status !== "failed";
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
        provider,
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
    throw toApiError(error, provider);
  });

  return { status: sent.status, voucherNumber: sent.voucherNumber, journalNumber: sent.journalNumber };
}

/**
 * Dinero: a person found the voucher of an uncertain delivery in Dinero, so the report counts as sent.
 * Nothing is sent to Dinero.
 */
export async function confirmSent(merchantId, provider, zReportId, actorUserId) {
  const connection = await loadConnection(merchantId);
  if (connection?.provider !== provider) throw new ApiError(409, `Connect ${label(provider)} first.`);
  const [confirmed] = await db
    .update(d)
    .set({ status: "sent", sentBy: actorUserId, sentAt: new Date(), lastError: null, nextAttemptAt: null })
    .where(
      and(
        eq(d.merchantId, merchantId),
        eq(d.zReportId, zReportId),
        eq(d.provider, provider),
        eq(d.agreementNumber, connection.agreementNumber),
        sql`(${d.status} = 'unknown' OR (${d.status} = 'sending' AND ${d.claimedAt} < ${staleClaim()}))`
      )
    )
    .returning();
  if (!confirmed) throw new ApiError(409, "Only a Z-report whose arrival in Dinero is uncertain can be marked as sent.");
  await recordConfigAudit(db, {
    merchantId,
    actorUserId,
    entityType: "accounting_delivery",
    entityId: zReportId,
    action: "confirm",
    newValues: { provider: label(provider), reference: confirmed.reference },
  });
  return { status: confirmed.status, voucherNumber: confirmed.voucherNumber, journalNumber: confirmed.journalNumber };
}

async function notifyNotSent(delivery, zNumber, attempts, status) {
  const unknown = status === "unknown";
  await createNotification(db, {
    merchantId: delivery.merchantId,
    type: "accounting_failed",
    severity: "warning",
    title: unknown ? `Check in ${label(delivery.provider)} whether Z-report ${zNumber} arrived` : `Z-report ${zNumber} was not sent to ${label(delivery.provider)}`,
    body: unknown
      ? "Open Taxes & accounts. Look for the Z-report in Dinero, then mark it as sent or send it again."
      : "Open Taxes & accounts to see why and send it again.",
    link: ACCOUNTING_PAGE,
    data: { zNumber, zReportId: delivery.zReportId, provider: delivery.provider, unknown },
    dedupeKey: `accounting_failed:${delivery.id}:${attempts}`,
  });
}

/** Background job: finishes reports someone already pressed "Send" for. It never sends a new one by itself. */
export async function retryDueDeliveries() {
  const summary = { checked: 0, sent: 0, failed: 0 };
  const providers = Object.keys(PROVIDERS).filter(isConfigured);
  if (!providers.length) return summary;
  await recheckRevoked();
  const due = await db
    .select({ delivery: d, zNumber: zReports.zNumber })
    .from(d)
    .innerJoin(zReports, eq(zReports.id, d.zReportId))
    .innerJoin(
      accountingConnections,
      and(
        eq(accountingConnections.merchantId, d.merchantId),
        eq(accountingConnections.provider, d.provider),
        eq(accountingConnections.agreementNumber, d.agreementNumber),
        eq(accountingConnections.status, "active")
      )
    )
    .where(
      and(
        inArray(d.provider, providers),
        sql`((${d.status} = 'retry' AND ${d.nextAttemptAt} <= NOW()) OR (${d.status} = 'sending' AND ${d.claimedAt} < ${staleClaim()}))`
      )
    )
    .orderBy(d.claimedAt)
    .limit(20);

  const unreachable = new Set();
  for (const { delivery, zNumber } of due) {
    // No answer at all: the rest would only wait for the same timeout and hold up the other jobs.
    if (unreachable.has(delivery.provider)) continue;
    summary.checked++;
    if (delivery.provider === "dinero" && delivery.status === "sending") {
      // Interrupted half-way: the voucher may exist, and Dinero cannot be searched, so a person has to look.
      const [unsure] = await db
        .update(d)
        .set({ status: "unknown", nextAttemptAt: null, lastError: "The sending was interrupted, so StarPay cannot tell whether the voucher was created." })
        .where(and(eq(d.id, delivery.id), eq(d.status, "sending"), eq(d.attempts, delivery.attempts), sql`${d.claimedAt} < ${staleClaim()}`))
        .returning();
      if (unsure) {
        summary.failed++;
        await notifyNotSent(delivery, zNumber, unsure.attempts, "unknown");
      }
      continue;
    }
    try {
      await withConnection(delivery.merchantId, delivery.provider, async (token, connection) => {
        if (connection.agreementNumber !== delivery.agreementNumber) return;
        const claimed = await claimAgain(delivery);
        if (!claimed) return;
        await attempt(token, claimed, { lookup: true });
        summary.sent++;
      });
    } catch (error) {
      summary.failed++;
      log("warn", `Sending a Z-report to ${label(delivery.provider)} failed`, { merchantId: delivery.merchantId, zReportId: delivery.zReportId, error: error?.message });
      const [now] = await db.select({ status: d.status, attempts: d.attempts }).from(d).where(eq(d.id, delivery.id));
      if (now?.status === "failed" || now?.status === "unknown") await notifyNotSent(delivery, zNumber, now.attempts, now.status);
      if (error instanceof ProviderError && error.kind === "temporary" && !error.status) unreachable.add(delivery.provider);
    }
  }
  return summary;
}

/**
 * Sends vouchers to the merchant's bookkeeping: e-conomic (a finance voucher in a journal) or Dinero (a manual voucher,
 * "finansbilag"), each with its Bilag, booked or left as a draft for the accountant.
 *
 * A voucher must never be booked twice, although the answer to a request can get lost. Therefore:
 * - accounting_deliveries has one row per source (Z-report or stock day), set of books, kind and revision, and only one
 *   voucher in force per source; the row is claimed before anything is sent;
 * - the voucher goes step by step (providers/economic.js, providers/dinero.js) and is saved after each step, so a retry
 *   carries on where it stopped, and every step first checks whether its work is done already;
 * - e-conomic: the exact request and its Idempotency-Key are stored, and before a voucher is created again it is looked
 *   up in e-conomic by its reference text;
 * - Dinero has no idempotency key and its drafts cannot be searched, but the Bilag file goes up first and the file
 *   archive names the voucher a file is linked to. A create whose outcome is unknown is looked up that way. When the
 *   voucher is not found it is "unknown" and is never created again by itself: the job looks again a few times, and a
 *   person looks in Dinero, then marks it as sent (confirmSent) or sends it again (confirmUnknown). Only failures where
 *   nothing can have been created (no connection, 429) are retried automatically.
 *
 * Corrections: a booked voucher is reversed by a new voucher with the opposite lines; a draft is deleted. Either way the
 * old voucher is then "superseded" and the source can be sent again as a correction (next revision).
 */
import crypto from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../../config/db.js";
import { accountingConnections, accountingDeliveries, posRegisters, zReports } from "../../db/schema.js";
import { ApiError } from "../../utils/ApiError.js";
import { recordConfigAudit } from "../../utils/audit.js";
import { localDateString } from "../../utils/localDate.js";
import { errorFields, log } from "../../utils/logger.js";
import { createNotification } from "../notification.service.js";
import { ACCOUNTING_PAGE, PROVIDERS, isConfigured, loadConnection, recheckRevoked, settingsOf, toApiError, withConnection } from "./connection.js";
import { buildDineroPayload, dineroSystemVat } from "./dineroVoucher.js";
import { ProviderError } from "./errors.js";
import { listInventoryDays, loadInventoryDayFacts, loadZReportFacts } from "./facts.js";
import { buildLedger, reverseLines } from "./ledger.js";
import * as dinero from "./providers/dinero.js";
import * as economic from "./providers/economic.js";
import {
  inventorySource,
  labelFor,
  linesOf,
  loadFacts,
  loadZSource,
  originalDateOf,
  referenceFor,
  renderDeliveryBilag,
  renderPreviewBilag,
  sourceColumns,
  sourceOfDelivery,
  sourceTitle,
  sourceWhere,
  withStockFor,
} from "./sources.js";
import { buildPayload } from "./voucher.js";

/** A claim older than this was left by a crashed request (the longest attempt takes well under this). */
const CLAIM_TTL_MS = 5 * 60_000;
/** e-conomic remembers an Idempotency-Key for one hour; stop relying on it a little earlier. */
const KEY_TTL_MS = 50 * 60_000;
const MAX_AUTOMATIC_ATTEMPTS = 8;
/** Sources the background job sends by itself in one run. */
const AUTO_SEND_BATCH = 20;

const d = accountingDeliveries;
const label = (provider) => PROVIDERS[provider].label;
const ADAPTERS = { economic, dinero };
const adapterOf = (provider) => ADAPTERS[provider];
const staleClaim = () => new Date(Date.now() - CLAIM_TTL_MS);
const alreadySending = () => new ApiError(409, "This Z-report is already being sent.");
/** The voucher in force for a source: not a reversal, not replaced by a later one. */
const inForce = and(sql`${d.kind} <> 'reversal'`, isNull(d.supersededAt));
/** A request was built and stored (rows that failed before that hold only the reason). */
const prepared = (delivery) => Boolean(delivery?.payload?.entries || delivery?.payload?.Lines);

/** The voucher lines of a source. Dinero has no journals, and takes the VAT out of every line it gets (dineroVoucher.js). */
const ledgerFor = (provider, facts, mapping) => buildLedger(facts, mapping, provider === "dinero" ? { requireJournal: false, systemVat: dineroSystemVat } : {});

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

// ---------------------------------------------------------------- what the portal shows

/** The voucher exists in the bookkeeping system: the delivery is past its create step. */
function pastCreate(x) {
  if (x.stage === "done") return true;
  const steps = adapterOf(x.provider).STAGES.book;
  return steps.indexOf(x.stage) > steps.indexOf("create");
}

function serializeDelivery(x) {
  if (!x) return null;
  return {
    id: x.id,
    status: x.status,
    stage: x.stage,
    // Past the step that makes the voucher (Dinero may number a draft only when it is booked).
    created: pastCreate(x),
    // In force, and StarPay knows the voucher: sent, so it can be reversed or its draft deleted; or stopped after it was
    // created and before it was booked, so its draft can be deleted.
    correctable:
      (x.status === "sent" || (x.status === "failed" && pastCreate(x) && !x.bookedAt)) && x.kind !== "reversal" && !x.supersededAt && adapterOf(x.provider).hasVoucher(x),
    bookingMode: x.bookingMode,
    kind: x.kind,
    revision: x.revision,
    voucherNumber: x.voucherNumber,
    journalNumber: x.journalNumber,
    reference: x.reference,
    error: x.lastError,
    sentAt: x.sentAt,
    nextAttemptAt: x.nextAttemptAt,
    entryDate: x.entryDate,
    originalDate: x.originalDate,
    attachedAt: x.attachedAt,
    // Booked by the accountant before StarPay could attach the Bilag (e-conomic attaches to drafts only), or marked as
    // sent by a person: the Bilag has to be attached by hand.
    bilagMissing: x.status === "sent" && Array.isArray(x.lines) && !x.attachedAt,
    bookedAt: x.bookedAt,
    verifiedAt: x.verifiedAt,
    // Closed period: why, and the first open day the bookkeeping system offers (when it says).
    blocked: x.status === "blocked" ? x.payload?.blocked ?? {} : null,
    verification: x.verification && !x.verification.ok ? { problems: x.verification.problems, rows: x.verification.rows } : null,
  };
}

const serializeHistory = (x) => ({
  id: x.id,
  kind: x.kind,
  revision: x.revision,
  status: x.status,
  voucherNumber: x.voucherNumber,
  reference: x.reference,
  sentAt: x.sentAt,
  supersededAt: x.supersededAt,
  reason: x.correctionReason,
});

const previewLines = (lines) => lines.map(({ amountOre, ...l }) => ({ ...l, vatCode: l.vatCode ?? null, rateBps: l.rateBps ?? null, amount: amountOre / 100 }));

/** Splits the deliveries of one source into the voucher in force and the history (replaced vouchers, reversals). */
function groupDeliveries(rows) {
  const current = rows.find((x) => x.kind !== "reversal" && !x.supersededAt) ?? null;
  const history = rows.filter((x) => x !== current).sort((a, b) => a.createdAt - b.createdAt);
  return { current, history };
}

/** Automatic sending came to a report with nothing to book. Not a failure: the portal shows it as "No sales to book". */
const nothingToBook = (x) => x?.status === "failed" && !prepared(x) && (x.payload?.problems ?? []).some((p) => p.code === "empty");

/** The same for a report nobody tried to send: no receipts, no cash in or out and no cash difference (see facts.js). */
const isEmptyReport = sql`(${zReports.transactionCount} = 0 AND COALESCE(${zReports.cashInOre}, 0) = 0 AND COALESCE(${zReports.cashOutOre}, 0) = 0
  AND NOT EXISTS (
    SELECT 1 FROM shifts s
    LEFT JOIN z_reports p ON p.merchant_id = ${zReports.merchantId} AND p.scope_key = ${zReports.scopeKey} AND p.z_number = ${zReports.zNumber} - 1
    WHERE s.merchant_id = ${zReports.merchantId} AND s.device_id IS NOT DISTINCT FROM ${zReports.deviceId}
      AND s.end_time <= ${zReports.periodEnd} AND (p.id IS NULL OR s.end_time > p.period_end) AND COALESCE(s.cash_difference_ore, 0) <> 0))`;

/** The tab a Z-report belongs to in the portal: exactly one each, so the counts add up. */
const reportTab = sql`CASE
  WHEN ${d.id} IS NULL THEN CASE WHEN ${isEmptyReport} THEN 'empty' ELSE 'unsent' END
  WHEN ${d.status} = 'sent' THEN CASE WHEN ${d.bookedAt} IS NOT NULL THEN 'booked' ELSE 'draft' END
  WHEN ${d.status} = 'sending' THEN 'unsent'
  WHEN ${d.status} = 'failed' AND ${d.payload}->'problems' @> '[{"code":"empty"}]'::jsonb THEN 'empty'
  ELSE 'attention' END`;

/**
 * Z-reports, newest first, with the lines that would be booked and what happened to each in these books. `status`
 * keeps one tab; `counts` always covers all of them.
 */
export async function listZReportsForAccounting(merchantId, provider, { page = 1, limit = 10, status } = {}) {
  const row = await loadConnection(merchantId);
  const connection = row?.provider === provider ? row : null;
  const inBooks = and(eq(d.zReportId, zReports.id), eq(d.provider, provider), eq(d.agreementNumber, connection?.agreementNumber ?? -1), inForce);
  const [rows, tabs] = await Promise.all([
    db
      .select({ z: zReports, registerName: posRegisters.name })
      .from(zReports)
      .leftJoin(posRegisters, eq(posRegisters.id, zReports.deviceId))
      .leftJoin(d, inBooks)
      .where(and(eq(zReports.merchantId, merchantId), status ? sql`${reportTab} = ${status}` : undefined))
      .orderBy(desc(zReports.createdAt))
      .limit(limit)
      .offset((page - 1) * limit),
    db
      .select({ tab: reportTab, total: sql`COUNT(*)::int` })
      .from(zReports)
      .leftJoin(d, inBooks)
      .where(eq(zReports.merchantId, merchantId))
      .groupBy(sql`1`),
  ]);
  const counts = { all: 0, unsent: 0, draft: 0, booked: 0, attention: 0, empty: 0 };
  for (const x of tabs) {
    counts[x.tab] = x.total;
    counts.all += x.total;
  }
  const total = counts[status ?? "all"];
  const reports = rows.map((r) => r.z);
  const ids = reports.map((z) => z.id);
  const [deliveries, periods, facts] = await Promise.all([
    ids.length
      ? db
          .select()
          .from(d)
          .where(and(inArray(d.zReportId, ids), eq(d.provider, provider), eq(d.agreementNumber, connection?.agreementNumber ?? -1)))
      : [],
    salePeriods(reports),
    loadZReportFacts(reports, { registerNames: new Map(rows.map((r) => [r.z.id, r.registerName])), withStock: withStockFor(connection) }),
  ]);
  return {
    items: rows.map(({ z, registerName }) => {
      const { current, history } = groupDeliveries(deliveries.filter((x) => x.zReportId === z.id));
      const preview = ledgerFor(provider, facts.get(z.id), connection?.mapping);
      const period = periods.get(z.id);
      return {
        id: z.id,
        zNumber: z.zNumber,
        registerName: registerName ?? null,
        createdAt: z.createdAt,
        periodFrom: period.from,
        date: period.date,
        total: (Number(z.grossOre) + Number(z.roundingOre)) / 100,
        // What was sent, once sent; until then what would be sent with today's accounts.
        lines: previewLines(current && prepared(current) ? linesOf(current) : preview.lines),
        problems: preview.problems,
        checks: preview.checks ?? null,
        delivery: nothingToBook(current) ? null : serializeDelivery(current),
        history: history.map(serializeHistory),
      };
    }),
    counts,
    pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
  };
}

/** Days of stock adjustments (newest first) since stock bookkeeping was turned on, as for Z-reports. */
export async function listInventoryDaysForAccounting(merchantId, provider) {
  const row = await loadConnection(merchantId);
  const connection = row?.provider === provider ? row : null;
  const settings = settingsOf(connection);
  if (!connection || !settings.inventory || !settings.inventoryFrom) return { enabled: false, items: [] };
  const days = await listInventoryDays(merchantId, localDateString(new Date(settings.inventoryFrom)));
  const deliveries = days.length
    ? await db
        .select()
        .from(d)
        .where(and(eq(d.merchantId, merchantId), eq(d.sourceType, "inventory_day"), inArray(d.sourceKey, days), eq(d.provider, provider), eq(d.agreementNumber, connection.agreementNumber)))
    : [];
  const items = [];
  for (const day of days) {
    const facts = await loadInventoryDayFacts(merchantId, day);
    const preview = ledgerFor(provider, facts, connection.mapping);
    const { current, history } = groupDeliveries(deliveries.filter((x) => x.sourceKey === day));
    items.push({
      date: day,
      movements: facts.movements.length,
      lines: previewLines(current && prepared(current) ? linesOf(current) : preview.lines),
      problems: preview.problems,
      delivery: serializeDelivery(current),
      history: history.map(serializeHistory),
    });
  }
  return { enabled: true, items };
}

// ---------------------------------------------------------------- claiming and finishing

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
        sql`(${d.status} IN ('retry','failed','unknown','blocked') OR (${d.status} = 'sending' AND ${d.claimedAt} < ${staleClaim()}))`
      )
    )
    .returning();
  return claimed ?? null;
}

const settle = async (delivery, values) => (await db.update(d).set(values).where(heldBy(delivery)).returning())[0] ?? delivery;

/** Saves progress while holding the claim. */
async function saveHeld(delivery, values) {
  const [updated] = await db.update(d).set(values).where(heldBy(delivery)).returning();
  if (!updated) throw alreadySending();
  return updated;
}

const auditEntity = (x) => x.zReportId ?? `inventory:${x.sourceKey}`;

/**
 * Finished. Also written to the activity log, under the person who pressed "Send" (the merchant when the job sent it
 * by itself). A finished reversal replaces the voucher it reverses.
 */
async function markSent(delivery, values = {}) {
  const sent = await settle(delivery, { voucherNumber: null, externalId: null, ...values, status: "sent", stage: "done", sentAt: new Date(), lastError: null, nextAttemptAt: null });
  if (sent.status !== "sent") return sent;
  if (sent.kind === "reversal") {
    await db.update(d).set({ supersededAt: new Date() }).where(and(eq(d.id, sent.reversesDeliveryId), isNull(d.supersededAt)));
  }
  await recordConfigAudit(db, {
    merchantId: sent.merchantId,
    actorUserId: sent.sentBy ?? sent.merchantId,
    entityType: "accounting_delivery",
    entityId: auditEntity(sent),
    action: "send",
    newValues: {
      provider: label(sent.provider),
      reference: sent.reference,
      ...(sent.journalNumber ? { journalNumber: sent.journalNumber } : {}),
      voucherNumber: sent.voucherNumber,
      kind: sent.kind,
      bookingMode: sent.bookingMode,
      booked: Boolean(sent.bookedAt),
      bilagAttached: Boolean(sent.attachedAt),
      automatic: !sent.sentBy,
    },
  }).catch((error) => log("error", `Could not log a voucher sent to ${label(sent.provider)}`, { delivery: sent.id, ...errorFields(error) }));
  return sent;
}

const INTERRUPTED = "The sending was interrupted, so StarPay cannot tell whether the voucher was created.";
const messageOf = (error) => (error instanceof ProviderError || error instanceof ApiError ? error.message : "Unexpected error.");

/**
 * Dinero: the voucher may exist and was not found. The job looks for it again a few times (by its Bilag file, when it
 * has one), but never creates it again: after that a person decides.
 */
function markUnknown(delivery, lastError = delivery.lastError || INTERRUPTED) {
  const lookAgain = Boolean(delivery.externalFileId) && delivery.attempts < MAX_AUTOMATIC_ATTEMPTS;
  return settle(delivery, { status: "unknown", lastError, nextAttemptAt: lookAgain ? new Date(Date.now() + delivery.attempts * 5 * 60_000) : null });
}

/**
 * "retry" when it may work later, "failed" when someone has to act, "unknown" (Dinero) when the voucher may exist.
 * e-conomic: an unknown outcome is "retry", because the next attempt looks the voucher up (or checks the step) first.
 * Dinero: an error of StarPay's own while creating may have come after Dinero made the voucher, so it is "unknown".
 * A refused token (401) means nothing was created, so it is "retry": with a new token, or, when the connection is
 * broken, after the merchant connects again (the job only sends over active connections).
 */
async function markNotSent(delivery, error) {
  const known = error instanceof ProviderError;
  const kind = known ? error.kind : delivery.provider === "dinero" && delivery.stage === "create" ? "unknown" : "temporary";
  const lastError = messageOf(error);
  if (kind === "unknown") return markUnknown(delivery, lastError);
  const nothingCreated = kind === "temporary" || (kind === "auth" && delivery.provider === "dinero");
  const again = nothingCreated && delivery.attempts < MAX_AUTOMATIC_ATTEMPTS;
  return settle(delivery, {
    status: again ? "retry" : "failed",
    nextAttemptAt: again ? new Date(Date.now() + delivery.attempts * 5 * 60_000) : null,
    lastError,
    ...(error?.verification ? { verification: error.verification } : {}),
  });
}

// ---------------------------------------------------------------- the steps

/** Moves to the next step of the delivery's booking mode, or finishes. */
async function advance(delivery, values) {
  const { STAGES } = adapterOf(delivery.provider);
  const stages = STAGES[delivery.bookingMode] ?? STAGES.draft;
  const next = stages[stages.indexOf(delivery.stage) + 1] ?? "done";
  if (next === "done") {
    const sent = await markSent(delivery, { voucherNumber: delivery.voucherNumber, externalId: delivery.externalId, ...values });
    if (sent.status !== "sent") throw alreadySending();
    return sent;
  }
  return saveHeld(delivery, { ...values, stage: next });
}

/**
 * e-conomic: carries a claimed delivery on from the step where it stands. On a second attempt (`lookup`) the voucher is
 * searched for before it is created. `rebuilt` is a new request, made after something was corrected.
 */
async function attemptEconomic(token, delivery, { lookup = false, rebuilt = null } = {}) {
  let current = delivery;
  try {
    if (current.stage === "done") {
      // Not sent, yet past the last step: a row from before the steps. Start from the voucher, looking it up first.
      current = await saveHeld(current, { stage: "create" });
      lookup = true;
    }
    if (current.stage === "create") {
      const found = lookup ? await economic.lookup(token, current) : null;
      if (!found && (rebuilt || (lookup && Date.now() - current.keyCreatedAt.getTime() > KEY_TTL_MS))) {
        // e-conomic keeps its answer under the old key, also a refusal, so a new request needs a new key.
        current = await saveHeld(current, { ...(rebuilt || {}), idempotencyKey: crypto.randomUUID(), keyCreatedAt: new Date() });
      }
      const created = found ?? (await economic.create(token, current));
      current = await advance(current, {
        voucherNumber: created.voucherNumber,
        voucherLink: created.voucherLink ?? current.voucherLink,
        ...(found?.booked ? { bookedAt: new Date() } : {}),
      });
    }
    while (current.stage !== "done") {
      const step = current.stage;
      const done = await economic[step](token, current, { bilag: (voucher = current) => renderDeliveryBilag(voucher) });
      current = await advance(current, done);
    }
    return current;
  } catch (error) {
    await markNotSent(current, error);
    throw error;
  }
}

const dineroCheck = (delivery) =>
  new ApiError(
    409,
    `StarPay cannot tell whether an earlier attempt reached Dinero. Look for ${delivery.zReportId && delivery.kind !== "reversal" ? "the Z-report" : "the voucher"} in Dinero first.`,
    [{ code: "DINERO_CHECK" }]
  );

/**
 * Dinero: carries a claimed delivery on from the step where it stands. `mayCreate` false: an earlier attempt may have
 * created the voucher, so it is only looked for (by its Bilag file) and, when not found, left "unknown". `lookup`: look
 * first anyway (a retry). `rebuilt` is a new request, made after something was corrected: it starts again with a new
 * Bilag.
 */
async function attemptDinero(token, delivery, { lookup = false, mayCreate = true, rebuilt = null } = {}) {
  let current = delivery;
  try {
    if (rebuilt) {
      current = await saveHeld(current, {
        ...rebuilt,
        stage: dinero.FIRST_STAGE,
        externalFileId: null,
        attachedAt: null,
        attachmentSha256: null,
        externalId: null,
        voucherNumber: null,
        verification: null,
      });
    }
    if (current.stage === "done") {
      // Not sent, yet past the last step: a row from before the steps. Without a Bilag file it cannot be looked up.
      current = await saveHeld(current, { stage: "create" });
    }
    if (current.stage === "attach") {
      const attachment = await dinero.attach(token, current, { bilag: () => renderDeliveryBilag(current) });
      current = await advance(current, attachment);
    }
    if (current.stage === "create") {
      let made = null;
      if (!mayCreate) {
        made = await dinero.lookup(token, current);
        if (!made) {
          await markUnknown(current);
          throw dineroCheck(current);
        }
      } else if (lookup) {
        // Known not to exist (or a person said so): a look first costs little, and a failed look changes nothing.
        made = await dinero.lookup(token, current).catch(() => null);
      }
      if (!made) {
        try {
          made = await dinero.create(token, current);
        } catch (error) {
          if (!(error instanceof ProviderError) || error.kind !== "unknown") throw error;
          // The answer got lost: the Bilag file tells whether the voucher was made.
          made = await dinero.lookup(token, current).catch(() => null);
          if (!made) throw error;
        }
        // Made, but the answer did not say which voucher (201 without a body): the file does.
        if (!made.guid) made = (await dinero.lookup(token, current).catch(() => null)) ?? made;
      }
      current = await advance(current, { externalId: made.guid, voucherNumber: made.voucherNumber, ...(made.booked ? { bookedAt: new Date() } : {}) });
    }
    while (current.stage !== "done") {
      const done = await dinero[current.stage](token, current);
      current = await advance(current, done);
    }
    return current;
  } catch (error) {
    if (error instanceof ApiError && error.errors?.[0]?.code === "DINERO_CHECK") throw error; // settled already
    if (error instanceof ProviderError && error.code === "PERIOD_CLOSED") {
      // Dinero refused the day (a closed accounting year): a person chooses another day; the voucher is made again.
      const blocked = { reason: "year_closed", date: current.entryDate, suggestedDate: null };
      await settle(current, { status: "blocked", nextAttemptAt: null, lastError: error.message, payload: { ...current.payload, blocked } });
      throw periodClosed(current.entryDate, blocked, "dinero");
    }
    // Still not known whether the voucher exists: it stays "unknown", whatever went wrong while looking.
    if (current.stage === "create" && !mayCreate) await markUnknown(current);
    else await markNotSent(current, error);
    throw error;
  }
}

/** Why a source cannot be sent, as the portal shows it. Problems go along for the details. */
function assertPreparable(problems, source, provider) {
  if (!problems.length) return;
  const has = (code) => problems.some((p) => p.code === code);
  const z = source.type === "z_report";
  if (has("empty")) throw new ApiError(409, z ? "This Z-report has no sales to book." : "There is nothing to book for this day.", problems);
  if (has("facts_mismatch")) throw new ApiError(409, "The receipts on this Z-report do not add up to its totals, so it was not sent. Contact StarPay support.", problems);
  if (has("unbalanced")) throw new ApiError(409, "Sales and payments on this Z-report do not add up, so it was not sent. Contact StarPay support.", problems);
  if (has("vat_difference") && problems.every((p) => p.code === "vat_difference")) {
    throw new ApiError(409, `The VAT ${label(provider)} would calculate differs from the VAT on the receipts by a few øre. Choose an account for VAT rounding differences first.`, problems);
  }
  throw new ApiError(409, `Choose ${label(provider)} accounts for everything on ${z ? "this Z-report" : "this day"} first.`, problems);
}

const CLOSED = {
  no_year: "has no open accounting year for",
  year_closed: "has closed the accounting year of",
  period_barred: "has locked the accounting period of",
};
const periodClosed = (date, period, provider) =>
  new ApiError(409, `${label(provider)} ${CLOSED[period.reason] ?? CLOSED.no_year} ${date}. Choose an open date to book it on.`, [
    { code: "PERIOD_CLOSED", reason: period.reason, date, suggestedDate: period.suggestedDate ?? null },
  ]);

/**
 * Builds the request for a source, or explains what has to be fixed first. Nothing is stored or sent.
 * `lines` (a reversal) replaces the lines from the facts; `entryDate` books on another day than the sales (closed period).
 */
async function prepareVoucher(provider, token, connection, source, { kind = "original", revision = 0, entryDate = null, lines = null, originalDate = null } = {}) {
  let voucherLines = lines;
  let salesDate = originalDate;
  if (!voucherLines) {
    const facts = await loadFacts(source, connection);
    const ledger = ledgerFor(provider, facts, connection.mapping);
    assertPreparable(ledger.problems, source, provider);
    voucherLines = ledger.lines;
    salesDate = originalDateOf(facts);
  }
  const journalNumber = provider === "economic" ? connection.mapping?.journalNumber : null;
  if (provider === "economic" && !journalNumber) throw new ApiError(409, "Choose an e-conomic journal first.", [{ code: "journal" }]);
  const date = entryDate ?? salesDate;
  if (entryDate && entryDate < salesDate) throw new ApiError(400, `Choose a date on or after ${salesDate}, the day of the sales.`);
  const period = await adapterOf(provider).periodCheck(token, date, connection);
  if (!period.open) throw periodClosed(date, period, provider);
  const reference = referenceFor(source, kind, revision);
  const voucherLabel = `${labelFor(source)}${date !== salesDate ? ` (salg ${salesDate})` : ""}`;
  return {
    journalNumber,
    reference,
    lines: voucherLines,
    accountingYear: period.year ?? null,
    entryDate: date,
    originalDate: date !== salesDate ? salesDate : null,
    payload:
      provider === "economic"
        ? buildPayload({ lines: voucherLines, date, year: period.year, journalNumber, label: voucherLabel, reference })
        : buildDineroPayload({ lines: voucherLines, date, label: voucherLabel, reference }),
  };
}

const nextRevision = async (merchantId, provider, agreementNumber, source) => {
  const [{ next }] = await db
    .select({ next: sql`COALESCE(MAX(${d.revision}), -1)::int + 1` })
    .from(d)
    .where(and(eq(d.merchantId, merchantId), eq(d.provider, provider), eq(d.agreementNumber, agreementNumber), sourceWhere(source), sql`${d.kind} <> 'reversal'`));
  return next;
};

const currentDelivery = async (merchantId, provider, agreementNumber, source) =>
  (
    await db
      .select()
      .from(d)
      .where(and(eq(d.merchantId, merchantId), eq(d.provider, provider), eq(d.agreementNumber, agreementNumber), sourceWhere(source), inForce))
      .limit(1)
  )[0] ?? null;

/**
 * Sends a source now, or carries an earlier attempt on. `entryDate`: book on this (open) day because the day of the
 * sales is in a closed period. Dinero, `confirmUnknown`: a person has looked in Dinero and an earlier attempt whose
 * outcome is unknown is not there, so the voucher may be created.
 */
async function sendSource(merchantId, provider, source, actorUserId, { entryDate = null, confirmUnknown = false } = {}) {
  const adapter = adapterOf(provider);
  return withConnection(merchantId, provider, async (token, connection) => {
    const existing = await currentDelivery(merchantId, provider, connection.agreementNumber, source);
    const name = source.type === "z_report" ? "This Z-report" : "This day";
    if (existing?.status === "sent") throw new ApiError(409, `${name} has already been sent to ${label(provider)}.`);
    if (existing?.status === "sending" && existing.claimedAt > staleClaim()) throw alreadySending();
    // Dinero: an earlier attempt may have created the voucher.
    const uncertain = provider === "dinero" && ["unknown", "sending"].includes(existing?.status) && ["create", "done"].includes(existing.stage);
    // Sent before StarPay kept the lines (and the Bilag): built again when it is known that nothing exists in Dinero.
    const legacy = provider === "dinero" && existing && prepared(existing) && !Array.isArray(existing.lines) && (!uncertain || confirmUnknown);
    const rebuildable =
      !existing || !prepared(existing) || existing.status === "blocked" || legacy || (existing.status === "failed" && adapter.BEFORE_CREATE.includes(existing.stage));
    if (existing?.status === "blocked" && !entryDate) {
      throw new ApiError(409, `The period of these sales is closed in ${label(provider)}. Choose an open date to book it on.`, [
        { code: "PERIOD_CLOSED", ...(existing.payload?.blocked || {}) },
      ]);
    }
    if (entryDate && !rebuildable) throw new ApiError(409, `${name} is already on its way to ${label(provider)}.`);

    const settings = settingsOf(connection);
    const revision = existing ? existing.revision : await nextRevision(merchantId, provider, connection.agreementNumber, source);
    const kind = existing ? existing.kind : revision > 0 ? "correction" : "original";
    // Outcome unknown, or a later step failed: carry on with exactly the same voucher. Nothing created yet: build it again.
    const request = rebuildable ? await prepareVoucher(provider, token, connection, source, { kind, revision, entryDate }) : null;
    if (existing) {
      const claimed = await claimAgain(existing, actorUserId ?? existing.sentBy);
      if (!claimed) throw alreadySending();
      if (provider === "dinero") {
        if (request && existing.status === "blocked" && existing.externalId) {
          // Dinero made the draft, then refused to book it on that day: the draft goes, and the voucher is made again.
          const deleted = await dinero.deleteDraft(token, claimed).catch(async (error) => {
            await settle(claimed, { status: "blocked" });
            throw error;
          });
          if (!deleted) {
            await settle(claimed, { status: "blocked" });
            throw new ApiError(409, "The voucher has been booked in Dinero meanwhile. Reverse it instead.", [{ code: "ALREADY_BOOKED" }]);
          }
        }
        return attemptDinero(token, claimed, {
          lookup: prepared(existing),
          mayCreate: !uncertain || confirmUnknown,
          rebuilt: request ? { ...request, bookingMode: settings.bookingMode } : null,
        });
      }
      let current = claimed;
      if (request) current = await saveHeld(current, { stage: "create", bookingMode: settings.bookingMode });
      // A refused booking is remembered by e-conomic under its key for an hour: trying again needs a new key.
      if (existing.status === "failed" && existing.stage === "book") current = await saveHeld(current, { bookIdempotencyKey: crypto.randomUUID() });
      return attemptEconomic(token, current, { lookup: prepared(existing) && current.stage === "create", rebuilt: request });
    }
    const [created] = await db
      .insert(d)
      .values({
        merchantId,
        provider,
        agreementNumber: connection.agreementNumber,
        ...sourceColumns(source),
        kind,
        revision,
        status: "sending",
        stage: adapter.FIRST_STAGE,
        bookingMode: settings.bookingMode,
        ...request,
        idempotencyKey: crypto.randomUUID(),
        bookIdempotencyKey: crypto.randomUUID(),
        sentBy: actorUserId,
      })
      .onConflictDoNothing()
      .returning();
    if (!created) throw alreadySending();
    return provider === "dinero" ? attemptDinero(token, created) : attemptEconomic(token, created);
  }).catch((error) => {
    throw toApiError(error, provider);
  });
}

const result = (x) => ({ status: x.status, stage: x.stage, voucherNumber: x.voucherNumber, journalNumber: x.journalNumber, bookedAt: x.bookedAt ?? null });

// ---------------------------------------------------------------- what people do

/**
 * Sends one Z-report now (the "Send" button). Dinero: when an earlier attempt may have arrived, only a person who has
 * looked in Dinero can send it again (`confirmUnknown`).
 */
export async function sendZReport(merchantId, provider, zReportId, actorUserId, { confirmUnknown = false } = {}) {
  const source = await loadZSource(merchantId, zReportId);
  return result(await sendSource(merchantId, provider, source, actorUserId, { confirmUnknown }));
}

/** Sends one day of stock adjustments now. */
export async function sendInventoryDay(merchantId, provider, day, actorUserId, { confirmUnknown = false } = {}) {
  return result(await sendSource(merchantId, provider, inventorySource(merchantId, day), actorUserId, { confirmUnknown }));
}

/** Books a source whose sales date is in a closed period on another, open day. */
export async function resolveClosedPeriod(merchantId, provider, { zReportId = null, day = null }, actorUserId, entryDate) {
  const source = zReportId ? await loadZSource(merchantId, zReportId) : inventorySource(merchantId, day);
  return result(await sendSource(merchantId, provider, source, actorUserId, { entryDate }));
}

/** A delivery of this merchant in these books, for a correction. */
async function deliveryFor(merchantId, provider, deliveryId, connection) {
  const [row] = await db.select().from(d).where(and(eq(d.id, deliveryId), eq(d.merchantId, merchantId), eq(d.provider, provider))).limit(1);
  if (!row) throw new ApiError(404, "Voucher not found.");
  if (row.agreementNumber !== connection.agreementNumber) throw new ApiError(409, "This voucher was sent to other books than the ones connected now.");
  return row;
}

/**
 * Cancels a booked voucher with a reversal: a new voucher with the same accounts and VAT codes and opposite amounts, on
 * the original date when its period is still open, otherwise on the first open day, with a Bilag of its own. When the
 * reversal is done, the source can be sent again as a correction. (Dinero could offset a booked voucher by itself when
 * it is deleted; StarPay does not use that, so the date and the Bilag of the reversal are its own.)
 * Dinero, `confirmUnknown`: as for sending, when an earlier reversal may have arrived.
 */
export async function reverseDelivery(merchantId, provider, deliveryId, actorUserId, reason, { confirmUnknown = false } = {}) {
  const adapter = adapterOf(provider);
  const reversal = await withConnection(merchantId, provider, async (token, connection) => {
    const original = await deliveryFor(merchantId, provider, deliveryId, connection);
    if (original.kind === "reversal") throw new ApiError(409, "A reversal cannot be reversed.");
    if (original.supersededAt) throw new ApiError(409, "This voucher has been replaced already.");
    if (original.status !== "sent") throw new ApiError(409, "Only a voucher that has been sent can be reversed.");
    /** The reversal as it has to be sent today: on the original date, or the first open day when that is closed. */
    const prepareReversal = async () => {
      const source = await sourceOfDelivery(original);
      const originalDate = original.entryDate ?? original.payload?.entries?.financeVouchers?.[0]?.date ?? original.payload?.VoucherDate;
      const period = await adapter.periodCheck(token, originalDate, connection);
      const entryDate = period.open ? originalDate : period.suggestedDate;
      if (!entryDate) throw periodClosed(originalDate, period, provider);
      const request = await prepareVoucher(provider, token, connection, source, {
        kind: "reversal",
        revision: original.revision,
        entryDate,
        originalDate,
        lines: reverseLines(linesOf(original)),
      });
      return { source, request };
    };
    const [earlier] = await db.select().from(d).where(eq(d.reversesDeliveryId, original.id)).limit(1);
    if (earlier) {
      // An earlier reversal did not finish: carry it on.
      if (earlier.status === "sent") throw new ApiError(409, "This voucher has been reversed already.");
      if (earlier.status === "sending" && earlier.claimedAt > staleClaim()) throw alreadySending();
      // e-conomic refused to create it: made anew, because the period may be closed by now and e-conomic repeats a
      // refusal for the same key.
      const rebuilt = provider === "economic" && earlier.status === "failed" && adapter.BEFORE_CREATE.includes(earlier.stage) ? (await prepareReversal()).request : null;
      const claimed = await claimAgain(earlier, actorUserId);
      if (!claimed) throw alreadySending();
      if (provider === "dinero") {
        const uncertain = ["unknown", "sending"].includes(earlier.status) && earlier.stage === "create";
        return attemptDinero(token, claimed, { lookup: true, mayCreate: !uncertain || confirmUnknown });
      }
      return attemptEconomic(token, claimed, { lookup: prepared(earlier) && claimed.stage === "create", rebuilt });
    }
    const { state, voucherNumber } = await adapter.bookingState(token, original);
    if (state === "draft") {
      throw new ApiError(409, `This voucher is still a draft in ${label(provider)}. Delete the draft and send it again instead of reversing it.`, [{ code: "STILL_DRAFT" }]);
    }
    if (state === "missing") throw new ApiError(409, `StarPay cannot find this voucher in ${label(provider)}.`, [{ code: "NOT_FOUND" }]);
    // Dinero numbers a voucher when it is booked, and in e-conomic the accountant can give it another number.
    if (voucherNumber && voucherNumber !== original.voucherNumber) {
      await db.update(d).set({ voucherNumber }).where(eq(d.id, original.id));
      original.voucherNumber = voucherNumber;
    }

    const { source, request } = await prepareReversal();
    const [created] = await db
      .insert(d)
      .values({
        merchantId,
        provider,
        agreementNumber: connection.agreementNumber,
        ...sourceColumns(source),
        kind: "reversal",
        revision: original.revision,
        reversesDeliveryId: original.id,
        correctionReason: reason,
        status: "sending",
        stage: adapter.FIRST_STAGE,
        bookingMode: settingsOf(connection).bookingMode,
        ...request,
        idempotencyKey: crypto.randomUUID(),
        bookIdempotencyKey: crypto.randomUUID(),
        sentBy: actorUserId,
      })
      .onConflictDoNothing()
      .returning();
    if (!created) throw alreadySending();
    await recordConfigAudit(db, {
      merchantId,
      actorUserId,
      entityType: "accounting_delivery",
      entityId: auditEntity(original),
      action: "reverse",
      newValues: { provider: label(provider), reference: original.reference, voucherNumber: original.voucherNumber, reason },
    });
    return provider === "dinero" ? attemptDinero(token, created) : attemptEconomic(token, created);
  }).catch((error) => {
    throw toApiError(error, provider);
  });
  return result(reversal);
}

/**
 * A voucher that is still a draft in the bookkeeping system: deletes the draft, then sends the source again with
 * today's accounts (as a correction). Refused when the accountant booked it meanwhile: then it has to be reversed.
 */
export async function deleteDraftAndResend(merchantId, provider, deliveryId, actorUserId, reason) {
  const adapter = adapterOf(provider);
  const source = await withConnection(merchantId, provider, async (token, connection) => {
    const original = await deliveryFor(merchantId, provider, deliveryId, connection);
    if (original.kind === "reversal" || original.supersededAt) throw new ApiError(409, "This voucher cannot be deleted from StarPay.");
    if (!["sent", "failed"].includes(original.status) || !adapter.hasVoucher(original)) {
      throw new ApiError(409, `There is no draft in ${label(provider)} to delete for this voucher.`);
    }
    if (!(await adapter.deleteDraft(token, original))) {
      throw new ApiError(409, `The voucher has been booked in ${label(provider)} meanwhile. Reverse it instead.`, [{ code: "ALREADY_BOOKED" }]);
    }
    const [gone] = await db
      .update(d)
      .set({ supersededAt: new Date(), correctionReason: reason })
      .where(and(eq(d.id, original.id), isNull(d.supersededAt), inArray(d.status, ["sent", "failed"])))
      .returning();
    if (!gone) throw alreadySending();
    await recordConfigAudit(db, {
      merchantId,
      actorUserId,
      entityType: "accounting_delivery",
      entityId: auditEntity(original),
      action: "delete_draft",
      oldValues: { provider: label(provider), reference: original.reference, voucherNumber: original.voucherNumber },
      newValues: { reason },
    });
    return sourceOfDelivery(original);
  }).catch((error) => {
    throw toApiError(error, provider);
  });
  try {
    return { deleted: true, resent: result(await sendSource(merchantId, provider, source, actorUserId)), error: null };
  } catch (error) {
    // The draft is gone either way; the source now waits to be sent again.
    return { deleted: true, resent: null, error: error.message };
  }
}

/**
 * Dinero: a person found the voucher of an uncertain delivery in Dinero, so it counts as sent (a reversal then replaces
 * the voucher it reverses). Nothing is sent to Dinero.
 */
async function confirmUncertain(merchantId, provider, actorUserId, which, refusal) {
  const connection = await loadConnection(merchantId);
  if (connection?.provider !== provider) throw new ApiError(409, `Connect ${label(provider)} first.`);
  const [confirmed] = await db
    .update(d)
    .set({ status: "sent", stage: "done", sentBy: actorUserId, sentAt: new Date(), lastError: null, nextAttemptAt: null })
    .where(
      and(
        eq(d.merchantId, merchantId),
        eq(d.provider, provider),
        eq(d.agreementNumber, connection.agreementNumber),
        which,
        sql`(${d.status} = 'unknown' OR (${d.status} = 'sending' AND ${d.claimedAt} < ${staleClaim()}))`
      )
    )
    .returning();
  if (!confirmed) throw new ApiError(409, refusal);
  if (confirmed.kind === "reversal") {
    await db.update(d).set({ supersededAt: new Date() }).where(and(eq(d.id, confirmed.reversesDeliveryId), isNull(d.supersededAt)));
  }
  await recordConfigAudit(db, {
    merchantId,
    actorUserId,
    entityType: "accounting_delivery",
    entityId: auditEntity(confirmed),
    action: "confirm",
    newValues: { provider: label(provider), reference: confirmed.reference },
  });
  return { status: confirmed.status, voucherNumber: confirmed.voucherNumber, journalNumber: confirmed.journalNumber };
}

/** The Z-report's voucher in force. */
export const confirmSent = (merchantId, provider, zReportId, actorUserId) =>
  confirmUncertain(merchantId, provider, actorUserId, and(eq(d.zReportId, zReportId), inForce), "Only a Z-report whose arrival in Dinero is uncertain can be marked as sent.");

/** Any delivery: a day of stock adjustments, or a reversal. */
export const confirmDelivery = (merchantId, provider, deliveryId, actorUserId) =>
  confirmUncertain(merchantId, provider, actorUserId, eq(d.id, deliveryId), "Only a voucher whose arrival in Dinero is uncertain can be marked as sent.");

/** The Bilag of a source (as attached, or a preview of today's lines) or of one delivery. */
export async function bilagFor(merchantId, provider, { zReportId = null, day = null, deliveryId = null }) {
  const connection = await loadConnection(merchantId);
  if (deliveryId) {
    const [row] = await db.select().from(d).where(and(eq(d.id, deliveryId), eq(d.merchantId, merchantId), eq(d.provider, provider))).limit(1);
    if (!row) throw new ApiError(404, "Voucher not found.");
    return { ...(await renderDeliveryBilag(row)), filename: `${row.reference}.pdf` };
  }
  const source = zReportId ? await loadZSource(merchantId, zReportId) : inventorySource(merchantId, day);
  const current = connection?.provider === provider ? await currentDelivery(merchantId, provider, connection.agreementNumber, source) : null;
  if (current && prepared(current)) return { ...(await renderDeliveryBilag(current)), filename: `${current.reference}.pdf` };
  const facts = await loadFacts(source, connection?.provider === provider ? connection : null);
  const { lines } = ledgerFor(provider, facts, connection?.provider === provider ? connection.mapping : null);
  return { ...(await renderPreviewBilag(source, connection, lines, facts)), filename: `${referenceFor(source)}-preview.pdf` };
}

// ---------------------------------------------------------------- background jobs

async function notifyNotSent(delivery, title, attempts, status) {
  const unknown = status === "unknown";
  const blocked = status === "blocked";
  const needsAccounts = status === "failed" && delivery.payload?.problems?.length > 0;
  const where = label(delivery.provider);
  await createNotification(db, {
    merchantId: delivery.merchantId,
    type: "accounting_failed",
    severity: "warning",
    title: unknown
      ? `Check in ${where} whether ${title} arrived`
      : blocked
        ? `${title} was not booked: the period is closed in ${where}`
        : `${title} was not sent to ${where}`,
    body: unknown
      ? `Open Taxes & accounts. Look for ${delivery.zReportId && delivery.kind !== "reversal" ? "the Z-report" : "the voucher"} in Dinero, then mark it as sent or send it again.`
      : blocked
        ? "Open Taxes & accounts and choose an open date to book it on."
        : needsAccounts
          ? "Open Taxes & accounts and choose accounts for everything on it."
          : "Open Taxes & accounts to see why and send it again.",
    link: ACCOUNTING_PAGE,
    data: {
      ...(delivery.zReportId ? { zReportId: delivery.zReportId } : { day: delivery.sourceKey }),
      ...(title.startsWith("Z-report ") ? { zNumber: Number(title.slice(9)) } : {}),
      provider: delivery.provider,
      unknown,
      blocked,
      needsAccounts,
    },
    dedupeKey: `accounting_failed:${delivery.id}:${attempts}`,
  });
}

const titleOf = (delivery, zNumber) => (delivery.zReportId ? `Z-report ${zNumber}` : `Stock adjustments of ${delivery.sourceKey}`);

/**
 * Dinero: an interrupted attempt can carry on by itself unless it stopped while creating the voucher with no Bilag file
 * to look it up by (or before the steps existed).
 */
const resumable = (delivery) => delivery.stage !== "done" && (delivery.stage !== "create" || Boolean(delivery.externalFileId));

/**
 * Background job: finishes vouchers someone (or the automatic sending) started, and looks again for Dinero vouchers
 * whose outcome is unknown.
 */
export async function retryDueDeliveries() {
  const summary = { checked: 0, sent: 0, failed: 0 };
  const providers = Object.keys(PROVIDERS).filter(isConfigured);
  if (!providers.length) return summary;
  await recheckRevoked();
  const due = await db
    .select({ delivery: d, zNumber: zReports.zNumber })
    .from(d)
    .leftJoin(zReports, eq(zReports.id, d.zReportId))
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
        sql`((${d.status} = 'retry' AND ${d.nextAttemptAt} <= NOW())
          OR (${d.status} = 'sending' AND ${d.claimedAt} < ${staleClaim()})
          OR (${d.status} = 'unknown' AND ${d.externalFileId} IS NOT NULL AND ${d.nextAttemptAt} <= NOW()))`
      )
    )
    .orderBy(d.claimedAt)
    .limit(20);

  const unreachable = new Set();
  for (const { delivery, zNumber } of due) {
    // No answer at all: the rest would only wait for the same timeout and hold up the other jobs.
    if (unreachable.has(delivery.provider)) continue;
    summary.checked++;
    if (delivery.provider === "dinero" && delivery.status === "sending" && !resumable(delivery)) {
      // Interrupted while creating, with nothing to look the voucher up by: it may exist, so a person has to look.
      const [unsure] = await db
        .update(d)
        .set({ status: "unknown", nextAttemptAt: null, lastError: INTERRUPTED })
        .where(and(eq(d.id, delivery.id), eq(d.status, "sending"), eq(d.attempts, delivery.attempts), sql`${d.claimedAt} < ${staleClaim()}`))
        .returning();
      if (unsure) {
        summary.failed++;
        await notifyNotSent(delivery, titleOf(delivery, zNumber), unsure.attempts, "unknown");
      }
      continue;
    }
    try {
      await withConnection(delivery.merchantId, delivery.provider, async (token, connection) => {
        if (connection.agreementNumber !== delivery.agreementNumber) return;
        const claimed = await claimAgain(delivery);
        if (!claimed) return;
        if (claimed.provider === "dinero") {
          // Created only when it is known not to exist (a failure before Dinero could make it); otherwise looked for.
          await attemptDinero(token, claimed, { lookup: true, mayCreate: delivery.stage !== "create" || delivery.status === "retry" });
        } else {
          await attemptEconomic(token, claimed, { lookup: claimed.stage === "create" });
        }
        summary.sent++;
      });
    } catch (error) {
      summary.failed++;
      log("warn", `Sending a voucher to ${label(delivery.provider)} failed`, { merchantId: delivery.merchantId, delivery: delivery.id, error: error?.message });
      const [now] = await db.select({ status: d.status, attempts: d.attempts }).from(d).where(eq(d.id, delivery.id));
      // Told once when it becomes unknown, not after every further look.
      const tell = ["failed", "blocked"].includes(now?.status) || (now?.status === "unknown" && delivery.status !== "unknown");
      if (tell) await notifyNotSent(delivery, titleOf(delivery, zNumber), now.attempts, now.status);
      if (error instanceof ProviderError && error.kind === "temporary" && !error.status) unreachable.add(delivery.provider);
    }
  }
  return summary;
}

/**
 * Automatic sending did not get as far as a request (accounts missing, or the period closed): a row keeps the reason,
 * so the report is not tried again every few minutes, and the owner is told once. A row waiting for accounts is tried
 * again when the accounts change; a closed period waits for a person to choose a date.
 */
async function recordNotPrepared(merchantId, provider, source, error) {
  const connection = await loadConnection(merchantId);
  if (connection?.provider !== provider) return;
  const errors = Array.isArray(error?.errors) ? error.errors : [];
  const closed = errors.find((e) => e?.code === "PERIOD_CLOSED");
  const status = closed ? "blocked" : "failed";
  const payload = closed ? { blocked: { reason: closed.reason, date: closed.date, suggestedDate: closed.suggestedDate } } : { problems: errors };
  const lastError = error instanceof ApiError ? error.message : "Unexpected error.";
  const existing = await currentDelivery(merchantId, provider, connection.agreementNumber, source);
  let row;
  if (existing) {
    if (prepared(existing)) return;
    [row] = await db
      .update(d)
      .set({ status, payload, lastError, claimedAt: new Date(), attempts: sql`${d.attempts} + 1` })
      .where(and(eq(d.id, existing.id), eq(d.attempts, existing.attempts)))
      .returning();
  } else {
    const revision = await nextRevision(merchantId, provider, connection.agreementNumber, source);
    const kind = revision > 0 ? "correction" : "original";
    [row] = await db
      .insert(d)
      .values({
        merchantId,
        provider,
        agreementNumber: connection.agreementNumber,
        ...sourceColumns(source),
        kind,
        revision,
        status,
        stage: adapterOf(provider).FIRST_STAGE,
        bookingMode: settingsOf(connection).bookingMode,
        reference: referenceFor(source, kind, revision),
        journalNumber: connection.mapping?.journalNumber ?? null,
        payload,
        idempotencyKey: crypto.randomUUID(),
        bookIdempotencyKey: crypto.randomUUID(),
        lastError,
        sentBy: null,
      })
      .onConflictDoNothing()
      .returning();
  }
  // A day without sales is nothing the owner has to act on.
  if (row && !nothingToBook(row)) await notifyNotSent(row, sourceTitle(source), row.attempts, status);
}

/** Providers whose vouchers the background job sends by itself. */
const AUTO_PROVIDERS = ["economic", "dinero"];

/**
 * Background job: sends new Z-reports (and, with stock bookkeeping, days of stock adjustments) of merchants who turned
 * on automatic sending, from the day they chose (or the moment they turned it on). Sources with a replaced voucher are
 * left to people: a correction is sent when someone has fixed what was wrong. So are Z-reports that went to other books
 * (another agreement or system) before: the chosen day can be in the past, and their sales would be booked twice.
 */
export async function autoSendNew() {
  const summary = { checked: 0, sent: 0, failed: 0 };
  const providers = AUTO_PROVIDERS.filter(isConfigured);
  if (!providers.length) return summary;
  const providerList = sql.join(providers.map((p) => sql`${p}`), sql`, `);
  const { rows: reports } = await db.execute(sql`
    SELECT z.id, z.merchant_id, c.provider
    FROM z_reports z
    JOIN accounting_connections c ON c.merchant_id = z.merchant_id AND c.status = 'active' AND c.provider IN (${providerList})
     AND c.mapping IS NOT NULL AND (c.settings->>'autoSend') = 'true' AND z.created_at >= (c.settings->>'autoSendFrom')::timestamptz
    LEFT JOIN accounting_deliveries d ON d.z_report_id = z.id AND d.provider = c.provider AND d.agreement_number = c.agreement_number
     AND d.kind <> 'reversal' AND d.superseded_at IS NULL
    WHERE (d.id IS NULL OR (d.status = 'failed' AND d.payload ? 'problems' AND d.claimed_at < c.updated_at))
      AND NOT EXISTS (SELECT 1 FROM accounting_deliveries x WHERE x.z_report_id = z.id AND x.provider = c.provider
                      AND x.agreement_number = c.agreement_number AND x.superseded_at IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM accounting_deliveries o WHERE o.z_report_id = z.id AND o.kind <> 'reversal' AND o.superseded_at IS NULL
                      AND (o.provider <> c.provider OR o.agreement_number <> c.agreement_number)
                      AND (o.status IN ('sent', 'sending', 'unknown') OR o.voucher_number IS NOT NULL OR o.external_id IS NOT NULL))
    ORDER BY z.created_at
    LIMIT ${AUTO_SEND_BATCH}`);

  const sources = [];
  for (const r of reports) sources.push({ merchantId: r.merchant_id, provider: r.provider, load: () => loadZSource(r.merchant_id, r.id) });

  const { rows: stocked } = await db.execute(sql`
    SELECT c.merchant_id, c.provider, c.agreement_number, c.settings->>'inventoryFrom' AS inventory_from, c.settings->>'autoSendFrom' AS auto_send_from
    FROM accounting_connections c
    WHERE c.status = 'active' AND c.provider IN (${providerList}) AND c.mapping IS NOT NULL
      AND (c.settings->>'autoSend') = 'true' AND (c.settings->>'inventory') = 'true'`);
  for (const c of stocked) {
    // Not before stock bookkeeping, and not before the day automatic sending starts.
    const from = [c.inventory_from, c.auto_send_from].map((x) => localDateString(new Date(x))).sort().at(-1);
    const days = await listInventoryDays(c.merchant_id, from, { limit: 10 });
    for (const day of days.reverse()) {
      const source = { type: "inventory_day", merchantId: c.merchant_id, day };
      const existing = await currentDelivery(c.merchant_id, c.provider, c.agreement_number, source);
      if (existing) continue;
      sources.push({ merchantId: c.merchant_id, provider: c.provider, load: async () => source });
    }
  }

  const unreachable = new Set();
  for (const item of sources.slice(0, AUTO_SEND_BATCH)) {
    if (unreachable.has(item.provider)) continue;
    summary.checked++;
    let source;
    try {
      source = await item.load();
      await sendSource(item.merchantId, item.provider, source, null);
      summary.sent++;
    } catch (error) {
      summary.failed++;
      if (!source) continue;
      const unanswered = error instanceof ApiError && error.statusCode === 424;
      if (unanswered) unreachable.add(item.provider);
      log("warn", `Sending a voucher to ${label(item.provider)} automatically failed`, { merchantId: item.merchantId, error: error?.message });
      const connection = await loadConnection(item.merchantId);
      const row = connection?.provider === item.provider ? await currentDelivery(item.merchantId, item.provider, connection.agreementNumber, source) : null;
      if (row && prepared(row)) {
        // It got as far as a request: the retries (or a person) take it from here.
        if (["failed", "unknown", "blocked"].includes(row.status)) await notifyNotSent(row, sourceTitle(source), row.attempts, row.status);
        continue;
      }
      // Stopped before a request. Keep the reason, so the report does not come first in every run and hold up the
      // others; it is tried again when the accounts or settings change. Not when it was only busy or unanswered.
      const busy = error instanceof ApiError && error.statusCode === 409 && !error.errors?.length;
      if (!unanswered && !busy) {
        await recordNotPrepared(item.merchantId, item.provider, source, error).catch((e) => log("warn", "Could not record an automatic sending that failed", errorFields(e)));
      }
    }
  }
  return summary;
}

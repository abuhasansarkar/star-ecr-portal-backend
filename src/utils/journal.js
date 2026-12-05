import crypto from "crypto";
import { and, asc, desc, eq, gt, isNotNull, sql } from "drizzle-orm";
import { db } from "../config/db.js";
import { electronicJournalEvents } from "../db/schema.js";

export const JOURNAL_GENESIS_HASH = "0".repeat(64);

function isoOrNull(value) {
  if (!value) return null;
  return new Date(value).toISOString();
}

/**
 * Canonical, order-stable representation of a journal event used for hashing.
 * Any change to a stored field changes the hash and breaks the chain.
 */
function canonicalize(event) {
  return JSON.stringify([
    event.merchantId,
    event.chainSeq,
    event.prevHash,
    event.eventType,
    isoOrNull(event.eventDatetime),
    event.branchId ?? null,
    event.deviceId ?? null,
    event.staffUserId ?? null,
    event.staffSessionId ?? null,
    event.transactionId ?? null,
    event.data ?? null,
  ]);
}

export function computeJournalHash(event) {
  return crypto.createHash("sha256").update(canonicalize(event), "utf8").digest("hex");
}

/**
 * Appends an event to the merchant's hash-chained electronic journal.
 * Serialized per merchant with an advisory lock so chain sequence numbers never fork.
 * Pass a transaction (`tx`) to make the journal write atomic with the business write.
 */
export async function appendJournalEvent(executor, event) {
  const run = async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('journal:' || ${event.merchantId}))`);

    const [last] = await tx
      .select({ chainSeq: electronicJournalEvents.chainSeq, hash: electronicJournalEvents.hash })
      .from(electronicJournalEvents)
      .where(and(eq(electronicJournalEvents.merchantId, event.merchantId), isNotNull(electronicJournalEvents.chainSeq)))
      .orderBy(desc(electronicJournalEvents.chainSeq))
      .limit(1);

    // Millisecond precision so the value read back from Postgres hashes identically.
    const eventDatetime = new Date(new Date(event.eventDatetime || Date.now()).getTime());
    const record = {
      merchantId: event.merchantId,
      branchId: event.branchId ?? null,
      deviceId: event.deviceId ?? null,
      staffUserId: event.staffUserId ?? null,
      staffSessionId: event.staffSessionId ?? null,
      transactionId: event.transactionId ?? null,
      eventType: event.eventType,
      eventDatetime,
      data: event.data === undefined || event.data === null
        ? null
        : typeof event.data === "string"
          ? event.data
          : JSON.stringify(event.data),
      chainSeq: (last?.chainSeq || 0) + 1,
      prevHash: last?.hash || JOURNAL_GENESIS_HASH,
    };
    record.hash = computeJournalHash(record);

    const [inserted] = await tx.insert(electronicJournalEvents).values(record).returning();
    return inserted;
  };

  return executor === db ? db.transaction(run) : run(executor);
}

/**
 * Recomputes the merchant's journal chain and reports the first break, if any.
 * Events created before hash-chaining was introduced (chain_seq IS NULL) are reported as legacy.
 */
export async function verifyJournalChain(merchantId, { batchSize = 1000 } = {}) {
  const [{ legacyCount }] = await db
    .select({ legacyCount: sql`COUNT(*)::int` })
    .from(electronicJournalEvents)
    .where(and(eq(electronicJournalEvents.merchantId, merchantId), sql`${electronicJournalEvents.chainSeq} IS NULL`));

  let expectedSeq = 1;
  let prevHash = JOURNAL_GENESIS_HASH;
  let checked = 0;

  for (;;) {
    const rows = await db
      .select()
      .from(electronicJournalEvents)
      .where(
        and(
          eq(electronicJournalEvents.merchantId, merchantId),
          gt(electronicJournalEvents.chainSeq, expectedSeq - 1)
        )
      )
      .orderBy(asc(electronicJournalEvents.chainSeq))
      .limit(batchSize);

    if (rows.length === 0) break;

    for (const row of rows) {
      const problem =
        row.chainSeq !== expectedSeq
          ? `missing event: expected sequence ${expectedSeq}, found ${row.chainSeq}`
          : row.prevHash !== prevHash
            ? "previous-hash link does not match"
            : computeJournalHash(row) !== row.hash
              ? "event contents do not match stored hash"
              : null;

      if (problem) {
        return {
          valid: false,
          checkedEvents: checked,
          legacyUnchainedEvents: legacyCount,
          brokenAt: { id: row.id, chainSeq: row.chainSeq, reason: problem },
        };
      }

      prevHash = row.hash;
      expectedSeq += 1;
      checked += 1;
    }

    if (rows.length < batchSize) break;
  }

  return {
    valid: true,
    checkedEvents: checked,
    legacyUnchainedEvents: legacyCount,
    headHash: checked > 0 ? prevHash : null,
  };
}

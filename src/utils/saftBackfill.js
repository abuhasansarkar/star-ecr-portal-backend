/**
 * One-time SAF-T signing of transactions recorded before signatures existed (or imported from the
 * Star ECR database). SKAT requires signing at sale time, so this is only acceptable before the
 * system is used for real fiscal sales: it is a pre-go-live migration step.
 *
 * Any register chain (merchant + registerID) that still holds an unsigned transaction is re-signed
 * from its first transaction, in time order, so the chain is continuous. The append-only trigger on
 * pos_transactions is disabled only inside the caller's DB transaction.
 */
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { posRegisters, posTransactions, saftCertificates, user as userTable } from "../db/schema.js";
import { appendJournalEvent } from "./journal.js";
import {
  OWNER_EMP_ID,
  SAFT_NO_CVR,
  SAFT_TRANS_TYPE,
  WEB_REGISTER_ID,
  buildSaftSignedData,
  danishDateTime,
  getSaftSigningKey,
  saftAbsAmount,
  signSaftData,
} from "./saftSignature.js";

export async function backfillSaftSignatures(tx, { merchantIds = null } = {}) {
  const key = getSaftSigningKey();
  const unsignedFilter = merchantIds?.length
    ? and(isNull(posTransactions.saftSignature), inArray(posTransactions.merchantId, merchantIds))
    : isNull(posTransactions.saftSignature);
  const merchants = (
    await tx.selectDistinct({ merchantId: posTransactions.merchantId }).from(posTransactions).where(unsignedFilter)
  ).map((r) => r.merchantId);
  if (!merchants.length) return { merchants: 0, chains: 0, signed: 0 };

  await tx
    .insert(saftCertificates)
    .values({ keyVersion: key.keyVersion, certificatePem: key.certificatePem, fingerprint: key.fingerprint, isDevelopmentKey: key.isDevelopmentKey })
    .onConflictDoNothing();
  await tx.execute(sql`ALTER TABLE pos_transactions DISABLE TRIGGER pos_transactions_append_only`);

  let chains = 0;
  let signed = 0;
  for (const merchantId of merchants) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('receipt_seq:' || ${merchantId}))`);
    const [merchant] = await tx.select({ cvr: userTable.cvr }).from(userTable).where(eq(userTable.id, merchantId)).limit(1);
    const cvr = merchant?.cvr || SAFT_NO_CVR;
    const registers = await tx
      .select({ id: posRegisters.id, terminalId: posRegisters.terminalId })
      .from(posRegisters)
      .where(eq(posRegisters.merchantId, merchantId));
    const terminalById = new Map(registers.map((r) => [r.id, r.terminalId]));

    const rows = await tx
      .select()
      .from(posTransactions)
      .where(eq(posTransactions.merchantId, merchantId))
      .orderBy(asc(posTransactions.transactionDatetime), asc(posTransactions.isTraining), asc(posTransactions.receiptNumber));

    // Training receipts from before the shared series may repeat a live number; only those get
    // a "T" prefix so nr stays unique per CVR.
    const liveNumbers = new Set(rows.filter((r) => !r.isTraining).map((r) => r.receiptNumber));
    const nrFor = (r) => (r.isTraining && liveNumbers.has(r.receiptNumber) ? `T${r.receiptNumber}` : String(r.receiptNumber));

    const byRegister = new Map();
    for (const row of rows) {
      const registerId = row.saftRegisterId || (row.deviceId && terminalById.get(row.deviceId)) || WEB_REGISTER_ID;
      if (!byRegister.has(registerId)) byRegister.set(registerId, []);
      byRegister.get(registerId).push(row);
    }

    let merchantSigned = 0;
    for (const [registerId, chain] of byRegister) {
      if (!chain.some((r) => !r.saftSignature)) continue;
      chains++;
      // Free the chain sequence numbers first so renumbering never hits the unique index.
      await tx
        .update(posTransactions)
        .set({ saftChainSeq: null })
        .where(inArray(posTransactions.id, chain.map((r) => r.id)));

      let previousSignature = "0";
      for (let i = 0; i < chain.length; i++) {
        const row = chain[i];
        const { date, time } = danishDateTime(row.transactionDatetime);
        const fields = {
          previousSignature,
          nr: nrFor(row),
          transID: row.id,
          transType: row.originalTransactionId ? SAFT_TRANS_TYPE.RETURN : SAFT_TRANS_TYPE.SALE,
          transDate: date,
          transTime: time,
          empID: row.staffUserId || OWNER_EMP_ID,
          transAmntIn: saftAbsAmount(row.grossAmountOre),
          transAmntEx: saftAbsAmount(row.netAmountOre),
          registerID: registerId,
          companyIdent: cvr,
        };
        const signedData = buildSaftSignedData(fields);
        const signature = signSaftData(signedData, key.privateKey);
        await tx
          .update(posTransactions)
          .set({
            saftRegisterId: registerId,
            saftChainSeq: i + 1,
            saftNr: fields.nr,
            saftTransType: fields.transType,
            saftEmpId: fields.empID,
            saftTransDate: date,
            saftTransTime: time,
            saftSignedData: signedData,
            saftSignature: signature,
            saftKeyVersion: key.keyVersion,
          })
          .where(eq(posTransactions.id, row.id));
        previousSignature = signature;
        merchantSigned++;
      }
    }
    signed += merchantSigned;
    if (merchantSigned) {
      await appendJournalEvent(tx, {
        merchantId,
        eventType: "SAFT_SIGNATURE_BACKFILL",
        data: { signedTransactions: merchantSigned, keyVersion: key.keyVersion },
      });
    }
  }

  await tx.execute(sql`ALTER TABLE pos_transactions ENABLE TRIGGER pos_transactions_append_only`);
  return { merchants: merchants.length, chains, signed };
}

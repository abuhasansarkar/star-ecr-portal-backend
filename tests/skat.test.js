/**
 * SKAT till signing over HTTP: pairing, certificate, ingestion, retries, alerts, append-only tables,
 * portal lists and chain verification. Run against a disposable database: the fiscal tables never
 * allow their rows to be deleted.
 */
import "../src/config/env.js";
import crypto from "crypto";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";
import { fixture, makeEvent, makeTransaction, makeZReport, sign } from "./helpers/skat.js";

const PORT = 5083;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = "http://localhost:3000";
let passed = 0;
let failed = 0;

function assert(condition, name, details = "") {
  if (condition) {
    console.log(`✅ PASS: ${name}`);
    passed++;
  } else {
    console.log(`❌ FAIL: ${name}${details ? ` -> ${typeof details === "string" ? details : JSON.stringify(details)}` : ""}`);
    failed++;
  }
}

function client({ cookie, token } = {}) {
  return async function call(method, path, body) {
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method,
      headers: {
        Accept: "application/json",
        ...(cookie ? { Origin: ORIGIN, Cookie: cookie } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json, data: json?.data };
  };
}

async function createMerchant(email, cvr) {
  const password = "Skat#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "SKAT Tester" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Kaffe ApS', "addressStreet" = 'Algade', "addressNumber" = '1',
       "postCode" = '4000', city = 'Roskilde', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
     WHERE LOWER(email) = $2;`,
    [cvr, email.toLowerCase()]
  );
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  return client({ cookie: res.headers.get("set-cookie") });
}

async function pair(portal, branchId, terminalId) {
  const code = await portal("POST", "/devices/pairing-codes", { name: terminalId, branchId });
  const paired = await client()("POST", "/devices/pair", { code: code.data?.code, terminalId });
  return { ...paired.data, pos: client({ token: paired.data?.token }) };
}

async function run() {
  console.log("=== STARTING SKAT TILL SIGNING SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  const cvr = String(stamp).slice(-8);

  try {
    const portal = await createMerchant(`skat_a_${stamp}@example.test`, cvr);
    const other = await createMerchant(`skat_b_${stamp}@example.test`, String(stamp + 7).slice(-8));
    const branchId = (await portal("POST", "/branches", { name: `Butik ${stamp}`, timeZone: "Europe/Copenhagen", active: true })).data?.id;

    // ---------- Pairing ----------
    const till = await pair(portal, branchId, `S1-${stamp}`);
    const till2 = await pair(portal, branchId, `S2-${stamp}`);
    assert(till.register?.registerPrefix === "ECR1" && till2.register?.registerPrefix === "ECR2", "each register gets its own receipt prefix", [till.register, till2.register]);
    const again = await pair(portal, branchId, `S1-${stamp}`);
    assert(again.register?.id === till.register.id && again.register?.registerPrefix === "ECR1", "pairing the same register again keeps the prefix");
    const { pos } = again;
    const ids = { merchantId: again.merchant.id, branchId, deviceId: again.register.id };
    const state = await pos("GET", "/skat/state");
    assert(
      state.status === 200 && state.data.merchantId === ids.merchantId && state.data.deviceId === ids.deviceId && state.data.lastTxSequence === 0 && state.data.lastTxSignature === "GENESIS" && state.data.currentZReportNumber === 1 && state.data.grandTotalGrossSales === "0.0000",
      "a new register starts from the guide's initial state",
      state.json
    );

    // ---------- Certificate ----------
    const signed = (kind, record) => sign(kind, { ...ids, ...record }, { cvr });
    const tx1 = signed("tx", makeTransaction());
    const early = await pos("POST", "/skat/transactions", tx1);
    assert(early.status === 409, "records are refused until the certificate is registered", early.json);
    const certificate = { certificatePem: fixture("rsa").certificatePem, softwareVersion: "1.0.0" };
    const registered = await pos("POST", "/skat/certificates", certificate);
    assert(registered.status === 201 && registered.data.signatureAlgorithm === "SHA256withRSA", "the till registers its certificate", registered.json);
    const twice = await pos("POST", "/skat/certificates", certificate);
    assert(twice.status === 200 && twice.data.status === "ALREADY_REGISTERED", "registering the same certificate again is harmless");
    assert((await portal("POST", "/skat/certificates", certificate)).status === 403, "the portal cannot register a till certificate");

    // ---------- Transactions ----------
    const created = await pos("POST", "/skat/transactions", tx1);
    assert(created.status === 201 && created.data.status === "CREATED" && created.data.syncedAt && created.data.alerts.length === 0, "a signed receipt is stored without alerts", created.json);
    const retry = await pos("POST", "/skat/transactions", tx1);
    assert(retry.status === 200 && retry.data.status === "ALREADY_SYNCED" && retry.data.transactionId === created.data.transactionId, "a retry answers ALREADY_SYNCED with the same id", retry.json);
    const parallelTx = signed("tx", makeTransaction({ sequenceNumber: 2, previousSignature: tx1.signature }));
    const parallel = await Promise.all([1, 2, 3].map(() => pos("POST", "/skat/transactions", parallelTx)));
    assert(parallel.filter((r) => r.status === 201).length === 1 && parallel.filter((r) => r.status === 200).length === 2, "parallel retries store the receipt once", parallel.map((r) => r.status));
    const sameNumber = await pos("POST", "/skat/transactions", signed("tx", makeTransaction({ sequenceNumber: 2, previousSignature: tx1.signature })));
    assert(sameNumber.status === 409, "another receipt with a used sequence number is refused", sameNumber.json);

    const tampered = { ...signed("tx", makeTransaction({ sequenceNumber: 3, previousSignature: parallelTx.signature })), totalGrossAmount: "1.0000" };
    const refused = await pos("POST", "/skat/transactions", tampered);
    await pos("POST", "/skat/transactions", tampered);
    assert(refused.status === 422, "a changed receipt is refused", refused.json);
    const wrongPrefix = await pos("POST", "/skat/transactions", signed("tx", makeTransaction({ sequenceNumber: 3, receiptNumber: "ECR9-000003", previousSignature: parallelTx.signature })));
    assert(wrongPrefix.status === 400, "the receipt number must use the register's prefix");
    const foreign = await till2.pos("POST", "/skat/transactions", tx1);
    assert(foreign.status === 403 || foreign.status === 400, "a till cannot send another till's receipts", foreign.json);

    // Receipt 3 is missing: receipt 4 is stored, with an alert.
    const tx4 = signed("tx", makeTransaction({ sequenceNumber: 4, previousSignature: tampered.signature, softwareVersion: "1.1.0" }));
    const gap = await pos("POST", "/skat/transactions", tx4);
    assert(gap.status === 201 && gap.data.alerts.includes("SEQUENCE_GAP"), "a receipt after a gap is stored and reported", gap.json);

    // ---------- Journal events and Z-reports ----------
    const event = signed("event", makeEvent());
    assert((await pos("POST", "/skat/journal-events", event)).status === 201, "a signed journal event is stored");
    assert((await pos("POST", "/skat/journal-events", event)).data.status === "ALREADY_SYNCED", "journal events can be retried");
    const z1 = signed("z", makeZReport());
    const zStored = await pos("POST", "/skat/z-reports", z1);
    assert(zStored.status === 201 && zStored.data.alerts.length === 0, "a signed Z-report is stored", zStored.json);
    const z2 = signed("z", makeZReport({ zReportNumber: 2, previousSignature: z1.signature, grandTotalGrossSales: "50.0000" }));
    assert((await pos("POST", "/skat/z-reports", z2)).data.alerts.includes("GRAND_TOTAL_MISMATCH"), "a grand total that does not add up is reported");
    const after = await pos("GET", "/skat/state");
    assert(after.data.lastTxSequence === 4 && after.data.lastTxSignature === tx4.signature && after.data.currentZReportNumber === 3 && after.data.grandTotalGrossSales === "50.0000", "state gives a reinstalled till everything to continue", after.data);

    // ---------- Append-only ----------
    for (const table of ["skat_transactions", "skat_transaction_lines", "skat_transaction_payments", "skat_electronic_journal", "skat_z_reports", "skat_fiscal_audit_logs"]) {
      const results = await Promise.all(
        [`UPDATE ${table} SET id = id`, `DELETE FROM ${table}`].map((q) => executeQuery(q).then(() => "allowed", (e) => e.message))
      );
      assert(results.every((r) => /append-only/.test(r)), `${table} refuses UPDATE and DELETE`, results);
    }
    assert((await portal("DELETE", `/registers/${ids.deviceId}`)).status === 409, "a register with signed records cannot be deleted");
    assert((await portal("DELETE", `/branches/${branchId}`)).status === 409, "a branch with signed records cannot be deleted");

    // ---------- Portal ----------
    const list = await portal("GET", "/skat/transactions");
    assert(list.status === 200 && list.data.pagination.total === 3 && list.data.items[0].registerPrefix === "ECR1", "the portal lists the receipts", list.json);
    const detail = await portal("GET", `/skat/transactions/${created.data.transactionId}`);
    assert(detail.data.lines.length === 2 && detail.data.payments.length === 1 && detail.data.lines[0].lineGrossAmount === "40.0000", "a receipt shows its lines and payments");
    assert((await other("GET", "/skat/transactions")).data.pagination.total === 0, "another merchant sees none of them");
    assert((await other("GET", `/skat/transactions/${created.data.transactionId}`)).status === 404, "another merchant cannot open a receipt");
    assert((await pos("GET", "/skat/transactions")).status === 403, "a till cannot read the portal lists");
    await portal("POST", "/taxes", { name: `Moms ${stamp}`, rate: 25 });
    const audit = await portal("GET", "/skat/audit-logs?limit=200");
    const categories = audit.data.items.map((r) => r.auditCategory);
    for (const category of ["REGISTER_INITIALIZED", "CERTIFICATE_REGISTERED", "MERCHANT_CVR_SNAPSHOT", "SOFTWARE_VERSION_UPDATE", "TAX_RATE_CONFIG_CHANGE"]) {
      assert(categories.filter((c) => c === category).length === 1, `${category} is logged once`, categories);
    }
    assert(audit.data.items.filter((r) => r.auditDetails.reasons?.includes("INVALID_SIGNATURE")).length === 1, "a refused signature is reported once, also when retried");

    // ---------- Verification ----------
    const check = await portal("GET", "/skat/verify");
    const [result] = check.data.registers;
    assert(check.data.valid === false && result.transactions.brokenAt?.sequence === 4 && result.transactions.brokenAt?.reason === "SEQUENCE_GAP" && result.transactions.checked === 2, "verification points at the missing receipt", check.data);
    assert(result.events.valid && result.events.checked === 1 && result.zReports.valid && result.zReports.checked === 2, "events and Z-reports still verify from the database", result);

    // ---------- Long receipt, other key type, rotation ----------
    const line = makeTransaction().lines[0];
    const long = makeTransaction({
      sequenceNumber: 5,
      previousSignature: tx4.signature,
      lines: Array.from({ length: 600 }, (_, i) => ({ ...line, lineNumber: i + 1, productName: "Vare ".repeat(40) })),
      totalNetAmount: "19200.0000",
      totalVatAmount: "4800.0000",
      totalGrossAmount: "24000.0000",
    });
    const longStored = await pos("POST", "/skat/transactions", signed("tx", long));
    assert(longStored.status === 201 && longStored.data.alerts.length === 0, "a long receipt (over 100 kB) is stored", longStored.json);
    assert((await pos("POST", "/skat/certificates", { certificatePem: fixture("ec").certificatePem, softwareVersion: "1.1.0" })).status === 201, "the certificate can be rotated");
    const ecEvent = sign("event", { ...ids, ...makeEvent({ eventSequenceNumber: 2, previousSignature: event.signature }) }, { cvr, type: "ec" });
    const ecStored = await pos("POST", "/skat/journal-events", ecEvent);
    assert(ecStored.status === 201 && ecStored.data.alerts.length === 0, "the chain continues under the new certificate (SHA256withECDSA)", ecStored.json);

    // ---------- CVR change ----------
    await executeQuery(`UPDATE "user" SET cvr = $1 WHERE id = $2`, [String(stamp + 13).slice(-8), ids.merchantId]);
    const offline = signed("event", makeEvent({ clientEventId: crypto.randomUUID(), eventSequenceNumber: 3, previousSignature: ecEvent.signature }));
    assert((await pos("POST", "/skat/journal-events", offline)).status === 201, "records signed under the previous CVR still verify");
    const events = (await portal("GET", "/skat/verify")).data.registers[0].events;
    assert(events.valid && events.checked === 3, "the whole event chain verifies after the CVR change", events);
  } catch (error) {
    failed++;
    console.error("❌ Suite crashed:", error);
  } finally {
    server.close();
    await pool.end();
  }
  console.log(`\n=== SKAT SUITE: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
}

run();

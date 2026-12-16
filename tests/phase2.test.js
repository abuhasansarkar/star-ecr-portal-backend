/**
 * Phase 2 suite: Z/X reports, receipt copies (print + email), and CVR ownership verification.
 * Run against a disposable database with ENABLE_MOCK_CVR=true and no mail transport configured.
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import {provisionTestStaff} from "./helpers/platform.js";
import { auth } from "../src/config/auth.js";

const PORT = 5059;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = "http://localhost:3000";
let passed = 0;
let failed = 0;

function assert(condition, name, details = "") {
  if (condition) {
    console.log(`✅ PASS: ${name}`);
    passed++;
  } else {
    console.log(`❌ FAIL: ${name}${details ? ` -> ${details}` : ""}`);
    failed++;
  }
}
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;

function client(cookie) {
  return async function call(method, path, body) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Origin: ORIGIN,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get("content-type") || "";
    const json = type.includes("application/json") ? await res.json().catch(() => null) : null;
    const text = json ? null : await res.text().catch(() => "");
    return { status: res.status, json, text, headers: res.headers };
  };
}

async function createMerchant(email, { cvr, verified = true, role = "merchant", companyName = "Fase To ApS" }) {
  const password = "Phase2#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Phase Two" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = $2, "addressStreet" = 'Algade', "addressNumber" = '7',
       "postCode" = '4000', city = 'Roskilde', "emailVerified" = true, role = $3, "isCryptoOnly" = $4,
       "cvrVerifiedAt" = CASE WHEN $5::boolean THEN NOW() ELSE NULL END,
       "cvrVerificationMethod" = CASE WHEN $5::boolean THEN 'test' ELSE NULL END
     WHERE LOWER(email) = $6;`,
    [cvr, companyName, role, cvr === "00000000", verified, email.toLowerCase()]
  );
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  return res.headers.get("set-cookie");
}

async function run() {
  console.log("=== STARTING PHASE 2 SUITE (Z/X reports, receipts, CVR ownership) ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();

  try {
    // ======================= Setup =======================
    const api = client(await createMerchant(`p2_a_${stamp}@example.test`, { cvr: String(stamp).slice(-8) }));
    const tax25 = await api("POST", "/api/v1/taxes", { name: `Moms25 ${stamp}`, rate: "25", isDefault: false, isActive: true });
    const tax0 = await api("POST", "/api/v1/taxes", { name: `Momsfri ${stamp}`, rate: "0", isDefault: false, isActive: true });
    const cat = await api("POST", "/api/v1/categories", { name: `Bageri ${stamp}`, sequence: 1, isActive: true });
    const mkProduct = (name, barcode, price, taxId) =>
      api("POST", "/api/v1/products", { barcode, name, salePrice: price, purchasePrice: "5", categoryId: cat.json?.data?.id, taxId, isTaxInclusive: true, isActive: true });
    const bun = await mkProduct("Tebirkes", `58${String(stamp).slice(-10)}`, "12,30", tax25.json?.data?.id);
    const stamps = await mkProduct("Frimærke", `59${String(stamp).slice(-10)}`, "10,00", tax0.json?.data?.id);
    const evil = await mkProduct(`<script>alert(1)</script> Kage & "co"`, `60${String(stamp).slice(-10)}`, "20,00", tax25.json?.data?.id);
    assert(bun.status === 201 && stamps.status === 201 && evil.status === 201, "setup: products with 25% and 0% VAT", JSON.stringify([bun.json?.message, stamps.json?.message, evil.json?.message]));

    const br = await api("POST", "/api/v1/branches", { name: `Roskilde ${stamp}`, timeZone: "Europe/Copenhagen", active: true });
    const branchId = br.json?.data?.id;
    await api("POST", "/api/v1/registers/heartbeat", { branchId, terminalId: `P2-${stamp}`, name: "Kasse A", status: "online", lastSyncedVersion: 0, pendingQueueCount: 0 });
    const regs = await api("GET", "/api/v1/registers/sync-status");
    const deviceId = regs.json?.data?.registers?.find((r) => r.terminalId === `P2-${stamp}`)?.id;
    assert(Boolean(deviceId), "setup: register created");

    const sale = (lines, payments, extra = {}) =>
      api("POST", "/api/v1/transactions", { branchId, deviceId, lines, payments, ...extra });
    const s1 = await sale([{ productId: bun.json.data.id, quantity: 2 }, { productId: stamps.json.data.id, quantity: 1 }], [{ paymentMethodCode: "CASH", amount: 40 }]);
    const s2 = await sale([{ productId: evil.json.data.id, quantity: 1 }], [{ paymentMethodCode: "CARD", amount: 20 }]);
    const s3 = await sale([{ productId: bun.json.data.id, quantity: 1 }], [{ paymentMethodCode: "CASH", amount: 12.5 }]);
    const r1 = await api("POST", `/api/v1/transactions/${s3.json?.data?.id}/refund`, { reason: "retur" });
    const t1 = await sale([{ productId: bun.json.data.id, quantity: 5 }], [{ paymentMethodCode: "CARD", amount: 61.5 }], { isTraining: true });
    const webSale = await api("POST", "/api/v1/transactions", { lines: [{ productId: stamps.json.data.id, quantity: 3 }], payments: [{ paymentMethodCode: "CARD", amount: 30 }] });
    assert([s1, s2, s3, t1, webSale].every((r) => r.status === 201) && r1.status === 201, "setup: sales, refund, training and web sale recorded",
      JSON.stringify([s1, s2, s3, r1, t1, webSale].map((r) => `${r.status}:${r.json?.message}`)));
    // s1 = 2x12,30 + 10,00 = 34,60 cash -> rounded 34,50
    assert(near(s1.json?.data?.grossAmount, 34.6) && near(s1.json?.data?.amountDue, 34.5), "s1 is 34,60 rounded to 34,50 in cash");

    // ======================= X-report =======================
    const x = await api("GET", `/api/v1/reports/x?deviceId=${deviceId}`);
    const xr = x.json?.data;
    assert(x.status === 200 && xr?.type === "X" && xr?.zNumber === 1, "X-report previews the next Z (no. 1)", JSON.stringify(x.json?.message));
    assert(xr?.saleCount === 3 && xr?.refundCount === 1 && xr?.transactionCount === 4, "X counts 3 sales + 1 refund (training and web excluded)", JSON.stringify(xr && [xr.saleCount, xr.refundCount, xr.transactionCount]));
    const expectedGross = 34.6 + 20 + 12.3 - 12.3;
    assert(near(xr?.grossAmount, expectedGross) && near(xr?.grossSales, 66.9) && near(xr?.refunds, -12.3), "X gross = sales 66,90 + refunds -12,30 = 54,60", JSON.stringify(xr && [xr.grossSales, xr.refunds, xr.grossAmount]));
    assert(near(xr?.netAmount + xr?.vatAmount, xr?.grossAmount), "X net + VAT = gross");
    const vatSum = (xr?.vatBreakdown || []).reduce((s, v) => s + v.gross, 0);
    assert(near(vatSum, xr?.grossAmount) && xr?.vatBreakdown?.some((v) => v.rate === 0) && xr?.vatBreakdown?.some((v) => v.rate === 25), "VAT breakdown has 25% and 0% rows summing to gross", JSON.stringify(xr?.vatBreakdown));
    const paySum = (xr?.paymentBreakdown || []).reduce((s, p) => s + p.amount, 0);
    assert(near(paySum, xr?.amountDue), "payment totals (incl. change) equal amount due = gross + rounding", `${paySum} vs ${xr?.amountDue}`);
    assert(xr?.trainingCount === 1 && near(xr?.trainingGross, 61.5), "training sale reported separately, not in totals");
    const xHtml = await api("GET", `/api/v1/reports/x?deviceId=${deviceId}&format=html`);
    assert(xHtml.status === 200 && (xHtml.text || "").includes("X-RAPPORT") && (xHtml.text || "").includes("54,60"), "X-report prints as HTML with Danish amounts");

    // ======================= Z-report =======================
    const z1 = await api("POST", "/api/v1/reports/z", { deviceId });
    const zr = z1.json?.data;
    assert(z1.status === 201 && zr?.zNumber === 1 && zr?.type === "Z", "Z-report no. 1 created", JSON.stringify(z1.json?.message));
    assert(near(zr?.grossAmount, xr?.grossAmount) && zr?.transactionCount === xr?.transactionCount, "Z1 matches the X preview");
    assert(near(zr?.grandTotal, zr?.grossAmount) && /^[0-9a-f]{64}$/.test(zr?.hash || ""), "Z1 grand total starts at its own total; hash present");
    const xAfter = await api("GET", `/api/v1/reports/x?deviceId=${deviceId}`);
    assert(xAfter.json?.data?.transactionCount === 0 && xAfter.json?.data?.zNumber === 2, "after Z1 the X-report is empty and previews Z2");

    const s4 = await sale([{ productId: bun.json.data.id, quantity: 1 }], [{ paymentMethodCode: "CARD", amount: 12.3 }]);
    const z2 = await api("POST", "/api/v1/reports/z", { deviceId });
    assert(z2.json?.data?.zNumber === 2 && z2.json?.data?.transactionCount === 1 && near(z2.json?.data?.grossAmount, 12.3), "Z2 contains only the sale made after Z1");
    assert(near(z2.json?.data?.grandTotal, zr.grossAmount + 12.3) && z2.json?.data?.prevHash === zr.hash, "Z2 grand total accumulates and links to Z1's hash");
    assert(s4.json?.data?.receiptNumber >= (zr?.toReceiptNumber || 0), "receipt numbering continues across Z-reports");

    const zWeb = await api("POST", "/api/v1/reports/z", { deviceId: null });
    assert(zWeb.json?.data?.zNumber === 1 && zWeb.json?.data?.transactionCount === 1 && near(zWeb.json?.data?.grossAmount, 30), "portal web terminal has its own Z sequence (web sale only)", JSON.stringify(zWeb.json?.data && [zWeb.json.data.zNumber, zWeb.json.data.transactionCount]));
    const emptyZ = await api("POST", "/api/v1/reports/z", { deviceId: null });
    assert(emptyZ.status === 201 && emptyZ.json?.data?.transactionCount === 0 && emptyZ.json?.data?.zNumber === 2, "an empty Z-report (no sales) is allowed and numbered");

    // concurrency: sales and Z-reports racing; every sale must land in exactly one Z
    await executeQuery("SELECT 1");
    const racers = [];
    for (let i = 0; i < 12; i++) racers.push(sale([{ productId: stamps.json.data.id, quantity: 1 }], [{ paymentMethodCode: "CARD", amount: 10 }]));
    for (let i = 0; i < 4; i++) racers.push(api("POST", "/api/v1/reports/z", { deviceId }));
    const raced = await Promise.all(racers);
    const finalZ = await api("POST", "/api/v1/reports/z", { deviceId });
    const zList = await api("GET", `/api/v1/reports/z?deviceId=${deviceId}&limit=200`);
    const zs = zList.json?.data?.items || [];
    const raceSales = raced.slice(0, 12).filter((r) => r.status === 201).length;
    const zNumbers = zs.map((z) => z.zNumber).sort((a, b) => a - b);
    const countedAfterZ2 = zs.filter((z) => z.zNumber > 2).reduce((s, z) => s + z.transactionCount, 0);
    assert(raceSales === 12 && raced.slice(12).every((r) => r.status === 201) && finalZ.status === 201, "12 concurrent sales and 4 concurrent Z-reports all succeed");
    assert(zNumbers.every((n, i) => n === i + 1), "Z numbers are gap-free under concurrency", zNumbers.join(","));
    assert(countedAfterZ2 === 12, "every concurrent sale is counted in exactly one Z-report", `counted ${countedAfterZ2}`);

    const verifyZ = await api("GET", "/api/v1/reports/z/verify");
    assert(verifyZ.json?.data?.valid === true && verifyZ.json?.data?.checkedReports >= zs.length, "Z-report hash chains verify", JSON.stringify(verifyZ.json?.data));
    let blocked = false;
    try {
      await executeQuery("UPDATE z_reports SET gross_ore = 0 WHERE id = $1", [zr.id]);
    } catch (e) {
      blocked = /append-only/.test(e.message);
    }
    assert(blocked, "Z-reports are append-only in the database (UPDATE blocked by trigger)");

    const zDetail = await api("GET", `/api/v1/reports/z/${zr.id}`);
    assert(zDetail.status === 200 && zDetail.json?.data?.hash === zr.hash && zDetail.json?.data?.scopeLabel?.includes(`P2-${stamp}`), "Z detail returns the stored report with register label");
    const zHtml = await api("GET", `/api/v1/reports/z/${zr.id}?format=html`);
    assert((zHtml.text || "").includes("Z-RAPPORT NR. 1") && (zHtml.text || "").includes(zr.hash) && (zHtml.text || "").includes("Grand total"), "Z-report prints with number, totals and control hash");

    const journal = await api("GET", "/api/v1/compliance/journal?eventType=Z_REPORT&limit=50");
    assert((journal.json?.data || []).length >= zs.length, "every Z-report is mirrored in the electronic journal");

    // ======================= Receipts =======================
    const receipt = await api("GET", `/api/v1/transactions/${s1.json.data.id}/receipt`);
    const html = receipt.text || "";
    assert(receipt.status === 200 && (receipt.headers.get("content-type") || "").includes("text/html"), "receipt copy is served as HTML");
    assert(html.includes("KOPI") && html.includes("Fase To ApS") && html.includes("Kvittering nr.") && html.includes(`P2-${stamp}`), "receipt shows KOPI, company, receipt no. and register");
    assert(html.includes("34,50") && html.includes("Afrunding") && html.includes("Byttepenge"), "receipt shows rounded total, rounding and change (Danish)");
    assert(html.includes("Moms 25%") && html.includes("Moms 0%"), "receipt shows VAT per rate");
    const evilReceipt = await api("GET", `/api/v1/transactions/${s2.json.data.id}/receipt`);
    assert(!(evilReceipt.text || "").includes("<script>alert(1)</script>") && (evilReceipt.text || "").includes("&lt;script&gt;"), "product names are HTML-escaped on receipts (no script injection)");
    const refundReceipt = await api("GET", `/api/v1/transactions/${r1.json.data.id}/receipt`);
    assert((refundReceipt.text || "").includes(`RETUR AF KVITTERING NR. ${s3.json.data.receiptNumber}`), "refund receipt names the original receipt");
    const trainingReceipt = await api("GET", `/api/v1/transactions/${t1.json.data.id}/receipt`);
    assert((trainingReceipt.text || "").includes("TRÆNING") && (trainingReceipt.text || "").includes(`Kvittering nr.`) && (trainingReceipt.text || "").includes(String(t1.json.data.receiptNumber)), "training receipt is marked as not valid and uses the shared receipt number");
    const copies = await api("GET", "/api/v1/compliance/journal?eventType=RECEIPT_COPY&limit=50");
    assert((copies.json?.data || []).some((e) => e.transactionId === s1.json.data.id), "each receipt copy is logged in the journal");

    const mail = await api("POST", `/api/v1/transactions/${s1.json.data.id}/receipt/email`, { email: "Kunde@Example.test" });
    assert(mail.status === 200 && mail.json?.data?.delivered === false, "email receipt endpoint works (not delivered: no transport in tests)", JSON.stringify(mail.json));
    const mailEvent = await api("GET", "/api/v1/compliance/journal?eventType=RECEIPT_EMAIL&limit=10");
    const mailData = JSON.parse(mailEvent.json?.data?.[0]?.data || "{}");
    assert(mailData.recipientDomain === "example.test" && !JSON.stringify(mailData).includes("kunde@"), "email copy is journaled without the customer's address");
    const badMail = await api("POST", `/api/v1/transactions/${s1.json.data.id}/receipt/email`, { email: "not-an-email" });
    assert(badMail.status === 400, "invalid email address is rejected");
    const trainingMail = await api("POST", `/api/v1/transactions/${t1.json.data.id}/receipt/email`, { email: "a@example.test" });
    assert(trainingMail.status === 400, "training receipts cannot be emailed to customers");

    const journalOk = await api("GET", "/api/v1/compliance/journal/verify");
    assert(journalOk.json?.data?.valid === true, "journal chain still intact after reports and receipt copies");

    // ======================= Tenant isolation =======================
    const other = client(await createMerchant(`p2_b_${stamp}@example.test`, { cvr: String(stamp + 3).slice(-8) }));
    assert((await other("GET", `/api/v1/transactions/${s1.json.data.id}/receipt`)).status === 404, "other merchant cannot print this receipt");
    assert((await other("GET", `/api/v1/reports/z/${zr.id}`)).status === 404, "other merchant cannot read this Z-report");
    assert((await other("POST", "/api/v1/reports/z", { deviceId })).status === 404, "other merchant cannot close this register");
    assert((await other("GET", `/api/v1/reports/x?deviceId=${deviceId}`)).status === 404, "other merchant cannot preview this register");

    // ======================= CVR ownership =======================
    // Earlier runs leave merchants with append-only sales/journal rows that cannot be deleted: free the CVR instead.
    await executeQuery(`UPDATE "user" SET cvr = NULL WHERE cvr = '87654321'`);
    const uv = client(await createMerchant(`p2_c_${stamp}@example.test`, { cvr: "87654321", verified: false }));
    const me = await uv("GET", "/api/v1/auth/me");
    assert(me.json?.data?.user?.cvrVerifiedAt == null, "new merchant starts unverified (cvrVerifiedAt exposed to the UI)");
    const uvLive = await uv("POST", "/api/v1/transactions", { lines: [{ productName: "Test", unitPrice: 10, quantity: 1, vatRate: 25 }], payments: [{ paymentMethodCode: "CARD", amount: 10 }] });
    assert(uvLive.status === 403 && /Verify that you own/.test(uvLive.json?.message || ""), "unverified merchant cannot record a live sale", `${uvLive.status} ${uvLive.json?.message}`);
    const uvTraining = await uv("POST", "/api/v1/transactions", { isTraining: true, lines: [{ productName: "Test", unitPrice: 10, quantity: 1, vatRate: 25 }], payments: [{ paymentMethodCode: "CARD", amount: 10 }] });
    assert(uvTraining.status === 201, "unverified merchant can use training mode", `${uvTraining.status} ${uvTraining.json?.message}`);
    const uvSaft = await uv("POST", "/api/v1/compliance/saft-exports", { exportType: "PERIODIC", periodStart: new Date(Date.now() - 86400000).toISOString(), periodEnd: new Date().toISOString() });
    assert(uvSaft.status === 403, "unverified merchant cannot export SAF-T");

    const send = await uv("POST", "/api/v1/auth/cvr-verification/send");
    assert(send.status === 200 && send.json?.data?.sentTo === "c******@danishmerchants.dk" && /^\d{6}$/.test(send.json?.data?.devCode || ""), "code sent to the masked Virk-registered email", JSON.stringify(send.json));
    const resend = await uv("POST", "/api/v1/auth/cvr-verification/send");
    assert(resend.status === 429, "immediate resend is throttled (60s cooldown)");
    const code = send.json?.data?.devCode;
    const wrong = await uv("POST", "/api/v1/auth/cvr-verification/verify", { code: code === "000000" ? "111111" : "000000" });
    assert(wrong.status === 400 && /4 attempt/.test(wrong.json?.message || ""), "wrong code is rejected with attempts left", wrong.json?.message);
    const malformed = await uv("POST", "/api/v1/auth/cvr-verification/verify", { code: "12ab" });
    assert(malformed.status === 400, "malformed code is rejected by validation");
    const right = await uv("POST", "/api/v1/auth/cvr-verification/verify", { code });
    assert(right.status === 200 && right.json?.data?.verified === true, "correct code verifies ownership");
    const meAfter = await uv("GET", "/api/v1/auth/me");
    assert(Boolean(meAfter.json?.data?.user?.cvrVerifiedAt) && meAfter.json?.data?.user?.cvrVerificationMethod === "virk_email", "profile shows verified via Virk email");
    const uvLive2 = await uv("POST", "/api/v1/transactions", { lines: [{ productName: "Test", unitPrice: 10, quantity: 1, vatRate: 25 }], payments: [{ paymentMethodCode: "CARD", amount: 10 }] });
    assert(uvLive2.status === 201, "verified merchant can record live sales", `${uvLive2.status} ${uvLive2.json?.message}`);
    const again = await uv("POST", "/api/v1/auth/cvr-verification/send");
    assert(again.status === 409, "sending a code after verification is rejected (409)");
    const auditLogs = await uv("GET", "/api/v1/compliance/audit-logs?limit=50");
    assert((auditLogs.json?.data || []).some((l) => l.entityType === "cvr_ownership" && l.action === "verify"), "ownership verification is audit-logged");

    const crypto = client(await createMerchant(`p2_d_${stamp}@example.test`, { cvr: "00000000", verified: true }));
    assert((await crypto("POST", "/api/v1/auth/cvr-verification/send")).status === 409, "whitelisted crypto account is already verified");

    // ======================= Admin manual verification =======================
    await executeQuery(`UPDATE "user" SET cvr = NULL WHERE cvr = '12345678'`);
    await createMerchant(`p2_e_${stamp}@example.test`, { cvr: "12345678", verified: false });
    const admin = client(await createMerchant(`p2_admin_${stamp}@example.test`, { cvr: String(stamp + 5).slice(-8), role: "admin" }));
    await provisionTestStaff(`p2_admin_${stamp}@example.test`,"compliance");
    const queue = await admin("GET", "/api/v1/auth/admin/unverified-merchants");
    const pendingRow = (queue.json?.data || []).find((m) => m.cvr === "12345678");
    assert(queue.status === 200 && Boolean(pendingRow), "admin sees merchants awaiting CVR verification");
    const manual = await admin("POST", `/api/v1/auth/admin/merchants/${pendingRow?.id}/verify-cvr`);
    assert(manual.status === 200 && manual.json?.data?.verified === true, "admin can verify a merchant manually");
    const nonAdmin = await api("GET", "/api/v1/auth/admin/unverified-merchants");
    assert(nonAdmin.status === 403, "non-admin cannot access the verification queue");
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== PHASE 2 SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();

/**
 * Frontend contract suite: drives the full merchant journey through HTTP using the exact payloads
 * the Next.js portal sends (frontend/src/lib/api.ts), and asserts every response carries the
 * fields the frontend TypeScript types (frontend/src/types/api.ts) rely on.
 *
 * Run against a disposable database: it creates merchants and fiscal records that the append-only
 * triggers will (correctly) never allow to be deleted.
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";

const PORT = 5058;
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

/** Asserts that `obj` has every listed key (value may be null), mirroring the TS interface. */
function hasKeys(obj, keys, name) {
  const missing = keys.filter((k) => !obj || !(k in obj));
  assert(missing.length === 0, `${name} has frontend fields`, missing.length ? `missing: ${missing.join(", ")}` : "");
}

function client(cookie) {
  return async function call(method, path, body, extraHeaders = {}) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Origin: ORIGIN,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...extraHeaders,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get("content-type") || "";
    const json = type.includes("application/json") ? await res.json().catch(() => null) : null;
    const text = json ? null : await res.text().catch(() => "");
    return { status: res.status, json, text, headers: res.headers };
  };
}

async function createMerchant(email, cvr) {
  const password = "Contract#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Contract Merchant" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Contract ApS', "addressStreet" = 'Testvej', "addressNumber" = '1',
       "postCode" = '2100', city = 'København Ø', "emailVerified" = true,
       "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test' WHERE LOWER(email) = $2;`,
    [cvr, email.toLowerCase()]
  );
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  return res.headers.get("set-cookie");
}

async function run() {
  console.log("=== STARTING FRONTEND CONTRACT SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  const cvr = String(stamp).slice(-8);

  try {
    const cookie = await createMerchant(`contract_${stamp}@example.test`, cvr);
    assert(Boolean(cookie), "merchant can sign in and receives a session cookie");
    const api = client(cookie);
    const anon = client(null);

    // ---------- Auth & profile (AuthContext) ----------
    const session = await api("GET", "/api/auth/get-session");
    assert(session.status === 200 && session.json?.user?.email, "get-session returns the signed-in user");
    const me = await api("GET", "/api/v1/auth/me");
    hasKeys(me.json?.data?.user, ["id", "email", "emailVerified", "cvr", "companyName", "role", "isCryptoOnly"], "GET /auth/me user");
    const upd = await api("PATCH", "/api/v1/auth/me", { name: "Renamed Merchant", mobileNo: "12345678", countryCode: "dk" });
    assert(upd.status === 200 && upd.json?.data?.user?.name === "Renamed Merchant" && upd.json?.data?.user?.countryCode === "DK", "PATCH /auth/me updates profile (country code normalized to DK)", upd.json?.message);
    const lockedField = await api("PATCH", "/api/v1/auth/me", { cvr: "11111111" });
    const meAfter = await api("GET", "/api/v1/auth/me");
    assert(lockedField.status < 500 && meAfter.json?.data?.user?.cvr === cvr, "profile update cannot change CVR");
    const unauth = await anon("GET", "/api/v1/products");
    assert(unauth.status === 401, "protected endpoints return 401 without a session (drives SESSION_EXPIRED_EVENT)");
    const directSignup = await anon("POST", "/api/auth/sign-up/email", { email: `x_${stamp}@example.test`, password: "x".repeat(12), name: "x" });
    assert(directSignup.status === 404, "raw Better Auth sign-up is blocked (must use /signup-merchant)");

    // ---------- Accounting (Taxes & Accounts page) ----------
    const taxes = await api("GET", "/api/v1/taxes");
    assert(Array.isArray(taxes.json?.data), "taxes list is an array");
    const tax = await api("POST", "/api/v1/taxes", { name: `Moms ${stamp}`, code: "M25", rate: "25", isDefault: false, isActive: true });
    assert(tax.status === 201 || tax.status === 200, "create tax", tax.json?.message);
    hasKeys(tax.json?.data, ["id", "name", "code", "rate", "isDefault", "isActive"], "TaxRate");
    const acct = await api("POST", "/api/v1/revenue-accounts", { code: `R${String(stamp).slice(-5)}`, name: "Café salg", isDefault: false, isActive: true });
    assert(acct.status === 201 || acct.status === 200, "create revenue account", acct.json?.message);
    hasKeys(acct.json?.data, ["id", "code", "name", "isDefault", "isActive"], "RevenueAccount");

    // ---------- Catalog (Categories & Products pages) ----------
    const cat = await api("POST", "/api/v1/categories", { name: `Drikke ${stamp}`, icon: "☕", sequence: 1, isActive: true });
    assert(cat.status === 201 || cat.status === 200, "create category", cat.json?.message);
    hasKeys(cat.json?.data, ["id", "name", "slug", "sequence", "isActive"], "ProductCategory");
    const catId = cat.json?.data?.id;

    const prod = await api("POST", "/api/v1/products", {
      barcode: `57${String(stamp).slice(-10)}`,
      name: "Cafe Latte",
      unit: "pcs",
      salePrice: "42,30",
      purchasePrice: "9,50",
      categoryId: catId,
      taxId: tax.json?.data?.id,
      revenueAccountId: acct.json?.data?.id,
      isTaxInclusive: true,
      isStarred: true,
      isActive: true,
    });
    assert(prod.status === 201 || prod.status === 200, "create product with Danish decimal input", prod.json?.message);
    hasKeys(
      prod.json?.data,
      ["id", "barcode", "name", "unit", "salePrice", "purchasePrice", "taxRate", "isTaxInclusive", "categoryId", "netPrice", "grossPrice", "grossMarginPct", "isLowMargin", "version", "createdAt", "updatedAt"],
      "Product"
    );
    assert(prod.json?.data?.salePrice === 42.3, "Danish '42,30' parsed to 42.30", String(prod.json?.data?.salePrice));
    const productId = prod.json?.data?.id;

    const list = await api("GET", "/api/v1/products?limit=50&page=1&sortBy=sequence&sortDir=asc");
    hasKeys(list.json?.data, ["items", "pagination", "summary", "categoryCounts"], "ProductListResponse");
    hasKeys(list.json?.data?.pagination, ["page", "limit", "total", "totalPages"], "PaginationMeta");
    hasKeys(list.json?.data?.summary, ["totalActiveItems", "avgGrossMargin", "starredCount", "quickKeyLimit"], "ProductListSummary");

    const fresh = await api("PATCH", `/api/v1/products/${productId}`, { salePrice: "1.000", version: prod.json?.data?.version });
    assert(fresh.status === 200 && fresh.json?.data?.salePrice === 1000, "Danish thousands '1.000' = 1000 DKK", String(fresh.json?.data?.salePrice));
    // The version from before that edit. Not a fixed number: the first product in an empty database has version 1.
    const stale = await api("PATCH", `/api/v1/products/${productId}`, { salePrice: "45", version: prod.json?.data?.version });
    assert(stale.status === 409, "stale product version is rejected with 409 (UI offers Refresh)", String(stale.status));
    const back = await api("PATCH", `/api/v1/products/${productId}`, { salePrice: "42,30", version: fresh.json?.data?.version });
    assert(back.status === 200, "price restored");

    const history = await api("GET", `/api/v1/products/${productId}/price-history`);
    assert(Array.isArray(history.json?.data) && history.json.data.length >= 2, "price history recorded");
    hasKeys(history.json?.data?.[0], ["id", "productId", "validFrom", "validTo", "priceExVat", "priceInclVat"], "ProductPriceHistoryItem");
    const delta = await api("GET", "/api/v1/products/sync?sinceVersion=0&limit=200");
    hasKeys(delta.json?.data, ["items", "sinceVersion", "latestVersion", "hasMore"], "ProductSyncDeltaResponse");

    // ---------- Operations (Branches & Shifts page) ----------
    const br = await api("POST", "/api/v1/branches", { name: `Nørrebro ${stamp}`, addressStreet: "Jagtvej 1", addressPostal: "2200", addressCity: "København N", timeZone: "Europe/Copenhagen", active: true });
    assert(br.status === 201 || br.status === 200, "create branch", br.json?.message);
    hasKeys(br.json?.data, ["id", "merchantId", "name", "timeZone", "active", "createdAt", "updatedAt"], "Branch");
    const branchId = br.json?.data?.id;

    const hb = await api("POST", "/api/v1/registers/heartbeat", {
      branchId, terminalId: `T-${stamp}`, name: "Kasse 1", model: "Sunmi T2", serialNumber: null, status: "online", lastSyncedVersion: 0, pendingQueueCount: 0,
    });
    assert(hb.status === 200 || hb.status === 201, "register heartbeat", hb.json?.message);
    const regs = await api("GET", "/api/v1/registers/sync-status");
    hasKeys(regs.json?.data, ["totalRegisters", "syncedRegisters", "syncRatePct", "queuedChanges", "latestCatalogVersion", "registers"], "RegisterSyncStatus");
    const register = regs.json?.data?.registers?.find((r) => r.terminalId === `T-${stamp}`);
    hasKeys(register, ["id", "name", "terminalId", "saftVersion", "status", "lastSyncedVersion", "pendingQueueCount", "lastHeartbeatAt"], "PosRegister");
    const deviceId = register?.id;

    // ---------- Staff (Staff & Roles page) ----------
    const role = await api("POST", "/api/v1/staff/roles", { name: `kasserer_${stamp}`, permissionsBlob: JSON.stringify({ sale: true, refund: true, discount: false, shiftClose: true }) });
    assert(role.status === 201 || role.status === 200, "create role", role.json?.message);
    hasKeys(role.json?.data, ["id", "name", "permissionsBlob"], "PosRole");
    const noRefundRole = await api("POST", "/api/v1/staff/roles", { name: `trainee_${stamp}`, permissionsBlob: "{}" });
    const staff = await api("POST", "/api/v1/staff", { username: `anna${stamp}`, password: "4826", branchId, roleId: role.json?.data?.id, active: true });
    assert(staff.status === 201 || staff.status === 200, "create staff account", staff.json?.message);
    hasKeys(staff.json?.data, ["id", "username", "active", "roleId", "branchId", "lockedUntil"], "PosStaffAccount");
    assert(!("passwordHash" in (staff.json?.data || {})), "staff response never exposes passwordHash");
    const trainee = await api("POST", "/api/v1/staff", { username: `bo${stamp}`, password: "3816", branchId, roleId: noRefundRole.json?.data?.id, active: true });

    const login = await api("POST", "/api/v1/staff/sessions/login", { username: `anna${stamp}`, password: "4826", deviceId });
    assert(login.status === 200 || login.status === 201, "staff PIN login", login.json?.message);
    hasKeys(login.json?.data?.session, ["id", "staffUserId", "loginTime"], "PosStaffSession");
    const staffSessionId = login.json?.data?.session?.id;
    const sessions = await api("GET", "/api/v1/staff/sessions?activeOnly=true");
    assert(sessions.json?.data?.some((s) => s.id === staffSessionId && s.username === `anna${stamp}`), "active sessions list includes username");

    // lockout: 5 wrong PINs for the trainee
    for (let i = 0; i < 5; i++) {
      await api("POST", "/api/v1/staff/sessions/login", { username: `bo${stamp}`, password: "0000", deviceId });
    }
    const locked = await api("POST", "/api/v1/staff/sessions/login", { username: `bo${stamp}`, password: "3816", deviceId });
    assert(locked.status === 423 || locked.status === 429 || locked.status === 401 || locked.status === 403, "correct PIN refused while locked", String(locked.status));
    const staffList = await api("GET", "/api/v1/staff");
    const lockedRow = staffList.json?.data?.find((s) => s.id === trainee.json?.data?.id);
    assert(Boolean(lockedRow?.lockedUntil), "staff list exposes lockedUntil for the UI badge");
    const unlock = await api("PATCH", `/api/v1/staff/${trainee.json?.data?.id}`, { password: "2690" });
    assert(unlock.status === 200 && !unlock.json?.data?.lockedUntil, "PIN reset clears the lockout");

    // ---------- Shifts ----------
    const methods = await api("GET", "/api/v1/payment-methods");
    hasKeys(methods.json?.data?.[0], ["id", "code", "description", "isDigital", "isActive"], "PaymentMethod");
    const cash = methods.json?.data?.find((m) => !m.isDigital);
    const card = methods.json?.data?.find((m) => m.isDigital);
    assert(Boolean(cash && card), "default CASH and digital payment methods exist");

    const shift = await api("POST", "/api/v1/shifts/open", { branchId, staffUserId: staff.json?.data?.id, deviceId, openingFloat: 500 });
    assert(shift.status === 201 || shift.status === 200, "open shift", shift.json?.message);
    hasKeys(shift.json?.data, ["id", "startTime", "openingFloat"], "CashDrawerShift");
    const shiftId = shift.json?.data?.id;
    const dupShift = await api("POST", "/api/v1/shifts/open", { branchId, deviceId, openingFloat: 100 });
    assert(dupShift.status === 409, "second open shift on same register is rejected (409)");

    // ---------- Payments & Ledger page ----------
    const clientTransactionId = `ctx-${stamp}-sale1`;
    const salePayload = {
      clientTransactionId,
      branchId, shiftId, staffUserId: staff.json?.data?.id, deviceId, staffSessionId,
      customerReference: "Bord 4", isTraining: false,
      lines: [{ productId, quantity: 1 }],
      payments: [{ paymentMethodCode: cash.code, amount: 50 }],
    };
    const sale = await api("POST", "/api/v1/transactions", salePayload);
    assert(sale.status === 201, "cash sale recorded (201)", sale.json?.message);
    hasKeys(
      sale.json?.data,
      ["id", "receiptNumber", "transactionDatetime", "netAmount", "totalVatAmount", "grossAmount", "rounding", "amountDue", "clientTransactionId", "status", "isTraining", "lines", "payments"],
      "PosTransaction"
    );
    assert(sale.json?.data?.grossAmount === 42.3 && sale.json?.data?.amountDue === 42.5 && sale.json?.data?.rounding === 0.2,
      "42,30 cash sale is rounded to 42,50 (rounding 0,20)", JSON.stringify({ g: sale.json?.data?.grossAmount, d: sale.json?.data?.amountDue, r: sale.json?.data?.rounding }));
    const change = sale.json?.data?.payments?.find((p) => p.isChange);
    assert(change && Math.abs(Math.abs(change.amount) - 7.5) < 0.001, "change returned = 50 - 42,50 = 7,50", JSON.stringify(sale.json?.data?.payments));

    const replay = await api("POST", "/api/v1/transactions", salePayload);
    assert(replay.status === 200 && replay.json?.data?.id === sale.json?.data?.id && replay.json?.data?.idempotentReplay === true,
      "retried submit returns the same receipt (idempotentReplay)", `${replay.status}`);

    const headerKey = await api("POST", "/api/v1/transactions", { ...salePayload, clientTransactionId: undefined }, { "Idempotency-Key": `hdr-${stamp}-1` });
    const headerReplay = await api("POST", "/api/v1/transactions", { ...salePayload, clientTransactionId: undefined }, { "Idempotency-Key": `hdr-${stamp}-1` });
    assert(headerKey.status === 201 && headerReplay.status === 200 && headerReplay.json?.data?.id === headerKey.json?.data?.id, "Idempotency-Key header also deduplicates");

    const short = await api("POST", "/api/v1/transactions", { ...salePayload, clientTransactionId: `ctx-${stamp}-short`, payments: [{ paymentMethodCode: cash.code, amount: 42 }] });
    assert(short.status === 400, "under-tendered sale is rejected by the server (400)", String(short.status));

    const cardSale = await api("POST", "/api/v1/transactions", { ...salePayload, clientTransactionId: `ctx-${stamp}-card`, payments: [{ paymentMethodCode: card.code, amount: 42.3 }] });
    assert(cardSale.status === 201 && cardSale.json?.data?.rounding === 0, "card sale is not cash-rounded");

    const vatOverride = await api("POST", "/api/v1/transactions", { ...salePayload, clientTransactionId: `ctx-${stamp}-vat`, lines: [{ productId, quantity: 1, vatRate: 0 }] });
    assert(vatOverride.status === 400, "VAT override on catalog product is rejected (400)");

    const training = await api("POST", "/api/v1/transactions", { ...salePayload, clientTransactionId: `ctx-${stamp}-train`, isTraining: true });
    assert(training.status === 201 && training.json?.data?.isTraining === true, "training sale recorded");

    const txList = await api("GET", `/api/v1/transactions?limit=50&page=1&branchId=${branchId}`);
    hasKeys(txList.json?.data, ["items", "pagination", "summary"], "TransactionListResponse");
    hasKeys(txList.json?.data?.summary, ["transactionCount", "totalNetAmount", "totalVatAmount", "totalGrossAmount"], "TransactionListResponse.summary");
    assert(typeof txList.json?.data?.summary?.totalGrossAmount === "number", "list totals are numbers (bigint sums converted)");

    const detail = await api("GET", `/api/v1/transactions/${sale.json?.data?.id}`);
    hasKeys(detail.json?.data?.lines?.[0], ["id", "sequenceNo", "productName", "quantity", "unitPriceExVat", "lineDiscount", "lineNetAmount", "lineVatRate", "lineVatAmount", "lineGrossAmount"], "PosTransactionLine");
    hasKeys(detail.json?.data?.payments?.[0], ["id", "paymentMethodId", "amount", "currency", "isChange"], "PosTransactionPayment");

    const refund = await api("POST", `/api/v1/transactions/${sale.json?.data?.id}/refund`, { reason: "Kunde retur" });
    assert(refund.status === 201 || refund.status === 200, "refund receipt created", refund.json?.message);
    assert(refund.json?.data?.originalTransactionId === sale.json?.data?.id && refund.json?.data?.grossAmount === -42.3 && refund.json?.data?.rounding === -0.2,
      "refund negates gross and rounding and links the original", JSON.stringify({ g: refund.json?.data?.grossAmount, r: refund.json?.data?.rounding }));
    const refundAgain = await api("POST", `/api/v1/transactions/${sale.json?.data?.id}/refund`, { reason: "dup" });
    assert(refundAgain.status === 409 || refundAgain.status === 400, "second refund of same receipt is rejected", String(refundAgain.status));
    const original = await api("GET", `/api/v1/transactions/${sale.json?.data?.id}`);
    assert(original.json?.data?.status === "refunded", "original receipt status becomes refunded");

    // ---------- Close shift ----------
    const close = await api("POST", `/api/v1/shifts/${shiftId}/close`, { closingCashCounted: 500 });
    assert(close.status === 200, "close shift", close.json?.message);
    hasKeys(close.json?.data, ["closingCashCounted", "cashDifference", "endTime"], "closed CashDrawerShift");
    assert(typeof close.json?.data?.cashDifference === "number", "cash difference is numeric", JSON.stringify(close.json?.data));
    const afterClose = await api("POST", "/api/v1/transactions", { ...salePayload, clientTransactionId: `ctx-${stamp}-closed` });
    assert(afterClose.status === 409, "sale on a closed shift is rejected (409)");

    // ---------- Payment method protection ----------
    const pmChange = await api("PATCH", `/api/v1/payment-methods/${cash.id}`, { isDigital: true });
    assert(pmChange.status === 409, "changing type of a used payment method is rejected (409)");
    const pmDesc = await api("PATCH", `/api/v1/payment-methods/${cash.id}`, { description: "Kontant" });
    assert(pmDesc.status === 200, "description of a used payment method can still change");

    // ---------- Compliance page ----------
    const journal = await api("GET", "/api/v1/compliance/journal?limit=50");
    assert(Array.isArray(journal.json?.data) && journal.json.data.length > 0, "journal has events");
    hasKeys(journal.json?.data?.[0], ["id", "eventType", "eventDatetime", "data", "chainSeq", "prevHash", "hash"], "ElectronicJournalEvent");
    const types = new Set(journal.json?.data?.map((e) => e.eventType));
    for (const t of ["SALE", "REFUND", "TRAINING_SALE", "SHIFT_OPEN", "SHIFT_CLOSE", "STAFF_LOGIN"]) {
      assert(types.has(t), `journal contains ${t}`);
    }
    const verify = await api("GET", "/api/v1/compliance/journal/verify");
    hasKeys(verify.json?.data, ["valid", "checkedEvents", "legacyUnchainedEvents"], "JournalVerifyResult");
    assert(verify.json?.data?.valid === true && verify.json?.data?.checkedEvents > 0, "journal chain verifies as intact");

    const saft = await api("POST", "/api/v1/compliance/saft-exports", {
      branchId: null, exportType: "PERIODIC",
      periodStart: new Date(Date.now() - 86400000).toISOString(),
      periodEnd: new Date(Date.now() + 86400000).toISOString(),
    });
    assert(saft.status === 201 || saft.status === 200, "generate SAF-T export", saft.json?.message);
    hasKeys(saft.json?.data, ["id", "exportType", "saftVersion", "periodStart", "periodEnd", "generatedAt", "fileHash", "summaryJson"], "SaftExportRecord");
    hasKeys(saft.json?.data?.summaryJson, ["transactionCount", "netAmount", "vatAmount", "grossAmount"], "SaftExportRecord.summaryJson");
    const dl = await api("GET", `/api/v1/compliance/saft-exports/${saft.json?.data?.id}/download`);
    assert(dl.status === 200 && (dl.headers.get("content-type") || "").includes("xml") && /attachment; filename=/.test(dl.headers.get("content-disposition") || ""),
      "SAF-T XML download has XML content type and attachment filename");
    assert(
      (dl.text || "").includes("<auditfile xmlns=\"urn:StandardAuditFile-Taxation-CashRegister:DK\">") && (dl.text || "").includes("<roundingAmnt>"),
      "SAF-T XML is the Danish cash register format and includes cash rounding"
    );

    const audit = await api("GET", "/api/v1/compliance/audit-logs?limit=200");
    hasKeys(audit.json?.data?.[0], ["id", "entityType", "entityId", "action", "changeDatetime", "oldValues", "newValues"], "ConfigAuditLog");
    assert(!(JSON.stringify(audit.json?.data || []).includes("passwordHash")), "audit log never contains password hashes");

    const outbound = await api("GET", "/api/v1/sync/outbound?status=pending&limit=100");
    hasKeys(outbound.json?.data?.[0], ["id", "entityType", "entityId", "operation", "payload", "status", "createdAt"], "OutboundSyncItem");
    const ack = await api("POST", "/api/v1/sync/outbound/ack", { syncIds: outbound.json?.data?.slice(0, 2).map((o) => o.id) });
    hasKeys(ack.json?.data, ["acknowledgedCount", "ids"], "ack response");

    // ---------- Deletion rules surfaced by the UI ----------
    const delBranch = await api("DELETE", `/api/v1/branches/${branchId}`);
    assert(delBranch.status === 409, "branch with fiscal history cannot be deleted (409)");
    const delReg = await api("DELETE", `/api/v1/registers/${deviceId}`);
    assert(delReg.status === 409, "register with fiscal history cannot be deleted (409)");
    const noDelete = await api("DELETE", `/api/v1/products/${productId}?hard=true`);
    assert(noDelete.status === 404, "products cannot be deleted (no DELETE route)", String(noDelete.status));
    const deactivated = await api("PATCH", `/api/v1/products/${productId}`, { isActive: false });
    assert(deactivated.status === 200 && deactivated.json?.data?.isActive === false, "a product is retired by deactivating it");
    const inactiveSync = await api("GET", `/api/v1/products/sync?sinceVersion=0&limit=500`);
    assert(inactiveSync.json?.data?.items?.some((p) => p.id === productId && p.isActive === false && !p.deletedAt), "deactivation reaches POS sync delta");
    const delCat = await api("DELETE", `/api/v1/categories/${catId}`);
    assert(delCat.status === 409, "a category that still holds products cannot be deleted", JSON.stringify(delCat.json));
    const verifyAgain = await api("GET", "/api/v1/compliance/journal/verify");
    assert(verifyAgain.json?.data?.valid === true, "journal still intact after all operations");

    // ---------- Tenant isolation ----------
    const otherCookie = await createMerchant(`contract_other_${stamp}@example.test`, String(stamp + 7).slice(-8));
    const other = client(otherCookie);
    const peek = await other("GET", `/api/v1/transactions/${sale.json?.data?.id}`);
    assert(peek.status === 404, "another merchant cannot read this merchant's receipt (404)");
    const otherJournal = await other("GET", "/api/v1/compliance/journal?limit=50");
    assert(!(otherJournal.json?.data || []).some((e) => e.transactionId === sale.json?.data?.id), "journal is tenant-isolated");
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== CONTRACT SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();

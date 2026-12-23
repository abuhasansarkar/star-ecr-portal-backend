/**
 * Audit coverage (item 28): every endpoint that changes data either writes a row to the activity
 * log (config_audit_logs) or is listed below with the reason it does not.
 *
 * 1. Static: reads src/routes and fails when a POST/PUT/PATCH/DELETE route is in neither list
 *    (so a new endpoint cannot ship without a decision), or when a list names a route that is gone.
 * 2. Live: calls every audited endpoint for real and fails unless it answers 2xx and adds a row with
 *    the expected entity type. Nothing is skipped silently.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import {provisionTestStaff} from "./helpers/platform.js";
import { auth } from "../src/config/auth.js";

const PORT = 5090;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = "http://localhost:3000";
const ROUTES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/routes");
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

/** Every change endpoint → the entity type its audit row carries. */
const AUDITED = {
  "PATCH /auth/me": "merchant_profile",
  "POST /auth/crypto-whitelist": "crypto_whitelist",
  "PATCH /auth/crypto-whitelist/:id": "crypto_whitelist",
  "DELETE /auth/crypto-whitelist/:id": "crypto_whitelist",
  "POST /auth/admin/merchants/:id/verify-cvr": "cvr_ownership",
  "POST /auth/cvr-verification/verify": "cvr_ownership",
  "POST /auth/admin/merchants/:id/release-cvr": "cvr_ownership",
  "POST /billing/plan": "subscription",
  "POST /billing/cancel": "subscription",
  "POST /billing/resume": "subscription",
  "POST /billing/admin/invoices/:id/mark-paid": "billing_invoice",
  "POST /branches": "branch",
  "PATCH /branches/:id": "branch",
  "DELETE /branches/:id": "branch",
  "POST /categories": "category",
  "PATCH /categories/:id": "category",
  "DELETE /categories/:id": "category",
  "POST /categories/:id/products": "product",
  "POST /products": "product",
  "PATCH /products/:id": "product",
  "POST /products/bulk-update": "product",
  "POST /products/import": "product",
  "POST /products/seed-demo": "product",
  "POST /products/undo": "product",
  "PUT /products/:id/links": "product_links",
  "POST /taxes": "tax",
  "PATCH /taxes/:id": "tax",
  "POST /revenue-accounts": "revenue_account",
  "PATCH /revenue-accounts/:id": "revenue_account",
  "POST /payment-methods": "payment_method",
  "PATCH /payment-methods/:id": "payment_method",
  "PATCH /registers/:id": "pos_register",
  "DELETE /registers/:id": "pos_register",
  "POST /devices/pairing-codes": "pos_pairing_code",
  "DELETE /devices/pairing-codes/:id": "pos_pairing_code",
  "POST /devices/pair": "pos_device",
  "POST /devices/:id/revoke": "pos_device",
  "POST /staff": "pos_staff_account",
  "PATCH /staff/:id": "pos_staff_account",
  "POST /staff/roles": "pos_role",
  "PATCH /staff/roles/:id": "pos_role",
  "PATCH /inventory/:productId": "product_stock_settings",
  "PATCH /inventory/bulk": "product_stock_settings",
  "POST /inventory/:productId/movements": "stock_movement",
  "POST /customers": "customer",
  "PATCH /customers/:id": "customer",
  "DELETE /customers/:id": "customer",
  "POST /customers/:id/points": "customer_points",
  "PUT /loyalty/settings": "loyalty_settings",
  "PATCH /settings/merchant": "merchant_settings",
  "POST /team/invitations": "team_invitation",
  "POST /team/invitations/:id/revoke": "team_invitation",
  "POST /team/invitations/accept": "team_member",
  "PATCH /team/members/:id": "team_member",
  "PATCH /team/members/:id/role": "team_member",
  "POST /team/members/:id/remove": "team_member",
  "POST /accounting/e-conomic/disconnect": "accounting_connection",
  "PUT /accounting/e-conomic/mapping": "accounting_mapping",
  "POST /accounting/e-conomic/z-reports/:id/send": "accounting_delivery",
  "PUT /accounting/e-conomic/settings": "accounting_settings",
  "POST /accounting/e-conomic/z-reports/:id/resolve-period": "accounting_delivery",
  "POST /accounting/e-conomic/inventory-days/:date/send": "accounting_delivery",
  "POST /accounting/e-conomic/inventory-days/:date/resolve-period": "accounting_delivery",
  "POST /accounting/e-conomic/deliveries/:id/reverse": "accounting_delivery",
  "POST /accounting/e-conomic/deliveries/:id/delete-draft": "accounting_delivery",
  "POST /accounting/dinero/organization": "accounting_connection",
  "POST /accounting/dinero/disconnect": "accounting_connection",
  "PUT /accounting/dinero/mapping": "accounting_mapping",
  "POST /accounting/dinero/z-reports/:id/send": "accounting_delivery",
  "POST /accounting/dinero/z-reports/:id/confirm": "accounting_delivery",
  "PUT /accounting/dinero/settings": "accounting_settings",
  "POST /accounting/dinero/z-reports/:id/resolve-period": "accounting_delivery",
  "POST /accounting/dinero/inventory-days/:date/send": "accounting_delivery",
  "POST /accounting/dinero/inventory-days/:date/resolve-period": "accounting_delivery",
  "POST /accounting/dinero/deliveries/:id/reverse": "accounting_delivery",
  "POST /accounting/dinero/deliveries/:id/delete-draft": "accounting_delivery",
  "POST /accounting/dinero/deliveries/:id/confirm": "accounting_delivery",
};

/** Audited, but not called here: the reason, and where it is tested. */
const NOT_RUN_HERE = {
  "POST /auth/cvr-verification/verify": "needs the code from the email (phase2.test.js)",
  "POST /auth/admin/merchants/:id/release-cvr": "needs an unverified merchant that is not the caller (review6.test.js)",
  "POST /billing/admin/invoices/:id/mark-paid": "needs an issued, overdue invoice (production.test.js)",
  "POST /accounting/e-conomic/disconnect": "needs a connected e-conomic agreement (accounting.test.js)",
  "PUT /accounting/e-conomic/mapping": "needs a connected e-conomic agreement (accounting.test.js)",
  "POST /accounting/e-conomic/z-reports/:id/send": "needs a connected e-conomic agreement (accounting.test.js)",
  "PUT /accounting/e-conomic/settings": "needs a connected e-conomic agreement (accounting.test.js)",
  "POST /accounting/e-conomic/z-reports/:id/resolve-period": "needs a Z-report in a closed e-conomic period (accounting.test.js)",
  "POST /accounting/e-conomic/inventory-days/:date/send": "needs a connected e-conomic agreement and stock adjustments (accounting.test.js)",
  "POST /accounting/e-conomic/inventory-days/:date/resolve-period": "needs stock adjustments in a closed e-conomic period (accounting.test.js)",
  "POST /accounting/e-conomic/deliveries/:id/reverse": "needs a voucher booked in e-conomic (accounting.test.js)",
  "POST /accounting/e-conomic/deliveries/:id/delete-draft": "needs a draft voucher in e-conomic (accounting.test.js)",
  "POST /accounting/dinero/organization": "needs a Visma login with several companies (accounting-dinero.test.js)",
  "POST /accounting/dinero/disconnect": "needs a connected Dinero company (accounting-dinero.test.js)",
  "PUT /accounting/dinero/mapping": "needs a connected Dinero company (accounting-dinero.test.js)",
  "POST /accounting/dinero/z-reports/:id/send": "needs a connected Dinero company (accounting-dinero.test.js)",
  "POST /accounting/dinero/z-reports/:id/confirm": "needs a Z-report whose arrival in Dinero is uncertain (accounting-dinero.test.js)",
  "PUT /accounting/dinero/settings": "needs a connected Dinero company (accounting-dinero.test.js)",
  "POST /accounting/dinero/z-reports/:id/resolve-period": "needs a Z-report in an accounting year Dinero refuses (accounting-dinero.test.js)",
  "POST /accounting/dinero/inventory-days/:date/send": "needs a connected Dinero company and stock adjustments (accounting-dinero.test.js)",
  "POST /accounting/dinero/inventory-days/:date/resolve-period": "needs stock adjustments in an accounting year Dinero refuses (accounting-dinero.test.js)",
  "POST /accounting/dinero/deliveries/:id/reverse": "needs a voucher booked in Dinero (accounting-dinero.test.js)",
  "POST /accounting/dinero/deliveries/:id/delete-draft": "needs a draft voucher in Dinero (accounting-dinero.test.js)",
  "POST /accounting/dinero/deliveries/:id/confirm": "needs a voucher whose arrival in Dinero is uncertain (accounting-dinero.test.js)",
};

/** Change endpoints that are deliberately not in the activity log, and why. */
const EXEMPT = {
  "POST /auth/signup-merchant": "creates the account itself",
  "POST /auth/complete-google-onboarding": "part of creating the account (company details from CVR)",
  "POST /auth/otp/send": "sends a one-time code; changes no setup",
  "POST /auth/otp/verify": "email verification of the account",
  "POST /auth/otp/verify-reset-code": "password reset step",
  "POST /auth/password/reset-with-otp": "password reset (security event, not configuration)",
  "POST /auth/cvr-verification/send": "sends a code; the verification itself is audited",
  "POST /accounting/e-conomic/connect": "only opens e-conomic; the finished connection is audited (accounting_connection)",
  "POST /accounting/dinero/connect": "only opens Visma's sign-in; the finished connection is audited (accounting_connection)",
  "POST /notifications/:id/read": "marks the user's own alert as read",
  "POST /notifications/read-all": "marks the user's own alerts as read",
  "POST /settings/merchant/test-email": "sends a test email; changes nothing",
  "POST /registers/heartbeat": "till status ping",
  "POST /devices/logs": "diagnostic log lines from a till; changes no settings",
  "POST /sync/outbound/ack": "delivery receipts from a till",
  "POST /staff/sessions/login": "cashier login: STAFF_LOGIN in the electronic journal",
  "POST /staff/sessions/logout": "cashier logout: STAFF_LOGOUT in the electronic journal",
  "POST /shifts/open": "fiscal record in the electronic journal",
  "POST /shifts/:id/close": "fiscal record in the electronic journal",
  "POST /shifts/:id/cash-movements": "cash in/out: append-only cash_movements, CASH_IN / CASH_OUT in the electronic journal",
  "POST /transactions": "sale: fiscal record in the hash-chained journal",
  "POST /transactions/:id/refund": "refund: fiscal record in the hash-chained journal",
  "POST /transactions/:id/receipt/email": "sends a receipt copy; changes nothing",
  "POST /reports/z": "Z report: fiscal record with its own hash chain",
  "POST /payments/intents": "card payment: recorded with its own status history",
  "POST /payments/intents/:id/cancel": "card payment: recorded with its own status history",
  "POST /skat/certificates": "till certificate: CERTIFICATE_REGISTERED / CERTIFICATE_ROTATED in skat_fiscal_audit_logs",
  "POST /skat/transactions": "receipt signed on the till: append-only fiscal record",
  "POST /skat/journal-events": "event signed on the till: append-only fiscal record",
  "POST /skat/z-reports": "Z-report signed on the till: append-only fiscal record",
  "POST /compliance/saft-exports": "the export list records who generated which file and its SHA-256",
  "DELETE /taxes/:id": "refused with 405 (VAT rates are create-only)",
  "DELETE /revenue-accounts/:id": "refused with 405 (revenue accounts are create-only)",
};

/** All POST/PUT/PATCH/DELETE routes, as "METHOD /mount/path", read from the route files. */
function changeRoutes() {
  const index = fs.readFileSync(path.join(ROUTES_DIR, "index.js"), "utf8");
  const mounts = Object.fromEntries([...index.matchAll(/router\.use\("([^"]+)",\s*(\w+)\)/g)].map((m) => [m[2], m[1]]));
  const files = Object.fromEntries([...index.matchAll(/import (\w+) from "\.\/([\w.]+)"/g)].map((m) => [m[1], m[2]]));
  const routes = [];
  for (const [name, file] of Object.entries(files)) {
    if (!mounts[name]) continue;
    const src = fs.readFileSync(path.join(ROUTES_DIR, file), "utf8");
    for (const m of src.matchAll(/router\.(post|put|patch|delete)\(\s*["']([^"']+)["']/g)) {
      routes.push(`${m[1].toUpperCase()} ${mounts[name]}${m[2] === "/" ? "" : m[2]}`);
    }
    if (/router\s*\.route\(/.test(src)) throw new Error(`${file} uses router.route(); teach this test to read it`);
  }
  return routes;
}

function client(cookie) {
  return async function call(method, urlPath, body) {
    const isForm = typeof FormData !== "undefined" && body instanceof FormData;
    const res = await fetch(`${BASE}/api/v1${urlPath}`, {
      method,
      headers: {
        Accept: "application/json",
        Origin: ORIGIN,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body !== undefined && !isForm ? { "Content-Type": "application/json" } : {}),
      },
      body: body === undefined ? undefined : isForm ? body : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
}

async function signIn(email, password) {
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  return res.headers.get("set-cookie");
}

async function createMerchant(email, cvr, { role = "merchant", verified = true } = {}) {
  const password = "AuditTest#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Audit Tester" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Revision ApS', "addressStreet" = 'Torvet', "addressNumber" = '1',
       "postCode" = '8000', city = 'Aarhus C', "emailVerified" = true, role = $2,
       "cvrVerifiedAt" = CASE WHEN $4 THEN NOW() ELSE NULL END, "cvrVerificationMethod" = CASE WHEN $4 THEN 'test' ELSE NULL END
     WHERE LOWER(email) = $3`,
    [cvr, role, email.toLowerCase(), verified]
  );
  const [row] = (await executeQuery(`SELECT id FROM "user" WHERE LOWER(email) = $1`, [email.toLowerCase()])).rows;
  return { id: row.id, cookie: await signIn(email, password) };
}

const auditCount = async (merchantId, entityType) =>
  (await executeQuery(`SELECT COUNT(*)::int AS n FROM config_audit_logs WHERE merchant_id = $1 AND entity_type = $2`, [merchantId, entityType])).rows[0].n;

async function run() {
  console.log("=== STARTING AUDIT COVERAGE TEST ===\n");

  // ---------------------------------------------------------------- 1. static
  const routes = changeRoutes();
  const unclassified = routes.filter((r) => !(r in AUDITED) && !(r in EXEMPT));
  assert(unclassified.length === 0, `every change endpoint (${routes.length}) is audited or exempt with a reason`, `add to AUDITED or EXEMPT: ${JSON.stringify(unclassified)}`);
  const both = routes.filter((r) => r in AUDITED && r in EXEMPT);
  assert(both.length === 0, "no endpoint is both audited and exempt", JSON.stringify(both));
  const stale = [...Object.keys(AUDITED), ...Object.keys(EXEMPT)].filter((r) => !routes.includes(r));
  assert(stale.length === 0, "the lists name only routes that exist", JSON.stringify(stale));

  // ---------------------------------------------------------------- 2. live
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  const ran = new Set();

  /** Runs one audited endpoint and checks that it added an audit row of the expected type. */
  async function check(key, call, { merchantId, expectStatus } = {}) {
    const entityType = AUDITED[key];
    if (!entityType) throw new Error(`${key} is not in AUDITED`);
    ran.add(key);
    const before = await auditCount(merchantId, entityType);
    const res = await call();
    const okStatus = expectStatus ? res.status === expectStatus : res.status >= 200 && res.status < 300;
    const after = await auditCount(merchantId, entityType);
    assert(okStatus && after > before, `${key} writes a ${entityType} entry`, JSON.stringify([res.status, res.json?.message, res.json?.errors, before, after]));
    return res;
  }

  try {
    const owner = await createMerchant(`audit_${stamp}@example.test`, String(stamp + 41).slice(-8));
    const api = client(owner.cookie);
    const own = { merchantId: owner.id };

    // Catalog. Demo data first: it only seeds an empty catalog.
    await check("POST /products/seed-demo", () => api("POST", "/products/seed-demo"), own);
    const tax = await check("POST /taxes", () => api("POST", "/taxes", { name: `Moms ${stamp}`, code: `A${String(stamp).slice(-6)}`, rate: "25", isDefault: false, isActive: true }), own);
    await check("PATCH /taxes/:id", () => api("PATCH", `/taxes/${tax.json.data.id}`, { isDefault: true }), own);
    const acct = await check("POST /revenue-accounts", () => api("POST", "/revenue-accounts", { code: `R${String(stamp).slice(-6)}`, name: "Salg", isDefault: false, isActive: true }), own);
    await check("PATCH /revenue-accounts/:id", () => api("PATCH", `/revenue-accounts/${acct.json.data.id}`, { isDefault: true }), own);
    const cat = await check("POST /categories", () => api("POST", "/categories", { name: `Drikke ${stamp}`, sequence: 1, isActive: true }), own);
    const catId = cat.json.data.id;
    await check("PATCH /categories/:id", () => api("PATCH", `/categories/${catId}`, { name: `Drikkevarer ${stamp}` }), own);
    const mkBody = (n, name) => ({ barcode: `${n}${String(stamp).slice(-10)}`, name, salePrice: "20", purchasePrice: "5", categoryId: catId, taxId: tax.json.data.id, isTaxInclusive: true, isActive: true });
    const cola = await check("POST /products", () => api("POST", "/products", mkBody(71, "Cola")), own);
    const pant = await api("POST", "/products", mkBody(72, "Pant"));
    const colaId = cola.json.data.id;
    await check("PATCH /products/:id", () => api("PATCH", `/products/${colaId}`, { salePrice: "22", version: cola.json.data.version }), own);
    await check("POST /products/bulk-update", () => api("POST", "/products/bulk-update", { productIds: [colaId], operation: { type: "sale_price_percent", percent: 5 } }), own);
    await check("POST /products/undo", () => api("POST", "/products/undo"), own);
    await check("PUT /products/:id/links", () => api("PUT", `/products/${colaId}/links`, { linkedProductIds: [pant.json.data.id] }), own);
    await check("POST /categories/:id/products", () => api("POST", `/categories/${catId}/products`, { products: [{ barcode: `73${String(stamp).slice(-10)}`, name: "Fanta", salePrice: "20", purchasePrice: "5", isTaxInclusive: true }] }), own);
    const csv = ["barcode;name;category;salePrice;purchasePrice;tax", `74${String(stamp).slice(-10)};Faxe;Import ${stamp};"18,00";"4,00";25`].join("\r\n");
    const form = new FormData();
    form.append("file", new Blob([csv], { type: "text/csv" }), "import.csv");
    form.append("dryRun", "false");
    form.append("duplicateMode", "upsert");
    form.append("autoCreateCategories", "true");
    await check("POST /products/import", () => api("POST", "/products/import", form), own);

    // Stock
    await check("PATCH /inventory/:productId", () => api("PATCH", `/inventory/${colaId}`, { trackStock: true, lowStockThreshold: 2 }), own);
    await check("PATCH /inventory/bulk", () => api("PATCH", "/inventory/bulk", { productIds: [pant.json.data.id], trackStock: true }), own);
    await check("POST /inventory/:productId/movements", () => api("POST", `/inventory/${colaId}/movements`, { kind: "receive", quantity: 12 }), own);

    // Payment methods, branches, staff, roles
    const pm = await check("POST /payment-methods", () => api("POST", "/payment-methods", { code: `G${String(stamp).slice(-5)}`, description: "Gavekort" }), own);
    await check("PATCH /payment-methods/:id", () => api("PATCH", `/payment-methods/${pm.json.data.id}`, { description: "Gavekort (fysisk)" }), own);
    const branch = await check("POST /branches", () => api("POST", "/branches", { name: `Filial ${stamp}` }), own);
    await check("PATCH /branches/:id", () => api("PATCH", `/branches/${branch.json.data.id}`, { name: `Filial Nord ${stamp}` }), own);
    await check("DELETE /branches/:id", () => api("DELETE", `/branches/${branch.json.data.id}`), own);
    const role = await check("POST /staff/roles", () => api("POST", "/staff/roles", { name: `Kasserer ${stamp}`, permissionsBlob: JSON.stringify({ sale: true }) }), own);
    await check("PATCH /staff/roles/:id", () => api("PATCH", `/staff/roles/${role.json.data.id}`, { permissionsBlob: JSON.stringify({ sale: true, refund: true }) }), own);
    const staff = await check("POST /staff", () => api("POST", "/staff", { username: `ida${stamp}`, password: "4711", roleId: role.json.data.id }), own);
    await check("PATCH /staff/:id", () => api("PATCH", `/staff/${staff.json.data.id}`, { loginDays: 31, loginFrom: "08:00", loginTo: "17:00" }), own);

    // Tills: code → pair → revoke, then rename and delete the unused register.
    const code = await check("POST /devices/pairing-codes", () => api("POST", "/devices/pairing-codes", { name: `Kasse ${stamp}` }), own);
    const spare = await api("POST", "/devices/pairing-codes", { name: `Reserve ${stamp}` });
    await check("DELETE /devices/pairing-codes/:id", () => api("DELETE", `/devices/pairing-codes/${spare.json.data.id}`), own);
    const paired = await check("POST /devices/pair", () => client()("POST", "/devices/pair", { code: code.json.data.code, terminalId: `T-${stamp}` }), own);
    await check("POST /devices/:id/revoke", () => api("POST", `/devices/${paired.json.data.deviceId}/revoke`), own);
    await check("PATCH /registers/:id", () => api("PATCH", `/registers/${paired.json.data.register.id}`, { name: `Kasse Bar ${stamp}` }), own);
    await check("DELETE /registers/:id", () => api("DELETE", `/registers/${paired.json.data.register.id}`), own);

    // Customers and loyalty
    await check("PUT /loyalty/settings", () => api("PUT", "/loyalty/settings", { enabled: true, pointsPerDkk: 1, rewardThresholdPoints: 100, rewardDescription: "Gratis kaffe" }), own);
    const cust = await check("POST /customers", () => api("POST", "/customers", { name: `Kunde ${stamp}` }), own);
    await check("PATCH /customers/:id", () => api("PATCH", `/customers/${cust.json.data.id}`, { name: `Kunde Ny ${stamp}` }), own);
    await check("POST /customers/:id/points", () => api("POST", `/customers/${cust.json.data.id}/points`, { kind: "adjust", points: 10, reason: "Velkomstpoint" }), { ...own, expectStatus: 201 });
    await check("DELETE /customers/:id", () => api("DELETE", `/customers/${cust.json.data.id}`), own);

    // Settings and profile
    await check("PATCH /settings/merchant", () => api("PATCH", "/settings/merchant", { lowMarginPct: 50 }), own);
    await check("PATCH /auth/me", () => api("PATCH", "/auth/me", { name: "Revision Ejer" }), own);

    // Team: invite → withdraw; invite → accept → edit → role → remove
    const inv1 = await check("POST /team/invitations", () => api("POST", "/team/invitations", { email: `audit_t1_${stamp}@example.test`, name: "Tina Test", role: "manager" }), own);
    await check("POST /team/invitations/:id/revoke", () => api("POST", `/team/invitations/${inv1.json.data.id}/revoke`), own);
    const inv2 = await api("POST", "/team/invitations", { email: `audit_t2_${stamp}@example.test`, name: "Tom Test", role: "manager" });
    const token = new URL(inv2.json.data.devLink).searchParams.get("token");
    await check("POST /team/invitations/accept", () => client()("POST", "/team/invitations/accept", { token, name: "Tom Test", password: "TeamMember2026pass" }), { ...own, expectStatus: 201 });
    const memberId = (await api("GET", "/team")).json.data.members.find((mm) => mm.email === `audit_t2_${stamp}@example.test`).id;
    await check("PATCH /team/members/:id", () => api("PATCH", `/team/members/${memberId}`, { suspended: true }), own);
    await check("PATCH /team/members/:id/role", () => api("PATCH", `/team/members/${memberId}/role`, { role: "accountant" }), own);
    await check("POST /team/members/:id/remove", () => api("POST", `/team/members/${memberId}/remove`), own);

    // Billing last: cancelling stops new team members. The paid plan is cancelled at period end, so it can be resumed.
    await check("POST /billing/plan", () => api("POST", "/billing/plan", { plan: "business" }), own);
    await check("POST /billing/cancel", () => api("POST", "/billing/cancel"), own);
    await check("POST /billing/resume", () => api("POST", "/billing/resume"), own);

    // Catalog deletions last. Products are never deleted (deactivated instead), so only categories.
    const emptyCat = await api("POST", "/categories", { name: `Tom ${stamp}`, sequence: 9, isActive: true });
    await check("DELETE /categories/:id", () => api("DELETE", `/categories/${emptyCat.json.data.id}`), own);

    // Platform admin: whitelist entries are filed in the admin's own log; manual CVR approval in the merchant's.
    const admin = await createMerchant(`audit_admin_${stamp}@example.test`, String(stamp + 42).slice(-8), { role: "admin" });
    await provisionTestStaff(`audit_admin_${stamp}@example.test`,"admin");
    const adminApi = client(admin.cookie);
    const asAdmin = { merchantId: admin.id };
    const wl = await check("POST /auth/crypto-whitelist", () => adminApi("POST", "/auth/crypto-whitelist", { email: `wl_${stamp}@example.test`, merchantName: "Nordic Coffee AB", country: "SE", registrationNumber: "556677-8899" }), asAdmin);
    await check("PATCH /auth/crypto-whitelist/:id", () => adminApi("PATCH", `/auth/crypto-whitelist/${wl.json.data.id}`, { isActive: false }), asAdmin);
    await check("DELETE /auth/crypto-whitelist/:id", () => adminApi("DELETE", `/auth/crypto-whitelist/${wl.json.data.id}`), asAdmin);
    const pending = await createMerchant(`audit_pending_${stamp}@example.test`, String(stamp + 43).slice(-8), { verified: false });
    await check("POST /auth/admin/merchants/:id/verify-cvr", () => adminApi("POST", `/auth/admin/merchants/${pending.id}/verify-cvr`), { merchantId: pending.id });

    const notRun = Object.keys(AUDITED).filter((k) => !ran.has(k) && !(k in NOT_RUN_HERE));
    assert(notRun.length === 0, "every audited endpoint was exercised here or has a reason not to be", JSON.stringify(notRun));

    // The actor is the person who acted: here the owner, never blank.
    const blank = await executeQuery(`SELECT COUNT(*)::int AS n FROM config_audit_logs WHERE merchant_id = $1 AND actor_user_id IS NULL`, [owner.id]);
    assert(blank.rows[0].n === 0, "every entry names who made the change", String(blank.rows[0].n));
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== AUDIT COVERAGE TEST SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();

/**
 * Review round 7: regression tests for the December 2026 bug hunt. Sales and refunds that overlap with
 * closing a shift or releasing a card payment, lock order of refunds, SAF-T payment codes and XML text,
 * sequence numbers in imports, English number formats, low-margin alerts in large catalogs, long company
 * names, and requests the database refuses.
 */
process.env.ENABLE_MOCK_CVR = "true";
const { env } = await import("../src/config/env.js");
const { default: app } = await import("../src/app.js");
const { initializeDatabase, pool, executeQuery } = await import("../src/config/db.js");
const { auth } = await import("../src/config/auth.js");
const { parseMoneyInputToDkk } = await import("../src/utils/pricing.js");
const { getPaymentProvider } = await import("../src/services/payments/index.js");
const { runNotificationChecks } = await import("../src/services/notification.service.js");

const PORT = 5096;
const BASE = `http://localhost:${PORT}`;
const ORIGIN = "http://localhost:3000";
const PASSWORD = "Review7#Pass2026";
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
const j = (r) => JSON.stringify([r.status, r.json?.message, r.json?.errors]);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function client(cookie) {
  return async (method, path, body) => {
    const form = body instanceof FormData;
    const res = await fetch(`${BASE}/api/v1${path}`, {
      method,
      headers: { Accept: "application/json", Origin: ORIGIN, Cookie: cookie, ...(body !== undefined && !form ? { "Content-Type": "application/json" } : {}) },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // XML
    }
    return { status: res.status, json, text };
  };
}

async function createMerchant(email, cvr, company) {
  await auth.api.signUpEmail({ body: { email, password: PASSWORD, name: "Review Syv" } });
  const { rows } = await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = $3, "addressStreet" = 'Torvet', "addressNumber" = '7',
       "postCode" = '8000', city = 'Aarhus C', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
     WHERE LOWER(email) = $2 RETURNING id`,
    [cvr, email, company]
  );
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  return { api: client(res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ")), id: rows[0].id };
}

/** Starts `during` while another connection holds a transaction open; the caller finishes it and releases `db`. */
async function whileLocked(before, during) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await before(db);
    const pending = during();
    await wait(700);
    return { db, pending, finish: async () => { await db.query("COMMIT"); return pending; } };
  } catch (error) {
    await db.query("ROLLBACK");
    db.release();
    throw error;
  }
}

async function run() {
  console.log("=== STARTING REVIEW ROUND 7 SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  env.SIMULATED_TERMINAL_DELAY_MS = 0;

  try {
    const { api, id: ownerId } = await createMerchant(`r7_${stamp}@example.test`, String(stamp + 71).slice(-8), "Runde Syv ApS");
    await api("GET", "/payment-methods"); // creates the default methods
    const branch = (await api("GET", "/branches")).json.data[0];
    const cat = (await api("POST", "/categories", { name: `Varer ${stamp}`, sequence: 1, isActive: true })).json.data;
    const line = (name, price) => ({ productName: name, quantity: 1, unitPrice: price, vatRate: 25, isTaxInclusive: true });
    const sell = (amount, extra = {}, payment = { paymentMethodCode: "CASH" }) =>
      api("POST", "/transactions", { branchId: branch.id, lines: [line("Kaffe", amount)], payments: [{ amount, ...payment }], ...extra });

    // ---------- Number formats ----------
    assert(parseMoneyInputToDkk("1,234.5") === null, 'an English "1,234.5" is refused, not read as 1.23', String(parseMoneyInputToDkk("1,234.5")));
    assert(parseMoneyInputToDkk("1.234,50") === 1234.5 && parseMoneyInputToDkk("12,5") === 12.5, "Danish amounts still work");

    // ---------- A company name longer than a branch name can be ----------
    const long = await createMerchant(`r7_long_${stamp}@example.test`, String(stamp + 72).slice(-8), `${"Interessentskabet Nordjysk Handel og Service ".repeat(3)}I/S`);
    const longBranches = await long.api("GET", "/branches");
    assert(longBranches.status === 200 && longBranches.json.data.length === 1, "a merchant with a long company name gets a main branch", j(longBranches));

    // ---------- Closing a shift while a sale or refund is on its way ----------
    const openShift = async () => (await api("POST", "/shifts/open", { branchId: branch.id, openingFloat: 0 })).json.data;
    const closeFirst = (shiftId) => (db) => db.query("UPDATE shifts SET end_time = NOW() WHERE id = $1", [shiftId]);
    const shiftA = await openShift();
    const saleRace = await whileLocked(closeFirst(shiftA.id), () => sell(20, { shiftId: shiftA.id }));
    const lateSale = await saleRace.finish();
    saleRace.db.release();
    assert(lateSale.status === 409, "a sale cannot land in a shift that is closed at the same moment", j(lateSale));

    const shiftB = await openShift();
    const inShift = await sell(30, { shiftId: shiftB.id });
    const refundRace = await whileLocked(closeFirst(shiftB.id), () => api("POST", `/transactions/${inShift.json.data.id}/refund`, { reason: "Fortrudt" }));
    const lateRefund = await refundRace.finish();
    refundRace.db.release();
    assert(lateRefund.status === 201 && !lateRefund.json.data.shiftId, "a portal refund does not change the cash of a shift that is closed at the same moment", j(lateRefund) + lateRefund.json?.data?.shiftId);

    // ---------- Refunds take the merchant's receipt lock first ----------
    const plain = await sell(40);
    const order = await whileLocked(
      (db) => db.query("SELECT pg_advisory_xact_lock(hashtext('receipt_seq:' || $1::text))", [ownerId]),
      () => api("POST", `/transactions/${plain.json.data.id}/refund`, { reason: "Fortrudt" })
    );
    const free = await order.db.query("SELECT id FROM pos_transactions WHERE id = $1 FOR UPDATE NOWAIT", [plain.json.data.id]).then(() => true, () => false);
    const refunded = await (free ? order.finish() : order.db.query("ROLLBACK").then(() => order.pending));
    order.db.release();
    assert(free && refunded.status === 201, "a refund waiting for its turn does not hold the receipt (no deadlock)", j(refunded));

    // ---------- Releasing a card payment while a sale uses it ----------
    const provider = getPaymentProvider("simulated");
    const realCancel = provider.cancelPayment;
    const intent = (await api("POST", "/payments/intents", { amount: 50 })).json.data;
    await api("GET", `/payments/intents/${intent.id}`);
    let releasedByProvider = false;
    provider.cancelPayment = async () => {
      await wait(1500);
      releasedByProvider = true;
      return { status: "canceled" };
    };
    const cancelling = api("POST", `/payments/intents/${intent.id}/cancel`);
    await wait(250);
    const cardSale = await sell(50, {}, { paymentIntentId: intent.id });
    const canceled = await cancelling;
    provider.cancelPayment = realCancel;
    assert(releasedByProvider && canceled.json?.data?.status === "canceled" && cardSale.status === 409, "a sale cannot use a card payment whose money is being given back", j(cardSale) + JSON.stringify(canceled.json?.data?.status));

    // ---------- SAF-T ----------
    for (const [code, description] of [["GIFTCARD", "Gavekort"], ["CREDITNOTE", "Tilgodebevis"], ["GAVEKORT", "Gavekort DK"]]) {
      await api("POST", "/payment-methods", { code, description, isDigital: true });
      const sale = await api("POST", "/transactions", { branchId: branch.id, lines: [line(`Vare ${code}\u0001\u000b`, 10)], payments: [{ amount: 10, paymentMethodCode: code }] });
      assert(sale.status === 201, `setup: sale paid with ${code}`, j(sale));
    }
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "Europe/Copenhagen" });
    const saft = await api("POST", "/compliance/saft-exports", { exportType: "PERIODIC", periodStart: today, periodEnd: today });
    const xml = (await api("GET", `/compliance/saft-exports/${saft.json?.data?.id}/download`)).text;
    const basics = [...xml.matchAll(/<basic>[\s\S]*?<\/basic>/g)].map((m) => m[0]);
    const codeOf = (method) => basics.find((b) => b.includes(`P-${method}<`))?.match(/<predefinedBasicID>(\d+)</)?.[1];
    assert(codeOf("GIFTCARD") === "12005" && codeOf("GAVEKORT") === "12005", "gift cards are reported as gift cards, not debit cards", `${codeOf("GIFTCARD")} ${codeOf("GAVEKORT")} ${basics.length}`);
    assert(codeOf("CREDITNOTE") === "12010", "credit notes are reported as credit notes, not credit cards", String(codeOf("CREDITNOTE")));
    // eslint-disable-next-line no-control-regex
    assert(xml.includes("Vare GIFTCARD") && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(xml), "characters XML does not allow are left out of the export");

    // ---------- Import: numbers given in the file are kept free for their row ----------
    const top = (await executeQuery("SELECT COALESCE(MAX(sequence),0)::int AS m FROM products WHERE merchant_id=$1", [ownerId])).rows[0].m;
    const csv = ["barcode;name;category;salePrice;sequence", `71${stamp}`.slice(0, 13) + `;Uden nummer;${cat.name};10,00;`, `72${stamp}`.slice(0, 13) + `;Med nummer;${cat.name};10,00;${top + 1}`].join("\r\n");
    const importFile = (dryRun) => {
      const form = new FormData();
      form.append("file", new Blob([csv], { type: "text/csv" }), "import.csv");
      form.append("dryRun", dryRun);
      return api("POST", "/products/import", form);
    };
    const preview = await importFile("true");
    const imported = await importFile("false");
    assert(preview.json?.data?.summary?.errorCount === 0 && imported.status < 300 && imported.json.data.summary.createdCount === 2, "an import that previews without errors can be carried out", j(imported));

    // ---------- Low margin in a large catalog ----------
    await executeQuery(
      `INSERT INTO products (merchant_id, category_id, barcode, name, sequence, sale_price_ore, purchase_price_ore, tax_rate_bps, is_tax_inclusive, is_active, track_stock)
       SELECT $1, $2, 'LM' || g, 'Vare ' || g, 1000 + g, 10000, CASE WHEN g = 260 THEN 7900 ELSE 100 END, 2500, true, true, true FROM generate_series(1, 260) g`,
      [ownerId, cat.id]
    );
    await runNotificationChecks(ownerId, { force: true });
    await runNotificationChecks(ownerId, { force: true });
    const alerts = (await executeQuery("SELECT data->>'name' AS name FROM notifications WHERE merchant_id=$1 AND type='low_margin'", [ownerId])).rows;
    assert(alerts.length === 1 && alerts[0].name === "Vare 260", "a low margin is reported once, also after the first 200 products", JSON.stringify(alerts));

    // ---------- Requests the database refuses are the caller's mistake ----------
    const nul = await api("POST", "/categories", { name: "Kaffe\u0000", isActive: true });
    assert(nul.status === 400, "text with a null character is a 400, not a server error", j(nul));

    // ---------- Notification settings: the portal sends back every group it was given ----------
    const settings = (await api("GET", "/settings/merchant")).json.data;
    const saved = await api("PATCH", "/settings/merchant", { notificationEmails: settings.notificationEmails, emailGroups: { ...settings.emailGroups, margin: false } });
    assert(saved.status === 200 && saved.json.data.emailGroups.margin === false && saved.json.data.emailGroups.stock === true, "every alert group in the settings can be saved, low margin included", j(saved));

    // ---------- Support tickets ----------
    const ticket = await api("POST", "/support/tickets", { subject: "Faktura", message: "Beløbet er forkert", category: "subscription" });
    const ticketId = ticket.json?.data?.id;
    const status = async () => (await executeQuery("SELECT status, escalated_to FROM support_tickets WHERE id=$1", [ticketId])).rows[0];
    await executeQuery("UPDATE support_tickets SET status='escalated', escalated_to='finance' WHERE id=$1", [ticketId]);
    const reopen = await api("PATCH", `/support/tickets/${ticketId}`, { status: "open" });
    const after = await status();
    assert(reopen.status === 409 && after.status === "escalated" && after.escalated_to === "finance", "a merchant cannot reset a ticket another team is working on", j(reopen) + JSON.stringify(after));
    await api("PATCH", `/support/tickets/${ticketId}`, { status: "closed" });
    const again = await api("PATCH", `/support/tickets/${ticketId}`, { status: "open" });
    assert(again.status === 200 && (await status()).status === "open", "a merchant can still reopen a closed ticket", j(again));
    const empty = await api("POST", `/support/tickets/${ticketId}/messages`);
    assert(empty.status === 400, "a request without a body is a 400, not a server error", j(empty));
  } catch (error) {
    console.error("Suite error:", error);
    failed++;
  } finally {
    console.log(`\n=== REVIEW ROUND 7 SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
    server.close();
    process.exit(failed > 0 ? 1 : 0);
  }
}

run();

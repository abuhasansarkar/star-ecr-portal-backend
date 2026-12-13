/**
 * Review round 5: catalog rules (sequence unique across all products, no product deletion, VAT change only
 * after a Z-report, 9999.99 price and 20-character barcode limits), two stock levels, and 24-hour
 * pairing codes that can be listed and cancelled.
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";
import { migrateStarEcrData } from "../src/db/importStarEcr.js";

const PORT = 5081;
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
const j = (r) => JSON.stringify([r.status, r.json?.message, r.json?.errors]);

function client(cookie) {
  return async function call(method, path, body) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Origin: ORIGIN,
        Cookie: cookie,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  };
}

async function createMerchant(email, cvr) {
  const password = "Review5#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Review Five" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Runde Fem ApS', "addressStreet" = 'Torvet', "addressNumber" = '5',
       "postCode" = '8000', city = 'Aarhus C', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
     WHERE LOWER(email) = $2;`,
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
  console.log("=== STARTING REVIEW ROUND 5 SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  const code = (n) => `${n}${String(stamp).slice(-9)}`;

  try {
    const api = client(await createMerchant(`r5_${stamp}@example.test`, String(stamp + 3).slice(-8)));
    const tax25 = (await api("POST", "/api/v1/taxes", { name: `Moms25 ${stamp}`, rate: "25", isDefault: false, isActive: true })).json.data;
    const tax0 = (await api("POST", "/api/v1/taxes", { name: `Moms0 ${stamp}`, rate: "0", isDefault: false, isActive: true })).json.data;
    const catA = (await api("POST", "/api/v1/categories", { name: `Kolde drikke ${stamp}`, sequence: 1, isActive: true })).json.data;
    const catB = (await api("POST", "/api/v1/categories", { name: `Kaffe ${stamp}`, sequence: 2, isActive: true })).json.data;
    const mk = (name, n, categoryId, extra = {}) =>
      api("POST", "/api/v1/products", {
        barcode: code(n), name, salePrice: "20", purchasePrice: "5", categoryId, taxId: tax25.id, isTaxInclusive: true, isActive: true, ...extra,
      });

    // ---------- Sequence: automatic and unique across all of the merchant's products ----------
    const a1 = (await mk("Cola", 1, catA.id)).json.data;
    const a2 = (await mk("Fanta", 2, catA.id)).json.data;
    const b1 = (await mk("Latte", 3, catB.id)).json.data;
    assert(a1.sequence === 1 && a2.sequence === 2 && b1.sequence === 3, "the next sequence continues across categories", `${a1.sequence} ${a2.sequence} ${b1.sequence}`);
    const taken = await mk("Sprite", 4, catA.id, { sequence: 1 });
    assert(taken.status === 409 && taken.json?.errors?.[0]?.code === "SEQUENCE_TAKEN" && /already used by "Cola"/.test(taken.json.message), "a sequence already used is refused (409)", j(taken));
    const sameInOther = await mk("Cappuccino", 5, catB.id, { sequence: 2 });
    assert(sameInOther.status === 409 && sameInOther.json?.errors?.[0]?.code === "SEQUENCE_TAKEN", "the same number is refused in another category too", j(sameInOther));
    const patchTaken = await api("PATCH", `/api/v1/products/${a2.id}`, { sequence: 1 });
    assert(patchTaken.status === 409, "editing to a used sequence is refused (409)", j(patchTaken));
    const patchFree = await api("PATCH", `/api/v1/products/${a2.id}`, { sequence: 7 });
    assert(patchFree.status === 200 && patchFree.json.data.sequence === 7, "editing to a free sequence works", j(patchFree));
    const moved = await api("PATCH", `/api/v1/products/${b1.id}`, { categoryId: catA.id });
    assert(moved.status === 200 && moved.json.data.sequence === 3, "moving to another category keeps the number", j(moved));
    // ---------- Paused products stay visible ----------
    await api("PATCH", `/api/v1/products/${a1.id}`, { isActive: false });
    const pausedOnly = await api("GET", `/api/v1/products?status=paused&limit=200`);
    assert(pausedOnly.status === 200 && pausedOnly.json.data.items.some((p) => p.id === a1.id) && pausedOnly.json.data.items.every((p) => p.isActive === false), "status=paused lists only paused products", j(pausedOnly));
    const all = await api("GET", `/api/v1/products?status=all&limit=200`);
    assert(all.json.data.items.some((p) => p.id === a1.id) && all.json.data.items.some((p) => p.id === a2.id), "status=all lists paused and active products", j(all.json.data.summary));
    const activeOnly = await api("GET", `/api/v1/products?status=active&limit=200`);
    assert(!activeOnly.json.data.items.some((p) => p.id === a1.id) && activeOnly.json.data.summary.pausedCount >= 1, "status=active hides paused products and the summary counts them", j(activeOnly.json.data.summary));
    await api("PATCH", `/api/v1/products/${a1.id}`, { isActive: true });

    const batch = await api("POST", `/api/v1/categories/${catB.id}/products`, {
      products: [
        { barcode: code(6), name: "Te", salePrice: "15", purchasePrice: "2", taxId: tax25.id },
        { barcode: code(7), name: "Kakao", salePrice: "25", purchasePrice: "4", taxId: tax25.id },
      ],
    });
    assert(batch.status === 201 && batch.json.data.map((p) => p.sequence).join(",") === "8,9", "batch add continues the numbering", j(batch));

    // ---------- Limits ----------
    const longBarcode = await mk("Lang stregkode", "123456789012345678901", catA.id, { barcode: "123456789012345678901" });
    assert(longBarcode.status === 400 && /20 characters/.test(JSON.stringify(longBarcode.json)), "a 21-character barcode is refused", j(longBarcode));
    const barcode20 = await mk("Stregkode 20", 0, catA.id, { barcode: `${String(stamp).slice(-8)}123456789012` });
    assert(barcode20.status === 201, "a 20-character barcode is accepted", j(barcode20));
    const tooDear = await mk("Dyr", 8, catA.id, { salePrice: "10000" });
    assert(tooDear.status === 400 && /9999\.99/.test(JSON.stringify(tooDear.json)), "a price above 9999.99 is refused", j(tooDear));

    // ---------- No deletion ----------
    const del = await api("DELETE", `/api/v1/products/${a1.id}`);
    assert(del.status === 404, "products cannot be deleted", String(del.status));

    // ---------- VAT change needs a Z-report after a sale ----------
    const sale = await api("POST", "/api/v1/transactions", {
      lines: [{ productId: a1.id, quantity: 1 }],
      payments: [{ paymentMethodCode: "CASH", amount: 20 }],
    });
    assert(sale.status === 201, "live sale recorded", j(sale));
    const blocked = await api("PATCH", `/api/v1/products/${a1.id}`, { taxId: tax0.id });
    const info = blocked.json?.errors?.[0];
    assert(
      blocked.status === 409 && info?.code === "TAX_CHANGE_NEEDS_Z_REPORT" && info.currentTax === "MOMS25" && info.registers?.[0]?.scopeKey === "web",
      "changing the VAT of a product sold in the open period is refused until a Z-report",
      j(blocked)
    );
    const bulkBlocked = await api("POST", "/api/v1/products/bulk-update", { productIds: [a1.id, a2.id], operation: { type: "tax", taxId: tax0.id } });
    assert(bulkBlocked.status === 409 && bulkBlocked.json?.errors?.[0]?.code === "TAX_CHANGE_NEEDS_Z_REPORT", "bulk VAT change is refused too", j(bulkBlocked));
    const unsoldOk = await api("PATCH", `/api/v1/products/${a2.id}`, { taxId: tax0.id });
    assert(unsoldOk.status === 200 && unsoldOk.json.data.taxRate === 0, "an unsold product can change VAT at once", j(unsoldOk));
    const sameRate = await api("PATCH", `/api/v1/products/${a1.id}`, { taxId: tax25.id, name: "Cola 0,5 l" });
    assert(sameRate.status === 200, "saving a sold product without changing its VAT works", j(sameRate));
    const z = await api("POST", "/api/v1/reports/z", { deviceId: null });
    assert(z.status === 201, "Z-report closes the period", j(z));
    const afterZ = await api("PATCH", `/api/v1/products/${a1.id}`, { taxId: tax0.id });
    assert(afterZ.status === 200 && afterZ.json.data.taxRate === 0, "after the Z-report the VAT can be changed", j(afterZ));

    // ---------- Two stock levels ----------
    const badLevels = await api("PATCH", `/api/v1/inventory/${a2.id}`, { trackStock: true, lowStockThreshold: 5, criticalStockThreshold: 5 });
    assert(badLevels.status === 400 && /critical level must be below/.test(badLevels.json?.message || ""), "the critical level must be below the low level", j(badLevels));
    const levels = await api("PATCH", `/api/v1/inventory/${a2.id}`, { trackStock: true, lowStockThreshold: 10, criticalStockThreshold: 5, initialQuantity: 4 });
    assert(
      levels.status === 200 && levels.json.data.status === "critical" && levels.json.data.criticalStockThreshold === 5 && levels.json.data.stockUpdatedAt,
      "stock at or below the critical level is critical, with a last-updated time",
      j(levels)
    );
    const receive = await api("POST", `/api/v1/inventory/${a2.id}/movements`, { kind: "receive", quantity: 4 });
    assert(receive.status === 201 || receive.status === 200, "goods received", j(receive));
    const critList = await api("GET", "/api/v1/inventory?filter=critical");
    const lowList = await api("GET", "/api/v1/inventory?filter=low");
    assert(
      !critList.json.data.items.some((i) => i.productId === a2.id) && lowList.json.data.items.some((i) => i.productId === a2.id && i.status === "low"),
      "8 in stock (low 10, critical 5) is low, not critical",
      j(lowList)
    );
    await api("POST", `/api/v1/inventory/${a2.id}/movements`, { kind: "waste", quantity: 4, reason: "Knust" });
    const crit = await api("GET", "/api/v1/inventory?filter=critical");
    assert(crit.json.data.items.some((i) => i.productId === a2.id) && crit.json.data.summary.criticalCount >= 1, "the critical filter and count include it", j(crit));
    const alert = await executeQuery(`SELECT COUNT(*)::int AS n FROM notifications WHERE data::text LIKE $1 AND type = 'critical_stock'`, [`%${a2.id}%`]);
    assert(alert.rows[0].n >= 1, "falling to the critical level raises a critical alert");

    // ---------- Pairing codes: 24 hours, listed, cancellable ----------
    const pc = await api("POST", "/api/v1/devices/pairing-codes", { name: "Kasse 3" });
    const hours = (new Date(pc.json?.data?.expiresAt) - Date.now()) / 3_600_000;
    assert(pc.status === 201 && pc.json.data.expiresInMinutes === 1440 && hours > 23.9 && hours <= 24, "pairing codes are valid for 24 hours", j(pc));
    const pending = await api("GET", "/api/v1/devices/pairing-codes");
    assert(pending.status === 200 && pending.json.data.some((p) => p.id === pc.json.data.id && p.name === "Kasse 3" && !("code" in p)), "unused codes are listed (without the code)", j(pending));
    const cancel = await api("DELETE", `/api/v1/devices/pairing-codes/${pc.json.data.id}`);
    assert(cancel.status === 200 && cancel.json.data.cancelled === true, "an unused code can be cancelled", j(cancel));
    const useCancelled = await fetch(`${BASE}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN },
      body: JSON.stringify({ code: pc.json.data.code, terminalId: `R5-${stamp}` }),
    });
    assert(useCancelled.status === 400, "a cancelled code cannot pair a register", String(useCancelled.status));
    const pendingAfter = await api("GET", "/api/v1/devices/pairing-codes");
    assert(!pendingAfter.json.data.some((p) => p.id === pc.json.data.id), "a cancelled code leaves the list");

    // ---------- STAR ECR import respects unique sequence numbers ----------
    // Cola already holds sequence 1; ECR product 1 must take a free number, ECR product 9001 keeps 9001.
    await migrateStarEcrData(
      {
        client: [{ client_id: 990 }],
        product: [
          { product_id: 1, client_id: 990, barcode: code(91), name: "ECR Cola" },
          { product_id: 9001, client_id: 990, barcode: code(92), name: "ECR Te" },
        ],
      },
      { targetEmail: `r5_${stamp}@example.test` }
    );
    const imported = await api("GET", `/api/v1/products?status=all&limit=200&q=ECR`);
    const ecrCola = imported.json?.data?.items?.find((p) => p.name === "ECR Cola");
    const ecrTe = imported.json?.data?.items?.find((p) => p.name === "ECR Te");
    assert(ecrCola && ecrCola.sequence !== 1 && ecrTe?.sequence === 9001, "STAR ECR import keeps free ECR ids as sequence and renumbers taken ones", j(imported.json?.data?.items));
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== REVIEW ROUND 5 SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();

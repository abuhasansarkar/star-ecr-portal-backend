/**
 * Demo catalog for barcode-scanner testing (scripts/demo): every demo barcode is a valid GTIN from a
 * GS1 in-store range, the printable sheet matches the CSV, the import is repeatable, every printed label
 * scans to its product and price, pant is linked, a merchant's own products are never overwritten,
 * and pause/reset work. Also runs the CLI once.
 */
import "../src/config/env.js";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";
import {
  DEMO_LINKS,
  DEMO_SHEET_PATH,
  gtinIsValid,
  importDemoCatalog,
  pauseDemoCatalog,
  previewDemoCatalog,
  printedCode,
  readDemoRows,
  renderBarcodeSheet,
} from "../scripts/demo/demoCatalog.js";

const PORT = 5094;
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

async function createMerchant(email, cvr) {
  const password = "Demo#Catalog2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Demo Person" } });
  const { rows } = await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Demo ApS', "addressStreet" = 'Algade', "addressNumber" = '2',
       "postCode" = '4000', city = 'Roskilde', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
     WHERE LOWER(email) = $2 RETURNING id;`,
    [cvr, email.toLowerCase()]
  );
  const res = await fetch(`${BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN },
    body: JSON.stringify({ email, password }),
  });
  return { id: rows[0].id, cookie: res.headers.get("set-cookie") };
}

const kr = (s) => Number(String(s).replace(",", "."));

async function run() {
  console.log("=== STARTING DEMO CATALOG SUITE ===\n");

  // ---------- The files ----------
  const rows = await readDemoRows();
  assert(rows.length === 21, "the demo CSV has 21 products", rows.length);
  assert(rows.every((r) => gtinIsValid(r.barcode)), "every demo barcode has a valid GS1 check digit", rows.filter((r) => !gtinIsValid(r.barcode)).map((r) => r.barcode));
  assert(
    rows.every((r) => /^200\d{10}$/.test(r.barcode) || /^2\d{7}$/.test(r.barcode) || /^04\d{11}$/.test(r.barcode)),
    "every demo barcode is from a GS1 in-store range (never a real product's code)"
  );
  assert(new Set(rows.map((r) => r.barcode)).size === rows.length, "demo barcodes are unique");
  assert(rows.every((r) => r.productCode.startsWith("DEMO-")), "every demo product code starts with DEMO-");
  const codes = new Set(rows.map((r) => r.productCode));
  assert(Object.entries(DEMO_LINKS).every(([a, b]) => codes.has(a) && codes.has(b)), "every pant link points at demo products");
  assert(rows.some((r) => r.barcode.length === 8) && rows.some((r) => printedCode(r.barcode).length === 12), "the sheet covers EAN-8 and UPC-A as well as EAN-13");
  // Git on Windows may check the file out with CRLF line endings.
  const sheet = (await readFile(DEMO_SHEET_PATH, "utf8")).replace(/\r\n/g, "\n");
  assert(sheet === renderBarcodeSheet(rows), "the committed barcode sheet matches the CSV (regenerate with npm run demo:catalog -- --sheet)");
  assert(gtinIsValid("5701234567899") && !gtinIsValid("5701234567892") && !gtinIsValid("1001"), "check-digit helper accepts good and refuses bad codes");

  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  const s = String(stamp).slice(-6);

  try {
    const a = await createMerchant(`demo_a_${stamp}@example.test`, `71${s}`);
    const call = async (path) => {
      const res = await fetch(`${BASE}${path}`, { headers: { Accept: "application/json", Origin: ORIGIN, Cookie: a.cookie } });
      return { status: res.status, json: await res.json().catch(() => null) };
    };

    // ---------- Preview writes nothing ----------
    const preview = await previewDemoCatalog(a.id);
    assert(preview.summary.toCreate === 21 && preview.summary.errorCount === 0, "the preview would create all 21 products without errors", preview.summary);
    const none = await executeQuery(`SELECT count(*)::int AS n FROM products WHERE merchant_id = $1`, [a.id]);
    assert(none.rows[0].n === 0, "the preview wrote nothing");

    // ---------- Import ----------
    const first = await importDemoCatalog(a.id);
    assert(first.summary.createdCount === 21 && first.linked === 5, "the import creates 21 products and links pant to 5 drinks", first);
    const again = await importDemoCatalog(a.id);
    assert(again.summary.createdCount === 0 && again.summary.skippedCount === 21 && again.linked === 0, "running it again changes nothing", again);

    // ---------- Every printed label scans to its product and price ----------
    const wrong = [];
    for (const r of rows) {
      const res = await call(`/api/v1/products/barcode/${printedCode(r.barcode)}`);
      const paused = r.isActive === "false";
      if (paused ? res.status !== 409 : res.status !== 200 || res.json?.data?.name !== r.name || res.json.data.salePrice !== kr(r.salePrice)) {
        wrong.push([r.barcode, res.status, res.json?.data?.name, res.json?.data?.salePrice]);
      }
    }
    assert(wrong.length === 0, "every label on the sheet scans to its product and price (the paused one gives 409)", wrong);
    const upc = await call("/api/v1/products/barcode/400000000015");
    assert(upc.status === 200 && upc.json.data.barcode === "0400000000015", "the 12-digit UPC-A label finds the product stored as EAN-13", upc.json?.data?.barcode);
    const paused = await call("/api/v1/products/barcode/2000000000169");
    assert(paused.json?.errors?.[0]?.code === "PRODUCT_INACTIVE", "the paused demo product answers PRODUCT_INACTIVE", paused.json);
    const cola = await call("/api/v1/products/barcode/2000000000053");
    const pant = cola.json?.data?.links?.[0];
    assert(pant?.name === "Pant A" && pant.salePrice === 1, "Coca-Cola 33 cl comes with Pant A (1,00 kr)", cola.json?.data?.links);

    // ---------- Pause and reset ----------
    const pausedCount = await pauseDemoCatalog(a.id);
    assert(pausedCount === 20, "pause stops the 20 active demo products", pausedCount);
    const afterPause = await call("/api/v1/products/barcode/2000000000015");
    assert(afterPause.status === 409, "a paused demo product is refused at the scanner", afterPause.status);
    const reset = await importDemoCatalog(a.id, { reset: true });
    const afterReset = await call("/api/v1/products/barcode/2000000000015");
    const stillPaused = await call("/api/v1/products/barcode/2000000000169");
    assert(reset.summary.updatedCount > 0 && afterReset.status === 200 && stillPaused.status === 409, "reset brings the demo products back (the one meant to be paused stays paused)", [reset.summary, afterReset.status, stillPaused.status]);

    // ---------- A merchant's own product with the same barcode is never touched ----------
    const b = await createMerchant(`demo_b_${stamp}@example.test`, `72${s}`);
    const post = async (path, body) => {
      const res = await fetch(`${BASE}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: b.cookie }, body: JSON.stringify(body) });
      return res.json().catch(() => null);
    };
    const bCat = await post("/api/v1/categories", { name: `Own ${stamp}`, sequence: 1, isActive: true });
    await post("/api/v1/products", { barcode: "2000000000015", name: "Own espresso", salePrice: "30", purchasePrice: "5", categoryId: bCat?.data?.id, isTaxInclusive: true, isActive: true });
    let refused = false;
    try {
      await importDemoCatalog(b.id, { reset: true });
    } catch (error) {
      refused = /already belong/.test(error.message);
    }
    const bCount = await executeQuery(`SELECT count(*)::int AS n FROM products WHERE merchant_id = $1`, [b.id]);
    const own = await executeQuery(`SELECT name FROM products WHERE merchant_id = $1 AND barcode = '2000000000015'`, [b.id]);
    assert(refused && bCount.rows[0].n === 1 && own.rows[0].name === "Own espresso", "the import refuses when a demo barcode belongs to the merchant's own product, and changes nothing");
    const aCount = await executeQuery(`SELECT count(*)::int AS n FROM products WHERE merchant_id = $1`, [a.id]);
    assert(aCount.rows[0].n === 21, "other merchants are untouched");

    // ---------- CLI ----------
    const exec = promisify(execFile);
    const cli = await exec(process.execPath, ["scripts/demo-catalog.js", "--email", `demo_a_${stamp}@example.test`], { env: process.env });
    assert(/0 to create, 21 already there, 0 with errors\. Nothing was written/.test(cli.stdout) && /400000000015/.test(cli.stdout), "the CLI preview reports the merchant's demo products and the codes to scan", cli.stdout.slice(0, 300));
    let usageExit = 0;
    try {
      await exec(process.execPath, ["scripts/demo-catalog.js"], { env: process.env });
    } catch (error) {
      usageExit = error.code;
    }
    assert(usageExit === 1, "the CLI without a merchant prints usage and exits 1", usageExit);
  } catch (error) {
    console.error("Suite crashed:", error);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== DEMO CATALOG SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed > 0 ? 1 : 0);
}

run();

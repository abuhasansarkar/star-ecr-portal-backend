/**
 * Barcode scanner look-up: GET /api/v1/products/barcode/:code
 * Exact match (never a part of another code or a name), GS1 spellings of one GTIN treated as equal,
 * scanner noise (Enter suffix, spaces, AIM prefix) ignored, paused products refused at the till,
 * other merchants' products invisible, and the same call works with a paired till's device token.
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";
import { barcodeCandidates, cleanScannedBarcode } from "../src/services/product.service.js";

const PORT = 5093;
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
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Origin: ORIGIN,
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  };
}

async function createMerchant(email, cvr) {
  const password = "Barcode#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Scan Person" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Scan ApS', "addressStreet" = 'Algade', "addressNumber" = '1',
       "postCode" = '4000', city = 'Roskilde', "emailVerified" = true, "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test'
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

const scan = (code, query = "") => `/api/v1/products/barcode/${encodeURIComponent(code)}${query}`;

async function run() {
  console.log("=== STARTING BARCODE LOOK-UP SUITE ===\n");

  // ---------- Pure helpers ----------
  assert(cleanScannedBarcode(" 5701234567892\r\n") === "5701234567892", "scanner Enter/space suffix is removed");
  assert(cleanScannedBarcode("]E05701234567892") === "5701234567892", "AIM symbology prefix is removed");
  assert(JSON.stringify(barcodeCandidates("1001")) === JSON.stringify(["1001"]), "short shop codes are matched exactly only");
  const upc = barcodeCandidates("012345678905");
  assert(upc.includes("0012345678905") && upc.includes("00012345678905"), "a UPC-A scan also tries its EAN-13 / GTIN-14 spellings", upc);

  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  const s = String(stamp).slice(-6);

  try {
    const owner = client({ cookie: await createMerchant(`scan_o_${stamp}@example.test`, String(stamp + 61).slice(-8)) });
    const other = client({ cookie: await createMerchant(`scan_x_${stamp}@example.test`, String(stamp + 67).slice(-8)) });

    const cat = await owner("POST", "/api/v1/categories", { name: `Scan ${stamp}`, sequence: 1, isActive: true });
    const categoryId = cat.json?.data?.id;
    const make = async (who, barcode, name, salePrice, extra = {}) => {
      const r = await who("POST", "/api/v1/products", { barcode, name, salePrice, purchasePrice: "1", categoryId: extra.categoryId ?? categoryId, isTaxInclusive: true, isActive: true, ...extra });
      return r.json?.data;
    };
    const short = await make(owner, `${s}1`, "Cappuccino", "35");
    const longer = await make(owner, `${s}001`, "Coke", "20"); // contains the short code
    const ean = await make(owner, `00${s}12345`.slice(0, 13).padEnd(13, "7"), "Imported chips", "25,50"); // leading-zero EAN-13
    const paused = await make(owner, `${s}9`, "Old soda", "15");
    const deposit = await make(owner, `${s}pant`, "Pant A", "1");
    const bottle = await make(owner, `57${s}88888`, "Cola 50cl", "18");
    assert(categoryId && short && longer && ean && paused && deposit && bottle, "setup: category and products");

    await owner("PATCH", `/api/v1/products/${paused.id}`, { isActive: false });
    await owner("PUT", `/api/v1/products/${bottle.id}/links`, { linkedProductIds: [deposit.id] });
    const otherCat = await other("POST", "/api/v1/categories", { name: `Other ${stamp}`, sequence: 1, isActive: true });
    await make(other, `77${s}0000`, "Not yours", "99", { categoryId: otherCat.json?.data?.id });

    // ---------- Exact match ----------
    const a = await owner("GET", scan(short.barcode));
    assert(a.status === 200 && a.json?.data?.id === short.id, "exact scan finds the product", [a.status, a.json?.message]);
    assert(a.json?.data?.salePrice === 35 && typeof a.json?.data?.taxRate === "number" && a.json?.data?.isTaxInclusive === true, "response carries price and VAT", a.json?.data);
    const b = await owner("GET", scan(longer.barcode));
    assert(b.status === 200 && b.json?.data?.id === longer.id, "the longer code finds its own product, not the short one");
    const part = await owner("GET", scan(short.barcode.slice(0, 4)));
    assert(part.status === 404 && part.json?.errors?.[0]?.code === "PRODUCT_NOT_FOUND", "part of a barcode is not a match (404 PRODUCT_NOT_FOUND)", [part.status, part.json?.errors]);
    const byName = await owner("GET", scan("Cappuccino"));
    assert(byName.status === 404, "a product name is not a barcode");

    // ---------- Scanner variations ----------
    const upcScan = await owner("GET", scan(ean.barcode.slice(1))); // 12-digit UPC-A form of a 0-led EAN-13
    assert(upcScan.status === 200 && upcScan.json?.data?.id === ean.id && upcScan.json?.data?.scannedCode === ean.barcode.slice(1), "a UPC-A scan finds the product saved as EAN-13", [upcScan.status, upcScan.json?.message]);
    const gtin14 = await owner("GET", scan(`0${ean.barcode}`));
    assert(gtin14.status === 200 && gtin14.json?.data?.id === ean.id, "a GTIN-14 scan (extra leading 0) finds the same product");
    const noisy = await owner("GET", scan(`  ${bottle.barcode}\r\n`));
    assert(noisy.status === 200 && noisy.json?.data?.id === bottle.id, "spaces and the scanner's Enter are ignored");
    const aim = await owner("GET", scan(`]E0${bottle.barcode}`));
    assert(aim.status === 200 && aim.json?.data?.id === bottle.id, "an AIM prefix from the scanner is ignored");
    const blank = await owner("GET", scan("   "));
    assert(blank.status === 400, "an empty scan is rejected", blank.status);

    // ---------- Linked deposit ----------
    const linked = bottle && (await owner("GET", scan(bottle.barcode)));
    const links = linked.json?.data?.links ?? [];
    assert(links.length === 1 && links[0].id === deposit.id && links[0].salePrice === 1, "linked deposit (pant) comes with the product and its price", links);

    // ---------- Paused & other merchant ----------
    const p = await owner("GET", scan(paused.barcode));
    assert(p.status === 409 && p.json?.errors?.[0]?.code === "PRODUCT_INACTIVE" && p.json?.errors?.[0]?.name === "Old soda", "a paused product is refused (409 PRODUCT_INACTIVE, with its name)", [p.status, p.json?.errors]);
    const pPortal = await owner("GET", scan(paused.barcode, "?includeInactive=true"));
    assert(pPortal.status === 200 && pPortal.json?.data?.isActive === false, "the portal can still look up a paused product with includeInactive");
    const foreign = await owner("GET", scan(`77${s}0000`));
    assert(foreign.status === 404, "another merchant's product is invisible");
    const anon = await client()("GET", scan(short.barcode));
    assert(anon.status === 401, "a look-up needs a sign-in or a device token");

    // ---------- Paired till (device token) ----------
    const pc = await owner("POST", "/api/v1/devices/pairing-codes", { name: "Scanner 1" });
    const paired = await client()("POST", "/api/v1/devices/pair", { code: pc.json?.data?.code, terminalId: `SCAN-${stamp}` });
    const till = client({ token: paired.json?.data?.token });
    const t = await till("GET", scan(bottle.barcode));
    assert(t.status === 200 && t.json?.data?.salePrice === 18, "a paired till looks up a barcode with its device token", [t.status, t.json?.message]);
    const tPaused = await till("GET", scan(paused.barcode, "?includeInactive=true"));
    assert(tPaused.status === 409, "a till can never fetch a paused product, even with includeInactive");

    // ---------- Busy checkout: reads are not throttled by the catalog write limit ----------
    const burst = await Promise.all(Array.from({ length: 200 }, () => till("GET", scan(short.barcode))));
    assert(burst.every((r) => r.status === 200), "200 scans in a minute from one shop are not rate-limited", burst.map((r) => r.status).filter((x) => x !== 200).slice(0, 3));
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== BARCODE LOOK-UP SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed > 0 ? 1 : 0);
}

run().catch(async (error) => {
  console.error(error);
  await pool.end().catch(() => undefined);
  process.exit(1);
});

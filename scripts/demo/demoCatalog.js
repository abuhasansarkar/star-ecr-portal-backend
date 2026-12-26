/**
 * Demo catalog for barcode-scanner testing: 21 products whose barcodes are real, scannable GTINs from
 * the GS1 restricted-circulation ranges (EAN-13 prefix 200, EAN-8 prefix 2, UPC-A prefix 4). Those
 * ranges are reserved for in-store use, so a demo code never equals a real product's barcode.
 *
 * The products go in through the same import as the portal's Products → Import (validation, VAT,
 * categories, sync versions, change history), so the CSV next to this file can also simply be uploaded
 * there. Only products whose product code starts with DEMO- are ever linked or paused by this module.
 */
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../../src/config/db.js";
import { productLinks, products } from "../../src/db/schema.js";
import { importProductsFromSpreadsheet, setProductLinks, updateProduct } from "../../src/services/product.service.js";
import { parseProductImportFile } from "../../src/utils/spreadsheet.js";

const here = dirname(fileURLToPath(import.meta.url));
export const DEMO_CSV_PATH = resolve(here, "barcode-demo-products.csv");
export const DEMO_SHEET_PATH = resolve(here, "barcode-sheet.html");
export const DEMO_CODE_PREFIX = "DEMO-";

/** Drinks and the Danish deposit (pant) the till adds with them. Keys and values are product codes. */
export const DEMO_LINKS = {
  "DEMO-005": "DEMO-PANT-A",
  "DEMO-006": "DEMO-PANT-B",
  "DEMO-007": "DEMO-PANT-B",
  "DEMO-008": "DEMO-PANT-A",
  "DEMO-009": "DEMO-PANT-A",
};

/** GS1 check digit (EAN-8, UPC-A, EAN-13, GTIN-14 all use the same 3-1 weighting from the right). */
export function gtinIsValid(code) {
  if (!/^\d+$/.test(code) || ![8, 12, 13, 14].includes(code.length)) return false;
  const digits = [...code].map(Number);
  const check = digits.pop();
  const sum = digits.reverse().reduce((acc, d, i) => acc + d * (i % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

/** The demo rows as the import reads them: { barcode, name, category, salePrice, productCode, isActive, ... }. */
export async function readDemoRows() {
  const buffer = await readFile(DEMO_CSV_PATH);
  return (await parseProductImportFile({ buffer, originalname: "barcode-demo-products.csv" })).map((r) => r.raw);
}

const demoFile = async () => ({ buffer: await readFile(DEMO_CSV_PATH), originalname: "barcode-demo-products.csv" });

/** The merchant's existing products that hold a demo barcode, split into demo products and others. */
async function existingHolders(merchantId, rows) {
  const held = await db
    .select({ id: products.id, barcode: products.barcode, productCode: products.productCode, name: products.name, isActive: products.isActive })
    .from(products)
    .where(and(eq(products.merchantId, merchantId), isNull(products.deletedAt), inArray(products.barcode, rows.map((r) => r.barcode))));
  const isDemo = (p) => (p.productCode || "").startsWith(DEMO_CODE_PREFIX);
  return { demo: held.filter(isDemo), foreign: held.filter((p) => !isDemo(p)) };
}

/** Dry run: what an import would create, skip or refuse. Writes nothing. */
export async function previewDemoCatalog(merchantId) {
  return importProductsFromSpreadsheet(merchantId, await demoFile(), { dryRun: true, duplicateMode: "skip" }, merchantId);
}

/**
 * Imports the demo products and links each drink to its deposit.
 * reset=false adds only the missing ones; reset=true also puts existing demo products back to the CSV
 * values (price, name, active). Refuses when one of the barcodes belongs to a non-demo product.
 */
export async function importDemoCatalog(merchantId, { reset = false } = {}) {
  const rows = await readDemoRows();
  const { foreign } = await existingHolders(merchantId, rows);
  if (foreign.length) {
    const list = foreign.map((p) => `${p.barcode} (${p.name})`).join(", ");
    throw new Error(`These barcodes already belong to the merchant's own products, so nothing was imported: ${list}`);
  }
  const result = await importProductsFromSpreadsheet(
    merchantId,
    await demoFile(),
    { dryRun: false, duplicateMode: reset ? "upsert" : "skip", errorMode: "all_or_nothing", autoCreateCategories: true },
    merchantId
  );
  const linked = await linkDeposits(merchantId);
  return { summary: result.summary, linked };
}

/** Links drinks to their pant. A drink the merchant already gave links to is left as it is. */
async function linkDeposits(merchantId) {
  const codes = [...new Set([...Object.keys(DEMO_LINKS), ...Object.values(DEMO_LINKS)])];
  const found = await db
    .select({ id: products.id, productCode: products.productCode })
    .from(products)
    .where(and(eq(products.merchantId, merchantId), isNull(products.deletedAt), inArray(products.productCode, codes)));
  const byCode = new Map(found.map((p) => [p.productCode, p.id]));
  const drinkIds = Object.keys(DEMO_LINKS).map((c) => byCode.get(c)).filter(Boolean);
  const alreadyLinked = new Set(
    drinkIds.length
      ? (await db.select({ productId: productLinks.productId }).from(productLinks).where(and(eq(productLinks.merchantId, merchantId), inArray(productLinks.productId, drinkIds)))).map((l) => l.productId)
      : []
  );
  let linked = 0;
  for (const [drink, deposit] of Object.entries(DEMO_LINKS)) {
    const drinkId = byCode.get(drink);
    const depositId = byCode.get(deposit);
    if (!drinkId || !depositId || alreadyLinked.has(drinkId)) continue;
    await setProductLinks(merchantId, drinkId, [depositId], merchantId);
    linked++;
  }
  return linked;
}

/** Pauses every active demo product (products are never deleted). Run importDemoCatalog with reset to bring them back. */
export async function pauseDemoCatalog(merchantId) {
  const rows = await readDemoRows();
  const { demo } = await existingHolders(merchantId, rows);
  let paused = 0;
  for (const p of demo.filter((x) => x.isActive)) {
    await updateProduct(merchantId, p.id, { isActive: false }, merchantId);
    paused++;
  }
  return paused;
}

// ------------------------------------------------------------------ printable barcode sheet

const L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
const R = L.map((p) => [...p].map((b) => (b === "0" ? "1" : "0")).join(""));
const G = R.map((p) => [...p].reverse().join(""));
const PARITY = ["LLLLLL", "LLGLGG", "LLGGLG", "LLGGGL", "LGLLGG", "LGGLLG", "LGGGLL", "LGLGLG", "LGLGGL", "LGGLGL"];

/** Bar modules ("1" = bar) and the indexes of the longer guard bars. */
function encode(code) {
  const d = [...code].map(Number);
  if (code.length === 8) {
    const bits = "101" + d.slice(0, 4).map((n) => L[n]).join("") + "01010" + d.slice(4).map((n) => R[n]).join("") + "101";
    return { bits, guards: [[0, 2], [31, 35], [64, 66]], quietLeft: 7, quietRight: 7 };
  }
  const ean = code.length === 12 ? `0${code}` : code;
  const e = [...ean].map(Number);
  const left = e.slice(1, 7).map((n, i) => (PARITY[e[0]][i] === "L" ? L : G)[n]).join("");
  const bits = "101" + left + "01010" + e.slice(7).map((n) => R[n]).join("") + "101";
  return { bits, guards: [[0, 2], [45, 49], [92, 94]], quietLeft: 11, quietRight: 7 };
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The code a scanner reads from the label: 12-digit UPC-A for the UPC item, else the stored barcode. */
export function printedCode(barcode) {
  return barcode.length === 13 && barcode.startsWith("0") ? barcode.slice(1) : barcode;
}

export function barcodeSvg(code) {
  const { bits, guards, quietLeft, quietRight } = encode(code);
  const isGuard = (i) => guards.some(([a, b]) => i >= a && i <= b);
  const width = quietLeft + bits.length + quietRight;
  const rects = [];
  for (let i = 0; i < bits.length; ) {
    if (bits[i] !== "1") {
      i++;
      continue;
    }
    let j = i;
    while (j < bits.length && bits[j] === "1" && isGuard(j) === isGuard(i)) j++;
    rects.push(`<rect x="${quietLeft + i}" y="0" width="${j - i}" height="${isGuard(i) ? 56 : 50}"/>`);
    i = j;
  }
  const t = (x, s, anchor = "middle") => `<text x="${x}" y="62" text-anchor="${anchor}">${s}</text>`;
  let digits;
  if (code.length === 8) digits = t(quietLeft + 17, code.slice(0, 4)) + t(quietLeft + 50, code.slice(4));
  else if (code.length === 12) digits = t(quietLeft - 2, code[0], "end") + t(quietLeft + 27, code.slice(1, 6)) + t(quietLeft + 67, code.slice(6, 11)) + t(quietLeft + 97, code[11], "start");
  else digits = t(quietLeft - 2, code[0], "end") + t(quietLeft + 24, code.slice(1, 7)) + t(quietLeft + 71, code.slice(7));
  return `<svg class="bc${code.length === 8 ? " ean8" : ""}" viewBox="0 0 ${width} 64" role="img" aria-label="Barcode ${code}">${rects.join("")}${digits}</svg>`;
}

const symbology = (code) => (code.length === 8 ? "EAN-8" : code.length === 12 ? "UPC-A" : "EAN-13");

/** A printable A4 page with every demo barcode, to scan from paper or from another screen. */
export function renderBarcodeSheet(rows) {
  const deposits = new Map(rows.filter((r) => r.category === "Pant").map((r) => [r.productCode, r.name]));
  const cards = rows
    .map((r) => {
      const code = printedCode(r.barcode);
      const notes = [symbology(code)];
      if (code !== r.barcode) notes.push(`stored as ${r.barcode}`);
      if (DEMO_LINKS[r.productCode]) notes.push(`+ ${deposits.get(DEMO_LINKS[r.productCode])}`);
      const paused = String(r.isActive).toLowerCase() === "false";
      if (paused) notes.push("paused: expect 409 PRODUCT_INACTIVE");
      return `<figure class="card${paused ? " paused" : ""}">
  <figcaption><strong>${esc(r.name)}</strong><span>${esc(r.salePrice)} kr</span></figcaption>
  ${barcodeSvg(code)}
  <p>${esc(r.category)} · ${notes.map(esc).join(" · ")}</p>
</figure>`;
    })
    .join("\n");
  return `<!DOCTYPE html>
<!-- Generated by: npm run demo:catalog -- --sheet   (from barcode-demo-products.csv; do not edit by hand) -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>StarPay demo barcodes</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; color: #0f172a; background: #fff; }
  header { max-width: 1040px; margin: 0 auto 20px; }
  h1 { font-size: 22px; margin: 0 0 6px; }
  header p { margin: 0; color: #334155; max-width: 70ch; }
  main { max-width: 1040px; margin: 0 auto; display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 12px; }
  .card { margin: 0; padding: 12px 12px 10px; border: 1px solid #cbd5e1; border-radius: 8px; break-inside: avoid; background: #fff; }
  .card.paused { border-style: dashed; border-color: #b45309; }
  figcaption { display: flex; justify-content: space-between; gap: 8px; align-items: baseline; }
  figcaption span { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .bc { display: block; width: 100%; max-width: 260px; height: auto; margin: 8px auto 4px; }
  .bc.ean8 { max-width: 186px; }
  .bc rect { fill: #000; }
  .bc text { font: 8px "OCR-B", Consolas, "Courier New", monospace; fill: #000; }
  .card p { margin: 0; font-size: 12.5px; color: #475569; }
  @media print {
    body { padding: 0; }
    header p { font-size: 12px; }
    main { grid-template-columns: repeat(3, 1fr); gap: 6mm; }
    .bc { width: 42mm; }
    .bc.ean8 { width: 30mm; }
  }
</style>
</head>
<body>
<header>
  <h1>StarPay demo barcodes</h1>
  <p>Import the demo products first (portal Products → Import with barcode-demo-products.csv, or <code>npm run demo:catalog -- --email &lt;merchant&gt; --commit</code>).
  Then scan these labels with the app: each should show the product and its price. The codes come from GS1 in-store ranges and never match a real product.
  Print at 100 % or scan from a second screen at full brightness.</p>
</header>
<main>
${cards}
</main>
</body>
</html>
`;
}

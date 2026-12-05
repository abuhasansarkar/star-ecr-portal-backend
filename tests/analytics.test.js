/**
 * Phase 3 suite, part 4: sales analytics (grouped reports) and the VAT (moms) report, incl. CSV.
 */
import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";

const PORT = 5071;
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
        Cookie: cookie,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const type = res.headers.get("content-type") || "";
    const json = type.includes("application/json") ? await res.json().catch(() => null) : null;
    // Decode raw bytes keeping a BOM (res.text() would silently strip it).
    const text = json ? null : new TextDecoder("utf-8", { ignoreBOM: true }).decode(await res.arrayBuffer());
    return { status: res.status, json, text, headers: res.headers };
  };
}

async function createMerchant(email, cvr) {
  const password = "Analytics#Pass2026";
  await auth.api.signUpEmail({ body: { email, password, name: "Analytics Tester" } });
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = 'Tal ApS', "addressStreet" = 'Algade', "addressNumber" = '3',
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

const todayCph = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Copenhagen" }).format(new Date());

async function run() {
  console.log("=== STARTING ANALYTICS & VAT SUITE ===\n");
  await initializeDatabase();
  const server = app.listen(PORT);
  const stamp = Date.now();
  const today = todayCph();
  const period = `from=${today}&to=${today}`;

  try {
    const api = client(await createMerchant(`an_${stamp}@example.test`, String(stamp + 13).slice(-8)));
    const other = client(await createMerchant(`an_o_${stamp}@example.test`, String(stamp + 17).slice(-8)));
    const tax25 = await api("POST", "/api/v1/taxes", { name: `M ${stamp}`, rate: "25", isDefault: false, isActive: true });
    const tax0 = await api("POST", "/api/v1/taxes", { name: `F ${stamp}`, rate: "0", isDefault: false, isActive: true });
    const bakery = await api("POST", "/api/v1/categories", { name: `Bageri ${stamp}`, sequence: 1, isActive: true });
    const post = await api("POST", "/api/v1/categories", { name: `Post ${stamp}`, sequence: 2, isActive: true });
    const mk = (name, n, price, taxId, categoryId) =>
      api("POST", "/api/v1/products", { barcode: `${n}${String(stamp).slice(-10)}`, name, salePrice: price, purchasePrice: "1", categoryId, taxId, isTaxInclusive: true, isActive: true });
    const bun = await mk("Tebirkes", 51, "12,50", tax25.json?.data?.id, bakery.json?.data?.id);
    const evil = await mk("=HYPERLINK(\"http://x\")", 52, "20,00", tax25.json?.data?.id, bakery.json?.data?.id);
    const stampP = await mk("Frimærke", 53, "10,00", tax0.json?.data?.id, post.json?.data?.id);
    assert([bun, evil, stampP].every((r) => r.status === 201), "setup: products in two categories");

    const sale = (lines, payments, extra = {}) => api("POST", "/api/v1/transactions", { lines, payments, ...extra });
    // s1: 4 buns (50,00) card; s2: 1 evil (20,00) + 2 stamps (20,00) cash 40,00; s3: training (excluded)
    const s1 = await sale([{ productId: bun.json.data.id, quantity: 4 }], [{ paymentMethodCode: "CARD", amount: 50 }]);
    const s2 = await sale([{ productId: evil.json.data.id, quantity: 1 }, { productId: stampP.json.data.id, quantity: 2 }], [{ paymentMethodCode: "CASH", amount: 40 }]);
    await sale([{ productId: bun.json.data.id, quantity: 10 }], [{ paymentMethodCode: "CARD", amount: 125 }], { isTraining: true });
    // Partial refund: 1 bun back to card (-12,50)
    const r1 = await api("POST", `/api/v1/transactions/${s1.json.data.id}/refund`, { lines: [{ lineId: s1.json.data.lines[0].id, quantity: 1 }] });
    assert(s1.status === 201 && s2.status === 201 && r1.status === 201, "setup: two sales, a training sale and a partial refund");

    // ---------- By product ----------
    const byProduct = await api("GET", `/api/v1/reports/sales?${period}&groupBy=product`);
    const rows = byProduct.json?.data?.rows || [];
    const bunRow = rows.find((r) => r.label === "Tebirkes");
    assert(byProduct.status === 200 && bunRow?.quantity === 3 && near(bunRow?.grossAmount, 37.5), "product report nets refunds: 3 buns, 37,50", JSON.stringify(bunRow));
    assert(near(bunRow?.vatAmount, 7.5) && near(bunRow?.netAmount, 30), "product VAT and net are split correctly");
    assert(rows.length === 3 && !rows.some((r) => r.quantity === 10 || r.quantity === 14), "training sales are excluded");
    const totals = byProduct.json?.data?.totals;
    assert(totals?.saleCount === 2 && totals?.refundCount === 1 && near(totals?.grossAmount, 77.5) && near(totals?.averageSale, 45), "totals: 2 sales, 1 refund, 77,50 net of returns, average sale 45,00", JSON.stringify(totals));

    // ---------- By category ----------
    const byCat = await api("GET", `/api/v1/reports/sales?${period}&groupBy=category`);
    const bakeryRow = byCat.json?.data?.rows?.find((r) => r.label === `Bageri ${stamp}`);
    const postRow = byCat.json?.data?.rows?.find((r) => r.label === `Post ${stamp}`);
    assert(near(bakeryRow?.grossAmount, 57.5) && near(postRow?.grossAmount, 20) && near(postRow?.vatAmount, 0), "category report: Bageri 57,50, Post 20,00 without VAT", JSON.stringify(byCat.json?.data?.rows));

    // ---------- By payment ----------
    const byPay = await api("GET", `/api/v1/reports/sales?${period}&groupBy=payment`);
    const card = byPay.json?.data?.rows?.find((r) => r.label.includes("CARD"));
    const cash = byPay.json?.data?.rows?.find((r) => r.label.includes("CASH"));
    assert(near(card?.grossAmount, 37.5) && near(cash?.grossAmount, 40) && card?.transactionCount === 2, "payment report: card 37,50 after refund, cash 40,00", JSON.stringify(byPay.json?.data?.rows));

    // ---------- By day / hour ----------
    const byDay = await api("GET", `/api/v1/reports/sales?${period}&groupBy=day`);
    assert(byDay.json?.data?.rows?.length === 1 && byDay.json.data.rows[0].key === today && near(byDay.json.data.rows[0].grossAmount, 77.5), "day report groups by the local (Copenhagen) date");
    const byHour = await api("GET", `/api/v1/reports/sales?${period}&groupBy=hour`);
    const hourNow = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Copenhagen", hour: "2-digit", hourCycle: "h23" }).format(new Date());
    const hourSum = (byHour.json?.data?.rows || []).reduce((s, r) => s + r.grossAmount, 0);
    assert(near(hourSum, 77.5) && byHour.json?.data?.rows?.some((r) => r.key === hourNow || r.label === `${hourNow}:00`), "hour report uses local hours", JSON.stringify(byHour.json?.data?.rows));
    const byStaff = await api("GET", `/api/v1/reports/sales?${period}&groupBy=staff`);
    assert(byStaff.json?.data?.rows?.[0]?.label === "No staff member", "staff report labels sales without a cashier");

    // ---------- VAT report ----------
    const vat = await api("GET", `/api/v1/reports/vat?${period}`);
    const v25 = vat.json?.data?.rates?.find((r) => r.rate === 25);
    const v0 = vat.json?.data?.rates?.find((r) => r.rate === 0);
    // 25%: sales 50 + 20 = 70 gross (56 net, 14 VAT); refund -12,50 (-10 net, -2,50 VAT)
    assert(near(v25?.salesVat, 14) && near(v25?.refundVat, -2.5) && near(v25?.vatAmount, 11.5) && near(v25?.netAmount, 46), "VAT 25%: 14,00 on sales, -2,50 on refunds, 11,50 to pay", JSON.stringify(v25));
    assert(near(v0?.netAmount, 20) && near(v0?.vatAmount, 0) && near(vat.json?.data?.totals?.zeroRatedNet, 20), "0% sales listed as VAT-free turnover");
    assert(near(vat.json?.data?.totals?.vatAmount, 11.5) && near(vat.json?.data?.totals?.grossAmount, 77.5), "VAT total equals the sum of rates and matches the sales report");

    // ---------- CSV ----------
    const csv = await api("GET", `/api/v1/reports/sales?${period}&groupBy=product&format=csv`);
    assert(csv.status === 200 && /text\/csv/.test(csv.headers.get("content-type")) && /attachment; filename="salg-product-/.test(csv.headers.get("content-disposition")), "sales CSV downloads as an attachment");
    assert(csv.text.charCodeAt(0) === 0xfeff && csv.text.includes("Gruppe;Antal kvitteringer;Antal;Netto (DKK)") && csv.text.includes("Tebirkes;2;3;30,00;7,50;37,50"), "CSV is Danish Excel friendly (BOM, semicolons, decimal comma)", JSON.stringify(csv.text?.slice(0, 200)));
    assert(csv.text.includes(`"'=HYPERLINK(""http://x"")"`), "formula-like product names are neutralised in CSV", JSON.stringify(csv.text));
    const vatCsv = await api("GET", `/api/v1/reports/vat?${period}&format=csv`);
    assert(vatCsv.status === 200 && vatCsv.text.includes("Momssats (%);Salg netto") && vatCsv.text.includes("I alt;;;;;66,00;11,50;77,50"), "VAT CSV has the per-rate table and totals", JSON.stringify(vatCsv.text));

    // ---------- Validation & isolation ----------
    const reversed = await api("GET", `/api/v1/reports/sales?from=2026-12-05&to=2026-12-01`);
    const tooLong = await api("GET", `/api/v1/reports/sales?from=2024-01-01&to=2026-12-01`);
    const badDate = await api("GET", `/api/v1/reports/vat?from=05-12-2026&to=2026-12-05`);
    const badGroup = await api("GET", `/api/v1/reports/sales?${period}&groupBy=customer`);
    assert([reversed, tooLong, badDate, badGroup].every((r) => r.status === 400), "invalid periods and groupings are rejected");
    const otherView = await other("GET", `/api/v1/reports/vat?${period}`);
    assert(otherView.status === 200 && otherView.json?.data?.rates?.length === 0, "another merchant sees none of these sales");
  } catch (err) {
    console.error("Unexpected error:", err);
    failed++;
  } finally {
    server.close();
    await pool.end();
  }

  console.log(`\n=== ANALYTICS SUITE SUMMARY: ${passed} PASSED, ${failed} FAILED ===`);
  process.exit(failed === 0 ? 0 : 1);
}

run();

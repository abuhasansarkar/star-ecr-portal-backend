import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";

const PORT = 5056;
let server;

// Company fields are server-controlled (input: false), so tests set them directly in the DB,
// exactly as the signup controller does after CVR verification.
async function setMerchantCompany(email, { cvr, companyName, addressStreet, addressNumber, postCode, city }) {
  await executeQuery(
    `UPDATE "user" SET cvr = $1, "companyName" = $2, "addressStreet" = $3, "addressNumber" = $4,
       "postCode" = $5, city = $6, "isCryptoOnly" = $7,
       "cvrVerifiedAt" = NOW(), "cvrVerificationMethod" = 'test' WHERE LOWER(email) = $8;`,
    [cvr ?? null, companyName ?? null, addressStreet ?? null, addressNumber ?? null, postCode ?? null, city ?? null,
     cvr === "00000000", email.toLowerCase()]
  );
}

async function createVerifiedMerchant({ email, password, name, cvr }) {
  const result = await auth.api.signUpEmail({
    body: {
      email,
      password,
      name,
    },
  });
  await setMerchantCompany(email, { cvr, companyName: cvr ? "Test Cafe ApS" : undefined, addressStreet: cvr ? "Vestergade" : undefined, addressNumber: cvr ? "10" : undefined, postCode: cvr ? "1456" : undefined, city: cvr ? "København K" : undefined });

  await executeQuery('UPDATE "user" SET "emailVerified" = true WHERE LOWER(email) = $1;', [
    email.toLowerCase(),
  ]);

  const signInRes = await fetch(`http://localhost:${PORT}/api/auth/sign-in/email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://localhost:3000",
    },
    body: JSON.stringify({ email, password }),
  });

  return signInRes.headers.get("set-cookie");
}

async function runCatalogTests() {
  console.log("=== STARTING STARPAY CATALOG & PRODUCTS VERIFICATION SUITE ===\n");

  await initializeDatabase();
  server = app.listen(PORT);
  const BASE_URL = `http://localhost:${PORT}`;
  let passed = 0;
  let failed = 0;
  const createdEmails = [];

  function assert(condition, name, details = "") {
    if (condition) {
      console.log(`✅ PASS: ${name}`);
      passed++;
    } else {
      console.error(`❌ FAIL: ${name}${details ? ` - ${details}` : ""}`);
      failed++;
    }
  }

  try {
    const ts = Date.now();
    const merchantAEmail = `catalog_a_${ts}@starpay.com`;
    const merchantBEmail = `catalog_b_${ts}@starpay.com`;
    const noCvrEmail = `catalog_nocvr_${ts}@starpay.com`;
    createdEmails.push(merchantAEmail, merchantBEmail, noCvrEmail);

    // 1. Unauthenticated requests rejected (401)
    const unauthProducts = await fetch(`${BASE_URL}/api/v1/products`);
    assert(unauthProducts.status === 401, "Products Endpoint Requires Auth (401)");

    // 2. Merchant without CVR rejected (403)
    const noCvrCookie = await createVerifiedMerchant({
      email: noCvrEmail,
      password: "Password123!",
      name: "No CVR User",
      cvr: undefined,
    });
    const noCvrProducts = await fetch(`${BASE_URL}/api/v1/products`, {
      headers: { Cookie: noCvrCookie },
    });
    assert(noCvrProducts.status === 403, "Incomplete Merchant Without CVR Blocked (403)");

    // 3. Create Merchant A and Merchant B
    const cookieA = await createVerifiedMerchant({
      email: merchantAEmail,
      password: "Password123!",
      name: "Mads Cafe Owner",
      cvr: "00000000",
    });
    const cookieB = await createVerifiedMerchant({
      email: merchantBEmail,
      password: "Password123!",
      name: "Other Cafe Owner",
      cvr: "00000000",
    });

    // 4. Default taxes & revenue accounts auto-seeded
    const taxesRes = await fetch(`${BASE_URL}/api/v1/taxes`, {
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    const defaultTax = taxesRes.data?.find((t) => t.rate === 25);
    assert(taxesRes.success && Boolean(defaultTax), "Default Danish 25% Moms Tax Auto-Seeded");

    const revRes = await fetch(`${BASE_URL}/api/v1/revenue-accounts`, {
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    const defaultRev = revRes.data?.find((a) => a.code === "1010");
    assert(
      revRes.success && Boolean(defaultRev) && defaultRev.name.includes("Salg af varer"),
      "Default Danish Revenue Account (1010) Auto-Seeded"
    );

    // 5. Category creation & duplicate conflict
    const catDrinkRes = await fetch(`${BASE_URL}/api/v1/categories`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({ name: "Coffee & Tea", sequence: 1 }),
    }).then((r) => r.json());
    const catId = catDrinkRes.data?.id;
    assert(catDrinkRes.success && Boolean(catId), "Create Product Category");

    const dupCatRes = await fetch(`${BASE_URL}/api/v1/categories`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({ name: "Coffee & Tea" }),
    });
    assert(dupCatRes.status === 409, "Duplicate Category Name Rejected (409)");

    // 6. Create product using Danish comma decimals ("10,00" / "8,00") + tax-inclusive margin check
    const cokeRes = await fetch(`${BASE_URL}/api/v1/products`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({
        barcode: "100001",
        name: "coke",
        sequence: 2,
        description: "coca cola",
        salePrice: "10,00",
        purchasePrice: "8,00",
        categoryId: catId,
        taxId: defaultTax.id,
        revenueAccountId: defaultRev.id,
        isTaxInclusive: true,
        isStarred: false,
        isActive: true,
      }),
    }).then((r) => r.json());
    // Net = 10 / 1.25 = 8.00; Margin = (8 - 8) / 8 = 0%
    assert(
      cokeRes.success &&
        cokeRes.data.salePrice === 10 &&
        cokeRes.data.purchasePrice === 8 &&
        cokeRes.data.netPrice === 8 &&
        cokeRes.data.grossMarginPct === 0 &&
        cokeRes.data.isLowMargin === true,
      "Create Product With Danish Comma Prices & Ex-VAT Margin Math"
    );

    // 7. Create Cappuccino (9.50 cost, 45.00 inc. 25% VAT -> 73.6% true ex-VAT margin)
    const cappRes = await fetch(`${BASE_URL}/api/v1/products`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({
        barcode: "1001",
        name: "Cappuccino",
        description: "Double espresso, steamed oat milk",
        salePrice: 45.0,
        purchasePrice: 9.5,
        categoryId: catId,
        taxId: defaultTax.id,
        revenueAccountId: defaultRev.id,
        isTaxInclusive: true,
        isStarred: true,
      }),
    }).then((r) => r.json());
    assert(
      cappRes.success && cappRes.data.grossMarginPct === 73.6 && cappRes.data.isLowMargin === false,
      "Cappuccino Ex-VAT Gross Margin Calculated Accurately (73.6%)"
    );

    // 8. Tax-exclusive pricing check (isTaxInclusive: false)
    const exVatRes = await fetch(`${BASE_URL}/api/v1/products`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({
        barcode: "1002",
        name: "Latte Ex-VAT",
        salePrice: 40,
        purchasePrice: 10,
        categoryId: catId,
        taxId: defaultTax.id,
        isTaxInclusive: false,
      }),
    }).then((r) => r.json());
    // Net = 40, Gross = 50, Margin = (40 - 10)/40 = 75%
    assert(
      exVatRes.success &&
        exVatRes.data.netPrice === 40 &&
        exVatRes.data.grossPrice === 50 &&
        exVatRes.data.grossMarginPct === 75,
      "Tax-Exclusive Pricing Computes Gross Price & Margin Correctly"
    );

    // 9. Duplicate barcode blocked (409)
    const dupBarcode = await fetch(`${BASE_URL}/api/v1/products`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({
        barcode: "100001",
        name: "Duplicate Barcode",
        salePrice: 20,
        purchasePrice: 5,
        categoryId: catId,
      }),
    });
    assert(dupBarcode.status === 409, "Duplicate Active Barcode Rejected (409)");

    // 10. Cross-merchant isolation (Merchant B cannot read or update Merchant A's product)
    const crossRead = await fetch(`${BASE_URL}/api/v1/products/${cappRes.data.id}`, {
      headers: { Cookie: cookieB },
    });
    assert(crossRead.status === 404, "Cross-Merchant Product Read Blocked (404)");

    // 11. Inline PATCH update & optimistic version check
    const patchRes = await fetch(`${BASE_URL}/api/v1/products/${cappRes.data.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({ salePrice: 50, version: cappRes.data.version }),
    }).then((r) => r.json());
    assert(
      patchRes.success && patchRes.data.salePrice === 50 && patchRes.data.version > cappRes.data.version,
      "Inline Spreadsheet PATCH Updates Price & Version"
    );

    const stalePatch = await fetch(`${BASE_URL}/api/v1/products/${cappRes.data.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({ salePrice: 55, version: cappRes.data.version }),
    });
    assert(stalePatch.status === 409, "Stale Optimistic Version Rejected (409)");

    // 12. List filtering: search, starredOnly, lowMarginOnly & category counts
    const listAll = await fetch(`${BASE_URL}/api/v1/products`, {
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    assert(
      listAll.success &&
        listAll.data.summary.totalActiveItems === 3 &&
        listAll.data.summary.starredCount === 1 &&
        listAll.data.categoryCounts[0].count === 3,
      "List Catalog Summary & Category Counts Reconcile"
    );

    const lowMarginList = await fetch(`${BASE_URL}/api/v1/products?lowMarginOnly=true`, {
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    assert(
      lowMarginList.success &&
        lowMarginList.data.items.length === 1 &&
        lowMarginList.data.items[0].barcode === "100001",
      "Low Margin Filter (<60%) Returns Exact Matching Product"
    );

    // Search wildcard escaping & invalid categoryId rejection
    const wildcardSearch = await fetch(`${BASE_URL}/api/v1/products?q=${encodeURIComponent("%")}`, {
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    assert(
      wildcardSearch.success && wildcardSearch.data.items.length === 0,
      "Search Query Escapes SQL LIKE Wildcards (%)"
    );

    const invalidCatFilter = await fetch(`${BASE_URL}/api/v1/products?categoryId=uncategorized`, {
      headers: { Cookie: cookieA },
    });
    assert(invalidCatFilter.status === 400, "Invalid categoryId Query Rejected (400)");

    // 13. Transactional Bulk Update + Undo
    const bulkRes = await fetch(`${BASE_URL}/api/v1/products/bulk-update`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({
        productIds: [cokeRes.data.id, cappRes.data.id],
        operation: { type: "sale_price_percent", percent: 10 },
      }),
    }).then((r) => r.json());
    assert(bulkRes.success && bulkRes.data.updatedCount === 2, "Bulk Update +10% Applied Atomically");

    const afterBulk = await fetch(`${BASE_URL}/api/v1/products/${cappRes.data.id}`, {
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    assert(afterBulk.data.salePrice === 55, "Bulk Update Reflected on Product (50 -> 55)");

    const undoRes = await fetch(`${BASE_URL}/api/v1/products/undo`, {
      method: "POST",
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    assert(undoRes.success && undoRes.data.revertedAction === "bulk_update", "Undo Reverted Bulk Update");

    const afterUndo = await fetch(`${BASE_URL}/api/v1/products/${cappRes.data.id}`, {
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    assert(afterUndo.data.salePrice === 50, "Product Price Restored After Undo (55 -> 50)");

    // 14. Restrict deleting category with products (409)
    const delCatBlocked = await fetch(`${BASE_URL}/api/v1/categories/${catId}`, {
      method: "DELETE",
      headers: { Cookie: cookieA },
    });
    assert(delCatBlocked.status === 409, "Delete Category With Active Products Blocked (409)");

    // 15. Products cannot be deleted; they are deactivated instead
    const delProd = await fetch(`${BASE_URL}/api/v1/products/${exVatRes.data.id}`, {
      method: "DELETE",
      headers: { Cookie: cookieA },
    });
    assert(delProd.status === 404, "Products Cannot Be Deleted (no DELETE route)");
    const deactivate = await fetch(`${BASE_URL}/api/v1/products/${exVatRes.data.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({ isActive: false }),
    }).then((r) => r.json());
    assert(deactivate.success && deactivate.data.isActive === false, "Product Is Retired By Deactivating It");

    const syncDelta = await fetch(`${BASE_URL}/api/v1/products/sync?sinceVersion=0`, {
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    assert(
      syncDelta.success && syncDelta.data.items.length === 3 && syncDelta.data.items.some((p) => p.id === exVatRes.data.id && p.isActive === false),
      "Sync Delta Includes Deactivated Product"
    );

    // Create a brand new product AFTER earlier edits and verify delta sync catches it
    const newlyAddedRes = await fetch(`${BASE_URL}/api/v1/products`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({
        barcode: "1099",
        name: "Espresso Double",
        salePrice: 30,
        purchasePrice: 5,
        categoryId: catId,
      }),
    }).then((r) => r.json());
    const deltaAfterCreate = await fetch(
      `${BASE_URL}/api/v1/products/sync?sinceVersion=${syncDelta.data.latestVersion}`,
      { headers: { Cookie: cookieA } }
    ).then((r) => r.json());
    assert(
      deltaAfterCreate.success &&
        deltaAfterCreate.data.items.length === 1 &&
        deltaAfterCreate.data.items[0].id === newlyAddedRes.data.id,
      "Sync Delta Captures Newly Created Product After Previous Edits"
    );

    // 16. Register heartbeat & sync status
    const hbRes = await fetch(`${BASE_URL}/api/v1/registers/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({
        terminalId: "POS-TERM-01",
        name: "Front Counter",
        status: "online",
        lastSyncedVersion: deltaAfterCreate.data.latestVersion,
        pendingQueueCount: 0,
      }),
    }).then((r) => r.json());
    assert(hbRes.success && hbRes.data.terminalId === "POS-TERM-01", "POS Register Heartbeat Recorded");

    const syncStatus = await fetch(`${BASE_URL}/api/v1/registers/sync-status`, {
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    assert(
      syncStatus.success &&
        syncStatus.data.totalRegisters === 1 &&
        syncStatus.data.syncedRegisters === 1 &&
        syncStatus.data.syncRatePct === 100,
      "Register Sync Status Reports 100% Synced"
    );

    // 17. Each category supports multiple products (batch add, category/:id/products, includeProducts=true)
    const bakeryCatRes = await fetch(`${BASE_URL}/api/v1/categories`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({ name: "Bakery & Pastries", sequence: 2 }),
    }).then((r) => r.json());
    const bakeryId = bakeryCatRes.data?.id;

    const batchPastriesRes = await fetch(`${BASE_URL}/api/v1/categories/${bakeryId}/products`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify({
        products: [
          {
            barcode: "1005",
            name: "French Butter Croissant",
            description: "Normandy butter, flaky & freshly baked",
            salePrice: 26,
            purchasePrice: 4.9,
            taxId: defaultTax.id,
          },
          {
            barcode: "1006",
            name: "Sourdough Roll w/ Aged Cheese",
            description: "Organic butter & mature Vesterhavsost",
            salePrice: 38,
            purchasePrice: 7.2,
            taxId: defaultTax.id,
          },
        ],
      }),
    }).then((r) => r.json());
    assert(
      batchPastriesRes.success && batchPastriesRes.data.length === 2,
      "Batch Created Multiple Products Under One Category"
    );

    const catProductsRes = await fetch(`${BASE_URL}/api/v1/categories/${bakeryId}/products`, {
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    assert(
      catProductsRes.success &&
        catProductsRes.data.category.id === bakeryId &&
        catProductsRes.data.items.length === 2,
      "GET /categories/:id/products Returns Multiple Products for Category"
    );

    const catsWithProds = await fetch(`${BASE_URL}/api/v1/categories?includeProducts=true`, {
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    const coffeeCat = catsWithProds.data?.find((c) => c.id === catId);
    const bakeryCat = catsWithProds.data?.find((c) => c.id === bakeryId);
    assert(
      catsWithProds.success &&
        coffeeCat?.products?.length === 3 &&
        coffeeCat.productCount === 3 &&
        bakeryCat?.products?.length === 2 &&
        bakeryCat.productCount === 2,
      "Each Category Returns Its Own Multiple Nested Products (?includeProducts=true)"
    );

    // 18. Idempotent demo seed endpoint for merchant B (fresh merchant)
    const seedRes1 = await fetch(`${BASE_URL}/api/v1/products/seed-demo`, {
      method: "POST",
      headers: { Cookie: cookieB },
    }).then((r) => r.json());
    const seedRes2 = await fetch(`${BASE_URL}/api/v1/products/seed-demo`, {
      method: "POST",
      headers: { Cookie: cookieB },
    }).then((r) => r.json());
    assert(
      seedRes1.success &&
        seedRes1.data.totalCategories === 4 &&
        seedRes1.data.totalProducts === 13 &&
        seedRes2.success &&
        seedRes2.data.productsCreated === 0 &&
        seedRes2.data.totalProducts === 13,
      "Demo Seed Endpoint Seeds 4 Categories / 13 Products Idempotently"
    );

    // 19. CSV & Excel template download + Two-step Preview/Import + Upsert + Undo
    const csvTplRes = await fetch(`${BASE_URL}/api/v1/products/import/template?format=csv`, {
      headers: { Cookie: cookieA },
    });
    const csvTplText = await csvTplRes.text();
    assert(
      csvTplRes.ok && csvTplText.includes("barcode,name,category,salePrice"),
      "CSV Import Template Downloaded"
    );

    const xlsxTplRes = await fetch(`${BASE_URL}/api/v1/products/import/template?format=xlsx`, {
      headers: { Cookie: cookieA },
    });
    const xlsxBuf = Buffer.from(await xlsxTplRes.arrayBuffer());
    assert(
      xlsxTplRes.ok && xlsxBuf.length > 100 && xlsxBuf[0] === 0x50 && xlsxBuf[1] === 0x4b,
      "Excel (.xlsx) Import Template Downloaded"
    );

    // Preview CSV with Danish semicolon + comma decimals + new category + existing barcode ("1001")
    const sampleCsv = [
      "barcode;name;category;salePrice;purchasePrice;tax;isStarred",
      '9001;Iced Matcha;Seasonal Drinks;"52,00";"12,50";MOMS25;true',
      '1001;Cappuccino Updated;Coffee & Tea;"54,00";"10,00";25;true',
    ].join("\r\n");

    const previewForm = new FormData();
    previewForm.append("file", new Blob([sampleCsv], { type: "text/csv" }), "import.csv");
    previewForm.append("dryRun", "true");
    previewForm.append("duplicateMode", "upsert");
    previewForm.append("autoCreateCategories", "true");

    const previewRes = await fetch(`${BASE_URL}/api/v1/products/import`, {
      method: "POST",
      headers: { Cookie: cookieA },
      body: previewForm,
    }).then((r) => r.json());
    assert(
      previewRes.success &&
        previewRes.data.dryRun === true &&
        previewRes.data.summary.toCreate === 1 &&
        previewRes.data.summary.toUpdate === 1 &&
        previewRes.data.summary.categoriesToCreate.includes("Seasonal Drinks"),
      "CSV Dry-Run Preview Parses Semicolon Delimiter, Danish Decimals & Upsert Targets"
    );

    // Commit CSV import
    const commitForm = new FormData();
    commitForm.append("file", new Blob([sampleCsv], { type: "text/csv" }), "import.csv");
    commitForm.append("dryRun", "false");
    commitForm.append("duplicateMode", "upsert");
    commitForm.append("autoCreateCategories", "true");

    const commitRes = await fetch(`${BASE_URL}/api/v1/products/import`, {
      method: "POST",
      headers: { Cookie: cookieA },
      body: commitForm,
    }).then((r) => r.json());
    assert(
      commitRes.success &&
        commitRes.data.dryRun === false &&
        commitRes.data.summary.createdCount === 1 &&
        commitRes.data.summary.updatedCount === 1,
      "CSV Import Commits Created & Upserted Products"
    );

    // Import valid XLSX template directly for Merchant A
    const xlsxForm = new FormData();
    xlsxForm.append(
      "file",
      new Blob([xlsxBuf], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      }),
      "template.xlsx"
    );
    xlsxForm.append("dryRun", "false");
    xlsxForm.append("duplicateMode", "skip");

    const xlsxImportRes = await fetch(`${BASE_URL}/api/v1/products/import`, {
      method: "POST",
      headers: { Cookie: cookieA },
      body: xlsxForm,
    }).then((r) => r.json());
    assert(
      xlsxImportRes.success && xlsxImportRes.data.summary.createdCount === 2,
      "Excel (.xlsx) Import Commits Products Successfully"
    );

    // Undo last import
    const undoImportRes = await fetch(`${BASE_URL}/api/v1/products/undo`, {
      method: "POST",
      headers: { Cookie: cookieA },
    }).then((r) => r.json());
    assert(
      undoImportRes.success &&
        undoImportRes.data.revertedAction === "import" &&
        undoImportRes.data.affectedIds.length === 2,
      "Undo Reverts Product Import Atomically"
    );

    // 20. CSV & Excel Product Export (filtered, selected, cross-merchant isolation, round-trip import)
    const exportCsvRes = await fetch(
      `${BASE_URL}/api/v1/products/export?format=csv&starredOnly=true`,
      { headers: { Cookie: cookieA } }
    );
    const exportCsvText = await exportCsvRes.text();
    assert(
      exportCsvRes.ok &&
        exportCsvText.includes("barcode,name,category,salePrice") &&
        exportCsvText.includes("1001"),
      "CSV Product Export Respects Filters"
    );

    const exportXlsxRes = await fetch(
      `${BASE_URL}/api/v1/products/export?format=xlsx&scope=selected&ids=${encodeURIComponent(cappRes.data.id)}`,
      { headers: { Cookie: cookieA } }
    );
    const exportXlsxBuf = Buffer.from(await exportXlsxRes.arrayBuffer());
    assert(
      exportXlsxRes.ok && exportXlsxBuf.length > 100 && exportXlsxBuf[0] === 0x50 && exportXlsxBuf[1] === 0x4b,
      "Excel (.xlsx) Selected Product Export Returns Valid Workbook"
    );

    const crossExportRes = await fetch(
      `${BASE_URL}/api/v1/products/export?format=csv&scope=selected&ids=${encodeURIComponent(cappRes.data.id)}`,
      { headers: { Cookie: cookieB } }
    );
    const crossExportText = await crossExportRes.text();
    assert(
      crossExportRes.ok && !crossExportText.includes("Cappuccino"),
      "Cross-Merchant Selected Product Export Blocked"
    );

    const roundTripForm = new FormData();
    roundTripForm.append("file", new Blob([exportCsvText], { type: "text/csv" }), "roundtrip.csv");
    roundTripForm.append("dryRun", "true");
    roundTripForm.append("duplicateMode", "upsert");

    const roundTripRes = await fetch(`${BASE_URL}/api/v1/products/import`, {
      method: "POST",
      headers: { Cookie: cookieA },
      body: roundTripForm,
    }).then((r) => r.json());
    assert(
      roundTripRes.success &&
        roundTripRes.data.summary.errorCount === 0 &&
        roundTripRes.data.summary.toUpdate >= 1,
      "Exported CSV Round-Trips Through Import Preview Cleanly"
    );

    console.log(`\n=== CATALOG TEST SUMMARY: ${passed} PASSED, ${failed} FAILED ===\n`);
  } catch (err) {
    console.error("Catalog test execution failed:", err);
    failed++;
  } finally {
    for (const email of createdEmails) {
      await executeQuery('DELETE FROM "user" WHERE email = $1;', [email]).catch(() => {});
    }
    if (server) {
      server.close();
    }
    await pool.end();
    process.exit(failed > 0 ? 1 : 0);
  }
}

runCatalogTests();

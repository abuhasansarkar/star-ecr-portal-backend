import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";

const PORT = 5057;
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
  await setMerchantCompany(email, { cvr, companyName: "Copenhagen Flagship Cafe", addressStreet: "Vestergade", addressNumber: "12", postCode: "8000", city: "Aarhus C" });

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

async function runEcrTests() {
  console.log("=== STARTING STARPAY ECR & COMPLIANCE VERIFICATION SUITE ===\n");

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
    const merchantEmail = `ecr_merchant_${ts}@starpay.dk`;
    createdEmails.push(merchantEmail);

    const cookie = await createVerifiedMerchant({
      email: merchantEmail,
      password: "Password123!",
      name: "Mads M.",
      cvr: "00000000",
    });

    // 1. Branches (auto-seeded from merchant profile + create second branch)
    const branchesList = await fetch(`${BASE_URL}/api/v1/branches`, {
      headers: { Cookie: cookie },
    }).then((r) => r.json());
    const mainBranch = branchesList.data?.[0];
    assert(
      branchesList.success && Boolean(mainBranch) && mainBranch.addressCity === "Aarhus C",
      "Default Branch Auto-Seeded From Merchant Profile"
    );

    // 2. POS Roles & Staff Accounts + Session Login/Logout
    const rolesRes = await fetch(`${BASE_URL}/api/v1/staff/roles`, {
      headers: { Cookie: cookie },
    }).then((r) => r.json());
    const cashierRole = rolesRes.data?.find((r) => r.name === "cashier");
    assert(rolesRes.success && Boolean(cashierRole), "Default POS Roles Auto-Seeded (manager, cashier)");

    const staffRes = await fetch(`${BASE_URL}/api/v1/staff`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        branchId: mainBranch.id,
        roleId: cashierRole.id,
        username: "cashier1",
        password: "pin1234",
      }),
    }).then((r) => r.json());
    assert(
      staffRes.success && staffRes.data.username === "cashier1" && staffRes.data.passwordHash === undefined,
      "POS Staff Account Created Without Exposing Password Hash"
    );

    const regRes = await fetch(`${BASE_URL}/api/v1/registers/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        branchId: mainBranch.id,
        terminalId: "ECR-01",
        name: "Counter 1",
        serialNumber: "SN-998877",
        model: "StarPay-T1",
        saftVersion: "1.0",
        status: "online",
      }),
    }).then((r) => r.json());
    assert(regRes.success && regRes.data.serialNumber === "SN-998877", "POS Device Registered With Branch & Serial");

    const loginRes = await fetch(`${BASE_URL}/api/v1/staff/sessions/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        username: "cashier1",
        password: "pin1234",
        deviceId: regRes.data.id,
      }),
    }).then((r) => r.json());
    assert(loginRes.success && Boolean(loginRes.data.session?.id), "POS Staff Session Login Succeeded");

    // 3. Payment Methods & Shift Open
    const pmRes = await fetch(`${BASE_URL}/api/v1/payment-methods`, {
      headers: { Cookie: cookie },
    }).then((r) => r.json());
    assert(
      pmRes.success && pmRes.data.some((m) => m.code === "CASH") && pmRes.data.some((m) => m.code === "MOBILEPAY"),
      "Default Payment Methods Auto-Seeded (CASH, CARD, MOBILEPAY, CRYPTO)"
    );

    const openShiftRes = await fetch(`${BASE_URL}/api/v1/shifts/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        branchId: mainBranch.id,
        staffUserId: staffRes.data.id,
        deviceId: regRes.data.id,
        openingFloat: 500,
      }),
    }).then((r) => r.json());
    assert(openShiftRes.success && openShiftRes.data.openingFloat === 500, "Cash Drawer Shift Opened (500 DKK)");

    // 4. Create category + product and verify product_price_history across create & price edit
    const catRes = await fetch(`${BASE_URL}/api/v1/categories`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ branchId: mainBranch.id, categoryCode: "BEV", name: "Beverages" }),
    }).then((r) => r.json());

    const prodRes = await fetch(`${BASE_URL}/api/v1/products`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        branchId: mainBranch.id,
        categoryId: catRes.data.id,
        productCode: "CAP01",
        barcode: "5701112223334",
        name: "Cappuccino",
        unit: "cup",
        salePrice: 45,
        purchasePrice: 9.5,
        isTaxInclusive: true,
      }),
    }).then((r) => r.json());

    await fetch(`${BASE_URL}/api/v1/products/${prodRes.data.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ salePrice: 50 }),
    });

    const historyRes = await fetch(`${BASE_URL}/api/v1/products/${prodRes.data.id}/price-history`, {
      headers: { Cookie: cookie },
    }).then((r) => r.json());
    assert(
      historyRes.success &&
        historyRes.data.length === 2 &&
        historyRes.data[0].priceInclVat === 50 &&
        historyRes.data[1].priceInclVat === 45 &&
        Boolean(historyRes.data[1].validTo),
      "Product Price History Tracked Across Price Updates"
    );

    // 5. Record POS Sale Transaction (2 x 50 = 100 DKK, Cash paid 150 -> 50 change)
    const txRes = await fetch(`${BASE_URL}/api/v1/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        branchId: mainBranch.id,
        deviceId: regRes.data.id,
        staffUserId: staffRes.data.id,
        shiftId: openShiftRes.data.id,
        staffSessionId: loginRes.data.session.id,
        lines: [{ productId: prodRes.data.id, quantity: 2 }],
        payments: [{ paymentMethodCode: "CASH", amount: 150 }],
      }),
    }).then((r) => r.json());
    assert(
      txRes.success &&
        txRes.data.receiptNumber === 1 &&
        txRes.data.grossAmount === 100 &&
        txRes.data.netAmount === 80 &&
        txRes.data.totalVatAmount === 20 &&
        txRes.data.payments.some((p) => p.isChange && p.amount === -50),
      "POS Transaction Computes Net/VAT/Gross & Change Accurately"
    );

    // 6. Close Shift -> 500 opening + 100 net cash = 600 expected -> 0 difference
    const closeShiftRes = await fetch(`${BASE_URL}/api/v1/shifts/${openShiftRes.data.id}/close`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ closingCashCounted: 600 }),
    }).then((r) => r.json());
    assert(closeShiftRes.success && closeShiftRes.data.cashDifference === 0, "Shift Close Reconciles Cash Drawer (0 Difference)");

    // 7. Refund Transaction
    const refundRes = await fetch(`${BASE_URL}/api/v1/transactions/${txRes.data.id}/refund`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ reason: "Customer changed mind" }),
    }).then((r) => r.json());
    assert(
      refundRes.success &&
        refundRes.data.receiptNumber === 2 &&
        refundRes.data.grossAmount === -100 &&
        refundRes.data.originalTransactionId === txRes.data.id,
      "Transaction Refund Creates Linked Negative Receipt"
    );

    const reverseRefundRes = await fetch(`${BASE_URL}/api/v1/transactions/${refundRes.data.id}/refund`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({}),
    });
    assert(reverseRefundRes.status === 400, "Refunding a Refund Transaction Rejected (400)");

    // 7b. Idempotency: the same clientTransactionId never records a second sale
    const idemKey = `idem-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const idemBody = JSON.stringify({
      clientTransactionId: idemKey,
      lines: [{ productId: prodRes.data.id, quantity: 1 }],
      payments: [{ paymentMethodCode: "CARD", amount: 50 }],
    });
    const idemFirst = await fetch(`${BASE_URL}/api/v1/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: idemBody,
    });
    const idemFirstJson = await idemFirst.json();
    const idemSecond = await fetch(`${BASE_URL}/api/v1/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, "Idempotency-Key": idemKey },
      body: idemBody,
    });
    const idemSecondJson = await idemSecond.json();
    assert(
      idemFirst.status === 201 &&
        idemSecond.status === 200 &&
        idemSecondJson.data.id === idemFirstJson.data.id &&
        idemSecondJson.data.receiptNumber === idemFirstJson.data.receiptNumber,
      "Idempotent Retry Returns Original Sale Instead of Duplicating (200)"
    );

    // 7c. VAT settings of catalog products cannot be overridden on a sale line
    const vatOverride = await fetch(`${BASE_URL}/api/v1/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        lines: [{ productId: prodRes.data.id, quantity: 1, vatRate: 0 }],
        payments: [{ paymentMethodCode: "CARD", amount: 50 }],
      }),
    });
    assert(vatOverride.status === 400, "Product-Line VAT Override Rejected (400)");

    // 7d. Danish cash rounding: 10.13 DKK paid in cash -> amount due 10.00, rounding -0.13
    const roundingRes = await fetch(`${BASE_URL}/api/v1/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        lines: [{ productName: "Open item", quantity: 1, unitPrice: 10.13, vatRate: 25 }],
        payments: [{ paymentMethodCode: "CASH", amount: 20 }],
      }),
    }).then((r) => r.json());
    assert(
      roundingRes.success &&
        roundingRes.data.grossAmount === 10.13 &&
        roundingRes.data.rounding === -0.13 &&
        roundingRes.data.amountDue === 10 &&
        roundingRes.data.payments.some((p) => p.isChange && p.amount === -10),
      "All-Cash Sale Applies 50 øre Cash Rounding"
    );

    // 7e. Training receipts share the merchant's receipt series (SAF-T: nr is sequential per CVR)
    const trainingRes = await fetch(`${BASE_URL}/api/v1/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        isTraining: true,
        lines: [{ productId: prodRes.data.id, quantity: 1 }],
        payments: [{ paymentMethodCode: "CARD", amount: 50 }],
      }),
    }).then((r) => r.json());
    assert(
      trainingRes.success && trainingRes.data.isTraining === true && trainingRes.data.receiptNumber === roundingRes.data.receiptNumber + 1,
      "Training Sale Takes The Next Number In The Shared Receipt Series"
    );

    // Cross-tenant IDOR check on branchId in shift open
    const otherEmail = `ecr_other_${ts}@starpay.dk`;
    createdEmails.push(otherEmail);
    const otherCookie = await createVerifiedMerchant({
      email: otherEmail,
      password: "Password123!",
      name: "Other Owner",
      cvr: "00000000",
    });
    const crossBranchShift = await fetch(`${BASE_URL}/api/v1/shifts/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: otherCookie },
      body: JSON.stringify({ branchId: mainBranch.id, openingFloat: 100 }),
    });
    assert(crossBranchShift.status === 404, "Cross-Merchant Branch Reference Rejected on Shift Open (404)");

    // Cashier discount permission & unsupported currency checks
    const cashierDiscountRes = await fetch(`${BASE_URL}/api/v1/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        staffUserId: staffRes.data.id,
        staffSessionId: loginRes.data.session.id,
        lines: [{ productId: prodRes.data.id, quantity: 1, discount: 5 }],
        payments: [{ paymentMethodCode: "CASH", amount: 45 }],
      }),
    });
    assert(cashierDiscountRes.status === 403, "Cashier Without Discount Permission Rejected (403)");

    const foreignCurrencyRes = await fetch(`${BASE_URL}/api/v1/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        lines: [{ productId: prodRes.data.id, quantity: 1 }],
        payments: [{ paymentMethodCode: "CASH", amount: 50, currency: "USD" }],
      }),
    });
    assert(foreignCurrencyRes.status === 400, "Unsupported Foreign Currency Payment Rejected (400)");

    // 8. Logout staff session
    const logoutRes = await fetch(`${BASE_URL}/api/v1/staff/sessions/logout`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ sessionId: loginRes.data.session.id }),
    }).then((r) => r.json());
    assert(logoutRes.success && Boolean(logoutRes.data.logoutTime), "POS Staff Session Logout Recorded");

    const endedSessionTx = await fetch(`${BASE_URL}/api/v1/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        staffUserId: staffRes.data.id,
        staffSessionId: loginRes.data.session.id,
        lines: [{ productId: prodRes.data.id, quantity: 1 }],
        payments: [{ paymentMethodCode: "CASH", amount: 50 }],
      }),
    });
    assert(endedSessionTx.status === 409, "Ended Staff Session Rejected on New Transaction (409)");

    // 9. Electronic Journal, SAF-T Export, Config Audit Logs & Outbound Sync Queue
    const ejRes = await fetch(`${BASE_URL}/api/v1/compliance/journal`, {
      headers: { Cookie: cookie },
    }).then((r) => r.json());
    const eventTypes = new Set(ejRes.data.map((e) => e.eventType));
    assert(
      ejRes.success &&
        eventTypes.has("STAFF_LOGIN") &&
        eventTypes.has("SHIFT_OPEN") &&
        eventTypes.has("SALE") &&
        eventTypes.has("SHIFT_CLOSE") &&
        eventTypes.has("REFUND") &&
        eventTypes.has("STAFF_LOGOUT"),
      "Electronic Journal Recorded Full Lifecycle Events"
    );

    const verifyRes = await fetch(`${BASE_URL}/api/v1/compliance/journal/verify`, {
      headers: { Cookie: cookie },
    }).then((r) => r.json());
    assert(
      verifyRes.success && verifyRes.data.valid === true && verifyRes.data.checkedEvents >= 6,
      "Electronic Journal Hash Chain Verifies Intact"
    );

    const tamper = await executeQuery(
      "UPDATE electronic_journal_events SET data = 'tampered' WHERE id = (SELECT MAX(id) FROM electronic_journal_events);"
    ).then(
      () => "updated",
      (err) => err.message
    );
    assert(String(tamper).includes("append-only"), "Database Blocks Tampering With Journal Events (append-only)");

    const saftRes = await fetch(`${BASE_URL}/api/v1/compliance/saft-exports`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({
        branchId: mainBranch.id,
        exportType: "PERIODIC",
        periodStart: new Date(Date.now() - 3600000).toISOString(),
        periodEnd: new Date(Date.now() + 3600000).toISOString(),
      }),
    }).then((r) => r.json());
    assert(
      saftRes.success && Boolean(saftRes.data.fileHash) && saftRes.data.summaryJson.transactionCount === 2,
      "SAF-T Export Generated With SHA-256 Hash & Period Totals"
    );

    const saftDownloadRes = await fetch(`${BASE_URL}/api/v1/compliance/saft-exports/${saftRes.data.id}/download`, {
      headers: { Cookie: cookie },
    });
    const saftXmlText = await saftDownloadRes.text();
    assert(
      saftDownloadRes.ok &&
        saftXmlText.includes('<auditfile xmlns="urn:StandardAuditFile-Taxation-CashRegister:DK">') &&
        saftXmlText.includes("<cashtransaction>") &&
        saftXmlText.includes("<signature>") &&
        saftXmlText.includes("<certificateData>") &&
        saftXmlText.includes("<predefinedBasicID>11001</predefinedBasicID>"),
      "SAF-T Export XML Uses The Danish Cash Register Format With Signatures"
    );

    const auditRes = await fetch(`${BASE_URL}/api/v1/compliance/audit-logs`, {
      headers: { Cookie: cookie },
    }).then((r) => r.json());
    assert(auditRes.success && auditRes.data.length >= 2, "Config Audit Logs Recorded Product Changes");

    const outboundRes = await fetch(`${BASE_URL}/api/v1/sync/outbound?status=pending`, {
      headers: { Cookie: cookie },
    }).then((r) => r.json());
    assert(outboundRes.success && outboundRes.data.length >= 2, "Outbound Sync Queue Populated");

    const ackRes = await fetch(`${BASE_URL}/api/v1/sync/outbound/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ syncIds: outboundRes.data.map((i) => i.id) }),
    }).then((r) => r.json());
    assert(
      ackRes.success && ackRes.data.acknowledgedCount === outboundRes.data.length,
      "Outbound Sync Events Acknowledged"
    );

    console.log(`\n=== ECR & COMPLIANCE TEST SUMMARY: ${passed} PASSED, ${failed} FAILED ===\n`);
  } catch (err) {
    console.error("ECR test execution failed:", err);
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

runEcrTests();

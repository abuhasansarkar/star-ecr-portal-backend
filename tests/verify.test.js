import "../src/config/env.js";
import app from "../src/app.js";
import { initializeDatabase, pool, executeQuery } from "../src/config/db.js";
import { auth } from "../src/config/auth.js";
import { provisionTestStaff } from "./helpers/platform.js";

const PORT = 5055;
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

async function signUpTestUser({ email, password, name, cvr }) {
  const result = await auth.api.signUpEmail({
    body: {
      email,
      password,
      name,
    },
  });
  await setMerchantCompany(email, { cvr, companyName: "Test Admin Co", addressStreet: "Testvej", addressNumber: "1", postCode: "2100", city: "København Ø" });
  return result;
}

async function runTests() {
  console.log("=== STARTING STARPAY BACKEND VERIFICATION SUITE ===\n");

  await initializeDatabase();
  server = app.listen(PORT);
  console.log(`Test server running on port ${PORT}\n`);

  const BASE_URL = `http://localhost:${PORT}`;
  let passed = 0;
  let failed = 0;
  const createdEmails = [];
  const createdWhitelistEmails = [];

  function assert(condition, testName, details = "") {
    if (condition) {
      console.log(`✅ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`❌ FAIL: ${testName}${details ? ` - ${details}` : ""}`);
      failed++;
    }
  }

  try {
    // 1. Health check (including DB probe)
    const healthRes = await fetch(`${BASE_URL}/api/v1/health`).then((r) => r.json());
    assert(
      healthRes.success && healthRes.data.status === "healthy" && healthRes.data.database === "connected",
      "API & DB Health Check"
    );

    // 2. CVR lookup standard (37990485)
    const cvrStandard = await fetch(`${BASE_URL}/api/v1/cvr/lookup?cvr=37990485`).then((r) => r.json());
    assert(
      cvrStandard.success && cvrStandard.data.companyName === "Worksome ApS" && cvrStandard.data.isCryptoOnly === false,
      "Standard CVR Lookup (Worksome ApS)"
    );

    // 3. CVR crypto bypass (00000000)
    const cvrCrypto = await fetch(`${BASE_URL}/api/v1/cvr/lookup?cvr=00000000`).then((r) => r.json());
    assert(
      cvrCrypto.success && cvrCrypto.data.isCryptoOnly === true && cvrCrypto.data.cvr === "00000000",
      "Crypto CVR Bypass (00000000)"
    );

    // 4. CVR validation (invalid digits)
    const cvrInvalid = await fetch(`${BASE_URL}/api/v1/cvr/lookup?cvr=123`).then((r) => r.json());
    assert(
      cvrInvalid.success === false && cvrInvalid.statusCode === 400,
      "CVR Format Validation (Rejects non-8-digit input)"
    );

    // 5. Unauthenticated access to protected endpoints is rejected
    const unauthList = await fetch(`${BASE_URL}/api/v1/auth/crypto-whitelist`);
    assert(unauthList.status === 401, "Crypto Whitelist List Requires Auth (401)");

    const unauthAdd = await fetch(`${BASE_URL}/api/v1/auth/crypto-whitelist`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "attacker@evil.com", merchantName: "Evil Co" }),
    });
    assert(unauthAdd.status === 401, "Crypto Whitelist Add Requires Auth (401)");

    const unauthMe = await fetch(`${BASE_URL}/api/v1/auth/me`);
    assert(unauthMe.status === 401, "Profile /me Requires Auth (401)");

    const unauthOnboarding = await fetch(`${BASE_URL}/api/v1/auth/complete-google-onboarding`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cvr: "00000000" }),
    });
    assert(unauthOnboarding.status === 401, "Google Onboarding Requires Auth (401)");

    // 6. Crypto whitelist check (pre-approved vs unknown). The test owns its fixture instead of
    // relying on the development-only seed row, so it also passes in CI (NODE_ENV=test).
    const preApprovedEmail = `wl_pre_${Date.now()}@example.test`;
    await executeQuery(
      "INSERT INTO crypto_whitelist (email, merchant_name, is_active, notes) VALUES ($1, 'Test Crypto Merchant', true, 'verify.test fixture');",
      [preApprovedEmail]
    );
    createdWhitelistEmails.push(preApprovedEmail);
    const wlPre = await fetch(
      `${BASE_URL}/api/v1/auth/crypto-whitelist/check?email=${encodeURIComponent(preApprovedEmail)}`
    ).then((r) => r.json());
    assert(wlPre.success && wlPre.data.isWhitelisted === true, "Crypto Whitelist Check: Pre-approved email");

    const wlNon = await fetch(`${BASE_URL}/api/v1/auth/crypto-whitelist/check?email=stranger@unknown.com`).then((r) =>
      r.json()
    );
    assert(wlNon.success && wlNon.data.isWhitelisted === false, "Crypto Whitelist Check: Unauthorized email");

    // 7. A merchant edits their own contact details; whitelist management needs a platform membership
    const ts = Date.now();
    const adminEmail = `admin_${ts}@starpay.com`;
    createdEmails.push(adminEmail);
    await signUpTestUser({
      email: adminEmail,
      password: "AdminPassword123!",
      name: "Admin User",
      cvr: "00000000",
    });
    await executeQuery('UPDATE "user" SET "emailVerified" = true WHERE LOWER(email) = $1;', [adminEmail]);

    const adminSignInRes = await fetch(`${BASE_URL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:3000",
      },
      body: JSON.stringify({ email: adminEmail, password: "AdminPassword123!" }),
    });
    const adminCookie = adminSignInRes.headers.get("set-cookie");
    assert(adminSignInRes.ok && Boolean(adminCookie), "Admin Sign-In Returns Session Cookie");

    const patchMe = await fetch(`${BASE_URL}/api/v1/auth/me`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
      },
      body: JSON.stringify({ mobileNo: "+45 11 22 33 44", countryCode: "dk" }),
    }).then((r) => r.json());
    assert(
      patchMe.success && patchMe.data.user.mobileNo === "+45 11 22 33 44" && patchMe.data.user.countryCode === "DK",
      "Merchant Updates Contact Info via PATCH /me"
    );

    // The role alone opens nothing: staff also need an active membership and two-factor sign-in.
    await executeQuery('UPDATE "user" SET role = $1 WHERE LOWER(email) = $2;', ["admin", adminEmail]);
    const noMembership = await fetch(`${BASE_URL}/api/v1/admin/me`, { headers: { Cookie: adminCookie } });
    assert(noMembership.status === 403, "Admin role without a platform membership is refused (403)");
    await provisionTestStaff(adminEmail, "admin");

    // Admin adds new email to crypto whitelist
    const uniqueCryptoEmail = `crypto_merchant_${ts}@starpay.com`;
    createdWhitelistEmails.push(uniqueCryptoEmail);
    const addWl = await fetch(`${BASE_URL}/api/v1/auth/crypto-whitelist`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
      },
      body: JSON.stringify({
        email: uniqueCryptoEmail,
        merchantName: "Automated Crypto Test Ltd",
        country: "se",
        registrationNumber: "556677-8899",
        notes: "Test seed",
      }),
    }).then((r) => r.json());
    assert(addWl.success && addWl.data.email === uniqueCryptoEmail, "Admin Adds New Email to Crypto Whitelist");
    assert(
      addWl.data.country === "SE" && addWl.data.registrationNumber === "556677-8899" && Boolean(addWl.data.approvedByUserId) && Boolean(addWl.data.approvedAt),
      "Whitelist entry stores the business record and who approved it"
    );
    const noKyb = await fetch(`${BASE_URL}/api/v1/auth/crypto-whitelist`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: adminCookie },
      body: JSON.stringify({ email: `nokyb_${ts}@starpay.com`, merchantName: "No Record Ltd" }),
    });
    assert(noKyb.status === 400, "Whitelist approval without country and registration number is rejected (400)");

    // Admin toggles whitelist entry inactive then active, and updates profile via PATCH /me
    const patchWl = await fetch(`${BASE_URL}/api/v1/auth/crypto-whitelist/${addWl.data.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
      },
      body: JSON.stringify({ isActive: false, notes: "Temporarily paused" }),
    }).then((r) => r.json());
    assert(patchWl.success && patchWl.data.isActive === false, "Admin Updates Crypto Whitelist Entry (PATCH)");

    await fetch(`${BASE_URL}/api/v1/auth/crypto-whitelist/${addWl.data.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
      },
      body: JSON.stringify({ isActive: true }),
    });

    const tempWl = await fetch(`${BASE_URL}/api/v1/auth/crypto-whitelist`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: adminCookie,
      },
      body: JSON.stringify({
        email: `temp_delete_${ts}@starpay.com`,
        merchantName: "Temp Delete Ltd",
        country: "DE",
        registrationNumber: "HRB 12345",
      }),
    }).then((r) => r.json());
    const delWl = await fetch(`${BASE_URL}/api/v1/auth/crypto-whitelist/${tempWl.data.id}`, {
      method: "DELETE",
      headers: { Cookie: adminCookie },
    }).then((r) => r.json());
    assert(delWl.success && delWl.data.deleted === true, "Admin Deletes Crypto Whitelist Entry (DELETE)");

    // 8. Crypto signup rejection for non-whitelisted email
    const rejectSignup = await fetch(`${BASE_URL}/api/v1/auth/signup-merchant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ acceptedTerms: true,
        email: `unauthorized_${ts}@domain.com`,
        password: "SecurePassword123!",
        name: "Unauthorized Merchant",
        cvr: "00000000",
      }),
    }).then((r) => r.json());
    assert(
      rejectSignup.success === false && rejectSignup.statusCode === 403,
      "Crypto Signup Protection (Rejects unauthorized email with 403 Forbidden)"
    );

    // 9. Crypto signup success for whitelisted email
    createdEmails.push(uniqueCryptoEmail);
    const cryptoSignup = await fetch(`${BASE_URL}/api/v1/auth/signup-merchant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ acceptedTerms: true,
        email: uniqueCryptoEmail,
        password: "CryptoPassword123!",
        name: "Crypto Merchant Lead",
        cvr: "00000000",
      }),
    }).then((r) => r.json());
    assert(
      cryptoSignup.success && cryptoSignup.data.isCryptoOnly === true,
      "Crypto Signup Success for Whitelisted Merchant"
    );

    // 10. Reject dissolved / inactive company signup
    const dissolvedSignup = await fetch(`${BASE_URL}/api/v1/auth/signup-merchant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ acceptedTerms: true,
        email: `dissolved_${ts}@example.com`,
        password: "Password123!",
        name: "Dissolved Tester",
        cvr: "99999999",
        companyName: "Nordic Dissolved Trading ApS",
        addressStreet: "Industrivej",
        addressNumber: "4",
        postCode: "5000",
        city: "Odense C",
      }),
    }).then((r) => r.json());
    assert(
      dissolvedSignup.success === false && dissolvedSignup.statusCode === 400,
      "Rejects Inactive/Dissolved CVR Registration (400)"
    );

    // 11. Standard company signup with CVR and address fields
    const testCvr = "37990485";
    await executeQuery('DELETE FROM "user" WHERE cvr = $1;', [testCvr]);

    const standardEmail = `standard_merchant_${ts}@example.com`;
    createdEmails.push(standardEmail);
    const stdSignup = await fetch(`${BASE_URL}/api/v1/auth/signup-merchant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ acceptedTerms: true,
        email: standardEmail,
        password: "StandardPassword123!",
        name: "Mads Hansen",
        cvr: testCvr,
        companyName: "Worksome ApS",
        addressStreet: "Toldbodgade",
        addressNumber: "35, 1.",
        postCode: "1253",
        city: "København K",
      }),
    }).then((r) => r.json());
    assert(
      stdSignup.success && stdSignup.data.user.email === standardEmail,
      "Standard Merchant Signup with Company & Address Data"
    );
    const terms = await executeQuery(`SELECT "termsAcceptedAt", "termsVersion" FROM "user" WHERE LOWER(email) = $1`, [standardEmail.toLowerCase()]);
    assert(terms.rows[0]?.termsAcceptedAt && terms.rows[0]?.termsVersion, "Signup stores when and which version of the terms was accepted");

    // 12. Duplicate CVR rejected with 409 and check-cvr hides companyName
    const dupCvrRes = await fetch(`${BASE_URL}/api/v1/auth/signup-merchant`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ acceptedTerms: true,
        email: `dup_cvr_${ts}@example.com`,
        password: "StandardPassword123!",
        name: "Duplicate User",
        cvr: testCvr,
        companyName: "Worksome ApS",
        addressStreet: "Toldbodgade",
        addressNumber: "35, 1.",
        postCode: "1253",
        city: "København K",
      }),
    }).then((r) => r.json());
    assert(dupCvrRes.success === false && dupCvrRes.statusCode === 409, "Duplicate CVR Rejected (409 Conflict)");

    const checkCvrRes = await fetch(`${BASE_URL}/api/v1/auth/check-cvr?cvr=${testCvr}`).then((r) => r.json());
    assert(
      checkCvrRes.success && checkCvrRes.data.alreadyRegistered === true && checkCvrRes.data.companyName === null,
      "Check CVR Reports Registered Without Leaking Company Name"
    );

    // 13. Sign-in blocked before email OTP verification
    const unverifiedSignIn = await fetch(`${BASE_URL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:3000",
      },
      body: JSON.stringify({ email: standardEmail, password: "StandardPassword123!" }),
    });
    const unverifiedBody = await unverifiedSignIn.json().catch(() => ({}));
    assert(
      unverifiedSignIn.status === 403 && unverifiedBody.code === "EMAIL_NOT_VERIFIED",
      "Sign-In Blocked Until Email Is Verified (EMAIL_NOT_VERIFIED)"
    );

    // 14. Send & verify email OTP (and block cross-user OTP reuse)
    const sendOtp = await fetch(`${BASE_URL}/api/v1/auth/otp/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: standardEmail,
        type: "email-verification",
      }),
    }).then((r) => r.json());
    assert(sendOtp.success, "Send Email OTP Verification Code");

    const { rows: verificationRows } = await executeQuery(
      'SELECT value FROM verification WHERE identifier = $1 ORDER BY "expiresAt" DESC LIMIT 1;',
      [`email-verification-otp-${standardEmail}`]
    );
    const rawValue = verificationRows[0]?.value || "";
    const otpCode = rawValue.includes(":") ? rawValue.split(":")[0] : rawValue;

    // Cross-user OTP attack attempt: use standardEmail's OTP for uniqueCryptoEmail
    const crossUserVerify = await fetch(`${BASE_URL}/api/v1/auth/otp/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: uniqueCryptoEmail, otp: otpCode }),
    });
    assert(!crossUserVerify.ok, "Cross-User OTP Verification Blocked");

    const verifyRes = await fetch(`${BASE_URL}/api/v1/auth/otp/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: standardEmail, otp: otpCode }),
    }).then((r) => r.json());
    assert(verifyRes.success, "Verify Email OTP Code");

    // 15. Sign-in after verification succeeds, /me hides session.token, and non-admin gets 403 on whitelist
    const merchantSignIn = await fetch(`${BASE_URL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:3000",
      },
      body: JSON.stringify({ email: standardEmail, password: "StandardPassword123!" }),
    });
    const merchantCookie = merchantSignIn.headers.get("set-cookie");
    assert(merchantSignIn.ok && Boolean(merchantCookie), "Verified Merchant Sign-In Succeeds");

    const meRes = await fetch(`${BASE_URL}/api/v1/auth/me`, {
      headers: { Cookie: merchantCookie },
    }).then((r) => r.json());
    assert(
      meRes.success && meRes.data.user.email === standardEmail && meRes.data.session?.token === undefined,
      "Profile /me Succeeds Without Exposing Raw Session Token"
    );

    const nonAdminWhitelist = await fetch(`${BASE_URL}/api/v1/auth/crypto-whitelist`, {
      headers: { Cookie: merchantCookie },
    });
    assert(nonAdminWhitelist.status === 403, "Non-Admin Rejected From Whitelist Admin List (403)");

    // 16. Forgot Password OTP: pre-check + reset + sign-in with new password
    const forgotOtp = await fetch(`${BASE_URL}/api/v1/auth/otp/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: standardEmail,
        type: "forget-password",
      }),
    }).then((r) => r.json());
    assert(forgotOtp.success, "Forgot Password: Request Reset OTP");

    const { rows: resetRows } = await executeQuery(
      'SELECT value FROM verification WHERE identifier = $1 ORDER BY "expiresAt" DESC LIMIT 1;',
      [`forget-password-otp-${standardEmail}`]
    );
    const resetRaw = resetRows[0]?.value || "";
    const resetOtp = resetRaw.includes(":") ? resetRaw.split(":")[0] : resetRaw;

    const badResetCheck = await fetch(`${BASE_URL}/api/v1/auth/otp/verify-reset-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: standardEmail, otp: "000000" }),
    });
    assert(!badResetCheck.ok, "Reset OTP Pre-Check Rejects Invalid Code");

    const goodResetCheck = await fetch(`${BASE_URL}/api/v1/auth/otp/verify-reset-code`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: standardEmail, otp: resetOtp }),
    }).then((r) => r.json());
    assert(goodResetCheck.success && goodResetCheck.data.valid === true, "Reset OTP Pre-Check Accepts Valid Code");

    const resetRes = await fetch(`${BASE_URL}/api/v1/auth/password/reset-with-otp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: standardEmail,
        otp: resetOtp,
        password: "NewStrongPassword456!",
      }),
    }).then((r) => r.json());
    assert(resetRes.success, "Reset Password With OTP Succeeds");

    const newPwSignIn = await fetch(`${BASE_URL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:3000",
      },
      body: JSON.stringify({ email: standardEmail, password: "NewStrongPassword456!" }),
    });
    assert(newPwSignIn.ok, "Sign-In With Reset Password Succeeds");

    console.log(`\n=== TEST SUMMARY: ${passed} PASSED, ${failed} FAILED ===\n`);
  } catch (err) {
    console.error("Test execution failed:", err);
    failed++;
  } finally {
    // Cleanup test records
    for (const email of createdEmails) {
      await executeQuery('DELETE FROM "user" WHERE email = $1;', [email]).catch(() => {});
      await executeQuery("DELETE FROM verification WHERE identifier LIKE '%' || $1;", [email]).catch(() => {});
    }
    for (const email of createdWhitelistEmails) {
      await executeQuery("DELETE FROM crypto_whitelist WHERE email = $1;", [email]).catch(() => {});
    }
    if (server) {
      server.close();
    }
    await pool.end();
    process.exit(failed > 0 ? 1 : 0);
  }
}

runTests();

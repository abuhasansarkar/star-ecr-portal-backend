import { env } from "../config/env.js";
import { initializeDatabase, db, pool, executeQuery } from "../config/db.js";
import { user as userTable } from "../db/schema.js";
import { auth } from "../config/auth.js";
import { eq } from "drizzle-orm";
import { seedDemoDataForMerchant } from "../services/seed.service.js";

const DEMO_EMAIL = process.env.SEED_DEMO_EMAIL?.trim() || "demo@starpay.dk";
const DEMO_PASSWORD = process.env.SEED_DEMO_PASSWORD || "DemoPassword123!";
const DEMO_CVR = "39482819";

async function ensureDemoMerchant() {
  const existingByEmail = await db
    .select()
    .from(userTable)
    .where(eq(userTable.email, DEMO_EMAIL))
    .limit(1);

  if (existingByEmail.length > 0) {
    return existingByEmail[0];
  }

  const existingByCvr = await db
    .select()
    .from(userTable)
    .where(eq(userTable.cvr, DEMO_CVR))
    .limit(1);

  const effectiveCvr = existingByCvr.length > 0 ? "00000000" : DEMO_CVR;

  const created = await auth.api.signUpEmail({
    body: {
      email: DEMO_EMAIL,
      password: DEMO_PASSWORD,
      name: "Mads M.",
    },
  });

  // Company fields are server-controlled (input: false in Better Auth), so set them directly.
  await executeQuery(
    `UPDATE "user" SET "emailVerified" = true, role = $1, cvr = $2, "companyName" = $3,
       "addressStreet" = $4, "addressNumber" = $5, "postCode" = $6, city = $7, "isCryptoOnly" = $8,
       "cvrVerifiedAt" = COALESCE("cvrVerifiedAt", NOW()), "cvrVerificationMethod" = COALESCE("cvrVerificationMethod", 'seed')
     WHERE id = $9;`,
    [
      "merchant",
      effectiveCvr,
      "Copenhagen Flagship Cafe",
      "Vestergade",
      "12",
      "8000",
      "Aarhus C",
      effectiveCvr === "00000000",
      created.user.id,
    ]
  );

  return created.user;
}

async function runSeed() {
  if (env.NODE_ENV === "production") {
    console.error("Refusing to run demo seeder in production environment.");
    process.exit(1);
  }

  const seedAllMerchants = process.argv.includes("--all-merchants");

  console.log("=== STARPAY DEMO DATA SEEDER ===");
  try {
    await initializeDatabase();

    // 1. Ensure demo merchant exists
    const demoUser = await ensureDemoMerchant();
    const demoSummary = await seedDemoDataForMerchant(demoUser.id);
    console.log("Seeded demo merchant:", DEMO_EMAIL);
    console.log("Demo summary:", demoSummary);

    // 2. Only seed other existing merchants when explicitly requested via --all-merchants
    if (seedAllMerchants) {
      const allMerchants = await db.select().from(userTable);
      for (const merchant of allMerchants) {
        if (merchant.id === demoUser.id || !merchant.cvr) continue;
        const summary = await seedDemoDataForMerchant(merchant.id);
        console.log(`Ensured demo catalog for existing merchant ${merchant.email}:`, summary);
      }
    }

    console.log("=== SEED COMPLETED SUCCESSFULLY ===");
  } catch (err) {
    console.error("Seed failed:", err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

runSeed();

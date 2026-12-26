// Demo products with scannable barcodes, for testing a barcode scanner against a real server.
// Run it against the intended database only (DATABASE_URL); on a Docker server: docker exec -it <backend container> npm run demo:catalog -- ...
//
//   npm run demo:catalog -- --email shop@example.dk              preview only (writes nothing)
//   npm run demo:catalog -- --email shop@example.dk --commit     add the missing demo products and link the pant
//   npm run demo:catalog -- --email shop@example.dk --reset      also put existing demo products back to the demo values
//   npm run demo:catalog -- --email shop@example.dk --pause      pause every demo product again (products are never deleted)
//   npm run demo:catalog -- --sheet                              rewrite scripts/demo/barcode-sheet.html from the CSV
//
// --merchant <user id> may be used instead of --email. Without a server shell, upload
// scripts/demo/barcode-demo-products.csv in the portal (Products → Import) instead; link the pant by hand there.
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pool } from "../src/config/db.js";
import {
  DEMO_SHEET_PATH,
  importDemoCatalog,
  pauseDemoCatalog,
  previewDemoCatalog,
  printedCode,
  readDemoRows,
  renderBarcodeSheet,
} from "./demo/demoCatalog.js";

const USAGE = "Usage: npm run demo:catalog -- (--email <address> | --merchant <user id>) [--commit | --reset | --pause]   or   -- --sheet";

async function findMerchant({ email, merchant }) {
  const { rows } = await pool.query(
    `SELECT id, email, "companyName", cvr, role FROM "user" WHERE ${email ? "lower(email) = lower($1)" : "id = $1"}`,
    [email ?? merchant]
  );
  const user = rows[0];
  if (!user) throw new Error(`No account found for ${email ?? merchant}.`);
  if (user.role !== "merchant" || !user.cvr) throw new Error(`${user.email} is not a merchant with a completed company profile.`);
  return user;
}

async function main() {
  const { values } = parseArgs({
    options: {
      email: { type: "string" },
      merchant: { type: "string" },
      commit: { type: "boolean", default: false },
      reset: { type: "boolean", default: false },
      pause: { type: "boolean", default: false },
      sheet: { type: "boolean", default: false },
    },
  });

  if (values.sheet) {
    await writeFile(DEMO_SHEET_PATH, renderBarcodeSheet(await readDemoRows()), "utf8");
    console.log(`Barcode sheet written: ${DEMO_SHEET_PATH}`);
    return;
  }
  if (!values.email === !values.merchant || [values.commit, values.reset, values.pause].filter(Boolean).length > 1) throw new Error(USAGE);

  const merchant = await findMerchant(values);
  console.log(`Merchant: ${merchant.companyName ?? "(no name)"} (CVR ${merchant.cvr}, ${merchant.email})`);

  if (values.pause) {
    console.log(`Paused ${await pauseDemoCatalog(merchant.id)} demo product(s).`);
    return;
  }
  if (values.commit || values.reset) {
    const { summary, linked } = await importDemoCatalog(merchant.id, { reset: values.reset });
    console.log(`Created ${summary.createdCount}, updated ${summary.updatedCount}, skipped ${summary.skippedCount} (already there); linked pant to ${linked} drink(s).`);
    if (summary.categoriesCreated?.length) console.log(`New categories: ${summary.categoriesCreated.join(", ")}`);
  } else {
    const preview = await previewDemoCatalog(merchant.id);
    const s = preview.summary;
    console.log(`Preview: ${s.toCreate} to create, ${s.toSkip} already there, ${s.errorCount} with errors. Nothing was written.`);
    for (const row of preview.rows.filter((r) => r.errors?.length)) console.log(`  row ${row.rowNumber} ${row.barcode}: ${row.errors.join("; ")}`);
    console.log("Run again with --commit to import.");
  }

  console.log("\nScan to test (GET /api/v1/products/barcode/<code>):");
  for (const r of await readDemoRows()) console.log(`  ${printedCode(r.barcode).padEnd(14)} ${r.name.padEnd(24)} ${r.salePrice.padStart(6)} kr${r.isActive === "false" ? "   (paused → 409)" : ""}`);
}

main()
  .then(() => pool.end())
  .catch(async (error) => {
    console.error(error.message || error);
    await pool.end();
    process.exit(1);
  });

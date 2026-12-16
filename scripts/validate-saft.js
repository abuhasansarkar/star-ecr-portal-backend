#!/usr/bin/env node
/**
 * Validates generated SAF-T Cash Register XML files.
 *
 *   node scripts/validate-saft.js [file.xml ...]
 *
 * Without arguments it checks every *.xml in SAFT_STORAGE_DIR. Uses xmllint (libxml2), or on Windows
 * without xmllint the .NET schema validator (scripts/validate-saft.ps1):
 *  - always: well-formedness
 *  - when an XSD is present (SAFT_XSD_PATH, or the first *.xsd in compliance/saft/): full schema validation
 * Exit code 1 on any invalid file, so CI fails.
 */
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { env } from "../src/config/env.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const xsdDir = path.join(root, "compliance", "saft");

function findXsd() {
  if (process.env.SAFT_XSD_PATH) return path.resolve(process.env.SAFT_XSD_PATH);
  if (!fs.existsSync(xsdDir)) return null;
  const xsd = fs.readdirSync(xsdDir).find((f) => f.toLowerCase().endsWith(".xsd"));
  return xsd ? path.join(xsdDir, xsd) : null;
}

function findFiles() {
  const args = process.argv.slice(2).filter(arg => arg !== "--strict");
  if (args.length) return args.map((a) => path.resolve(a));
  const dir = path.resolve(env.SAFT_STORAGE_DIR || path.join(root, "storage", "saft-exports"));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".xml")).map((f) => path.join(dir, f));
}

const xsd = findXsd();
const files = findFiles();
if (process.argv.includes("--strict") && (!xsd || !fs.existsSync(xsd) || !files.length)) {
  console.error("Strict SAF-T validation requires the official schema and at least one XML export.");
  process.exit(1);
}
if (files.length === 0) {
  console.log("No SAF-T XML files to validate.");
  process.exit(0);
}

const probe = spawnSync("xmllint", ["--version"], { encoding: "utf8" });
if (probe.error) {
  if (process.platform === "win32" && xsd) {
    console.log(`Validating ${files.length} file(s) against ${path.relative(root, xsd)} (.NET, xmllint not installed)`);
    const ps = spawnSync(
      "powershell",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(root, "scripts", "validate-saft.ps1"), "-Xsd", xsd, ...files],
      { encoding: "utf8" }
    );
    process.stdout.write(ps.stdout || "");
    if (ps.status !== 0) {
      console.error("SAF-T validation failed.", ps.stderr || "");
      process.exit(1);
    }
    console.log("All SAF-T files valid.");
    process.exit(0);
  }
  console.error("xmllint is not installed (apt-get install libxml2-utils / brew install libxml2 / choco install xsltproc).");
  process.exit(1);
}
console.log(xsd ? `Validating ${files.length} file(s) against ${path.relative(root, xsd)}` : `No XSD found in compliance/saft/: checking well-formedness of ${files.length} file(s) only.`);

let invalid = 0;
for (const file of files) {
  const args = xsd ? ["--noout", "--schema", xsd, file] : ["--noout", file];
  const result = spawnSync("xmllint", args, { encoding: "utf8" });
  if (result.status === 0) {
    console.log(`  OK      ${path.basename(file)}`);
  } else {
    invalid++;
    console.log(`  INVALID ${path.basename(file)}\n${(result.stderr || "").split("\n").slice(0, 10).map((l) => `          ${l}`).join("\n")}`);
  }
}
if (invalid) {
  console.error(`${invalid} invalid SAF-T file(s).`);
  process.exit(1);
}
console.log("All SAF-T files valid.");

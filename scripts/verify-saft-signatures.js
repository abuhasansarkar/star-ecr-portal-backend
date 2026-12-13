#!/usr/bin/env node
/**
 * Checks the digital signatures in Danish SAF-T Cash Register files the way SKAT's verification
 * does: the signed string is rebuilt from the XML alone and verified with the key in
 * <certificateData>, and each signature must chain to the previous transaction of its register.
 *
 *   node scripts/verify-saft-signatures.js [--allow-partial] <file.xml> [...]
 *
 * The first transaction of a register in a file can continue a chain from an earlier period. Its
 * previous signature is then not in the file, so it cannot be verified here: that counts as a
 * failure unless --allow-partial is given (then it is only reported as UNVERIFIED).
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";

const allowPartial = process.argv.includes("--allow-partial");
const files = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!files.length) {
  console.error("Usage: node scripts/verify-saft-signatures.js <file.xml> [...]");
  process.exit(1);
}

const decode = (s) =>
  s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const first = (xml, tag) => {
  const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? decode(m[1]) : null;
};
const blocks = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => m[1]);

function publicKeyFrom(pem) {
  if (pem.includes("BEGIN CERTIFICATE")) return new crypto.X509Certificate(pem).publicKey;
  return crypto.createPublicKey(pem);
}

let failures = 0;
for (const file of files) {
  const xml = fs.readFileSync(file, "utf8");
  const companyIdent = first(xml, "companyIdent");
  let checked = 0;
  const problems = [];
  for (const register of blocks(xml, "cashregister")) {
    const registerID = first(register, "registerID");
    let previous = null;
    for (const ct of blocks(register, "cashtransaction")) {
      const head = ct.split("<ctLine>")[0];
      const signature = first(ct, "signature");
      const nr = first(head, "nr");
      const data = [
        previous ?? "0",
        nr,
        first(head, "transID"),
        first(head, "transType"),
        first(head, "transDate"),
        first(head, "transTime"),
        first(head, "empID"),
        first(head, "transAmntIn"),
        first(head, "transAmntEx"),
        registerID,
        companyIdent,
      ].join(";");
      const key = publicKeyFrom(first(ct, "certificateData"));
      const digest = crypto.createHash("sha512").update(data, "utf8").digest();
      const verify = (d) =>
        crypto.verify("sha512", d, { key, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(signature, "base64"));
      if (!verify(digest)) {
        problems.push(
          previous === null
            ? { hard: !allowPartial, text: `UNVERIFIED register ${registerID} nr ${nr}: does not verify as the start of a chain ("0"); if it continues an earlier export, check it together with that file` }
            : { hard: true, text: `INVALID register ${registerID} nr ${nr}: signature does not verify` }
        );
      }
      previous = signature;
      checked++;
    }
  }
  const hard = problems.filter((p) => p.hard);
  failures += hard.length;
  console.log(`${hard.length ? "FAILED " : problems.length ? "PARTIAL" : "OK     "} ${path.basename(file)}: ${checked} signature(s) checked`);
  for (const p of problems) console.log(`          ${p.text}`);
}
process.exit(failures ? 1 : 0);

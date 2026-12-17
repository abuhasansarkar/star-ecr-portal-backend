/**
 * Minimal client for the e-conomic REST API (https://restdocs.e-conomic.com).
 * Every failure is an EconomicError whose `kind` says what is safe to do next:
 *   auth       the merchant's access was withdrawn (or our app token is wrong)
 *   rejected   e-conomic said no; nothing was created
 *   temporary  nothing is known to be wrong with the request; for a POST the voucher may exist
 */
import { env } from "../../config/env.js";

const TIMEOUT_MS = 15_000;
const PAGE_SIZE = 1000;

export class EconomicError extends Error {
  constructor(kind, message, status = 0) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

/** e-conomic nests validation messages under the field they belong to; collect the readable ones. */
function errorText(body) {
  const found = [];
  const walk = (v, depth) => {
    if (!v || depth > 8 || found.length >= 5) return;
    if (typeof v === "string") return void found.push(v);
    if (Array.isArray(v)) return v.forEach((x) => walk(x, depth + 1));
    if (typeof v !== "object") return;
    const text = v.errorMessage || v.message;
    if (typeof text === "string") found.push(text);
    for (const x of Object.values(v)) if (x && typeof x === "object") walk(x, depth + 1);
  };
  walk(body?.errors, 0);
  const head = body?.detail || body?.message || body?.title;
  return [...new Set([head, ...found].filter(Boolean))].join(" ").slice(0, 500);
}

async function call(grantToken, method, path, { body, idempotencyKey } = {}) {
  let res;
  let json;
  try {
    res = await fetch(`${env.ECONOMIC_API_BASE_URL}${path}`, {
      method,
      redirect: "error", // never carry the tokens to another address
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "X-AppSecretToken": env.ECONOMIC_APP_SECRET_TOKEN,
        "X-AgreementGrantToken": grantToken,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    json = await res.json().catch((error) => {
      if (res.ok) throw error; // a success we cannot read: the outcome is unknown
      return null;
    });
  } catch {
    throw new EconomicError("temporary", "e-conomic could not be reached.");
  }
  if (res.ok) return json;
  if (res.status === 401) throw new EconomicError("auth", "e-conomic no longer accepts this connection.", 401);
  if (res.status === 408 || res.status === 429 || res.status >= 500) {
    throw new EconomicError("temporary", `e-conomic is busy or unavailable (${res.status}).`, res.status);
  }
  throw new EconomicError("rejected", errorText(json) || `e-conomic refused the request (${res.status}).`, res.status);
}

async function list(grantToken, path) {
  const items = [];
  for (let page = 0; page < 50; page++) {
    const separator = path.includes("?") ? "&" : "?";
    const json = await call(grantToken, "GET", `${path}${separator}pagesize=${PAGE_SIZE}&skippages=${page}`);
    const batch = json?.collection || [];
    items.push(...batch);
    if (!batch.length || items.length >= (json?.pagination?.results ?? 0)) return items;
  }
  return items;
}

/** Agreement number, company name and CVR. Personal details in the answer are not kept. */
export async function getSelf(grantToken) {
  const self = await call(grantToken, "GET", "/self");
  if (!Number.isInteger(self?.agreementNumber)) throw new EconomicError("rejected", "e-conomic did not return an agreement.");
  return {
    agreementNumber: self.agreementNumber,
    companyName: String(self.company?.name || "").slice(0, 255),
    companyCvr: String(self.company?.companyIdentificationNumber || "").replace(/\D/g, "").slice(0, 32) || null,
  };
}

/** What a merchant can choose from: journals for finance vouchers, accounts that take entries, and sales VAT codes. */
export async function getOptions(grantToken) {
  const [journals, accounts, vatAccounts] = await Promise.all([
    list(grantToken, "/journals"),
    list(grantToken, "/accounts"),
    list(grantToken, "/vat-accounts"),
  ]);
  return {
    journals: journals
      .filter((j) => !j.settings?.entryTypeRestrictedTo || j.settings.entryTypeRestrictedTo === "financeVoucher")
      .map((j) => ({ journalNumber: j.journalNumber, name: j.name || "" })),
    accounts: accounts
      .filter((a) => ["profitAndLoss", "status"].includes(a.accountType) && !a.blockDirectEntries && !a.barred)
      .map((a) => ({ accountNumber: a.accountNumber, name: a.name || "", type: a.accountType })),
    vatCodes: vatAccounts
      .filter((v) => v.vatType?.vatTypeNumber === 1 && !v.barred)
      .map((v) => ({ vatCode: String(v.vatCode).trim(), name: v.name || "", rateBps: Math.round(Number(v.ratePercentage || 0) * 100) })),
  };
}

/** The open accounting year a date belongs to, or null. */
export async function findOpenYear(grantToken, date) {
  const years = await list(grantToken, "/accounting-years");
  return years.find((y) => !y.closed && y.fromDate <= date && date <= y.toDate)?.year ?? null;
}

export async function createVoucher(grantToken, journalNumber, payload, idempotencyKey) {
  const created = await call(grantToken, "POST", `/journals/${journalNumber}/vouchers`, { body: payload, idempotencyKey });
  const voucher = Array.isArray(created) ? created[0] : created;
  return { voucherNumber: Number.isInteger(voucher?.voucherNumber) ? voucher.voucherNumber : null };
}

/** Looks for a voucher by our reference text, first among the drafts and then among booked entries. */
export async function findVoucher(grantToken, journalNumber, year, reference) {
  const filter = `?filter=${encodeURIComponent(`text$like:${reference}`)}`;
  const [draft] = await list(grantToken, `/journals/${journalNumber}/entries${filter}`).catch((error) => {
    if (error.status === 404) return []; // the journal was deleted, and its drafts with it
    throw error;
  });
  if (draft) return { voucherNumber: draft.voucher?.voucherNumber ?? null };
  // Follow e-conomic's own link: a year such as "2026/2027" is spelled differently in addresses.
  const link = (await list(grantToken, "/accounting-years")).find((y) => y.year === year)?.entries;
  const path = link ? new URL(link).pathname : "";
  if (!path.startsWith("/accounting-years/")) throw new EconomicError("rejected", `Accounting year ${year} was not found in e-conomic.`);
  const [booked] = await list(grantToken, `${path}${filter}`);
  return booked ? { voucherNumber: booked.voucherNumber ?? null } : null;
}

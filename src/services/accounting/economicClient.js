/**
 * Minimal client for the e-conomic REST API (https://restdocs.e-conomic.com).
 * Every failure is an EconomicError whose `kind` says what is safe to do next (see errors.js):
 *   auth       the merchant's access was withdrawn (or our app token is wrong)
 *   rejected   e-conomic said no; nothing was created
 *   temporary  nothing is known to be wrong with the request; for a POST the voucher may exist
 */
import { env } from "../../config/env.js";
import { ProviderError } from "./errors.js";

const TIMEOUT_MS = 15_000;
/** Uploading a Bilag may take longer than an ordinary request. */
const UPLOAD_TIMEOUT_MS = 60_000;
const PAGE_SIZE = 1000;

export class EconomicError extends ProviderError {}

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

/**
 * One request. `base` is the REST API unless given (the Journals OpenAPI for booking). `form` sends multipart data
 * (a Bilag); e-conomic answers some requests with no body (204), which is a success.
 */
async function call(grantToken, method, path, { body, idempotencyKey, base = env.ECONOMIC_API_BASE_URL, form, timeoutMs = TIMEOUT_MS } = {}) {
  let res;
  let text;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      redirect: "error", // never carry the tokens to another address
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "X-AppSecretToken": env.ECONOMIC_APP_SECRET_TOKEN,
        "X-AgreementGrantToken": grantToken,
        // Multipart: fetch writes the content type with its boundary itself.
        ...(form ? {} : { "Content-Type": "application/json" }),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
    text = await res.text();
  } catch {
    throw new EconomicError("temporary", "e-conomic could not be reached.");
  }
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      // A success we cannot read: the outcome is unknown.
      if (res.ok) throw new EconomicError("temporary", "e-conomic sent an answer StarPay could not read.", res.status);
    }
  }
  if (res.ok) return json;
  if (res.status === 401) throw new EconomicError("auth", "e-conomic no longer accepts this connection.", 401);
  if (res.status === 408 || res.status === 429 || res.status >= 500) {
    throw new EconomicError("temporary", `e-conomic is busy or unavailable (${res.status}).`, res.status);
  }
  if (res.status === 403 && base !== env.ECONOMIC_API_BASE_URL) {
    throw new EconomicError("rejected", "e-conomic does not let StarPay book entries (403). Give the StarPay app the Bookkeeping role in e-conomic.", 403);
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
  // An empty success says nothing about the voucher: treat it as unknown, so the next attempt looks it up first.
  if (!created) throw new EconomicError("temporary", "e-conomic did not say which voucher it created.");
  const voucher = Array.isArray(created) ? created[0] : created;
  return {
    voucherNumber: Number.isInteger(voucher?.voucherNumber) ? voucher.voucherNumber : null,
    link: typeof voucher?.self === "string" ? voucher.self : null,
  };
}

/** The address of an accounting year, from e-conomic's own link: "2026/2027" is spelled differently in addresses. */
function yearPathOf(y) {
  const link = typeof y.self === "string" ? y.self : typeof y.entries === "string" ? y.entries.replace(/\/entries(\?.*)?$/, "") : null;
  const path = link ? new URL(link).pathname.replace(/\/+$/, "") : "";
  if (!path.startsWith("/accounting-years/")) throw new EconomicError("rejected", `Accounting year ${y.year} has no address in e-conomic.`);
  return path;
}

const listYears = async (grantToken) => (await list(grantToken, "/accounting-years")).sort((a, b) => String(a.fromDate).localeCompare(String(b.fromDate)));

export async function accountingYearPath(grantToken, year) {
  const found = (await listYears(grantToken)).find((y) => y.year === year);
  if (!found) throw new EconomicError("rejected", `Accounting year ${year} was not found in e-conomic.`);
  return yearPathOf(found);
}

/** The periods of a year; null when e-conomic does not list them (then only the year decides). */
async function periodsOf(grantToken, y) {
  return list(grantToken, `${yearPathOf(y)}/periods`).catch((error) => {
    if (error.status === 404) return null;
    throw error;
  });
}
const contains = (item, date) => item.fromDate <= date && date <= item.toDate;
const nextDay = (date) => new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * May an entry be dated `date`? Returns `{ open: true, year, yearPath }`, or `{ open: false, reason, suggestedDate }`
 * where reason is no_year | year_closed | period_barred and suggestedDate the first later day that is open (or null).
 */
export async function checkPeriod(grantToken, date) {
  const years = await listYears(grantToken);
  const year = years.find((y) => contains(y, date));
  let reason = !year ? "no_year" : year.closed ? "year_closed" : null;
  if (!reason) {
    const periods = await periodsOf(grantToken, year);
    if (periods?.find((p) => contains(p, date))?.barred) reason = "period_barred";
  }
  if (!reason) return { open: true, year: year.year, yearPath: yearPathOf(year) };

  // The first open day after the closed one, looking at most three years ahead.
  let suggestedDate = null;
  for (const y of years.filter((y) => !y.closed && y.toDate > date).slice(0, 3)) {
    const start = y.fromDate > date ? y.fromDate : nextDay(date);
    const periods = await periodsOf(grantToken, y);
    const open = periods ? periods.find((p) => !p.barred && p.toDate >= start) : { fromDate: start };
    if (open) {
      suggestedDate = open.fromDate > start ? open.fromDate : start;
      break;
    }
  }
  return { open: false, reason, suggestedDate };
}

/** Looks for a voucher by our reference text, first among the drafts and then among booked entries. */
export async function findVoucher(grantToken, journalNumber, year, reference) {
  const filter = `?filter=${encodeURIComponent(`text$like:${reference}`)}`;
  const [draft] = await list(grantToken, `/journals/${journalNumber}/entries${filter}`).catch((error) => {
    if (error.status === 404) return []; // the journal was deleted, and its drafts with it
    throw error;
  });
  if (draft) return { voucherNumber: draft.voucher?.voucherNumber ?? null, booked: false };
  const [booked] = await list(grantToken, `${await accountingYearPath(grantToken, year)}/entries${filter}`);
  return booked ? { voucherNumber: booked.voucherNumber ?? null, booked: true } : null;
}

/** The REST address of a voucher in a journal: e-conomic's own link when it gave one. */
export function voucherPath({ journalNumber, yearPath, voucherNumber, link }) {
  if (link) {
    const path = new URL(link).pathname.replace(/\/+$/, "");
    if (path.startsWith(`/journals/${journalNumber}/vouchers/`)) return path;
  }
  return `/journals/${journalNumber}/vouchers/${yearPath.split("/").pop()}-${voucherNumber}`;
}

/** The Bilag already on a draft voucher, or null. */
export async function getAttachment(grantToken, path) {
  const found = await call(grantToken, "GET", `${path}/attachment`).catch((error) => {
    if (error.status === 404) return null;
    throw error;
  });
  return found && Number(found.pages) > 0 ? { pages: Number(found.pages) } : null;
}

/** Attaches the Bilag (PDF) to a draft voucher. e-conomic takes one file of up to 9 MB per voucher. */
export async function uploadAttachment(grantToken, path, pdf, filename) {
  const form = new FormData();
  // e-conomic's own example sends the file under an empty field name.
  form.append("", new Blob([pdf], { type: "application/pdf" }), filename);
  await call(grantToken, "POST", `${path}/attachment/file`, { form, timeoutMs: UPLOAD_TIMEOUT_MS });
}

const items = (json) => (Array.isArray(json) ? json : json?.items ?? json?.collection ?? []);
const journalsApi = () => ({ base: env.ECONOMIC_OPENAPI_BASE_URL });

/** Journals OpenAPI: the draft entries of one voucher in a journal. */
export async function findDraftEntries(grantToken, journalNumber, voucherNumber) {
  const filter = encodeURIComponent(`journalNumber$eq:${journalNumber}$and:voucherNumber$eq:${voucherNumber}`);
  const json = await call(grantToken, "GET", `/draft-entries?filter=${filter}`, journalsApi());
  return items(json)
    .filter((e) => Number(e.journalNumber ?? journalNumber) === journalNumber && Number(e.voucherNumber) === voucherNumber)
    .map((e) => ({
      entryNumber: Number(e.entryNumber),
      date: e.date ? String(e.date).slice(0, 10) : null,
      accountNumber: e.accountNumber ?? null,
      amountOre: Math.round(Number(e.amount || 0) * 100),
      text: e.text || "",
    }))
    .filter((e) => Number.isInteger(e.entryNumber));
}

/** Journals OpenAPI: books exactly these draft entries (the operation JournalBooking / BookSpecificEntriesWithinJournal). */
export async function bookEntries(grantToken, journalNumber, entryNumbers, idempotencyKey) {
  await call(grantToken, "POST", `/journals/${journalNumber}/bookdraftentries`, { ...journalsApi(), body: { entryNumbers }, idempotencyKey });
}

/** Journals OpenAPI: deletes one draft entry. One that is gone already counts as deleted. */
export async function deleteDraftEntry(grantToken, entryNumber) {
  await call(grantToken, "DELETE", `/draft-entries/${entryNumber}`, journalsApi()).catch((error) => {
    if (error.status !== 404) throw error;
  });
}

/**
 * The booked journal entries with a voucher number in an accounting year. Invoices and payments have number series of
 * their own, so the same number can belong to one of those too: they are left out.
 */
export async function getBookedEntries(grantToken, yearPath, voucherNumber) {
  const rows = await list(grantToken, `${yearPath}/entries?filter=${encodeURIComponent(`voucherNumber$eq:${voucherNumber}`)}`);
  return rows
    .filter((e) => Number(e.voucherNumber) === voucherNumber && (!e.entryType || e.entryType === "financeVoucher"))
    .map((e) => ({
      date: e.date ? String(e.date).slice(0, 10) : null,
      accountNumber: e.account?.accountNumber ?? null,
      amountOre: Math.round(Number(e.amount || 0) * 100),
      vatCode: e.vatAccount?.vatCode ? String(e.vatAccount.vatCode).trim() : null,
      text: e.text || "",
    }));
}

/** VAT code → its rate and the account e-conomic books the VAT on. */
export async function getVatAccounts(grantToken) {
  const rows = await list(grantToken, "/vat-accounts");
  return new Map(rows.map((v) => [String(v.vatCode).trim(), { rateBps: Math.round(Number(v.ratePercentage || 0) * 100), accountNumber: v.account?.accountNumber ?? null }]));
}

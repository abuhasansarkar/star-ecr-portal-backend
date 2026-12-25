/**
 * Minimal client for the Dinero public API (https://api.dinero.dk/openapi/index.html) and for Visma Connect, where
 * a merchant gives StarPay access (OAuth 2.0, authorization code). Every failure is a DineroError (kinds: errors.js).
 *
 * Dinero has no idempotency key, and draft manual vouchers cannot be listed or searched. So for the one call that
 * creates a voucher, a failure that may have happened after Dinero made it is "unknown", never "temporary": repeating
 * it could book the Z-report twice. The Bilag file the voucher refers to can be found again, though: the file archive
 * names the vouchers each file is linked to (providers/dinero.js uses that to settle an unknown outcome).
 */
import crypto from "node:crypto";
import { env } from "../../config/env.js";
import { ProviderError } from "./errors.js";

const TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const SCOPES = "dineropublicapi:read dineropublicapi:write offline_access";
const INT32_MAX = 2_147_483_647;

export class DineroError extends ProviderError {}

/** Network failures that happen before a request leaves this server: nothing can have been created. */
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
function neverSent(error) {
  const cause = error?.cause;
  const codes = [cause?.code, ...(Array.isArray(cause?.errors) ? cause.errors.map((e) => e?.code) : [])].filter(Boolean);
  return codes.length > 0 && codes.every((code) => NOT_SENT.has(code));
}

const unknownOutcome = (status = 0) => new DineroError("unknown", "Dinero did not answer, so StarPay cannot tell whether the voucher was created.", status);

/** Dinero answers in PascalCase; accept camelCase too. */
const get = (object, key) => object?.[key] ?? object?.[key[0].toLowerCase() + key.slice(1)];

/** The readable parts of a Dinero error: its message, the field messages, and the Danish ones it adds. */
function errorText(body) {
  if (!body || typeof body !== "object") return "";
  const found = [get(body, "Message")];
  const fields = get(body, "ValidationErrors");
  if (fields && typeof fields === "object") for (const value of Object.values(fields)) found.push(...[value].flat());
  const local = get(body, "LanguageSpecificMessages");
  if (Array.isArray(local)) for (const m of local) found.push(get(m, "Message"));
  return [...new Set(found.filter((x) => typeof x === "string" && x.trim()))].join(" ").slice(0, 500);
}

/**
 * One request. `form`: a multipart body (a file). `creates`: the call makes something that cannot be looked up by
 * itself, so a lost answer is "unknown". `empty`: an answer without a body is fine (Dinero sends none for a delete).
 */
async function call(accessToken, method, path, { body, form, creates = false, empty = false } = {}) {
  let res;
  try {
    res = await fetch(`${env.DINERO_API_BASE_URL}${path}`, {
      method,
      redirect: "error", // never carry the token to another address
      signal: AbortSignal.timeout(form ? UPLOAD_TIMEOUT_MS : TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        // A multipart body sets its own Content-Type, with the boundary.
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
  } catch (error) {
    if (creates && !neverSent(error)) throw unknownOutcome();
    throw new DineroError("temporary", "Dinero could not be reached.");
  }
  const text = await res.text().catch(() => null);
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // An answer that cannot be read: only a problem when it was meant to carry data (below).
  }
  if (res.ok) {
    // A create that succeeded has happened, even when its answer is empty or unreadable (201 may have no body).
    if (creates || empty || (text && json !== null)) return json;
    throw new DineroError("temporary", "Dinero sent an answer StarPay could not read.", res.status);
  }
  if (res.status === 401) throw new DineroError("auth", "Dinero no longer accepts this connection.", 401);
  if (res.status === 403) {
    const code = Number(get(json, "Code") ?? get(json, "ErrorCode"));
    throw new DineroError("rejected", code === 90 ? "This Dinero company does not have Dinero Pro or Total." : errorText(json) || "Dinero refused access (403).", 403);
  }
  if (res.status === 429) throw new DineroError("temporary", "Dinero asked StarPay to slow down (429).", 429);
  // Code 58: the voucher changed in Dinero after StarPay read it (its Timestamp is old). Reading it again fixes that.
  if (Number(get(json, "Code") ?? get(json, "ErrorCode")) === 58)
    throw new DineroError("temporary", "The voucher changed in Dinero meanwhile. StarPay tries again.", res.status, "TIMESTAMP_OUTDATED");
  if (res.status === 408 || res.status >= 500) {
    if (creates) throw unknownOutcome(res.status);
    throw new DineroError("temporary", `Dinero is busy or unavailable (${res.status}).`, res.status);
  }
  // 480 is Dinero's warning that an endpoint is being switched off: StarPay itself has to be updated.
  if (res.status === 480) throw new DineroError("rejected", "Dinero has switched off this part of its API (480). Contact StarPay support.", 480);
  throw new DineroError("rejected", errorText(json) || `Dinero refused the request (${res.status}).`, res.status);
}

// ---------------------------------------------------------------- Visma Connect (OAuth)

/**
 * PKCE: the secret that proves the code is redeemed by the server that asked for it. StarPay's Visma application
 * requires it. It is derived from the one-time state with a server key, so nothing extra is stored, and the state in
 * the address does not reveal it.
 */
const codeVerifier = (state) => crypto.createHmac("sha256", env.ACCOUNTING_ENCRYPTION_KEY).update(`dinero-pkce:${state}`).digest("base64url");
const codeChallenge = (state) => crypto.createHash("sha256").update(codeVerifier(state)).digest("base64url");

/** Visma Connect's page where the merchant signs in and gives StarPay access. It returns to DINERO_REDIRECT_URI. */
export function authorizeUrl(state) {
  const query = new URLSearchParams({
    client_id: env.DINERO_CLIENT_ID,
    response_type: "code",
    // A plain redirect (GET). With form_post Visma would POST from its own origin, which the API's CORS check refuses.
    response_mode: "query",
    scope: SCOPES,
    redirect_uri: env.DINERO_REDIRECT_URI,
    state,
    code_challenge: codeChallenge(state),
    code_challenge_method: "S256",
    ui_locales: "da-DK",
  });
  return `${env.DINERO_AUTH_BASE_URL}/connect/authorize?${query}`;
}

async function tokenRequest(params) {
  let res;
  let json;
  try {
    res = await fetch(`${env.DINERO_AUTH_BASE_URL}/connect/token`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      // Visma Connect accepts form fields only, not JSON.
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ ...params, client_id: env.DINERO_CLIENT_ID, client_secret: env.DINERO_CLIENT_SECRET }),
    });
    json = await res.json().catch(() => null);
  } catch {
    throw new DineroError("temporary", "Visma Connect could not be reached.");
  }
  if (res.ok && typeof json?.access_token === "string" && json.access_token) {
    return {
      accessToken: json.access_token,
      refreshToken: typeof json.refresh_token === "string" && json.refresh_token ? json.refresh_token : null,
      expiresAt: new Date(Date.now() + Math.max(60, Number(json.expires_in) || 3600) * 1000).toISOString(),
    };
  }
  if (res.ok) throw new DineroError("temporary", "Visma Connect sent an answer StarPay could not read.", res.status);
  if (res.status === 429 || res.status >= 500) throw new DineroError("temporary", `Visma Connect is busy or unavailable (${res.status}).`, res.status);
  // invalid_grant: the code was used or the refresh token is gone (access withdrawn, or the year is over).
  // invalid_client: StarPay's own client id or secret is wrong.
  if (res.status === 401 || ["invalid_grant", "invalid_client", "unauthorized_client"].includes(json?.error)) {
    throw new DineroError("auth", `Visma Connect no longer accepts this access (${String(json?.error || res.status).slice(0, 60)}).`, res.status);
  }
  throw new DineroError("rejected", String(json?.error_description || json?.error || `Visma Connect refused (${res.status}).`).slice(0, 300), res.status);
}

/** The code from the redirect (and the state it came with), for an access token (about an hour) and a refresh token (a year, reusable). */
export const exchangeCode = (code, state) =>
  tokenRequest({ grant_type: "authorization_code", code, redirect_uri: env.DINERO_REDIRECT_URI, code_verifier: codeVerifier(state) });

/** A new access token. The answer may carry a new refresh token too; null means keep the old one. */
export const refreshTokens = (refreshToken) => tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken });

// ---------------------------------------------------------------- Dinero API

/** The companies this login opens. `hasPro`: the API only works with Dinero Pro or Total. Contact details are not kept. */
export async function listOrganizations(accessToken) {
  const rows = await call(accessToken, "GET", "/v1.1/organizations");
  if (!Array.isArray(rows)) throw new DineroError("rejected", "Dinero did not return any companies.");
  return rows
    .map((o) => {
      const subscription = get(o, "Subscription") || {};
      return {
        id: Number(get(o, "Id")),
        name: String(get(o, "Name") || "").slice(0, 255),
        cvr: String(get(o, "VatNumber") || "").replace(/\D/g, "").slice(0, 32) || null,
        hasPro: Boolean(get(subscription, "HasPro") || get(subscription, "HasTotal")),
      };
    })
    .filter((o) => Number.isInteger(o.id) && o.id > 0 && o.id <= INT32_MAX);
}

/** "0.25" or "25" → 2500 basis points. */
const toBps = (rate) => {
  const n = Number(rate) || 0;
  return Math.round((n > 1 ? n : n * 100) * 100);
};

/** What a merchant can choose from: entry accounts (sales, rounding), deposit accounts (cash, bank) and sales VAT codes. */
export async function getOptions(accessToken, organizationId) {
  const base = `/v1/${organizationId}`;
  const [entry, deposit, vatTypes] = await Promise.all([
    call(accessToken, "GET", `${base}/accounts/entry`), // default fields: AccountNumber, Name, IsHidden
    call(accessToken, "GET", `${base}/accounts/deposit?fields=${encodeURIComponent("AccountNumber,Name,IsHidden")}`),
    call(accessToken, "GET", `${base}/vatTypes`),
  ]);
  const visible = (list, type) =>
    (Array.isArray(list) ? list : [])
      .filter((a) => Number.isInteger(get(a, "AccountNumber")) && !get(a, "IsHidden"))
      .map((a) => ({ accountNumber: get(a, "AccountNumber"), name: String(get(a, "Name") || ""), type }));
  return {
    accounts: [...visible(entry, "entry"), ...visible(deposit, "deposit")],
    // Sales codes start with U ("udgående moms"): U25, and the 0% codes for EU and export sales.
    vatCodes: (Array.isArray(vatTypes) ? vatTypes : [])
      .filter((v) => /^U/i.test(String(get(v, "VatCode") || "")))
      .map((v) => ({ vatCode: String(get(v, "VatCode")), name: String(get(v, "Name") || ""), rateBps: toBps(get(v, "VatRate")) })),
  };
}

/** Every VAT code of the company and its rate in basis points (sales and purchase codes alike). */
export async function getVatRates(accessToken, organizationId) {
  const rows = await call(accessToken, "GET", `/v1/${organizationId}/vatTypes`);
  return new Map((Array.isArray(rows) ? rows : []).filter((v) => get(v, "VatCode")).map((v) => [String(get(v, "VatCode")), toBps(get(v, "VatRate"))]));
}

/**
 * Creates a draft manual voucher ("finansbilag", under Bilagsoversigt): nothing is booked until the accountant books it.
 * `guid` and `voucherNumber` may be null when Dinero's answer had no body.
 */
export async function createManualVoucher(accessToken, organizationId, payload) {
  const created = await call(accessToken, "POST", `/v1/${organizationId}/vouchers/manuel`, { body: payload, creates: true });
  return readVoucher(created);
}

const voucherNumberOf = (value) => {
  const number = Number(value);
  return value != null && Number.isInteger(number) && number > 0 && number <= INT32_MAX ? number : null;
};

/** A manual voucher as Dinero describes it (ManuelVoucherReadModel). Status: "Draft", "Editing" or "Booked". */
function readVoucher(v) {
  const guid = get(v, "Guid");
  const status = get(v, "Status");
  const timestamp = get(v, "Timestamp");
  return {
    guid: typeof guid === "string" && guid ? guid.slice(0, 64) : null,
    voucherNumber: voucherNumberOf(get(v, "VoucherNumber")),
    status: typeof status === "string" ? status : null,
    timestamp: typeof timestamp === "string" && timestamp ? timestamp : null,
    fileGuid: get(v, "FileGuid") || null,
    externalReference: get(v, "ExternalReference") || null,
    voucherDate: get(v, "VoucherDate") || null,
  };
}

const voucherPath = (organizationId, guid) => `/v1/${organizationId}/vouchers/manuel/${encodeURIComponent(guid)}`;

/** One manual voucher, or null when Dinero has none with this guid (deleted, or never made). */
export async function getManualVoucher(accessToken, organizationId, guid) {
  try {
    return readVoucher(await call(accessToken, "GET", voucherPath(organizationId, guid)));
  } catch (error) {
    if (error instanceof DineroError && error.status === 404) return null;
    throw error;
  }
}

/**
 * Books a draft manual voucher. `timestamp` is the one Dinero gave when the voucher was read: an older one is refused
 * (code 58), so a voucher the accountant changed meanwhile is never booked unseen. The voucher gets its number now.
 * A lost answer is safe: the next attempt reads the voucher first and sees that it is booked.
 */
export async function bookManualVoucher(accessToken, organizationId, guid, timestamp) {
  return readVoucher(await call(accessToken, "POST", `${voucherPath(organizationId, guid)}/book`, { body: { Timestamp: timestamp } }));
}

/**
 * Deletes a draft manual voucher. (Dinero answers a delete of a booked voucher with an offsetting entry; StarPay never
 * asks for that: booked vouchers are reversed with a voucher of their own, carrying its own Bilag.)
 */
export async function deleteManualVoucher(accessToken, organizationId, guid, timestamp) {
  await call(accessToken, "DELETE", voucherPath(organizationId, guid), { body: { Timestamp: timestamp }, empty: true });
}

/**
 * Puts a file (the Bilag PDF) in the company's file archive and returns its FileGuid, which a voucher then refers to.
 * Dinero takes images and PDFs of up to 6 MB. A lost answer only leaves an unused file in the archive, so it is not
 * "unknown"; StarPay looks for the file by its name before uploading it again.
 */
export async function uploadFile(accessToken, organizationId, pdf, name) {
  const form = new FormData();
  form.append("file", new Blob([pdf], { type: "application/pdf" }), name);
  const saved = await call(accessToken, "POST", `/v1/${organizationId}/files`, { form });
  const fileGuid = get(saved, "FileGuid");
  if (typeof fileGuid !== "string" || !fileGuid) throw new DineroError("temporary", "Dinero did not say which file it saved.");
  return fileGuid.slice(0, 64);
}

/** "2026-12-22" → "2026/12/22", the date format of the file archive. */
const archiveDate = (day) => day.replace(/-/g, "/");

/**
 * Files in the archive uploaded on or after `since` (a day), with the vouchers each is linked to. `status`: "All",
 * "Used" (linked to a voucher) or "Unused".
 */
const FILES_PAGE_SIZE = 500;
const FILES_MAX_PAGES = 10;

/** One filtered search of the archive, page by page (the answer is a bare array; a full page means there may be more). */
async function filesWhere(accessToken, organizationId, status, filter) {
  const out = [];
  for (let page = 0; page < FILES_MAX_PAGES; page++) {
    const query = new URLSearchParams({ fileStatus: status, extensions: "pdf", page: String(page), pageSize: String(FILES_PAGE_SIZE), ...filter });
    const rows = await call(accessToken, "GET", `/v1/${organizationId}/files?${query}`);
    const list = Array.isArray(rows) ? rows : [];
    out.push(...list);
    if (list.length < FILES_PAGE_SIZE) break;
  }
  return out.map((f) => ({
    fileGuid: get(f, "FileGuid") || null,
    name: String(get(f, "Name") || ""),
    uploadedAt: String(get(f, "UploadedAt") || ""),
    linked: (Array.isArray(get(f, "Linked")) ? get(f, "Linked") : []).map((l) => ({ voucherGuid: get(l, "VoucherGuid") || null, voucherId: get(l, "VoucherId") ?? null })),
  }));
}

/**
 * PDFs in the company's file archive uploaded on or after `since` (YYYY-MM-DD), with the vouchers each is linked to.
 * Dinero's spec describes `uploadedAfter` as "before" and `uploadedBefore` as "after", so which one is which is not
 * certain: StarPay asks with `uploadedAfter`, keeps only files whose UploadedAt is on or after `since`, and when that
 * leaves nothing it asks once more with `uploadedBefore`. Either reading then finds the files.
 */
export async function listFiles(accessToken, organizationId, { since, status = "All" } = {}) {
  if (!since) return filesWhere(accessToken, organizationId, status, {});
  const recent = (files) => files.filter((f) => f.uploadedAt.slice(0, 10) >= since);
  const found = recent(await filesWhere(accessToken, organizationId, status, { uploadedAfter: archiveDate(since) }));
  if (found.length) return found;
  return recent(await filesWhere(accessToken, organizationId, status, { uploadedBefore: archiveDate(since) }));
}

/**
 * The company's accounting years (Name, FromDate, ToDate). Dinero says nothing about whether a year is closed; a
 * new year starts when a voucher is booked in it.
 */
export async function listAccountingYears(accessToken, organizationId) {
  const rows = await call(accessToken, "GET", `/v1/${organizationId}/accountingyears`);
  return (Array.isArray(rows) ? rows : [])
    .map((y) => ({ name: String(get(y, "Name") || "").slice(0, 16), fromDate: String(get(y, "FromDate") || "").slice(0, 10), toDate: String(get(y, "ToDate") || "").slice(0, 10) }))
    .filter((y) => /^\d{4}-\d{2}-\d{2}$/.test(y.fromDate) && /^\d{4}-\d{2}-\d{2}$/.test(y.toDate));
}

/**
 * Booked entries between two days (one accounting year at most), debit positive. Each names the voucher it belongs to
 * (VoucherGuid), so the entries of one voucher can be compared with what StarPay sent.
 */
export async function listEntries(accessToken, organizationId, fromDate, toDate) {
  const query = new URLSearchParams({ fromDate, toDate, includePrimo: "false" });
  const rows = await call(accessToken, "GET", `/v1/${organizationId}/entries?${query}`);
  return (Array.isArray(rows) ? rows : []).map((e) => ({
    accountNumber: Number(get(e, "AccountNumber")),
    amountOre: Math.round(Number(get(e, "Amount") || 0) * 100),
    voucherGuid: get(e, "VoucherGuid") || null,
    voucherNumber: voucherNumberOf(get(e, "VoucherNumber")),
    date: get(e, "Date") || null,
  }));
}

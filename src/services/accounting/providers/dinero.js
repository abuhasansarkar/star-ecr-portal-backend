/**
 * Dinero, one step at a time. deliveries.js runs the steps in order and saves after each one, so a retry carries on
 * where the last attempt stopped. Every step first checks whether its work is done already.
 *
 *   attach   the Bilag PDF into the company's file archive (POST /files); its FileGuid goes on the voucher
 *   create   POST /vouchers/manuel: a draft manual voucher ("finansbilag") with the lines, the reference and the file
 *   book     reads the voucher (status, Timestamp) and books it unless it is booked already
 *   verify   the booked entries of the voucher (by VoucherGuid), compared account by account with what was sent
 * Draft mode stops after create: the accountant books in Dinero.
 *
 * The Bilag comes first because a voucher takes its file when it is made. That also answers what Dinero cannot: a
 * create whose answer got lost. Dinero has no idempotency key and drafts cannot be searched, but the archive names the
 * vouchers each file is linked to, so `lookup` finds the voucher by its file. Not found means "not found yet", never
 * "not created": deliveries.js then leaves the voucher to a person (or a later look), as before.
 */
import {
  DineroError,
  bookManualVoucher,
  createManualVoucher,
  deleteManualVoucher,
  getManualVoucher,
  getVatRates,
  listAccountingYears,
  listEntries,
  listFiles,
  uploadFile,
} from "../dineroClient.js";
import { sidesOf } from "../dineroVoucher.js";
import { compareBooking } from "../verify.js";

/** Dinero's file archive takes up to 6 MB. */
const MAX_BILAG_BYTES = 6 * 1024 * 1024;

export const STAGES = { draft: ["attach", "create"], book: ["attach", "create", "book", "verify"] };
/** Steps before anything that counts exists in Dinero: a refusal there can be fixed and the voucher built again. */
export const BEFORE_CREATE = ["attach", "create"];
export const FIRST_STAGE = "attach";

const DAY_MS = 86_400_000;
const dayBefore = (date) => new Date(new Date(date).getTime() - DAY_MS).toISOString().slice(0, 10);
const org = (d) => d.agreementNumber;

/**
 * Dinero refuses a voucher dated in an accounting year that is closed (or missing). Its error codes for that are not
 * documented, so the text decides (Danish and English). UNVERIFIED against a real company: see docs/BOOKKEEPING-DINERO.md.
 */
const CLOSED_TEXT = /regnskabs[åa]r|accounting year|lukket|låst|closed period|period is closed|locked/i;
function closedPeriod(error) {
  if (error instanceof DineroError && error.kind === "rejected" && !error.code && CLOSED_TEXT.test(error.message)) error.code = "PERIOD_CLOSED";
  return error;
}

/**
 * Whether a day can be booked: inside one of the company's accounting years, or in the year after the last one
 * (Dinero starts that year when a voucher is booked in it). Dinero does not say whether a year is closed; that shows
 * only when a voucher is refused (`closedPeriod`). When Dinero lists no years nothing is known, and the day is tried.
 */
export async function periodCheck(token, date, connection) {
  const years = (await listAccountingYears(token, connection.agreementNumber)).sort((a, b) => a.fromDate.localeCompare(b.fromDate));
  if (!years.length) return { open: true, year: null };
  const year = years.find((y) => y.fromDate <= date && date <= y.toDate);
  if (year) return { open: true, year: year.name || null };
  if (date < years[0].fromDate) return { open: false, reason: "no_year", suggestedDate: years[0].fromDate };
  const last = years[years.length - 1];
  const nextEnd = new Date(`${last.toDate}T00:00:00Z`);
  nextEnd.setUTCFullYear(nextEnd.getUTCFullYear() + 1);
  if (date <= nextEnd.toISOString().slice(0, 10)) return { open: true, year: null };
  return { open: false, reason: "no_year", suggestedDate: null };
}

/**
 * The Bilag in the file archive. The file name carries the reference and a piece of the PDF's sha256, so a file an
 * earlier attempt uploaded (its answer lost) is found and used again, and a Bilag built anew is never mixed up with it.
 */
export async function attach(token, d, { bilag }) {
  if (d.externalFileId) return {};
  const { pdf, sha256 } = await bilag();
  if (pdf.length > MAX_BILAG_BYTES) throw new DineroError("rejected", "The Bilag is larger than the 6 MB Dinero accepts.");
  const name = `${d.reference}-${sha256.slice(0, 8)}.pdf`;
  let fileGuid = null;
  if (d.attempts > 1) {
    const files = await listFiles(token, org(d), { since: dayBefore(d.createdAt) }).catch(() => []);
    fileGuid = files.find((f) => f.name === name && f.fileGuid)?.fileGuid ?? null;
  }
  fileGuid ??= await uploadFile(token, org(d), pdf, name);
  return { externalFileId: fileGuid, attachedAt: new Date(), attachmentSha256: sha256 };
}

/** The request body: the stored voucher and the file (other keys of the stored payload stay at home). */
const bodyOf = (d) => ({
  VoucherDate: d.payload.VoucherDate,
  ExternalReference: d.payload.ExternalReference,
  Lines: d.payload.Lines,
  ...(d.externalFileId ? { FileGuid: d.externalFileId } : {}),
});

export async function create(token, d) {
  try {
    const created = await createManualVoucher(token, org(d), bodyOf(d));
    return { guid: created.guid, voucherNumber: created.voucherNumber, booked: created.status === "Booked" };
  } catch (error) {
    throw closedPeriod(error);
  }
}

/**
 * The voucher of this delivery, found through its Bilag file: `{ guid, voucherNumber, booked }`, or null. Only a
 * voucher with this delivery's reference counts (a person may have linked the file to something else).
 */
export async function lookup(token, d) {
  if (!d.externalFileId) return null;
  const files = await listFiles(token, org(d), { since: dayBefore(d.attachedAt ?? d.createdAt), status: "Used" });
  const file = files.find((f) => f.fileGuid === d.externalFileId);
  for (const link of file?.linked ?? []) {
    if (!link.voucherGuid) continue;
    const voucher = await getManualVoucher(token, org(d), link.voucherGuid);
    if (voucher && (!voucher.externalReference || voucher.externalReference === d.reference)) {
      return { guid: voucher.guid ?? link.voucherGuid, voucherNumber: voucher.voucherNumber, booked: voucher.status === "Booked" };
    }
  }
  return null;
}

async function voucherOf(token, d) {
  if (!d.externalId) throw new DineroError("rejected", "Dinero did not say which voucher it created. Book it in Dinero.", 0, "NO_VOUCHER_ID");
  const voucher = await getManualVoucher(token, org(d), d.externalId);
  if (!voucher) throw new DineroError("rejected", "The voucher is no longer in Dinero.", 404, "NOT_FOUND");
  return voucher;
}

/** Dinero refused an old Timestamp (code 58): the voucher changed after StarPay read it. */
const outdated = (error) => error instanceof DineroError && error.code === "TIMESTAMP_OUTDATED";

/**
 * Books the draft with the Timestamp just read. If the voucher changes before the booking arrives (code 58), it is read
 * once more: booked by someone meanwhile means done, otherwise it is booked with the new Timestamp.
 */
export async function book(token, d) {
  for (let attempt = 1; ; attempt++) {
    const voucher = await voucherOf(token, d);
    if (voucher.status === "Booked") return { bookedAt: new Date(), voucherNumber: voucher.voucherNumber ?? d.voucherNumber };
    try {
      const booked = await bookManualVoucher(token, org(d), d.externalId, voucher.timestamp);
      return { bookedAt: new Date(), voucherNumber: booked.voucherNumber ?? voucher.voucherNumber ?? d.voucherNumber };
    } catch (error) {
      if (outdated(error) && attempt < 2) continue;
      throw closedPeriod(error);
    }
  }
}

export async function verify(token, d) {
  const date = d.entryDate ?? d.payload?.VoucherDate;
  const [entries, rates] = await Promise.all([listEntries(token, org(d), date, date), getVatRates(token, org(d))]);
  const booked = entries.filter((e) => e.voucherGuid === d.externalId);
  // Dinero does not name the account its VAT goes to: that VAT is compared as one total (verify.js).
  const vatCodes = new Map([...rates].map(([code, rateBps]) => [code, { rateBps }]));
  const verification = compareBooking(sidesOf(d.payload.Lines, rates), booked, vatCodes);
  if (!verification.ok) {
    const error = new DineroError("rejected", `What Dinero booked differs from the voucher: ${verification.problems.join("; ")}.`, 0, "VERIFY_MISMATCH");
    error.verification = verification;
    throw error;
  }
  return { verifiedAt: new Date(), verification };
}

/** Where the voucher stands in Dinero now: "draft", "booked" or "missing", with its number when it has one. */
export async function bookingState(token, d) {
  if (!d.externalId) return { state: "missing", voucherNumber: null };
  const voucher = await getManualVoucher(token, org(d), d.externalId);
  if (!voucher) return { state: "missing", voucherNumber: null };
  return { state: voucher.status === "Booked" ? "booked" : "draft", voucherNumber: voucher.voucherNumber };
}

/**
 * Deletes the draft. Returns false when it was booked meanwhile (then it has to be reversed). A DELETE of a booked
 * voucher would make Dinero add an offsetting entry, so StarPay deletes only with the Timestamp of a draft it just read:
 * if the accountant books it in between, Dinero refuses the old Timestamp (code 58) and StarPay reads it again.
 */
export async function deleteDraft(token, d) {
  if (!d.externalId) throw new DineroError("rejected", "StarPay does not know which voucher this is in Dinero. Delete it in Dinero.", 0, "NO_VOUCHER_ID");
  for (let attempt = 1; ; attempt++) {
    const voucher = await getManualVoucher(token, org(d), d.externalId);
    if (!voucher) return true; // deleted in Dinero already
    if (voucher.status === "Booked") return false;
    try {
      await deleteManualVoucher(token, org(d), d.externalId, voucher.timestamp);
      return true;
    } catch (error) {
      if (outdated(error) && attempt < 2) continue;
      throw error;
    }
  }
}

/** Whether there is a voucher in Dinero StarPay can delete as a draft. */
export const hasVoucher = (d) => Boolean(d.externalId);

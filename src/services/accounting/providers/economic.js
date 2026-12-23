/**
 * e-conomic, one step at a time. deliveries.js runs the steps in order and saves after each one, so a retry carries on
 * where the last attempt stopped. Every step first checks whether its work is done already, because an answer can get
 * lost after e-conomic did the work.
 *
 *   create   POST /journals/:n/vouchers (REST) with an Idempotency-Key; a later attempt looks the voucher up first
 *   attach   the Bilag PDF on the draft voucher (REST, only possible while it is a draft, so before booking)
 *   book     the voucher's draft entries, booked with the Journals OpenAPI (JournalBooking)
 *   verify   the booked entries, compared account by account with what was sent
 * Draft mode stops after attach: the accountant books in e-conomic.
 */
import {
  EconomicError,
  accountingYearPath,
  bookEntries,
  checkPeriod,
  createVoucher,
  deleteDraftEntry,
  findDraftEntries,
  findVoucher,
  getAttachment,
  getBookedEntries,
  getVatAccounts,
  uploadAttachment,
  voucherPath,
} from "../economicClient.js";
import { compareBooking } from "../verify.js";

/** e-conomic accepts one file of up to 9 MB per voucher. */
const MAX_BILAG_BYTES = 9 * 1024 * 1024;

export const STAGES = { draft: ["create", "attach"], book: ["create", "attach", "book", "verify"] };
/** Steps before anything exists in e-conomic: a refusal there can be fixed and the voucher built again. */
export const BEFORE_CREATE = ["create"];
export const FIRST_STAGE = "create";

export const periodCheck = checkPeriod;

/** Rows from before migration 0029 keep the year and date only in the request they sent. */
const yearOf = (d) => d.accountingYear ?? d.payload?.accountingYear?.year;
const dateOf = (d) => d.entryDate ?? d.payload?.entries?.financeVouchers?.[0]?.date ?? null;

/** The voucher, if an earlier attempt created it. `booked`: the accountant (or StarPay) booked it already. */
export async function lookup(token, d) {
  return findVoucher(token, d.journalNumber, yearOf(d), d.reference);
}

export async function create(token, d) {
  const created = await createVoucher(token, d.journalNumber, d.payload, d.idempotencyKey);
  return { voucherNumber: created.voucherNumber, voucherLink: created.link };
}

async function pathOf(token, d) {
  if (!Number.isInteger(d.voucherNumber)) throw new EconomicError("rejected", "e-conomic did not give the voucher a number.");
  return voucherPath({ journalNumber: d.journalNumber, yearPath: await accountingYearPath(token, yearOf(d)), voucherNumber: d.voucherNumber, link: d.voucherLink });
}

/** Only the draft entries of this voucher: a journal can hold the same number for another accounting year. */
async function draftEntriesOf(token, d) {
  const entries = await findDraftEntries(token, d.journalNumber, d.voucherNumber);
  const date = dateOf(d);
  return entries.filter((e) => !e.date || !date || e.date === date);
}

/**
 * The Bilag on the draft. A voucher the accountant booked before StarPay got this far cannot take a file any more
 * (e-conomic attaches to drafts only): it is left without, and the portal asks for the Bilag to be attached by hand.
 */
export async function attach(token, d, { bilag }) {
  if (d.bookedAt) return {};
  const path = await pathOf(token, d);
  const { pdf, sha256 } = await bilag();
  if (pdf.length > MAX_BILAG_BYTES) throw new EconomicError("rejected", "The Bilag is larger than the 9 MB e-conomic accepts.");
  // Attached already (by an attempt whose answer got lost): the Bilag is the same file, so it is not sent twice.
  if (!(await getAttachment(token, path))) await uploadAttachment(token, path, pdf, `${d.reference}.pdf`);
  return { attachedAt: new Date(), attachmentSha256: sha256 };
}

export async function book(token, d) {
  const entries = await draftEntriesOf(token, d);
  if (!entries.length) {
    const booked = await getBookedEntries(token, await accountingYearPath(token, yearOf(d)), d.voucherNumber);
    if (booked.length) return { bookedAt: new Date() }; // booked by an earlier attempt, or by the accountant
    throw new EconomicError("rejected", "The voucher is no longer among the drafts in the e-conomic journal.");
  }
  const entryNumbers = entries.map((e) => e.entryNumber);
  await bookEntries(token, d.journalNumber, entryNumbers, d.bookIdempotencyKey);
  return { bookedAt: new Date(), externalEntryIds: entryNumbers };
}

export async function verify(token, d) {
  const [booked, vatAccounts] = await Promise.all([getBookedEntries(token, await accountingYearPath(token, yearOf(d)), d.voucherNumber), getVatAccounts(token)]);
  const verification = compareBooking(d.lines, booked, vatAccounts);
  if (!verification.ok) {
    const error = new EconomicError("rejected", `What e-conomic booked differs from the voucher: ${verification.problems.join("; ")}.`, 0, "VERIFY_MISMATCH");
    error.verification = verification;
    throw error;
  }
  return { verifiedAt: new Date(), verification };
}

/** Where the voucher stands in e-conomic now: "draft", "booked" or "missing". */
export async function bookingState(token, d) {
  if (!Number.isInteger(d.voucherNumber)) return { state: "missing", entries: [] };
  const entries = await draftEntriesOf(token, d);
  if (entries.length) return { state: "draft", entries };
  const booked = await getBookedEntries(token, await accountingYearPath(token, yearOf(d)), d.voucherNumber);
  return { state: booked.length ? "booked" : "missing", entries: [] };
}

/** Deletes the voucher's draft entries. Returns false when the voucher was booked meanwhile. */
export async function deleteDraft(token, d) {
  const { state, entries } = await bookingState(token, d);
  if (state === "booked") return false;
  for (const e of entries) await deleteDraftEntry(token, e.entryNumber);
  return true;
}

/** Whether there is a voucher in e-conomic StarPay can delete as a draft. */
export const hasVoucher = (d) => Number.isInteger(d.voucherNumber);

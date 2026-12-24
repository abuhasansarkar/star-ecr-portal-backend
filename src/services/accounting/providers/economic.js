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

/** A text with the reference of some StarPay voucher (sources.js: SP-, SPC1-, SPX0-, SPI-, ...). */
const ANY_REFERENCE = /\(SP[A-Z]*\d*-[0-9a-f]+\)/;

/**
 * This voucher's own entries among `entries`, which only share its number. A number is not enough: e-conomic can use it
 * again, also in another journal or year. Every line StarPay sends carries the reference, and e-conomic copies the text
 * to the VAT entries it makes. When the accountant changed the texts, the lines without VAT (the payments) tell: the
 * same accounts and amounts on the same day. Entries that only look like it stop the work, because taking the voucher
 * for gone would send it a second time.
 */
function ownEntries(d, entries) {
  const own = entries.filter((e) => e.text.includes(d.reference));
  if (own.length) return own;
  const date = dateOf(d);
  const unnamed = entries.filter((e) => (!e.date || !date || e.date === date) && !ANY_REFERENCE.test(e.text));
  const sent = d.payload?.entries?.financeVouchers ?? [];
  if (!unnamed.length || !sent.length) return [];
  const plain = sent.filter((l) => !l.vatAccount);
  if (plain.length && plain.every((l) => unnamed.some((e) => e.accountNumber === l.account.accountNumber && e.amountOre === Math.round(l.amount * 100)))) return unnamed;
  if (sent.every((l) => unnamed.some((e) => e.accountNumber === l.account.accountNumber))) {
    throw new EconomicError("rejected", `Voucher ${d.voucherNumber} was changed in e-conomic, so StarPay cannot tell whether it is the one it sent. Check it in e-conomic.`, 0, "VOUCHER_CHANGED");
  }
  return [];
}

/**
 * Where the voucher stands in e-conomic now: `{ state: "draft" | "booked" | "missing", entries, voucherNumber }`. The
 * accountant can give it another number, so when it is not under its own it is looked up by its reference.
 */
async function locate(token, d) {
  const under = async (voucherNumber) => {
    if (!Number.isInteger(voucherNumber)) return null;
    const drafts = ownEntries(d, await findDraftEntries(token, d.journalNumber, voucherNumber));
    if (drafts.length) return { state: "draft", entries: drafts, voucherNumber };
    const booked = ownEntries(d, await getBookedEntries(token, await accountingYearPath(token, yearOf(d)), voucherNumber));
    return booked.length ? { state: "booked", entries: booked, voucherNumber } : null;
  };
  const here = await under(d.voucherNumber);
  if (here) return here;
  const found = await lookup(token, d);
  return (found && found.voucherNumber !== d.voucherNumber && (await under(found.voucherNumber))) || { state: "missing", entries: [], voucherNumber: d.voucherNumber };
}

/**
 * The Bilag on the draft. A voucher the accountant booked before StarPay got this far cannot take a file any more
 * (e-conomic attaches to drafts only): it is left without, and the portal asks for the Bilag to be attached by hand.
 */
export async function attach(token, d, { bilag }) {
  if (d.bookedAt) return {};
  const put = async (voucher) => {
    const path = await pathOf(token, voucher);
    const { pdf, sha256 } = await bilag(voucher);
    if (pdf.length > MAX_BILAG_BYTES) throw new EconomicError("rejected", "The Bilag is larger than the 9 MB e-conomic accepts.");
    // Attached already (by an attempt whose answer got lost): the Bilag is the same file, so it is not sent twice.
    if (!(await getAttachment(token, path))) await uploadAttachment(token, path, pdf, `${d.reference}.pdf`);
    return { attachedAt: new Date(), attachmentSha256: sha256 };
  };
  try {
    return await put(d);
  } catch (error) {
    // No such draft any more: booked meanwhile, or given another number.
    if (error.status !== 404) throw error;
    const now = await locate(token, d);
    if (now.state === "booked") return { bookedAt: new Date(), voucherNumber: now.voucherNumber };
    if (now.state !== "draft" || now.voucherNumber === d.voucherNumber) throw error;
    const renumbered = { voucherNumber: now.voucherNumber, voucherLink: null };
    return { ...(await put({ ...d, ...renumbered })), ...renumbered };
  }
}

export async function book(token, d) {
  const { state, entries, voucherNumber } = await locate(token, d);
  if (state === "booked") return { bookedAt: new Date(), voucherNumber }; // by an earlier attempt, or by the accountant
  if (state === "missing") throw new EconomicError("rejected", "The voucher is no longer among the drafts in the e-conomic journal.");
  const entryNumbers = entries.map((e) => e.entryNumber);
  await bookEntries(token, d.journalNumber, entryNumbers, d.bookIdempotencyKey);
  return { bookedAt: new Date(), externalEntryIds: entryNumbers, voucherNumber };
}

export async function verify(token, d) {
  const [now, vatAccounts] = await Promise.all([locate(token, d), getVatAccounts(token)]);
  const verification = compareBooking(d.lines, now.state === "booked" ? now.entries : [], vatAccounts);
  if (!verification.ok) {
    const error = new EconomicError("rejected", `What e-conomic booked differs from the voucher: ${verification.problems.join("; ")}.`, 0, "VERIFY_MISMATCH");
    error.verification = verification;
    throw error;
  }
  return { verifiedAt: new Date(), verification, voucherNumber: now.voucherNumber };
}

/** Where the voucher stands in e-conomic now: "draft", "booked" or "missing", with its number (which can change). */
export const bookingState = locate;

/** Deletes the voucher's draft entries. Returns false when the voucher was booked meanwhile. */
export async function deleteDraft(token, d) {
  const { state, entries } = await locate(token, d);
  if (state === "booked") return false;
  for (const e of entries) await deleteDraftEntry(token, e.entryNumber);
  return true;
}

/** Whether there is a voucher in e-conomic StarPay can delete as a draft. */
export const hasVoucher = (d) => Number.isInteger(d.voucherNumber);

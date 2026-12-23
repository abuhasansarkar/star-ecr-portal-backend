/**
 * An answer (or no answer) from a bookkeeping system. `kind` says what is safe to do next:
 *   auth       the merchant's access was withdrawn (or StarPay's own app credentials are wrong)
 *   rejected   the system said no; nothing was created
 *   temporary  nothing is known to be wrong with the request; e-conomic: a POST may still have created the voucher
 *   unknown    Dinero only: a create may have worked, and there is no way to look it up, so a person has to check
 * `code` names a case the portal explains itself (VERIFY_MISMATCH: what was booked differs from what was sent).
 */
export class ProviderError extends Error {
  constructor(kind, message, status = 0, code = null) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

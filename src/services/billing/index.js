import { env } from "../../config/env.js";
import { ApiError } from "../../utils/ApiError.js";
import { manualBillingProvider } from "./providers/manual.js";
import { simulatedBillingProvider } from "./providers/simulated.js";

/**
 * Billing provider registry. A card/PSP adapter (Stripe Billing, Nets Easy, Quickpay, ...) implements:
 *
 *   name, label, simulated
 *   chargeInvoice({ invoice, merchant }) -> { status: "paid" | "open", providerReference }
 *
 * "open" means the invoice waits for payment (bank transfer, or a payment link sent by the PSP);
 * the PSP's webhook (or an admin) then marks it paid.
 */
const PROVIDERS = {
  [manualBillingProvider.name]: manualBillingProvider,
  [simulatedBillingProvider.name]: simulatedBillingProvider,
};

export function getBillingProvider(name = env.BILLING_PROVIDER) {
  const provider = PROVIDERS[name];
  if (!provider) throw new ApiError(503, `Billing is not available: unknown BILLING_PROVIDER '${name}'.`);
  return provider;
}

import { env } from "../../config/env.js";
import { ApiError } from "../../utils/ApiError.js";
import { simulatedProvider } from "./providers/simulated.js";

/**
 * Provider registry. A real PSP adapter (Nets/Nexi, Adyen, Stripe Terminal, Viva Wallet, ...)
 * implements the same five members and is registered here:
 *
 *   name, label, simulated
 *   createPayment({ amountOre, currency, reference, registerId })  -> { providerReference, status }
 *   getPaymentStatus(intent)          -> { status, cardBrand?, maskedPan?, authCode?, failureReason? }
 *   cancelPayment(intent)             -> { status: "canceled" } (or the final status if it was too late)
 *   refundPayment({ original, amountOre, reference }) -> { status, providerReference?, failureReason? }
 *
 * Statuses: pending | approved | declined | canceled | failed. Amounts are always positive øre.
 */
const PROVIDERS = { [simulatedProvider.name]: simulatedProvider };

export function getPaymentProvider(name = env.PAYMENT_PROVIDER) {
  const provider = PROVIDERS[name];
  if (!provider) throw new ApiError(503, `Card payments are not available: unknown PAYMENT_PROVIDER '${name}'.`);
  return provider;
}

export function listPaymentProviders() {
  return Object.keys(PROVIDERS);
}

import crypto from "crypto";
import { env } from "../../../config/env.js";

/**
 * Simulated card terminal. It never moves money; it lets the POS, portal and tests run the whole
 * card flow (waiting for the card, approval, decline, cancel, refund) before a real PSP is connected.
 *
 * The outcome is chosen by the øre part of the amount, so testers can trigger every case:
 *   ,51 -> declined (insufficient funds)   ,52 -> declined (card expired)
 *   ,53 -> the customer never taps a card (stays waiting until the intent expires)
 *   ,54 -> a refund to the card is declined
 *   anything else -> approved after SIMULATED_TERMINAL_DELAY_MS
 */
const BRANDS = [
  { brand: "Dankort", pan: "**** **** **** 0010" },
  { brand: "Visa", pan: "**** **** **** 4242" },
  { brand: "Mastercard", pan: "**** **** **** 4444" },
];

const cents = (amountOre) => ((Math.abs(amountOre) % 100) + 100) % 100;

export const simulatedProvider = {
  name: "simulated",
  label: "Simulated terminal (test mode, no money moves)",
  simulated: true,

  async createPayment({ amountOre }) {
    return { providerReference: `SIM-${crypto.randomUUID()}`, status: "pending" };
  },

  async getPaymentStatus(intent) {
    if (intent.status !== "pending") return { status: intent.status };
    const elapsed = Date.now() - new Date(intent.createdAt).getTime();
    const c = cents(intent.amountOre);
    if (c === 53) return { status: "pending" };
    if (elapsed < env.SIMULATED_TERMINAL_DELAY_MS) return { status: "pending" };
    if (c === 51) return { status: "declined", failureReason: "Declined by the card issuer: insufficient funds." };
    if (c === 52) return { status: "declined", failureReason: "Declined: the card has expired." };
    const card = BRANDS[Math.floor(intent.amountOre / 100) % BRANDS.length];
    return {
      status: "approved",
      cardBrand: card.brand,
      maskedPan: card.pan,
      authCode: String(crypto.randomInt(100000, 1000000)),
    };
  },

  async cancelPayment() {
    return { status: "canceled" };
  },

  async refundPayment({ original, amountOre }) {
    if (cents(amountOre) === 54) {
      return { status: "declined", failureReason: "The terminal declined the refund to the card." };
    }
    return {
      status: "approved",
      providerReference: `SIMR-${crypto.randomUUID()}`,
      cardBrand: original.cardBrand,
      maskedPan: original.maskedPan,
      authCode: String(crypto.randomInt(100000, 1000000)),
    };
  },
};

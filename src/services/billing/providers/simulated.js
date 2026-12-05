import crypto from "crypto";

/** Simulated billing: every invoice is paid instantly. For demos and automated tests only. */
export const simulatedBillingProvider = {
  name: "simulated",
  label: "Simulated payments (test mode, no money moves)",
  simulated: true,
  async chargeInvoice() {
    return { status: "paid", providerReference: `SIMBILL-${crypto.randomBytes(5).toString("hex").toUpperCase()}` };
  },
};

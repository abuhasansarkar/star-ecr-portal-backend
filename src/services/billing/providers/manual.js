/**
 * Manual billing: the invoice is sent to the merchant and paid by bank transfer. An administrator
 * marks it paid when the money arrives (POST /billing/admin/invoices/:id/mark-paid).
 */
export const manualBillingProvider = {
  name: "manual",
  label: "Invoice, paid by bank transfer",
  simulated: false,
  async chargeInvoice() {
    return { status: "open", providerReference: null };
  },
};

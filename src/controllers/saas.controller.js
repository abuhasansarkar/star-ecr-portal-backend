import { ApiResponse } from "../utils/ApiResponse.js";
import { ApiError } from "../utils/ApiError.js";
import { pool } from "../config/db.js";
import { audit } from "../services/platformPolicy.js";
import { adjustStock, bulkUpdateStockSettings, listInventory, listStockMovements, updateStockSettings } from "../services/inventory.service.js";
import {
  anonymizeCustomer,
  exportCustomerData,
  changePoints,
  createCustomer,
  getCustomer,
  getLoyaltySettings,
  listCustomers,
  updateCustomer,
  updateLoyaltySettings,
} from "../services/customer.service.js";
import { listNotifications, markAllNotificationsRead, markNotificationRead } from "../services/notification.service.js";
import {
  cancelSubscription,
  choosePlan,
  getBillingOverview,
  getInvoiceHtml,
  getInvoiceHtmlForAdmin,
  listInvoicesForAdmin,
  markInvoicePaid,
  resumeSubscription,
} from "../services/billing.service.js";
import { getMerchantSettings, sendTestNotificationEmail, updateMerchantSettings } from "../services/settings.service.js";

const input = (req) => ({
  body: req.validated?.body ?? req.body,
  query: req.validated?.query ?? req.query,
  params: req.validated?.params ?? req.params,
});
const actor = (req) => req.actor?.id || req.user.id;

/** Wraps a handler `(req, io) => [status, data, message]` with the usual JSON envelope. */
const handle = (fn) => async (req, res, next) => {
  try {
    const [status, data, message] = await fn(req, input(req));
    return res.status(status).json(new ApiResponse(status, data, message));
  } catch (error) {
    next(error);
  }
};

/* Inventory */
export const handleListInventory = handle(async (req, { query }) => [200, await listInventory(req.user.id, query), "Inventory"]);
export const handleStockSettings = handle(async (req, { params, body }) => [200, await updateStockSettings(req.user.id, params.productId, body, actor(req)), "Stock settings saved"]);
export const handleBulkStockSettings = handle(async (req, { body }) => [200, await bulkUpdateStockSettings(req.user.id, body, actor(req)), "Stock settings updated"]);
export const handleAdjustStock = handle(async (req, { params, body }) => {
  // A supervisor records stock movements (and may note the buy price) but cannot change the
  // catalog, so the product's purchase price is left as it is.
  const input = req.teamRole === "supervisor" ? { ...body, updatePurchasePrice: false } : body;
  return [201, await adjustStock(req.user.id, params.productId, input, actor(req)), "Stock updated"];
});
export const handleListMovements = handle(async (req, { query }) => [200, await listStockMovements(req.user.id, query), "Stock movements"]);

/* Customers & loyalty */
export const handleListCustomers = handle(async (req, { query }) => [200, await listCustomers(req.user.id, query), "Customers"]);
export const handleCreateCustomer = handle(async (req, { body }) => [201, await createCustomer(req.user.id, body, actor(req)), "Customer created"]);
export const handleGetCustomer = handle(async (req, { params }) => [200, await getCustomer(req.user.id, params.id), "Customer"]);
export const handleUpdateCustomer = handle(async (req, { params, body }) => [200, await updateCustomer(req.user.id, params.id, body, actor(req)), "Customer updated"]);
export const handleExportCustomer = handle(async (req, { params }) => [200, await exportCustomerData(req.user.id, params.id, actor(req)), "Customer data"]);
export const handleAnonymizeCustomer = handle(async (req, { params }) => [200, await anonymizeCustomer(req.user.id, params.id, actor(req)), "Customer data erased"]);
export const handleChangePoints = handle(async (req, { params, body }) => {
  // A till must say which staff member is giving the reward, so their role can be checked.
  if (req.device && !body.staffUserId) throw new ApiError(403, "Sign in a staff member on the till before changing points.");
  return [201, await changePoints(req.user.id, params.id, body, actor(req)), "Points updated"];
});
export const handleGetLoyalty = handle(async (req) => [200, await getLoyaltySettings(req.user.id), "Loyalty programme"]);
export const handleUpdateLoyalty = handle(async (req, { body }) => [200, await updateLoyaltySettings(req.user.id, body, actor(req)), "Loyalty programme saved"]);

/* Notifications */
export const handleListNotifications = handle(async (req, { query }) => [200, await listNotifications(req.user.id, query), "Notifications"]);
export const handleReadNotification = handle(async (req, { params }) => [200, await markNotificationRead(req.user.id, params.id), "Marked as read"]);
export const handleReadAllNotifications = handle(async (req) => [200, await markAllNotificationsRead(req.user.id), "All marked as read"]);

/* Merchant settings */
export const handleGetMerchantSettings = handle(async (req) => [200, await getMerchantSettings(req.user.id), "Settings"]);
export const handleUpdateMerchantSettings = handle(async (req, { body }) => {
  // Only the owner and administrators may change who has to use two-factor sign-in.
  if (body.requireTeam2fa !== undefined && req.teamRole && req.teamRole !== "administrator") {
    throw new ApiError(403, "Only the owner or an administrator can change the two-factor rule for the team.");
  }
  return [200, await updateMerchantSettings(req.user.id, body, actor(req)), "Settings saved"];
});
export const handleTestNotificationEmail = handle(async (req) => {
  const result = await sendTestNotificationEmail(req.user.id);
  return [200, result, result.delivered ? "Test email sent" : result.message];
});

/* Billing */
export const handleBillingOverview = handle(async (req) => [200, await getBillingOverview(req.user.id), "Billing"]);
export const handleChoosePlan = handle(async (req, { body }) => [200, await choosePlan(req.user.id, body.plan, actor(req), { interval: body.interval }), "Plan updated"]);
export const handleCancelSubscription = handle(async (req) => [200, await cancelSubscription(req.user.id, actor(req)), "Subscription canceled"]);
export const handleResumeSubscription = handle(async (req) => [200, await resumeSubscription(req.user.id, actor(req)), "Subscription continues"]);
export const handleAdminInvoices = handle(async (req, { query }) => [200, await listInvoicesForAdmin(query), "Invoices"]);
export const handleMarkInvoicePaid = handle(async (req, { params, body }) => {
  const { merchantId, ...invoice } = await markInvoicePaid(params.id, req.user.id, { reference: body?.reference || null, paidAt: body?.paidAt || null });
  await audit(pool, req, "invoice_paid", { merchant: merchantId, target: invoice.invoiceNumber, after: { status: "paid", paidAt: invoice.paidAt, reference: body?.reference || null } });
  return [200, invoice, "Invoice marked as paid"];
});

function sendInvoiceHtml(load) {
  return async (req, res, next) => {
    try {
      const { params } = input(req);
      const html = await load(req, params.id);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Disposition", `inline; filename="faktura-${params.id}.html"`);
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).send(html);
    } catch (error) {
      next(error);
    }
  };
}

export const handleInvoiceHtml = sendInvoiceHtml((req, id) => getInvoiceHtml(req.user.id, id));
export const handleAdminInvoiceHtml = sendInvoiceHtml((req, id) => getInvoiceHtmlForAdmin(id));

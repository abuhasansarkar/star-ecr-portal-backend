import { Router } from "express";
import {
  handleAdminInvoiceHtml,
  handleAdminInvoices,
  handleBillingOverview,
  handleCancelSubscription,
  handleChoosePlan,
  handleInvoiceHtml,
  handleMarkInvoicePaid,
  handleResumeSubscription,
} from "../controllers/saas.controller.js";
import { requireAdmin, requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { rejectDevices } from "../middlewares/device.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { adminInvoicesSchema, choosePlanSchema, invoiceIdSchema, markInvoicePaidSchema } from "../validations/saas.validation.js";

const router = Router();
router.use(requireAuth, rejectDevices);

// StarPay administrators: reconcile bank transfers.
router.get("/admin/invoices", requireAdmin, validate(adminInvoicesSchema), handleAdminInvoices);
router.post("/admin/invoices/:id/mark-paid", requireAdmin, validate(markInvoicePaidSchema), handleMarkInvoicePaid);
router.get("/admin/invoices/:id", requireAdmin, validate(invoiceIdSchema), handleAdminInvoiceHtml);

// Merchant. Plan changes are owner-only (team members are blocked by their role rules).
router.use(requireCompletedMerchant);
router.get("/", handleBillingOverview);
router.post("/plan", validate(choosePlanSchema), handleChoosePlan);
router.post("/cancel", handleCancelSubscription);
router.post("/resume", handleResumeSubscription);
router.get("/invoices/:id", validate(invoiceIdSchema), handleInvoiceHtml);

export default router;

import { Router } from "express";
import {
  handleCallback,
  handleChooseOrganization,
  handleConfirmDelivery,
  handleConfirmSent,
  handleConnect,
  handleDeleteDraft,
  handleDeliveryBilag,
  handleDineroCallback,
  handleDisconnect,
  handleInventoryDayBilag,
  handleListInventoryDays,
  handleListZReports,
  handleOptions,
  handleOverview,
  handleResolveDayPeriod,
  handleResolvePeriod,
  handleReverse,
  handleSaveMapping,
  handleSaveSettings,
  handleSend,
  handleSendInventoryDay,
  handleZReportBilag,
} from "../controllers/accounting.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  accountingZReportsSchema,
  chooseOrganizationSchema,
  confirmSentSchema,
  correctionSchema,
  deliveryParamSchema,
  dineroMappingSchema,
  inventoryDayParamSchema,
  mappingSchema,
  resolveDayPeriodSchema,
  resolvePeriodSchema,
  reverseSchema,
  sendInventoryDaySchema,
  sendZReportSchema,
  settingsSchema,
  zReportParamSchema,
} from "../validations/accounting.validation.js";

const router = Router();

/** The handlers serve both bookkeeping systems; this tells them which one. */
const as = (provider) => (req, _res, next) => {
  req.accountingProvider = provider;
  next();
};
const economic = as("economic");
const dinero = as("dinero");

// Sign in inside the handler: a failure must lead back to the portal instead of showing JSON.
router.get("/e-conomic/callback", handleCallback);
router.get("/dinero/callback", handleDineroCallback);

router.use(requireAuth, requireCompletedMerchant);

// Paths are written out in full: tests/audit-coverage.test.js reads them from this file.
router.get("/e-conomic", economic, handleOverview);
router.get("/e-conomic/options", economic, handleOptions);
router.get("/e-conomic/z-reports", economic, validate(accountingZReportsSchema), handleListZReports);
router.post("/e-conomic/connect", economic, handleConnect);
router.post("/e-conomic/disconnect", economic, handleDisconnect);
router.put("/e-conomic/mapping", economic, validate(mappingSchema), handleSaveMapping);
router.post("/e-conomic/z-reports/:id/send", economic, validate(sendZReportSchema), handleSend);
router.put("/e-conomic/settings", economic, validate(settingsSchema), handleSaveSettings);
// The Bilag attached to the voucher (or, before sending, a preview with today's accounts).
router.get("/e-conomic/z-reports/:id/bilag", economic, validate(zReportParamSchema), handleZReportBilag);
// The day of the sales is in a closed accounting period: book on an open day instead.
router.post("/e-conomic/z-reports/:id/resolve-period", economic, validate(resolvePeriodSchema), handleResolvePeriod);
// Stock bookkeeping: one voucher per day of waste, counts and corrections.
router.get("/e-conomic/inventory-days", economic, handleListInventoryDays);
router.post("/e-conomic/inventory-days/:date/send", economic, validate(sendInventoryDaySchema), handleSendInventoryDay);
router.post("/e-conomic/inventory-days/:date/resolve-period", economic, validate(resolveDayPeriodSchema), handleResolveDayPeriod);
router.get("/e-conomic/inventory-days/:date/bilag", economic, validate(inventoryDayParamSchema), handleInventoryDayBilag);
// Corrections: a booked voucher is reversed, a draft is deleted; then the source can be sent again.
router.post("/e-conomic/deliveries/:id/reverse", economic, validate(reverseSchema), handleReverse);
router.post("/e-conomic/deliveries/:id/delete-draft", economic, validate(correctionSchema), handleDeleteDraft);
router.get("/e-conomic/deliveries/:id/bilag", economic, validate(deliveryParamSchema), handleDeliveryBilag);

router.get("/dinero", dinero, handleOverview);
router.get("/dinero/options", dinero, handleOptions);
router.get("/dinero/z-reports", dinero, validate(accountingZReportsSchema), handleListZReports);
router.post("/dinero/connect", dinero, handleConnect);
// Several companies behind one Visma login: the person picks one.
router.post("/dinero/organization", validate(chooseOrganizationSchema), handleChooseOrganization);
router.post("/dinero/disconnect", dinero, handleDisconnect);
router.put("/dinero/mapping", dinero, validate(dineroMappingSchema), handleSaveMapping);
router.post("/dinero/z-reports/:id/send", dinero, validate(sendZReportSchema), handleSend);
// The person found an uncertain Z-report in Dinero: mark it sent without sending it again.
router.post("/dinero/z-reports/:id/confirm", validate(confirmSentSchema), handleConfirmSent);
router.put("/dinero/settings", dinero, validate(settingsSchema), handleSaveSettings);
// The Bilag: as attached to the voucher, or a preview before it is sent.
router.get("/dinero/z-reports/:id/bilag", dinero, validate(zReportParamSchema), handleZReportBilag);
// The day of the sales is in an accounting year Dinero refuses: book on an open day.
router.post("/dinero/z-reports/:id/resolve-period", dinero, validate(resolvePeriodSchema), handleResolvePeriod);
// Stock adjustments, one voucher per day (with stock bookkeeping turned on).
router.get("/dinero/inventory-days", dinero, handleListInventoryDays);
router.post("/dinero/inventory-days/:date/send", dinero, validate(sendInventoryDaySchema), handleSendInventoryDay);
router.post("/dinero/inventory-days/:date/resolve-period", dinero, validate(resolveDayPeriodSchema), handleResolveDayPeriod);
router.get("/dinero/inventory-days/:date/bilag", dinero, validate(inventoryDayParamSchema), handleInventoryDayBilag);
// Corrections: reverse a booked voucher, or delete a draft and send again.
router.post("/dinero/deliveries/:id/reverse", dinero, validate(reverseSchema), handleReverse);
router.post("/dinero/deliveries/:id/delete-draft", dinero, validate(correctionSchema), handleDeleteDraft);
router.get("/dinero/deliveries/:id/bilag", dinero, validate(deliveryParamSchema), handleDeliveryBilag);
// A day of stock adjustments or a reversal whose arrival is uncertain, found in Dinero.
router.post("/dinero/deliveries/:id/confirm", validate(deliveryParamSchema), handleConfirmDelivery);

export default router;

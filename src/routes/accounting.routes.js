import { Router } from "express";
import {
  handleCallback,
  handleChooseOrganization,
  handleConfirmSent,
  handleConnect,
  handleDineroCallback,
  handleDisconnect,
  handleListZReports,
  handleOptions,
  handleOverview,
  handleSaveMapping,
  handleSend,
} from "../controllers/accounting.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  accountingZReportsSchema,
  chooseOrganizationSchema,
  confirmSentSchema,
  dineroMappingSchema,
  mappingSchema,
  sendZReportSchema,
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

export default router;

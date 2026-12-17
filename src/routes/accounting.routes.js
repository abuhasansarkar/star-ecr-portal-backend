import { Router } from "express";
import {
  handleCallback,
  handleConnect,
  handleDisconnect,
  handleListZReports,
  handleOptions,
  handleOverview,
  handleSaveMapping,
  handleSend,
} from "../controllers/accounting.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { accountingZReportsSchema, mappingSchema, sendZReportSchema } from "../validations/accounting.validation.js";

const router = Router();

// Signs in inside the handler: a failure must lead back to the portal instead of showing JSON.
router.get("/e-conomic/callback", handleCallback);

router.use(requireAuth, requireCompletedMerchant);

router.get("/e-conomic", handleOverview);
router.get("/e-conomic/options", handleOptions);
router.get("/e-conomic/z-reports", validate(accountingZReportsSchema), handleListZReports);
router.post("/e-conomic/connect", handleConnect);
router.post("/e-conomic/disconnect", handleDisconnect);
router.put("/e-conomic/mapping", validate(mappingSchema), handleSaveMapping);
router.post("/e-conomic/z-reports/:id/send", validate(sendZReportSchema), handleSend);

export default router;

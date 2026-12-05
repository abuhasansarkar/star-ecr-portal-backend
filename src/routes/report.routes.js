import { Router } from "express";
import {
  handleCreateZReport,
  handleGetXReport,
  handleGetZReport,
  handleListZReports,
  handleVerifyZReports,
} from "../controllers/report.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  createZReportSchema,
  listZReportsQuerySchema,
  xReportQuerySchema,
  zReportIdSchema,
} from "../validations/report.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

router.get("/x", validate(xReportQuerySchema), handleGetXReport);
router.get("/z", validate(listZReportsQuerySchema), handleListZReports);
router.post("/z", validate(createZReportSchema), handleCreateZReport);
router.get("/z/verify", handleVerifyZReports);
router.get("/z/:id", validate(zReportIdSchema), handleGetZReport);

export default router;

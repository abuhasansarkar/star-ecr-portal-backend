import { Router } from "express";
import {
  handleListJournalEvents,
  handleCreateSaftExport,
  handleListSaftExports,
  handleDownloadSaftExport,
  handleListConfigAuditLogs,
} from "../controllers/ecr.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { ecrIdParamSchema, journalQuerySchema, createSaftExportSchema } from "../validations/ecr.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

router.get("/journal", validate(journalQuerySchema), handleListJournalEvents);
router.get("/saft-exports", handleListSaftExports);
router.post("/saft-exports", validate(createSaftExportSchema), handleCreateSaftExport);
router.get("/saft-exports/:id/download", validate(ecrIdParamSchema), handleDownloadSaftExport);
router.get("/audit-logs", handleListConfigAuditLogs);

export default router;

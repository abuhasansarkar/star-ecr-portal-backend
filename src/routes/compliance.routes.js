import { Router } from "express";
import {
  handleListJournalEvents,
  handleVerifyJournal,
  handleCreateSaftExport,
  handleListSaftExports,
  handleDownloadSaftExport,
  handleListConfigAuditLogs,
  handleAuditLogFacets,
} from "../controllers/ecr.controller.js";
import { requireAuth, requireCompletedMerchant, requireVerifiedCvr } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  ecrIdParamSchema,
  journalQuerySchema,
  createSaftExportSchema,
  complianceListQuerySchema,
  auditLogQuerySchema,
} from "../validations/ecr.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

router.get("/journal", validate(journalQuerySchema), handleListJournalEvents);
router.get("/journal/verify", handleVerifyJournal);
router.get("/saft-exports", validate(complianceListQuerySchema), handleListSaftExports);
router.post("/saft-exports", validate(createSaftExportSchema), requireVerifiedCvr, handleCreateSaftExport);
router.get("/saft-exports/:id/download", validate(ecrIdParamSchema), handleDownloadSaftExport);
router.get("/audit-logs", validate(auditLogQuerySchema), handleListConfigAuditLogs);
router.get("/audit-logs/facets", handleAuditLogFacets);

export default router;

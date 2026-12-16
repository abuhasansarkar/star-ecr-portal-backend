import { rejectParallelFiscalWrite } from "../services/pilotPolicy.js";
import { Router } from "express";
import {
  handleGetSkatState,
  handleGetSkatTransaction,
  handleIngestSkatEvent,
  handleIngestSkatTransaction,
  handleIngestSkatZReport,
  handleListSkatAuditLogs,
  handleListSkatEvents,
  handleListSkatTransactions,
  handleListSkatZReports,
  handleRegisterSkatCertificate,
  handleVerifySkatChains,
} from "../controllers/skat.controller.js";
import { requireAuth, requireCompletedMerchant, requireVerifiedCvrUnlessTraining } from "../middlewares/auth.middleware.js";
import { rejectDevices, requireDevice } from "../middlewares/device.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  skatAuditListSchema,
  skatCertificateSchema,
  skatEventSchema,
  skatIdSchema,
  skatListSchema,
  skatTransactionSchema,
  skatVerifySchema,
  skatZReportSchema,
} from "../validations/skat.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

// Till (device token): only a paired register signs records, so the portal cannot create them.
router.get("/state", requireDevice, handleGetSkatState);
router.post("/certificates", requireDevice, validate(skatCertificateSchema), handleRegisterSkatCertificate);
router.post(
  "/transactions",
  requireDevice,
  rejectParallelFiscalWrite,
  validate(skatTransactionSchema),
  requireVerifiedCvrUnlessTraining,
  handleIngestSkatTransaction
);
router.post("/journal-events", requireDevice, validate(skatEventSchema), handleIngestSkatEvent);
router.post("/z-reports", requireDevice, rejectParallelFiscalWrite, validate(skatZReportSchema), handleIngestSkatZReport);

// Portal: read and check.
router.use(rejectDevices);
router.get("/transactions", validate(skatListSchema), handleListSkatTransactions);
router.get("/transactions/:id", validate(skatIdSchema), handleGetSkatTransaction);
router.get("/journal-events", validate(skatListSchema), handleListSkatEvents);
router.get("/z-reports", validate(skatListSchema), handleListSkatZReports);
router.get("/audit-logs", validate(skatAuditListSchema), handleListSkatAuditLogs);
router.get("/verify", validate(skatVerifySchema), handleVerifySkatChains);

export default router;

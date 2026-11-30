import { Router } from "express";
import { handleGetOutboundSync, handleAckOutboundSync } from "../controllers/ecr.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { outboundSyncQuerySchema, ackOutboundSyncSchema } from "../validations/ecr.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

router.get("/outbound", validate(outboundSyncQuerySchema), handleGetOutboundSync);
router.post("/outbound/ack", validate(ackOutboundSyncSchema), handleAckOutboundSync);

export default router;

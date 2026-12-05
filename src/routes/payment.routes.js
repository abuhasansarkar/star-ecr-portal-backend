import { Router } from "express";
import {
  handleCancelPaymentIntent,
  handleCreatePaymentIntent,
  handleGetPaymentIntent,
  handleListPaymentIntents,
  handlePaymentConfig,
} from "../controllers/payment.controller.js";
import {
  requireAuth,
  requireCompletedMerchant,
  requireVerifiedCvrUnlessTraining,
} from "../middlewares/auth.middleware.js";
import { rejectDevices } from "../middlewares/device.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { createPaymentIntentSchema, ecrIdParamSchema, listPaymentIntentsQuerySchema } from "../validations/ecr.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

router.get("/config", handlePaymentConfig);
router.post("/intents", validate(createPaymentIntentSchema), requireVerifiedCvrUnlessTraining, handleCreatePaymentIntent);
router.get("/intents", rejectDevices, validate(listPaymentIntentsQuerySchema), handleListPaymentIntents);
router.get("/intents/:id", validate(ecrIdParamSchema), handleGetPaymentIntent);
router.post("/intents/:id/cancel", validate(ecrIdParamSchema), handleCancelPaymentIntent);

export default router;

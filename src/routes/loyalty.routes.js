import { Router } from "express";
import { handleGetLoyalty, handleUpdateLoyalty } from "../controllers/saas.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { rejectDevices } from "../middlewares/device.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { loyaltySettingsSchema } from "../validations/saas.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

router.get("/settings", handleGetLoyalty);
router.put("/settings", rejectDevices, validate(loyaltySettingsSchema), handleUpdateLoyalty);

export default router;

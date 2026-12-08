import { Router } from "express";
import { handleGetMerchantSettings, handleTestNotificationEmail, handleUpdateMerchantSettings } from "../controllers/saas.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { rejectDevices } from "../middlewares/device.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { merchantSettingsSchema } from "../validations/saas.validation.js";

const router = Router();
router.use(requireAuth, rejectDevices, requireCompletedMerchant);

router.get("/merchant", handleGetMerchantSettings);
router.patch("/merchant", validate(merchantSettingsSchema), handleUpdateMerchantSettings);
router.post("/merchant/test-email", handleTestNotificationEmail);

export default router;

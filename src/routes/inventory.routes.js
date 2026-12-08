import { Router } from "express";
import { handleAdjustStock, handleBulkStockSettings, handleListInventory, handleListMovements, handleStockSettings } from "../controllers/saas.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { rejectDevices } from "../middlewares/device.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { adjustStockSchema, bulkStockSettingsSchema, listInventorySchema, listMovementsSchema, stockSettingsSchema } from "../validations/saas.validation.js";

const router = Router();
router.use(requireAuth, rejectDevices, requireCompletedMerchant);

router.get("/", validate(listInventorySchema), handleListInventory);
router.get("/movements", validate(listMovementsSchema), handleListMovements);
router.patch("/bulk", validate(bulkStockSettingsSchema), handleBulkStockSettings);
router.patch("/:productId", validate(stockSettingsSchema), handleStockSettings);
router.post("/:productId/movements", validate(adjustStockSchema), handleAdjustStock);

export default router;

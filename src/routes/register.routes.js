import { Router } from "express";
import {
  handleGetRegisterSyncStatus,
  handleRegisterHeartbeat,
  handleUpdateRegister,
  handleDeleteRegister,
} from "../controllers/catalogMeta.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { registerHeartbeatSchema } from "../validations/product.validation.js";
import { registerIdParamSchema, updateRegisterSchema } from "../validations/ecr.validation.js";

const router = Router();

router.use(requireAuth, requireCompletedMerchant);

router.get("/sync-status", handleGetRegisterSyncStatus);
router.post("/heartbeat", validate(registerHeartbeatSchema), handleRegisterHeartbeat);
router.patch("/:id", validate(updateRegisterSchema), handleUpdateRegister);
router.delete("/:id", validate(registerIdParamSchema), handleDeleteRegister);

export default router;

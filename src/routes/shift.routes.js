import { Router } from "express";
import {
  handleListShifts,
  handleOpenShift,
  handleCloseShift,
} from "../controllers/ecr.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { openShiftSchema, closeShiftSchema } from "../validations/ecr.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

router.get("/", handleListShifts);
router.post("/open", validate(openShiftSchema), handleOpenShift);
router.post("/:id/close", validate(closeShiftSchema), handleCloseShift);

export default router;

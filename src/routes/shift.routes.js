import { Router } from "express";
import {
  handleListShifts,
  handleOpenShift,
  handleCloseShift,
  handleCreateCashMovement,
  handleListCashMovements,
} from "../controllers/ecr.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { openShiftSchema, closeShiftSchema, createCashMovementSchema, shiftIdSchema } from "../validations/ecr.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

router.get("/", handleListShifts);
router.post("/open", validate(openShiftSchema), handleOpenShift);
router.post("/:id/close", validate(closeShiftSchema), handleCloseShift);
// Cash in / cash out on an open shift (till: signed-in cashier with the cashInOut right).
router.get("/:id/cash-movements", validate(shiftIdSchema), handleListCashMovements);
router.post("/:id/cash-movements", validate(createCashMovementSchema), handleCreateCashMovement);

export default router;

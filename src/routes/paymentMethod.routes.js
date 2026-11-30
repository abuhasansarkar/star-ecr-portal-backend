import { Router } from "express";
import {
  handleListPaymentMethods,
  handleCreatePaymentMethod,
  handleUpdatePaymentMethod,
} from "../controllers/ecr.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  createPaymentMethodSchema,
  updatePaymentMethodSchema,
} from "../validations/ecr.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

router.get("/", handleListPaymentMethods);
router.post("/", validate(createPaymentMethodSchema), handleCreatePaymentMethod);
router.patch("/:id", validate(updatePaymentMethodSchema), handleUpdatePaymentMethod);

export default router;

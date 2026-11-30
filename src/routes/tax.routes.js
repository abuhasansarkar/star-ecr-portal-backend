import { Router } from "express";
import {
  handleListTaxes,
  handleCreateTax,
  handleUpdateTax,
  handleDeleteTax,
} from "../controllers/catalogMeta.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  productIdParamSchema,
  createTaxSchema,
  updateTaxSchema,
} from "../validations/product.validation.js";

const router = Router();

router.use(requireAuth, requireCompletedMerchant);

router.get("/", handleListTaxes);
router.post("/", validate(createTaxSchema), handleCreateTax);
router.patch("/:id", validate(updateTaxSchema), handleUpdateTax);
router.delete("/:id", validate(productIdParamSchema), handleDeleteTax);

export default router;

import { Router } from "express";
import {
  handleListTaxes,
  handleCreateTax,
  handleUpdateTax,
} from "../controllers/catalogMeta.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { ApiError } from "../utils/ApiError.js";
import {
  createTaxSchema,
  updateTaxSchema,
} from "../validations/product.validation.js";

const router = Router();

function rejectDelete(req, res, next) {
  res.set("Allow", "GET, POST, PATCH");
  next(new ApiError(405, "VAT rates cannot be deleted. Deactivate it instead."));
}

router.use(requireAuth, requireCompletedMerchant);

router.get("/", handleListTaxes);
router.post("/", validate(createTaxSchema), handleCreateTax);
router.patch("/:id", validate(updateTaxSchema), handleUpdateTax);
// VAT rates are never deleted: they are on past receipts and in SAF-T. Deactivate instead.
router.delete("/:id", rejectDelete);

export default router;

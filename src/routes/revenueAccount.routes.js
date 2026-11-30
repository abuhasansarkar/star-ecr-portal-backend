import { Router } from "express";
import {
  handleListRevenueAccounts,
  handleCreateRevenueAccount,
  handleUpdateRevenueAccount,
  handleDeleteRevenueAccount,
} from "../controllers/catalogMeta.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  productIdParamSchema,
  createRevenueAccountSchema,
  updateRevenueAccountSchema,
} from "../validations/product.validation.js";

const router = Router();

router.use(requireAuth, requireCompletedMerchant);

router.get("/", handleListRevenueAccounts);
router.post("/", validate(createRevenueAccountSchema), handleCreateRevenueAccount);
router.patch("/:id", validate(updateRevenueAccountSchema), handleUpdateRevenueAccount);
router.delete("/:id", validate(productIdParamSchema), handleDeleteRevenueAccount);

export default router;

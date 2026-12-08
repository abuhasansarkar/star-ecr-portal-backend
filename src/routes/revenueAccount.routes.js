import { Router } from "express";
import {
  handleListRevenueAccounts,
  handleCreateRevenueAccount,
  handleUpdateRevenueAccount,
} from "../controllers/catalogMeta.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { ApiError } from "../utils/ApiError.js";
import {
  createRevenueAccountSchema,
  updateRevenueAccountSchema,
} from "../validations/product.validation.js";

const router = Router();

function rejectDelete(req, res, next) {
  res.set("Allow", "GET, POST, PATCH");
  next(new ApiError(405, "Revenue accounts cannot be deleted. Deactivate it instead."));
}

router.use(requireAuth, requireCompletedMerchant);

router.get("/", handleListRevenueAccounts);
router.post("/", validate(createRevenueAccountSchema), handleCreateRevenueAccount);
router.patch("/:id", validate(updateRevenueAccountSchema), handleUpdateRevenueAccount);
// Revenue accounts are never deleted: they are on past receipts and in SAF-T. Deactivate instead.
router.delete("/:id", rejectDelete);

export default router;

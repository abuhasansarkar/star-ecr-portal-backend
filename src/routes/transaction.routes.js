import { Router } from "express";
import {
  handleListTransactions,
  handleGetTransaction,
  handleCreateTransaction,
  handleRefundTransaction,
} from "../controllers/ecr.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  ecrIdParamSchema,
  listTransactionsQuerySchema,
  createTransactionSchema,
  refundTransactionSchema,
} from "../validations/ecr.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

router.get("/", validate(listTransactionsQuerySchema), handleListTransactions);
router.post("/", validate(createTransactionSchema), handleCreateTransaction);
router.get("/:id", validate(ecrIdParamSchema), handleGetTransaction);
router.post("/:id/refund", validate(refundTransactionSchema), handleRefundTransaction);

export default router;

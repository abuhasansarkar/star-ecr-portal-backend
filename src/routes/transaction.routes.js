import { Router } from "express";
import {
  handleListTransactions,
  handleGetTransaction,
  handleCreateTransaction,
  handleRefundTransaction,
} from "../controllers/ecr.controller.js";
import {
  requireAuth,
  requireCompletedMerchant,
  requireVerifiedCvrUnlessTraining,
} from "../middlewares/auth.middleware.js";
import { handleEmailReceipt, handleGetReceipt } from "../controllers/receipt.controller.js";
import { emailReceiptSchema, receiptQuerySchema } from "../validations/report.validation.js";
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
router.post("/", validate(createTransactionSchema), requireVerifiedCvrUnlessTraining, handleCreateTransaction);
router.get("/:id", validate(ecrIdParamSchema), handleGetTransaction);
router.post("/:id/refund", validate(refundTransactionSchema), handleRefundTransaction);
router.get("/:id/receipt", validate(receiptQuerySchema), handleGetReceipt);
router.post("/:id/receipt/email", validate(emailReceiptSchema), handleEmailReceipt);

export default router;

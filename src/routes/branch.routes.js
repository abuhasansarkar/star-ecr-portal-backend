import { Router } from "express";
import {
  handleListBranches,
  handleCreateBranch,
  handleUpdateBranch,
  handleDeleteBranch,
} from "../controllers/ecr.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  ecrIdParamSchema,
  createBranchSchema,
  updateBranchSchema,
} from "../validations/ecr.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

router.get("/", handleListBranches);
router.post("/", validate(createBranchSchema), handleCreateBranch);
router.patch("/:id", validate(updateBranchSchema), handleUpdateBranch);
router.delete("/:id", validate(ecrIdParamSchema), handleDeleteBranch);

export default router;

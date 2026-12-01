import { Router } from "express";
import {
  handleListPosRoles,
  handleCreatePosRole,
  handleUpdatePosRole,
  handleListStaffAccounts,
  handleCreateStaffAccount,
  handleUpdateStaffAccount,
  handleStaffLogin,
  handleStaffLogout,
  handleListStaffSessions,
} from "../controllers/ecr.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  createPosRoleSchema,
  updatePosRoleSchema,
  createStaffAccountSchema,
  updateStaffAccountSchema,
  staffLoginSchema,
  staffLogoutSchema,
} from "../validations/ecr.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

router.get("/roles", handleListPosRoles);
router.post("/roles", validate(createPosRoleSchema), handleCreatePosRole);
router.patch("/roles/:id", validate(updatePosRoleSchema), handleUpdatePosRole);

router.get("/", handleListStaffAccounts);
router.post("/", validate(createStaffAccountSchema), handleCreateStaffAccount);
router.patch("/:id", validate(updateStaffAccountSchema), handleUpdateStaffAccount);

router.get("/sessions", handleListStaffSessions);
router.post("/sessions/login", validate(staffLoginSchema), handleStaffLogin);
router.post("/sessions/logout", validate(staffLogoutSchema), handleStaffLogout);

export default router;

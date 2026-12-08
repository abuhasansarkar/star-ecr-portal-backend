import { Router } from "express";
import {
  handleAcceptInvitation,
  handleCreateInvitation,
  handleListTeam,
  handleLookupInvitation,
  handleRemoveMember,
  handleRevokeInvitation,
  handleUpdateMember,
  handleUpdateMemberRole,
} from "../controllers/team.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { rejectDevices } from "../middlewares/device.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  acceptInvitationSchema,
  createInvitationSchema,
  invitationTokenQuerySchema,
  teamIdParamSchema,
  updateMemberSchema,
  updateMemberFullSchema,
} from "../validations/team.validation.js";

const router = Router();

// Public: the invited person opens the link (rate-limited in app.js).
router.get("/invitations/lookup", validate(invitationTokenQuerySchema), handleLookupInvitation);
router.post("/invitations/accept", validate(acceptInvitationSchema), handleAcceptInvitation);

// Owner and administrators (requireAuth blocks every other team role; administrators may not
// create, change or remove administrators - see assertMayManage in team.service.js).
router.use(requireAuth, rejectDevices, requireCompletedMerchant);
router.get("/", handleListTeam);
router.post("/invitations", validate(createInvitationSchema), handleCreateInvitation);
router.post("/invitations/:id/revoke", validate(teamIdParamSchema), handleRevokeInvitation);
router.patch("/members/:id", validate(updateMemberFullSchema), handleUpdateMember);
router.patch("/members/:id/role", validate(updateMemberSchema), handleUpdateMemberRole);
router.post("/members/:id/remove", validate(teamIdParamSchema), handleRemoveMember);

export default router;

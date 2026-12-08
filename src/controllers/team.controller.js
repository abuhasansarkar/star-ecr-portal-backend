import { ApiResponse } from "../utils/ApiResponse.js";
import {
  acceptInvitation,
  createInvitation,
  listTeam,
  lookupInvitation,
  removeMember,
  revokeInvitation,
  updateMemberRole,
  updateMember,
} from "../services/team.service.js";

const params = (req) => req.validated?.params || req.params;
const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    next(error);
  }
};

export const handleListTeam = wrap(async (req, res) => {
  res.status(200).json(new ApiResponse(200, await listTeam(req.user.id), "Team retrieved"));
});

export const handleCreateInvitation = wrap(async (req, res) => {
  const result = await createInvitation(req.user.id, req.body, req.user);
  res.status(201).json(new ApiResponse(201, result, result.delivered ? "Invitation sent" : "Invitation created (email is not configured)"));
});

export const handleRevokeInvitation = wrap(async (req, res) => {
  res.status(200).json(new ApiResponse(200, await revokeInvitation(req.user.id, params(req).id), "Invitation withdrawn"));
});

export const handleUpdateMember = wrap(async (req, res) => {
  res.status(200).json(new ApiResponse(200, await updateMember(req.user.id, params(req).id, req.body), "Member updated"));
});

export const handleUpdateMemberRole = wrap(async (req, res) => {
  res.status(200).json(new ApiResponse(200, await updateMemberRole(req.user.id, params(req).id, req.body.role), "Role updated"));
});

export const handleRemoveMember = wrap(async (req, res) => {
  res.status(200).json(new ApiResponse(200, await removeMember(req.user.id, params(req).id), "Access removed"));
});

export const handleLookupInvitation = wrap(async (req, res) => {
  const { token } = req.validated?.query || req.query;
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json(new ApiResponse(200, await lookupInvitation(token), "Invitation found"));
});

export const handleAcceptInvitation = wrap(async (req, res) => {
  res.status(201).json(new ApiResponse(201, await acceptInvitation(req.body), "Account created. You can sign in now."));
});

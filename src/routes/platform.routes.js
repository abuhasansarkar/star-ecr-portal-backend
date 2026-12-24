import { Router } from "express";
import { requireAuth } from "../middlewares/auth.middleware.js";
import { rejectDevices } from "../middlewares/device.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { platformOnly } from "../services/platformPolicy.js";
import { acceptStaffInvitation, acceptStaffInvitationSignedIn, lookupStaffInvitation } from "../services/platformStaff.service.js";
import { acceptInvitationSchema, invitationTokenQuerySchema } from "../validations/team.validation.js";
import { complianceRoutes } from "./platform/compliance.js";
import { dashboardRoutes } from "./platform/dashboard.js";
import { deviceRoutes } from "./platform/devices.js";
import { financeRoutes } from "./platform/finance.js";
import { merchantRoutes } from "./platform/merchants.js";
import { notificationRoutes } from "./platform/notifications.js";
import { endpoints, fail, handle, text } from "./platform/shared.js";
import { staffRoutes } from "./platform/staff.js";
import { merchantSupportRoutes, staffSupportRoutes } from "./platform/support.js";
import { systemRoutes } from "./platform/system.js";

/**
 * /api/v1/admin: StarPay's own console. Every route names the permission it needs
 * (services/platformPolicy.js); a merchant, team member or register never gets past `platformOnly`.
 */
export const adminRouter = Router();
// Without a body Express leaves req.body undefined; the routes then answer which field is missing.
const emptyBody = (req, _res, next) => {
  req.body ??= {};
  next();
};
adminRouter.use(emptyBody);

// Public: the invited person opens the secret link (rate-limited in app.js).
adminRouter.get("/invitations/lookup", validate(invitationTokenQuerySchema), handle((req) => lookupStaffInvitation(req.query.token)));
adminRouter.post("/invitations/accept", validate(acceptInvitationSchema), handle((req) => acceptStaffInvitation(req.body)));

adminRouter.use(requireAuth, rejectDevices);
// Signed in with the invited address, but not staff yet.
adminRouter.post("/accept-invitation", handle((req) => acceptStaffInvitationSignedIn(req, text(req.body?.token))));

const on = endpoints(adminRouter);
on.get("/me", null, (req) => req.platform);
for (const register of [dashboardRoutes, merchantRoutes, deviceRoutes, financeRoutes, complianceRoutes, notificationRoutes, staffRoutes, systemRoutes]) {
  register(adminRouter, on);
}

const staffSupport = Router();
staffSupportRoutes(staffSupport);
adminRouter.use("/support", platformOnly("tickets"), staffSupport);

/** /api/v1/support: the merchant owner's own tickets and support access. */
export const supportRouter = Router();
supportRouter.use(emptyBody);
supportRouter.use(requireAuth, rejectDevices, (req, _res, next) => {
  if (req.actor || req.user.role !== "merchant") fail("Merchant owner required.", 403);
  next();
});
merchantSupportRoutes(supportRouter);

import { notificationPushRoutes } from "../services/pushRoutes.js";
import { Router } from "express";
import { handleListNotifications, handleReadAllNotifications, handleReadNotification } from "../controllers/saas.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { rejectDevices } from "../middlewares/device.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { listNotificationsSchema, notificationIdSchema } from "../validations/saas.validation.js";

const router = Router();
router.use(requireAuth, rejectDevices, requireCompletedMerchant);

notificationPushRoutes(router);
router.get("/", validate(listNotificationsSchema), handleListNotifications);
router.post("/read-all", handleReadAllNotifications);
router.post("/:id/read", validate(notificationIdSchema), handleReadNotification);

export default router;

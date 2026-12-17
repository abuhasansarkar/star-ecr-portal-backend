import { deviceSyncRoutes, portalDeviceRoutes } from "../services/pushRoutes.js";
import { Router } from "express";
import {
  handleCancelPairingCode,
  handleCreatePairingCode,
  handleListPairingCodes,
  handleDeviceMe,
  handleListDevices,
  handlePairDevice,
  handleRevokeDevice,
  handleStoreDeviceLogs,
  handleListDeviceLogs,
} from "../controllers/device.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { rejectDevices, requireDevice } from "../middlewares/device.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { ApiError } from "../utils/ApiError.js";
import { createPairingCodeSchema, deviceIdParamSchema, deviceLogListSchema, deviceLogsSchema, pairDeviceSchema } from "../validations/device.validation.js";

const router = Router();

// Public: a new POS device exchanges a one-time pairing code for its token (rate-limited in app.js).
router.post("/pair", validate(pairDeviceSchema), handlePairDevice);

// Device: who am I?
router.get("/me", (req, res, next) => (req.device ? next() : next(new ApiError(401, "Device token required."))), handleDeviceMe);

deviceSyncRoutes(router);
// Device: diagnostic logs from the till (not fiscal records, those go to /skat/journal-events).
router.post("/logs", requireAuth, requireDevice, validate(deviceLogsSchema), handleStoreDeviceLogs);
// Portal (merchant session only)
router.use(requireAuth, rejectDevices, requireCompletedMerchant);
portalDeviceRoutes(router);
router.get("/", handleListDevices);
router.get("/pairing-codes", handleListPairingCodes);
router.post("/pairing-codes", validate(createPairingCodeSchema), handleCreatePairingCode);
router.delete("/pairing-codes/:id", validate(deviceIdParamSchema), handleCancelPairingCode);
router.post("/:id/revoke", validate(deviceIdParamSchema), handleRevokeDevice);
router.get("/:id/logs", validate(deviceLogListSchema), handleListDeviceLogs);

export default router;

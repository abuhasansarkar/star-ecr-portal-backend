import { ApiResponse } from "../utils/ApiResponse.js";
import {
  cancelPairingCode,
  createPairingCode,
  listDevices,
  listPendingPairingCodes,
  pairDevice,
  revokeDevice,
} from "../services/device.service.js";

export async function handleCreatePairingCode(req, res, next) {
  try {
    const result = await createPairingCode(req.user.id, req.body, req.user.id);
    return res.status(201).json(new ApiResponse(201, result, "Pairing code created"));
  } catch (error) {
    next(error);
  }
}

export async function handleListPairingCodes(req, res, next) {
  try {
    return res.status(200).json(new ApiResponse(200, await listPendingPairingCodes(req.user.id), "Pending pairing codes"));
  } catch (error) {
    next(error);
  }
}

export async function handleCancelPairingCode(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    return res.status(200).json(new ApiResponse(200, await cancelPairingCode(req.user.id, id, req.user.id), "Pairing code cancelled"));
  } catch (error) {
    next(error);
  }
}

export async function handlePairDevice(req, res, next) {
  try {
    const result = await pairDevice(req.body, req.ip);
    res.setHeader("Cache-Control", "no-store");
    return res.status(201).json(new ApiResponse(201, result, "Device paired. Store the token securely; it is shown only once."));
  } catch (error) {
    next(error);
  }
}

export async function handleListDevices(req, res, next) {
  try {
    return res.status(200).json(new ApiResponse(200, await listDevices(req.user.id), "Devices retrieved"));
  } catch (error) {
    next(error);
  }
}

export async function handleRevokeDevice(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    return res.status(200).json(new ApiResponse(200, await revokeDevice(req.user.id, id, req.user.id), "Device revoked"));
  } catch (error) {
    next(error);
  }
}

export async function handleDeviceMe(req, res) {
  return res.status(200).json(
    new ApiResponse(
      200,
      {
        register: {
          id: req.device.registerId,
          name: req.device.registerName,
          terminalId: req.device.terminalId,
          branchId: req.device.branchId,
          registerPrefix: req.device.registerPrefix,
        },
        merchant: { id: req.user.id, companyName: req.user.companyName ?? null, cvr: req.user.cvr ?? null },
      },
      "Device identity"
    )
  );
}

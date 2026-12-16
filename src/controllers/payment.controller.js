import { ApiResponse } from "../utils/ApiResponse.js";
import {
  cancelPaymentIntent,
  createPaymentIntent,
  getPaymentConfig,
  listPaymentIntents,
  refreshPaymentIntent,
} from "../services/payment.service.js";

const deviceScope = (req) => ({ deviceId: req.device?.registerId ?? null });

export async function handlePaymentConfig(req, res, next) {
  try {
    return res.status(200).json(new ApiResponse(200, getPaymentConfig(req.user.id), "Card payment settings"));
  } catch (error) {
    next(error);
  }
}

export async function handleCreatePaymentIntent(req, res, next) {
  try {
    const body = req.validated?.body || req.body;
    const intent = await createPaymentIntent(req.user.id, body, req.actor?.id || req.user.id);
    return res.status(201).json(new ApiResponse(201, intent, "Card payment started. Ask the customer to present the card."));
  } catch (error) {
    next(error);
  }
}

export async function handleGetPaymentIntent(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json(new ApiResponse(200, await refreshPaymentIntent(req.user.id, id, deviceScope(req)), "Card payment status"));
  } catch (error) {
    next(error);
  }
}

export async function handleCancelPaymentIntent(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    return res.status(200).json(new ApiResponse(200, await cancelPaymentIntent(req.user.id, id, deviceScope(req)), "Card payment canceled"));
  } catch (error) {
    next(error);
  }
}

export async function handleListPaymentIntents(req, res, next) {
  try {
    const query = req.validated?.query || req.query;
    return res.status(200).json(new ApiResponse(200, await listPaymentIntents(req.user.id, query), "Card payments"));
  } catch (error) {
    next(error);
  }
}

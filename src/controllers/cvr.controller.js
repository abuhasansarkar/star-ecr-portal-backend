import { lookupCvr } from "../services/cvr.service.js";
import { ApiResponse } from "../utils/ApiResponse.js";

export async function handleCvrLookup(req, res, next) {
  try {
    const { cvr } = req.validated?.query || req.query;
    const companyData = await lookupCvr(cvr);
    return res.status(200).json(new ApiResponse(200, companyData, "CVR lookup successful"));
  } catch (error) {
    next(error);
  }
}

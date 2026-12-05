import { ApiResponse } from "../utils/ApiResponse.js";
import { emailReceiptCopy, getReceiptCopyHtml } from "../services/receipt.service.js";

export async function handleGetReceipt(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const { html, receiptNumber } = await getReceiptCopyHtml(req.user.id, id);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Disposition", `inline; filename="kvittering-${receiptNumber}.html"`);
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(html);
  } catch (error) {
    next(error);
  }
}

export async function handleEmailReceipt(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const result = await emailReceiptCopy(req.user.id, id, req.body.email);
    return res
      .status(200)
      .json(new ApiResponse(200, result, result.delivered ? "Receipt emailed" : "Email is not configured; receipt was not sent"));
  } catch (error) {
    next(error);
  }
}

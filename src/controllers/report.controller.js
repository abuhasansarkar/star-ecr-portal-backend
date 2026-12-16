import { ApiResponse } from "../utils/ApiResponse.js";
import { createZReport, getXReport, getZReport, listZReports, takeXReport, verifyZReportChains } from "../services/report.service.js";
import { renderReportHtml } from "../services/receipt.service.js";
import { getSalesAnalytics, getVatReport, salesAnalyticsCsv, vatReportCsv } from "../services/analytics.service.js";

const params = (req) => req.validated?.params || req.params;
const query = (req) => req.validated?.query || req.query;

function sendHtml(res, html, filename) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (filename) res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).send(html);
}

export async function handleGetXReport(req, res, next) {
  try {
    // The printable report is a taken X-report and is journaled; the JSON view is only a preview.
    if (query(req).format === "html") {
      const printed = await takeXReport(req.user.id, query(req).deviceId, req.user.id);
      return sendHtml(res, await renderReportHtml(req.user.id, printed), "x-report.html");
    }
    const report = await getXReport(req.user.id, query(req).deviceId);
    return res.status(200).json(new ApiResponse(200, report, "X-report generated (not closed)"));
  } catch (error) {
    next(error);
  }
}

export async function handleCreateZReport(req, res, next) {
  try {
    const report = await createZReport(req.user.id, req.body.deviceId ?? null, req.user.id);
    return res.status(201).json(new ApiResponse(201, report, `Z-report no. ${report.zNumber} created`));
  } catch (error) {
    next(error);
  }
}

export async function handleListZReports(req, res, next) {
  try {
    return res.status(200).json(new ApiResponse(200, await listZReports(req.user.id, query(req)), "Z-reports retrieved"));
  } catch (error) {
    next(error);
  }
}

export async function handleGetZReport(req, res, next) {
  try {
    const report = await getZReport(req.user.id, params(req).id);
    if (query(req).format === "html") {
      return sendHtml(res, await renderReportHtml(req.user.id, report), `z-report-${report.zNumber}.html`);
    }
    return res.status(200).json(new ApiResponse(200, report, "Z-report retrieved"));
  } catch (error) {
    next(error);
  }
}

export async function handleVerifyZReports(req, res, next) {
  try {
    const result = await verifyZReportChains(req.user.id);
    return res.status(200).json(new ApiResponse(200, result, result.valid ? "Z-report chain is intact" : "Z-report chain is BROKEN"));
  } catch (error) {
    next(error);
  }
}

function sendCsv(res, csv, filename) {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).send(csv);
}

export async function handleSalesAnalytics(req, res, next) {
  try {
    const q = query(req);
    const report = await getSalesAnalytics(req.user.id, { ...q, allRows: q.format === "csv" });
    if (q.format === "csv") return sendCsv(res, salesAnalyticsCsv(report), `salg-${q.groupBy}-${q.from}-${q.to}.csv`);
    return res.status(200).json(new ApiResponse(200, report, "Sales analytics"));
  } catch (error) {
    next(error);
  }
}

export async function handleVatReport(req, res, next) {
  try {
    const q = query(req);
    const report = await getVatReport(req.user.id, q);
    if (q.format === "csv") return sendCsv(res, vatReportCsv(report), `moms-${q.from}-${q.to}.csv`);
    return res.status(200).json(new ApiResponse(200, report, "VAT report"));
  } catch (error) {
    next(error);
  }
}

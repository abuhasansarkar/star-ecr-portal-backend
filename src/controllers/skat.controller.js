import { ApiResponse } from "../utils/ApiResponse.js";
import {
  getSkatState,
  getSkatTransaction,
  ingestSkatEvent,
  ingestSkatTransaction,
  ingestSkatZReport,
  listSkatAuditLogs,
  listSkatEvents,
  listSkatTransactions,
  listSkatZReports,
  registerSkatCertificate,
  verifySkatChains,
} from "../services/skat.service.js";

const deviceContext = (req) => ({ merchant: req.user, device: req.device });

/** Till: 201 when the record is stored now, 200 when it was stored before. */
const storeHandler = (store, message) => async (req, res, next) => {
  try {
    const result = await store(deviceContext(req), req.body);
    const status = result.status.startsWith("ALREADY_") ? 200 : 201;
    return res.status(status).json(new ApiResponse(status, result, status === 201 ? message : "Already stored"));
  } catch (error) {
    next(error);
  }
};

const readHandler = (read, message) => async (req, res, next) => {
  try {
    return res.status(200).json(new ApiResponse(200, await read(req), message));
  } catch (error) {
    next(error);
  }
};

export const handleGetSkatState = readHandler((req) => getSkatState(deviceContext(req)), "Register state");
export const handleRegisterSkatCertificate = storeHandler(registerSkatCertificate, "Certificate registered");
export const handleIngestSkatTransaction = storeHandler(ingestSkatTransaction, "Transaction stored");
export const handleIngestSkatEvent = storeHandler(ingestSkatEvent, "Journal event stored");
export const handleIngestSkatZReport = storeHandler(ingestSkatZReport, "Z-report stored");

const listHandler = (list, message) => readHandler((req) => list(req.user.id, req.validated.query), message);

export const handleListSkatTransactions = listHandler(listSkatTransactions, "SKAT transactions");
export const handleListSkatEvents = listHandler(listSkatEvents, "SKAT journal events");
export const handleListSkatZReports = listHandler(listSkatZReports, "SKAT Z-reports");
export const handleListSkatAuditLogs = listHandler(listSkatAuditLogs, "SKAT audit log");
export const handleGetSkatTransaction = readHandler(
  (req) => getSkatTransaction(req.user.id, req.validated.params.id),
  "SKAT transaction"
);
export const handleVerifySkatChains = readHandler(
  (req) => verifySkatChains(req.user, req.validated.query),
  "SKAT chains checked"
);

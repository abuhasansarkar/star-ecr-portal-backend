import { isPilotMerchant, requirePilotCheckout } from "../services/pilotPolicy.js";
import { createCashMovement, listCashMovements } from "../services/cashMovement.service.js";
import {
  listBranches,
  createBranch,
  updateBranch,
  deleteBranch,
  listPosRoles,
  createPosRole,
  updatePosRole,
  listStaffAccounts,
  createStaffAccount,
  updateStaffAccount,
  loginStaffSession,
  logoutStaffSession,
  listStaffSessions,
  listPaymentMethods,
  createPaymentMethod,
  updatePaymentMethod,
  listShifts,
  openShift,
  closeShift,
} from "../services/branch.service.js";
import {
  createPosTransaction,
  refundPosTransaction,
  listPosTransactions,
  getPosTransactionById,
  listElectronicJournalEvents,
  generateSaftExport,
  getSaftExportDownload,
  listSaftExports,
  getOutboundSyncQueue,
  ackOutboundSync,
} from "../services/transaction.service.js";
import { listConfigAuditLogs, listAuditLogFacets, configAuditLogsCsv } from "../services/auditLog.service.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { ApiError } from "../utils/ApiError.js";
import { verifyJournalChain } from "../utils/journal.js";
import { localDateString } from "../utils/localDate.js";

// Branches
export async function handleListBranches(req, res, next) {
  try {
    const items = await listBranches(req.user.id);
    return res.status(200).json(new ApiResponse(200, items, "Branches retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleCreateBranch(req, res, next) {
  try {
    const item = await createBranch(req.user.id, req.body);
    return res.status(201).json(new ApiResponse(201, item, "Branch created successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleUpdateBranch(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const item = await updateBranch(req.user.id, id, req.body);
    return res.status(200).json(new ApiResponse(200, item, "Branch updated successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleDeleteBranch(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const result = await deleteBranch(req.user.id, id);
    return res.status(200).json(new ApiResponse(200, result, "Branch deleted successfully"));
  } catch (error) {
    next(error);
  }
}

// POS Roles & Staff
export async function handleListPosRoles(req, res, next) {
  try {
    const items = await listPosRoles(req.user.id);
    return res.status(200).json(new ApiResponse(200, items, "POS roles retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleCreatePosRole(req, res, next) {
  try {
    const item = await createPosRole(req.user.id, req.body);
    return res.status(201).json(new ApiResponse(201, item, "POS role created successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleUpdatePosRole(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const item = await updatePosRole(req.user.id, id, req.body);
    return res.status(200).json(new ApiResponse(200, item, "POS role updated successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleListStaffAccounts(req, res, next) {
  try {
    const items = await listStaffAccounts(req.user.id);
    return res.status(200).json(new ApiResponse(200, items, "Staff accounts retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleCreateStaffAccount(req, res, next) {
  try {
    const item = await createStaffAccount(req.user.id, req.body);
    return res.status(201).json(new ApiResponse(201, item, "Staff account created successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleUpdateStaffAccount(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const item = await updateStaffAccount(req.user.id, id, req.body);
    return res.status(200).json(new ApiResponse(200, item, "Staff account updated successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleStaffLogin(req, res, next) {
  try {
    // From the portal ("Test cashier login") the journal entry is marked as a portal test.
    const result = await loginStaffSession(req.user.id, { ...req.body, source: req.device ? "till" : "portal" });
    return res.status(200).json(new ApiResponse(200, result, "POS staff session started"));
  } catch (error) {
    next(error);
  }
}

export async function handleStaffLogout(req, res, next) {
  try {
    const result = await logoutStaffSession(req.user.id, req.body.sessionId, { source: req.device ? "till" : "portal", deviceId: req.device?.registerId ?? null });
    return res.status(200).json(new ApiResponse(200, result, "POS staff session ended"));
  } catch (error) {
    next(error);
  }
}

export async function handleListStaffSessions(req, res, next) {
  try {
    const activeOnly = req.query.activeOnly === "true";
    const items = await listStaffSessions(req.user.id, { activeOnly });
    return res.status(200).json(new ApiResponse(200, items, "POS staff sessions retrieved"));
  } catch (error) {
    next(error);
  }
}

// Payment Methods
export async function handleListPaymentMethods(req, res, next) {
  try {
    const items = await listPaymentMethods(req.user.id);
    return res.status(200).json(new ApiResponse(200, items, "Payment methods retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleCreatePaymentMethod(req, res, next) {
  try {
    const item = await createPaymentMethod(req.user.id, req.body);
    return res.status(201).json(new ApiResponse(201, item, "Payment method created successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleUpdatePaymentMethod(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const item = await updatePaymentMethod(req.user.id, id, req.body);
    return res.status(200).json(new ApiResponse(200, item, "Payment method updated successfully"));
  } catch (error) {
    next(error);
  }
}

// Shifts
export async function handleListShifts(req, res, next) {
  try {
    const items = await listShifts(req.user.id);
    return res.status(200).json(new ApiResponse(200, items, "Shifts retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleOpenShift(req, res, next) {
  try {
    const item = await openShift(req.user.id, req.body);
    return res.status(201).json(new ApiResponse(201, item, "Shift opened successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleCloseShift(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const item = await closeShift(req.user.id, id, { ...req.body, deviceId: req.device?.registerId ?? null });
    return res.status(200).json(new ApiResponse(200, item, "Shift closed successfully"));
  } catch (error) {
    next(error);
  }
}

// Cash in / cash out
export async function handleCreateCashMovement(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const { movement, replay, expectedCash } = await createCashMovement(req.user.id, id, {
      ...req.body,
      deviceId: req.device?.registerId ?? null,
      actorUserId: req.actor?.id ?? req.user.id,
    });
    if (replay) {
      return res.status(200).json(new ApiResponse(200, { ...movement, idempotentReplay: true }, "Cash movement already recorded for this clientMovementId"));
    }
    return res.status(201).json(new ApiResponse(201, { ...movement, expectedCash, idempotentReplay: false }, "Cash movement recorded"));
  } catch (error) {
    next(error);
  }
}

export async function handleListCashMovements(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const data = await listCashMovements(req.user.id, id, { deviceId: req.device?.registerId ?? null });
    return res.status(200).json(new ApiResponse(200, data, "Cash movements retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

// Transactions & Refunds
export async function handleListTransactions(req, res, next) {
  try {
    const result = await listPosTransactions(req.user.id, req.validated?.query || req.query);
    return res.status(200).json(new ApiResponse(200, result, "Transactions retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleGetTransaction(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const item = await getPosTransactionById(req.user.id, id);
    return res.status(200).json(new ApiResponse(200, item, "Transaction retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

/** The request body with its idempotency key, which may come in the body or in the Idempotency-Key header. */
function withIdempotencyKey(req) {
  const headerKey = req.get("Idempotency-Key")?.trim();
  const body = req.body ?? {};
  if (headerKey && headerKey.length > 64) {
    throw new ApiError(400, "Idempotency-Key must be at most 64 characters.");
  }
  if (headerKey && body.clientTransactionId && headerKey !== body.clientTransactionId) {
    throw new ApiError(400, "Idempotency-Key header and clientTransactionId must match when both are sent.");
  }
  const key = body.clientTransactionId || headerKey;
  if (req.device && isPilotMerchant(req.user.id)) {
    requirePilotCheckout(req.device, body, key);
    return { ...body, branchId: req.device.branchId, clientTransactionId: key };
  }
  return { ...body, clientTransactionId: key };
}

export async function handleCreateTransaction(req, res, next) {
  try {
    const { idempotentReplay, ...item } = await createPosTransaction(req.user.id, withIdempotencyKey(req), { fromTill: Boolean(req.device) });
    if (idempotentReplay) {
      return res
        .status(200)
        .json(
          new ApiResponse(
            200,
            { ...item, idempotentReplay: true },
            "Transaction already recorded for this idempotency key (no duplicate created)"
          )
        );
    }
    return res.status(201).json(new ApiResponse(201, item, "Transaction recorded successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleRefundTransaction(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const { idempotentReplay, ...item } = await refundPosTransaction(req.user.id, id, withIdempotencyKey(req), { fromTill: Boolean(req.device) });
    if (idempotentReplay) {
      return res
        .status(200)
        .json(new ApiResponse(200, { ...item, idempotentReplay: true }, "Refund already recorded for this idempotency key (nothing was paid out twice)"));
    }
    return res.status(201).json(new ApiResponse(201, item, "Refund recorded successfully"));
  } catch (error) {
    next(error);
  }
}

// Compliance & Sync
export async function handleListJournalEvents(req, res, next) {
  try {
    const items = await listElectronicJournalEvents(req.user.id, req.validated?.query || req.query);
    return res.status(200).json(new ApiResponse(200, items, "Electronic journal events retrieved"));
  } catch (error) {
    next(error);
  }
}

export async function handleVerifyJournal(req, res, next) {
  try {
    const result = await verifyJournalChain(req.user.id);
    return res
      .status(200)
      .json(new ApiResponse(200, result, result.valid ? "Electronic journal chain is intact" : "Electronic journal chain is BROKEN"));
  } catch (error) {
    next(error);
  }
}

export async function handleCreateSaftExport(req, res, next) {
  try {
    const item = await generateSaftExport(req.user.id, req.body, req.user.id);
    return res.status(201).json(new ApiResponse(201, item, "SAF-T export generated successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleListSaftExports(req, res, next) {
  try {
    const items = await listSaftExports(req.user.id, req.validated?.query || req.query);
    return res.status(200).json(new ApiResponse(200, items, "SAF-T exports retrieved"));
  } catch (error) {
    next(error);
  }
}

export async function handleDownloadSaftExport(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const { filename, xml } = await getSaftExportDownload(req.user.id, id);
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.status(200).send(xml);
  } catch (error) {
    next(error);
  }
}

export async function handleListConfigAuditLogs(req, res, next) {
  try {
    const query = req.validated?.query || req.query;
    if (query.format === "csv") {
      const csv = await configAuditLogsCsv(req.user.id, query);
      const day = localDateString();
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="aktivitetslog-${day}.csv"`);
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).send(csv);
    }
    const items = await listConfigAuditLogs(req.user.id, query);
    return res.status(200).json(new ApiResponse(200, items, "Configuration audit logs retrieved"));
  } catch (error) {
    next(error);
  }
}

export async function handleAuditLogFacets(req, res, next) {
  try {
    const facets = await listAuditLogFacets(req.user.id);
    return res.status(200).json(new ApiResponse(200, facets, "Activity log filters retrieved"));
  } catch (error) {
    next(error);
  }
}

export async function handleGetOutboundSync(req, res, next) {
  try {
    const items = await getOutboundSyncQueue(req.user.id, req.validated?.query || req.query);
    return res.status(200).json(new ApiResponse(200, items, "Outbound sync queue retrieved"));
  } catch (error) {
    next(error);
  }
}

export async function handleAckOutboundSync(req, res, next) {
  try {
    const result = await ackOutboundSync(req.user.id, req.body.syncIds);
    return res.status(200).json(new ApiResponse(200, result, "Outbound sync events acknowledged"));
  } catch (error) {
    next(error);
  }
}

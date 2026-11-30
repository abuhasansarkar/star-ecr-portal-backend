import { and, eq } from "drizzle-orm";
import {
  branches,
  posRegisters,
  posRoles,
  posStaffAccounts,
  posStaffSessions,
  shifts,
} from "../db/schema.js";
import { ApiError } from "./ApiError.js";

const CHECKS = [
  { key: "branchId", table: branches, label: "branch" },
  { key: "deviceId", table: posRegisters, label: "POS register" },
  { key: "roleId", table: posRoles, label: "POS role" },
  { key: "staffUserId", table: posStaffAccounts, label: "staff account" },
  { key: "shiftId", table: shifts, label: "shift" },
  { key: "staffSessionId", table: posStaffSessions, label: "staff session" },
];

/**
 * Verifies that any non-null merchant-scoped foreign key IDs belong to `merchantId`.
 */
export async function assertMerchantRefsOwned(executor, merchantId, refs) {
  for (const { key, table, label } of CHECKS) {
    const value = refs[key];
    if (!value) continue;

    const [found] = await executor
      .select({ id: table.id })
      .from(table)
      .where(and(eq(table.id, value), eq(table.merchantId, merchantId)))
      .limit(1);

    if (!found) {
      throw new ApiError(404, `Selected ${label} does not exist for this merchant.`);
    }
  }
}

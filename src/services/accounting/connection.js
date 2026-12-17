/** The merchant's connection to e-conomic: connecting, the encrypted token, and the chosen accounts. */
import { and, asc, desc, eq, gt, inArray } from "drizzle-orm";
import { db } from "../../config/db.js";
import { env } from "../../config/env.js";
import { accountingConnectRequests, accountingConnections, paymentMethods, taxes, user, zReports } from "../../db/schema.js";
import { ApiError } from "../../utils/ApiError.js";
import { recordConfigAudit } from "../../utils/audit.js";
import { errorFields, log } from "../../utils/logger.js";
import { isEncryptionKey, open, seal } from "../../utils/secretBox.js";
import { createNotification } from "../notification.service.js";
import { EconomicError, getOptions, getSelf } from "./economicClient.js";

const CONNECT_TTL_MS = 15 * 60_000;
const RECHECK_DAYS = 7;
export const ACCOUNTING_PAGE = "/dashboard/accounting";

export const isEconomicConfigured = () =>
  Boolean(env.ECONOMIC_APP_SECRET_TOKEN && /^https?:\/\//.test(env.ECONOMIC_INSTALLATION_URL) && isEncryptionKey(env.ACCOUNTING_ENCRYPTION_KEY));

function assertConfigured() {
  if (!isEconomicConfigured()) throw new ApiError(409, "e-conomic is not set up on this StarPay server yet.");
}

export const loadConnection = async (merchantId, executor = db) =>
  (await executor.select().from(accountingConnections).where(eq(accountingConnections.merchantId, merchantId)).limit(1))[0] ?? null;

const connectAgain = () => new ApiError(409, "e-conomic no longer accepts this connection. Connect again.", [{ code: "ECONOMIC_AUTH" }]);

/**
 * Errors shown to the merchant. The text from e-conomic itself is kept: it names the account or field.
 * 424 (failed dependency) rather than 502: in production the text of 5xx answers is hidden.
 */
export function toApiError(error) {
  if (!(error instanceof EconomicError)) return error;
  if (error.kind === "auth") return connectAgain();
  if (error.kind === "temporary") return new ApiError(424, "e-conomic is not answering right now. Try again in a few minutes.");
  return new ApiError(422, `e-conomic refused: ${error.message}`);
}

/**
 * Runs `fn(token, connection)` and keeps the connection's status in line with what e-conomic answers.
 * "revoked" is not final: the token is kept and still tried, because e-conomic gives the same answer when
 * StarPay's own app token is wrong. The first call that works makes the connection active again (see recheckRevoked).
 */
export async function withConnection(merchantId, fn) {
  assertConfigured();
  const connection = await loadConnection(merchantId);
  if (!connection?.grantTokenEncrypted) throw new ApiError(409, "Connect e-conomic first.");
  let token;
  try {
    token = open(connection.grantTokenEncrypted, merchantId);
  } catch (error) {
    log("error", "Stored e-conomic token cannot be decrypted (was ACCOUNTING_ENCRYPTION_KEY changed?)", { merchantId, ...errorFields(error) });
    throw connectAgain();
  }
  const setStatus = async (status) =>
    (
      await db
        .update(accountingConnections)
        .set({ status, updatedAt: new Date() })
        .where(and(eq(accountingConnections.merchantId, merchantId), eq(accountingConnections.grantTokenEncrypted, connection.grantTokenEncrypted)))
        .returning()
    )[0];
  try {
    const result = await fn(token, connection);
    if (connection.status === "revoked") await setStatus("active");
    return result;
  } catch (error) {
    if (error instanceof EconomicError && error.kind === "auth" && connection.status === "active" && (await setStatus("revoked"))) {
      await createNotification(db, {
        merchantId,
        type: "accounting_disconnected",
        severity: "warning",
        title: "The connection to e-conomic has stopped working",
        body: "Z-reports cannot be sent until you connect again under Taxes & accounts.",
        link: ACCOUNTING_PAGE,
        dedupeKey: `accounting_disconnected:${new Date().toISOString()}`,
      });
    }
    throw error;
  }
}

/** Background job: tries connections that stopped working during the last week, so they recover by themselves. */
export async function recheckRevoked() {
  const rows = await db
    .select({ merchantId: accountingConnections.merchantId })
    .from(accountingConnections)
    .where(and(eq(accountingConnections.status, "revoked"), gt(accountingConnections.updatedAt, new Date(Date.now() - RECHECK_DAYS * 86_400_000))))
    .orderBy(asc(accountingConnections.updatedAt))
    .limit(50);
  for (const { merchantId } of rows) {
    try {
      await withConnection(merchantId, (token) => getSelf(token));
    } catch (error) {
      if (error instanceof EconomicError && error.kind === "temporary") return; // e-conomic is down: next time
    }
  }
}

/** Remembers who is connecting and returns e-conomic's page where access is given. */
export async function startConnect(merchantId, actorUserId) {
  assertConfigured();
  const values = { merchantId, expiresAt: new Date(Date.now() + CONNECT_TTL_MS) };
  await db
    .insert(accountingConnectRequests)
    .values({ actorUserId, ...values })
    .onConflictDoUpdate({ target: accountingConnectRequests.actorUserId, set: values });
  return { url: env.ECONOMIC_INSTALLATION_URL };
}

/** Finishes a connection this same person started. The token is tested before it is stored. */
export async function finishConnect(merchantId, actorUserId, token) {
  assertConfigured();
  const [request] = await db
    .delete(accountingConnectRequests)
    .where(
      and(
        eq(accountingConnectRequests.actorUserId, actorUserId),
        eq(accountingConnectRequests.merchantId, merchantId),
        gt(accountingConnectRequests.expiresAt, new Date())
      )
    )
    .returning();
  if (!request) throw new ApiError(409, "Start the connection again from the portal.");
  const self = await getSelf(token).catch((error) => {
    throw toApiError(error);
  });

  await db.transaction(async (tx) => {
    const before = await loadConnection(merchantId, tx);
    const now = new Date();
    const values = {
      status: "active",
      agreementNumber: self.agreementNumber,
      companyName: self.companyName,
      companyCvr: self.companyCvr,
      grantTokenEncrypted: seal(token, merchantId),
      // Account numbers belong to one agreement: keep the choices only when the same one is reconnected.
      mapping: before?.agreementNumber === self.agreementNumber ? before.mapping : null,
      connectedBy: actorUserId,
      connectedAt: now,
      updatedAt: now,
    };
    await tx
      .insert(accountingConnections)
      .values({ merchantId, ...values })
      .onConflictDoUpdate({ target: accountingConnections.merchantId, set: values });
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "accounting_connection",
      entityId: "e-conomic",
      action: "connect",
      newValues: { provider: "e-conomic", companyName: self.companyName, agreementNumber: self.agreementNumber },
    });
  });
}

/** Deletes the token. What was sent, and the chosen accounts, are kept. */
export async function disconnect(merchantId, actorUserId) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(accountingConnections)
      .set({ status: "disconnected", grantTokenEncrypted: null, updatedAt: new Date() })
      .where(and(eq(accountingConnections.merchantId, merchantId), inArray(accountingConnections.status, ["active", "revoked"])))
      .returning();
    if (!row) throw new ApiError(409, "Connect e-conomic first.");
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "accounting_connection",
      entityId: "e-conomic",
      action: "disconnect",
      oldValues: { provider: "e-conomic", companyName: row.companyName, agreementNumber: row.agreementNumber },
    });
  });
  return getOverview(merchantId);
}

/** VAT rates and payment methods that need an account: those in use now or on recent Z-reports. */
async function neededMappings(merchantId) {
  const [taxRows, methodRows, recent] = await Promise.all([
    db.select({ rateBps: taxes.rateBps }).from(taxes).where(and(eq(taxes.merchantId, merchantId), eq(taxes.isActive, true))),
    db
      .select({ code: paymentMethods.code, description: paymentMethods.description })
      .from(paymentMethods)
      .where(and(eq(paymentMethods.merchantId, merchantId), eq(paymentMethods.isActive, true))),
    db
      .select({ vat: zReports.vatBreakdown, payments: zReports.paymentBreakdown })
      .from(zReports)
      .where(eq(zReports.merchantId, merchantId))
      .orderBy(desc(zReports.createdAt))
      .limit(200),
  ]);
  const rates = new Set(taxRows.map((t) => t.rateBps));
  const methods = new Map(methodRows.map((m) => [m.code, m.description]));
  for (const z of recent) {
    for (const v of JSON.parse(z.vat)) rates.add(v.rateBps);
    for (const p of JSON.parse(z.payments)) if (!methods.has(p.code)) methods.set(p.code, p.description);
  }
  return {
    vatRates: [...rates].sort((a, b) => b - a),
    paymentMethods: [...methods].map(([code, description]) => ({ code, description })),
  };
}

export async function getOverview(merchantId) {
  const [connection, needed, [owner]] = await Promise.all([
    loadConnection(merchantId),
    neededMappings(merchantId),
    db.select({ cvr: user.cvr }).from(user).where(eq(user.id, merchantId)).limit(1),
  ]);
  return {
    configured: isEconomicConfigured(),
    connection: connection && {
      status: connection.status,
      companyName: connection.companyName,
      agreementNumber: connection.agreementNumber,
      // null = e-conomic has no CVR to compare with.
      cvrMatches: connection.companyCvr && owner?.cvr ? connection.companyCvr === owner.cvr : null,
      connectedAt: connection.connectedAt,
    },
    mapping: connection?.mapping ?? null,
    needed,
  };
}

export async function listOptions(merchantId) {
  return withConnection(merchantId, (token) => getOptions(token)).catch((error) => {
    throw toApiError(error);
  });
}

/** Saves the choices after checking each of them against the live lists in e-conomic. */
export async function saveMapping(merchantId, mapping, actorUserId) {
  const { options, agreementNumber } = await withConnection(merchantId, async (token, c) => ({
    options: await getOptions(token),
    agreementNumber: c.agreementNumber,
  })).catch((error) => {
    throw toApiError(error);
  });
  const accounts = new Set(options.accounts.map((a) => a.accountNumber));
  const codes = new Map(options.vatCodes.map((v) => [v.vatCode, v.rateBps]));
  const errors = [];
  const checkAccount = (number, field) => {
    if (!accounts.has(number)) errors.push(`${field}: Account ${number} cannot be used in e-conomic.`);
  };

  if (!options.journals.some((j) => j.journalNumber === mapping.journalNumber)) errors.push("journalNumber: Choose a journal from e-conomic.");
  for (const [rate, target] of Object.entries(mapping.vat)) {
    checkAccount(target.accountNumber, `vat.${rate}`);
    // The VAT code decides how much VAT e-conomic takes out of the sale, so it must have the same rate.
    if (target.vatCode ? codes.get(target.vatCode) !== Number(rate) : Number(rate) !== 0) {
      errors.push(`vat.${rate}: Choose a sales VAT code with the rate ${Number(rate) / 100}%.`);
    }
  }
  for (const [code, number] of Object.entries(mapping.payments)) checkAccount(number, `payments.${code}`);
  if (mapping.roundingAccount) checkAccount(mapping.roundingAccount, "roundingAccount");
  if (errors.length) throw new ApiError(400, "Validation failed", errors);

  await db.transaction(async (tx) => {
    const before = await loadConnection(merchantId, tx);
    const [saved] = await tx
      .update(accountingConnections)
      .set({ mapping, updatedAt: new Date() })
      .where(and(eq(accountingConnections.merchantId, merchantId), eq(accountingConnections.agreementNumber, agreementNumber)))
      .returning();
    if (!saved) throw new ApiError(409, "The connection was changed. Reload the page and try again.");
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "accounting_mapping",
      entityId: "e-conomic",
      action: before?.mapping ? "update" : "create",
      oldValues: before?.mapping ?? null,
      newValues: mapping,
    });
  });
  return getOverview(merchantId);
}

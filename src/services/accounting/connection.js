/**
 * The merchant's connection to its bookkeeping: e-conomic or Dinero, one at a time. Connecting, the encrypted
 * tokens, and the chosen accounts. "provider" is "economic" or "dinero", as stored in the database.
 */
import crypto from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "../../config/db.js";
import { env } from "../../config/env.js";
import { accountingConnectRequests, accountingConnections, cashMovements, paymentMethods, products, revenueAccounts, shifts, taxes, user, zReports } from "../../db/schema.js";
import { ApiError } from "../../utils/ApiError.js";
import { recordConfigAudit } from "../../utils/audit.js";
import { localDateString, startOfLocalDay } from "../../utils/localDate.js";
import { errorFields, log } from "../../utils/logger.js";
import { isEncryptionKey, open, seal } from "../../utils/secretBox.js";
import { createNotification } from "../notification.service.js";
import * as dinero from "./dineroClient.js";
import * as economic from "./economicClient.js";
import { ProviderError } from "./errors.js";

const CONNECT_TTL_MS = 15 * 60_000;
const RECHECK_DAYS = 7;
/** Dinero's access token is renewed when less than this is left of it. */
const TOKEN_MARGIN_MS = 60_000;
export const ACCOUNTING_PAGE = "/dashboard/accounting";

/** What people read, and the segment in the API address. */
export const PROVIDERS = {
  economic: { label: "e-conomic", slug: "e-conomic" },
  dinero: { label: "Dinero", slug: "dinero" },
};
const label = (provider) => PROVIDERS[provider].label;
/** Statuses in which a connection holds a token and blocks connecting the other system. */
const LIVE = ["active", "revoked"];
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

/**
 * A connection's settings, with the defaults filled in. autoSend: the background job sends new Z-reports from
 * autoSendFrom on. bookingMode: "draft" (the accountant books) or "book" (StarPay books and checks the booking).
 * inventory: the portal manages stock, so the cost of goods sold and stock adjustments are booked from inventoryFrom on.
 */
export const settingsOf = (connection) => ({ autoSend: false, autoSendFrom: null, bookingMode: "draft", inventory: false, inventoryFrom: null, ...(connection?.settings || {}) });

export const isEconomicConfigured = () =>
  Boolean(env.ECONOMIC_APP_SECRET_TOKEN && /^https?:\/\//.test(env.ECONOMIC_INSTALLATION_URL) && isEncryptionKey(env.ACCOUNTING_ENCRYPTION_KEY));
export const isDineroConfigured = () =>
  Boolean(env.DINERO_CLIENT_ID && env.DINERO_CLIENT_SECRET && /^https?:\/\//.test(env.DINERO_REDIRECT_URI) && isEncryptionKey(env.ACCOUNTING_ENCRYPTION_KEY));
export const isConfigured = (provider) => (provider === "dinero" ? isDineroConfigured() : isEconomicConfigured());

function assertConfigured(provider) {
  if (!isConfigured(provider)) throw new ApiError(409, `${label(provider)} is not set up on this StarPay server yet.`);
}

export const loadConnection = async (merchantId, executor = db) =>
  (await executor.select().from(accountingConnections).where(eq(accountingConnections.merchantId, merchantId)).limit(1))[0] ?? null;

/** Z-reports go to one bookkeeping system at a time, so the other one must be disconnected first. */
async function assertNoOtherSystem(merchantId, provider, executor = db) {
  const current = await loadConnection(merchantId, executor);
  if (current && current.provider !== provider && LIVE.includes(current.status)) {
    throw new ApiError(409, `Disconnect ${label(current.provider)} before you connect ${label(provider)}.`);
  }
}

const connectAgain = (provider) =>
  new ApiError(409, `${label(provider)} no longer accepts this connection. Connect again.`, [{ code: provider === "dinero" ? "DINERO_AUTH" : "ECONOMIC_AUTH" }]);
const startAgain = () => new ApiError(409, "Start the connection again from the portal.", [{ code: "CONNECT_EXPIRED" }]);
const noPro = () =>
  new ApiError(409, "This Dinero company does not have Dinero Pro or Total. StarPay needs one of them to send vouchers.", [{ code: "DINERO_NO_PRO" }]);

/**
 * Errors shown to the merchant. The text from the bookkeeping system itself is kept: it names the account or field.
 * 424 (failed dependency) rather than 502: in production the text of 5xx answers is hidden.
 */
export function toApiError(error, provider = "economic") {
  if (!(error instanceof ProviderError)) return error;
  if (error.kind === "auth") return connectAgain(provider);
  if (error.kind === "temporary") return new ApiError(424, `${label(provider)} is not answering right now. Try again in a few minutes.`);
  if (error.kind === "unknown") {
    return new ApiError(424, "Dinero did not answer, so StarPay cannot tell whether the voucher was created. Look for it in Dinero before you send the Z-report again.", [
      { code: "DINERO_UNKNOWN" },
    ]);
  }
  // A case the portal explains itself, such as a booking that differs from the voucher.
  if (error.code) return new ApiError(422, error.message, [{ code: error.code }]);
  return new ApiError(422, `${label(provider)} refused: ${error.message}`);
}

/**
 * Dinero's access token: the stored one while it lasts, otherwise a new one made with the refresh token.
 * Returns the connection as it is now stored, so later updates can still find the row by its token.
 */
async function dineroAccess(merchantId, connection, { force = false } = {}) {
  if (!force && connection.accessTokenEncrypted && connection.accessTokenExpiresAt?.getTime() - Date.now() > TOKEN_MARGIN_MS) {
    return { token: open(connection.accessTokenEncrypted, merchantId), connection, renewed: false };
  }
  const refreshToken = open(connection.grantTokenEncrypted, merchantId);
  const tokens = await dinero.refreshTokens(refreshToken);
  const values = {
    accessTokenEncrypted: seal(tokens.accessToken, merchantId),
    accessTokenExpiresAt: new Date(tokens.expiresAt),
    // Sealing changes the stored text even for the same token, so it is replaced only when Visma gave a new one.
    ...(tokens.refreshToken && tokens.refreshToken !== refreshToken ? { grantTokenEncrypted: seal(tokens.refreshToken, merchantId) } : {}),
  };
  const [saved] = await db
    .update(accountingConnections)
    .set(values)
    .where(and(eq(accountingConnections.merchantId, merchantId), eq(accountingConnections.grantTokenEncrypted, connection.grantTokenEncrypted)))
    .returning();
  return { token: tokens.accessToken, connection: saved ?? connection, renewed: true };
}

/**
 * Runs `fn(token, connection)` against this provider and keeps the connection's status in line with the answers.
 * e-conomic: "revoked" is not final, because e-conomic gives the same answer when StarPay's own app token is wrong;
 * the first call that works makes the connection active again (see recheckRevoked).
 * Dinero: when a stored access token is refused before it should have expired, `fn` runs once more with a new token.
 * Dinero did nothing with the refused request (401), but `fn` must cope with what its own first run stored.
 */
export async function withConnection(merchantId, provider, fn) {
  assertConfigured(provider);
  let connection = await loadConnection(merchantId);
  if (connection?.provider !== provider || !connection.grantTokenEncrypted) throw new ApiError(409, `Connect ${label(provider)} first.`);
  const setStatus = async (status) =>
    (
      await db
        .update(accountingConnections)
        .set({ status, updatedAt: new Date() })
        .where(and(eq(accountingConnections.merchantId, merchantId), eq(accountingConnections.grantTokenEncrypted, connection.grantTokenEncrypted)))
        .returning()
    )[0];
  let access;
  try {
    access = provider === "dinero" ? await dineroAccess(merchantId, connection) : { token: open(connection.grantTokenEncrypted, merchantId), connection };
  } catch (error) {
    if (!(error instanceof ProviderError)) {
      log("error", "A stored accounting token cannot be decrypted (was ACCOUNTING_ENCRYPTION_KEY changed?)", { merchantId, provider, ...errorFields(error) });
      throw connectAgain(provider);
    }
    access = { error };
  }
  connection = access.connection ?? connection;
  const worked = async (result) => {
    if (connection.status === "revoked") await setStatus("active");
    return result;
  };
  try {
    if (access.error) throw access.error;
    return await worked(await fn(access.token, connection));
  } catch (caught) {
    let error = caught;
    // Dinero refused a stored access token that should still work (it can end early). If a new one can be made,
    // the access is fine: try once more with it. Only a refused refresh token means the connection is broken.
    if (provider === "dinero" && error instanceof ProviderError && error.kind === "auth" && access.renewed === false) {
      try {
        const fresh = await dineroAccess(merchantId, connection, { force: true });
        connection = fresh.connection;
        return await worked(await fn(fresh.token, connection));
      } catch (retryError) {
        error = retryError;
      }
    }
    if (error instanceof ProviderError && error.kind === "auth" && connection.status === "active" && (await setStatus("revoked"))) {
      await createNotification(db, {
        merchantId,
        type: "accounting_disconnected",
        severity: "warning",
        title: `The connection to ${label(provider)} has stopped working`,
        body: "Z-reports cannot be sent until you connect again under Taxes & accounts.",
        link: ACCOUNTING_PAGE,
        data: { provider },
        dedupeKey: `accounting_disconnected:${new Date().toISOString()}`,
      });
    }
    throw error;
  }
}

/**
 * Background job: tries e-conomic connections that stopped working during the last week, so they recover by
 * themselves. Not Dinero: there a refused refresh token is final, and Dinero asks integrations not to repeat
 * requests that keep failing. A Dinero merchant connects again.
 */
export async function recheckRevoked() {
  if (!isEconomicConfigured()) return;
  const rows = await db
    .select({ merchantId: accountingConnections.merchantId })
    .from(accountingConnections)
    .where(
      and(
        eq(accountingConnections.provider, "economic"),
        eq(accountingConnections.status, "revoked"),
        gt(accountingConnections.updatedAt, new Date(Date.now() - RECHECK_DAYS * 86_400_000))
      )
    )
    .orderBy(asc(accountingConnections.updatedAt))
    .limit(50);
  for (const { merchantId } of rows) {
    try {
      await withConnection(merchantId, "economic", (token) => economic.getSelf(token));
    } catch (error) {
      if (error instanceof ProviderError && error.kind === "temporary") return; // e-conomic is down: next time
    }
  }
}

/**
 * Remembers who is connecting and returns the page where access is given. Dinero: a random state goes with the
 * person to Visma and back; only its hash is stored.
 */
export async function startConnect(merchantId, actorUserId, provider) {
  assertConfigured(provider);
  await assertNoOtherSystem(merchantId, provider);
  const state = provider === "dinero" ? crypto.randomBytes(32).toString("base64url") : null;
  const values = {
    merchantId,
    provider,
    stateHash: state && sha256(state),
    pendingTokensEncrypted: null,
    organizations: null,
    expiresAt: new Date(Date.now() + CONNECT_TTL_MS),
  };
  await db
    .insert(accountingConnectRequests)
    .values({ actorUserId, ...values })
    .onConflictDoUpdate({ target: accountingConnectRequests.actorUserId, set: values });
  return { url: provider === "dinero" ? dinero.authorizeUrl(state) : env.ECONOMIC_INSTALLATION_URL };
}

/** e-conomic: finishes a connection this same person started. The token is tested before it is stored. */
export async function finishConnect(merchantId, actorUserId, token) {
  assertConfigured("economic");
  const [request] = await db
    .delete(accountingConnectRequests)
    .where(
      and(
        eq(accountingConnectRequests.actorUserId, actorUserId),
        eq(accountingConnectRequests.merchantId, merchantId),
        eq(accountingConnectRequests.provider, "economic"),
        gt(accountingConnectRequests.expiresAt, new Date())
      )
    )
    .returning();
  if (!request) throw startAgain();
  const self = await economic.getSelf(token).catch((error) => {
    throw toApiError(error, "economic");
  });

  await db.transaction(async (tx) => {
    await assertNoOtherSystem(merchantId, "economic", tx);
    const before = await loadConnection(merchantId, tx);
    const now = new Date();
    const values = {
      provider: "economic",
      status: "active",
      agreementNumber: self.agreementNumber,
      companyName: self.companyName,
      companyCvr: self.companyCvr,
      grantTokenEncrypted: seal(token, merchantId),
      accessTokenEncrypted: null,
      accessTokenExpiresAt: null,
      // Account numbers belong to one agreement: keep the choices only when the same one is reconnected.
      mapping: before?.provider === "economic" && before.agreementNumber === self.agreementNumber ? before.mapping : null,
      settings: before?.provider === "economic" && before.agreementNumber === self.agreementNumber ? before.settings ?? {} : {},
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

/** Dinero: stores the connection to one company. The tokens are from Visma Connect. */
async function connectDinero(merchantId, actorUserId, tokens, organization) {
  if (!organization.hasPro) throw noPro();
  await db.transaction(async (tx) => {
    await assertNoOtherSystem(merchantId, "dinero", tx);
    const before = await loadConnection(merchantId, tx);
    const now = new Date();
    const values = {
      provider: "dinero",
      status: "active",
      agreementNumber: organization.id,
      companyName: organization.name,
      companyCvr: organization.cvr,
      grantTokenEncrypted: seal(tokens.refreshToken, merchantId),
      accessTokenEncrypted: seal(tokens.accessToken, merchantId),
      accessTokenExpiresAt: new Date(tokens.expiresAt),
      // Account numbers belong to one company: keep the choices only when the same one is reconnected.
      mapping: before?.provider === "dinero" && before.agreementNumber === organization.id ? before.mapping : null,
      settings: before?.provider === "dinero" && before.agreementNumber === organization.id ? before.settings ?? {} : {},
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
      entityId: "dinero",
      action: "connect",
      newValues: { provider: "Dinero", companyName: organization.name, organizationId: organization.id },
    });
  });
}

/**
 * Dinero: Visma sent the browser back with a code. Only the person who started, with the same state, can finish.
 * Returns "connected", or "choose" when the login opens several companies and one must be picked in the portal.
 */
export async function finishDineroConnect(merchantId, actorUserId, { code, state }) {
  assertConfigured("dinero");
  // The request is used once, whatever happens next.
  const [request] = await db
    .delete(accountingConnectRequests)
    .where(
      and(
        eq(accountingConnectRequests.actorUserId, actorUserId),
        eq(accountingConnectRequests.merchantId, merchantId),
        eq(accountingConnectRequests.provider, "dinero"),
        eq(accountingConnectRequests.stateHash, sha256(state)),
        gt(accountingConnectRequests.expiresAt, new Date())
      )
    )
    .returning();
  if (!request) throw startAgain();
  // Which step failed goes to the portal (`code`), and what Visma or Dinero answered goes to the log (`cause`).
  const failedAt = (code) => (error) => {
    const shown = toApiError(error, "dinero");
    if (shown !== error) Object.assign(shown, { errors: [{ code }], cause: error });
    throw shown;
  };
  const tokens = await dinero.exchangeCode(code, state).catch(failedAt("DINERO_TOKEN"));
  if (!tokens.refreshToken) throw new ApiError(409, "Visma did not give StarPay lasting access. Connect again and accept all the access StarPay asks for.", [{ code: "DINERO_NO_REFRESH" }]);
  const organizations = await dinero.listOrganizations(tokens.accessToken).catch(failedAt("DINERO_COMPANIES"));
  if (!organizations.length) throw new ApiError(409, "This Visma login has no Dinero company.", [{ code: "DINERO_NO_COMPANY" }]);
  if (organizations.length === 1) {
    await connectDinero(merchantId, actorUserId, tokens, organizations[0]);
    return "connected";
  }
  const values = {
    merchantId,
    provider: "dinero",
    stateHash: null,
    pendingTokensEncrypted: seal(JSON.stringify(tokens), merchantId),
    organizations,
    expiresAt: new Date(Date.now() + CONNECT_TTL_MS),
  };
  await db
    .insert(accountingConnectRequests)
    .values({ actorUserId, ...values })
    .onConflictDoUpdate({ target: accountingConnectRequests.actorUserId, set: values });
  return "choose";
}

const pendingChoice = (merchantId, actorUserId) =>
  and(
    eq(accountingConnectRequests.actorUserId, actorUserId),
    eq(accountingConnectRequests.merchantId, merchantId),
    eq(accountingConnectRequests.provider, "dinero"),
    isNotNull(accountingConnectRequests.pendingTokensEncrypted),
    gt(accountingConnectRequests.expiresAt, new Date())
  );

/** Dinero: the companies this person can choose from right now, or null. */
async function pendingOrganizations(merchantId, actorUserId) {
  const [row] = await db
    .select({ organizations: accountingConnectRequests.organizations })
    .from(accountingConnectRequests)
    .where(pendingChoice(merchantId, actorUserId))
    .limit(1);
  return row?.organizations ?? null;
}

/** Dinero: finishes a connection with the company the person picked. */
export async function chooseDineroOrganization(merchantId, actorUserId, organizationId) {
  assertConfigured("dinero");
  const [request] = await db.select().from(accountingConnectRequests).where(pendingChoice(merchantId, actorUserId)).limit(1);
  if (!request) throw startAgain();
  const organization = (request.organizations || []).find((o) => o.id === organizationId);
  if (!organization) throw new ApiError(400, "Choose one of the companies from Dinero.");
  if (!organization.hasPro) throw noPro(); // the list stays, so another company can be chosen
  const [claimed] = await db.delete(accountingConnectRequests).where(pendingChoice(merchantId, actorUserId)).returning();
  if (!claimed) throw startAgain();
  let tokens;
  try {
    tokens = JSON.parse(open(claimed.pendingTokensEncrypted, merchantId));
  } catch {
    throw startAgain();
  }
  await connectDinero(merchantId, actorUserId, tokens, organization);
  return getOverview(merchantId, "dinero", actorUserId);
}

/** Deletes the tokens. What was sent, and the chosen accounts, are kept. */
export async function disconnect(merchantId, actorUserId, provider) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(accountingConnections)
      .set({ status: "disconnected", grantTokenEncrypted: null, accessTokenEncrypted: null, accessTokenExpiresAt: null, updatedAt: new Date() })
      .where(
        and(eq(accountingConnections.merchantId, merchantId), eq(accountingConnections.provider, provider), inArray(accountingConnections.status, LIVE))
      )
      .returning();
    if (!row) throw new ApiError(409, `Connect ${label(provider)} first.`);
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "accounting_connection",
      entityId: PROVIDERS[provider].slug,
      action: "disconnect",
      oldValues:
        provider === "dinero"
          ? { provider: "Dinero", companyName: row.companyName, organizationId: row.agreementNumber }
          : { provider: "e-conomic", companyName: row.companyName, agreementNumber: row.agreementNumber },
    });
  });
  return getOverview(merchantId, provider, actorUserId);
}

/**
 * What needs an account: VAT rates and payment methods in use now or on recent Z-reports, the portal's revenue
 * accounts (for a split of sales), and whether cash moves outside sales or stock is tracked.
 */
async function neededMappings(merchantId) {
  const [taxRows, methodRows, recent, revenueRows, [flags]] = await Promise.all([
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
    db
      .select({ code: revenueAccounts.code, name: revenueAccounts.name })
      .from(revenueAccounts)
      .where(and(eq(revenueAccounts.merchantId, merchantId), eq(revenueAccounts.isActive, true))),
    db
      .select({
        cash: sql`(EXISTS (SELECT 1 FROM ${cashMovements} WHERE ${cashMovements.merchantId} = ${merchantId})
               OR EXISTS (SELECT 1 FROM ${shifts} WHERE ${shifts.merchantId} = ${merchantId} AND COALESCE(${shifts.cashDifferenceOre}, 0) <> 0))`,
        stock: sql`EXISTS (SELECT 1 FROM ${products} WHERE ${products.merchantId} = ${merchantId} AND ${products.trackStock})`,
      })
      .from(user)
      .where(eq(user.id, merchantId)),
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
    revenueAccounts: revenueRows.sort((a, b) => a.code.localeCompare(b.code)),
    cash: Boolean(flags?.cash),
    stock: Boolean(flags?.stock),
  };
}

export async function getOverview(merchantId, provider = "economic", actorUserId = null) {
  const [row, needed, [owner], organizations] = await Promise.all([
    loadConnection(merchantId),
    neededMappings(merchantId),
    db.select({ cvr: user.cvr }).from(user).where(eq(user.id, merchantId)).limit(1),
    provider === "dinero" && actorUserId ? pendingOrganizations(merchantId, actorUserId) : null,
  ]);
  const connection = row?.provider === provider ? row : null;
  return {
    configured: isConfigured(provider),
    connection: connection && {
      status: connection.status,
      companyName: connection.companyName,
      ...(provider === "dinero" ? { organizationId: connection.agreementNumber } : { agreementNumber: connection.agreementNumber }),
      // null = the bookkeeping system has no CVR to compare with.
      cvrMatches: connection.companyCvr && owner?.cvr ? connection.companyCvr === owner.cvr : null,
      connectedAt: connection.connectedAt,
    },
    // The other system while it is connected: the portal then offers this one only after a disconnect.
    otherProvider: row && row.provider !== provider && LIVE.includes(row.status) ? row.provider : null,
    mapping: connection?.mapping ?? null,
    settings: connection ? settingsOf(connection) : null,
    needed,
    // Dinero: the login opened several companies and this person has not chosen one yet.
    ...(provider === "dinero" ? { organizations } : {}),
  };
}

const fetchOptions = (provider) => (token, connection) =>
  provider === "dinero" ? dinero.getOptions(token, connection.agreementNumber) : economic.getOptions(token);

export async function listOptions(merchantId, provider) {
  return withConnection(merchantId, provider, fetchOptions(provider)).catch((error) => {
    throw toApiError(error, provider);
  });
}

function economicMappingErrors(mapping, options) {
  const accounts = new Set(options.accounts.map((a) => a.accountNumber));
  const codes = new Map(options.vatCodes.map((v) => [v.vatCode, v.rateBps]));
  const errors = [];
  const checkAccount = (number, field) => {
    if (number != null && !accounts.has(number)) errors.push(`${field}: Account ${number} cannot be used in e-conomic.`);
  };
  /** Sales, discounts and refunds per VAT rate: the VAT code decides how much VAT e-conomic takes out, so its rate must match. */
  const checkRates = (byRate, field) => {
    for (const [rate, target] of Object.entries(byRate || {})) {
      checkAccount(target.accountNumber, `${field}.${rate}`);
      if (target.vatCode ? codes.get(target.vatCode) !== Number(rate) : Number(rate) !== 0) {
        errors.push(`${field}.${rate}: Choose a sales VAT code with the rate ${Number(rate) / 100}%.`);
      }
    }
  };
  if (!options.journals.some((j) => j.journalNumber === mapping.journalNumber)) errors.push("journalNumber: Choose a journal from e-conomic.");
  checkRates(mapping.vat, "vat");
  for (const [code, byRate] of Object.entries(mapping.revenueAccounts || {})) checkRates(byRate, `revenueAccounts.${code}`);
  checkRates(mapping.discounts, "discounts");
  checkRates(mapping.refunds, "refunds");
  for (const [code, number] of Object.entries(mapping.payments)) checkAccount(number, `payments.${code}`);
  checkAccount(mapping.roundingAccount, "roundingAccount");
  for (const [key, number] of Object.entries(mapping.cash || {})) checkAccount(number, `cash.${key}`);
  checkAccount(mapping.vatAdjustment?.outputVatAccount, "vatAdjustment.outputVatAccount");
  for (const [key, number] of Object.entries(mapping.inventory || {})) checkAccount(number, `inventory.${key}`);
  return errors;
}

/**
 * Dinero: sales, discounts, refunds, cost of goods sold and stock adjustments go to entry accounts (the profit and loss
 * side); payments, rounding, the cash drawer and the other balances may also use deposit accounts (cash, bank).
 */
function dineroMappingErrors(mapping, options) {
  const types = new Map(options.accounts.map((a) => [a.accountNumber, a.type]));
  const codes = new Map(options.vatCodes.map((v) => [v.vatCode, v.rateBps]));
  const errors = [];
  const checkAccount = (number, field, { entryOnly = false } = {}) => {
    if (number == null) return;
    if (!types.has(number) || (entryOnly && types.get(number) !== "entry")) errors.push(`${field}: Account ${number} cannot be used in Dinero.`);
  };
  /** The VAT code decides how much VAT Dinero takes out of the amount, so it must have the same rate. */
  const checkRates = (byRate, field) => {
    for (const [rate, target] of Object.entries(byRate || {})) {
      checkAccount(target.accountNumber, `${field}.${rate}`, { entryOnly: true });
      if (target.vatCode ? codes.get(target.vatCode) !== Number(rate) : Number(rate) !== 0) {
        errors.push(`${field}.${rate}: Choose a sales VAT code with the rate ${Number(rate) / 100}%.`);
      }
    }
  };
  checkRates(mapping.vat, "vat");
  for (const [code, byRate] of Object.entries(mapping.revenueAccounts || {})) checkRates(byRate, `revenueAccounts.${code}`);
  checkRates(mapping.discounts, "discounts");
  checkRates(mapping.refunds, "refunds");
  for (const [code, number] of Object.entries(mapping.payments)) checkAccount(number, `payments.${code}`);
  checkAccount(mapping.roundingAccount, "roundingAccount");
  for (const [key, number] of Object.entries(mapping.cash || {})) checkAccount(number, `cash.${key}`);
  checkAccount(mapping.vatAdjustment?.outputVatAccount, "vatAdjustment.outputVatAccount");
  const stock = mapping.inventory;
  if (stock) {
    checkAccount(stock.cogsAccount, "inventory.cogsAccount", { entryOnly: true });
    checkAccount(stock.inventoryAccount, "inventory.inventoryAccount");
    checkAccount(stock.adjustmentAccount, "inventory.adjustmentAccount", { entryOnly: true });
  }
  return errors;
}

/** Saves the choices after checking each of them against the live lists in the bookkeeping system. */
export async function saveMapping(merchantId, provider, mapping, actorUserId) {
  const { options, agreementNumber } = await withConnection(merchantId, provider, async (token, c) => ({
    options: await fetchOptions(provider)(token, c),
    agreementNumber: c.agreementNumber,
  })).catch((error) => {
    throw toApiError(error, provider);
  });
  const errors = provider === "dinero" ? dineroMappingErrors(mapping, options) : economicMappingErrors(mapping, options);
  if (errors.length) throw new ApiError(400, "Validation failed", errors);

  await db.transaction(async (tx) => {
    const before = await loadConnection(merchantId, tx);
    const [saved] = await tx
      .update(accountingConnections)
      .set({ mapping, updatedAt: new Date() })
      .where(
        and(
          eq(accountingConnections.merchantId, merchantId),
          eq(accountingConnections.provider, provider),
          eq(accountingConnections.agreementNumber, agreementNumber)
        )
      )
      .returning();
    if (!saved) throw new ApiError(409, "The connection was changed. Reload the page and try again.");
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "accounting_mapping",
      entityId: PROVIDERS[provider].slug,
      action: before?.mapping ? "update" : "create",
      oldValues: before?.mapping ?? null,
      newValues: mapping,
    });
  });
  return getOverview(merchantId, provider, actorUserId);
}

/**
 * The moment automatic sending counts from. A chosen day starts at local midnight; the day that is already set, or no
 * day at all, keeps the moment it was turned on.
 */
function autoSendStart(old, values, now) {
  if (!values.autoSend) return null;
  const current = old.autoSend ? old.autoSendFrom : null;
  const day = values.autoSendFrom;
  if (day && !(current && localDateString(new Date(current)) === day)) return startOfLocalDay(day).toISOString();
  return current ?? now;
}

/**
 * Automatic sending, booking mode and stock bookkeeping. Automatic sending starts on the chosen day, stock when it is
 * turned on. Reports from before are sent by hand.
 */
export async function saveSettings(merchantId, provider, values, actorUserId) {
  await db.transaction(async (tx) => {
    const before = await loadConnection(merchantId, tx);
    if (before?.provider !== provider || !LIVE.includes(before.status)) throw new ApiError(409, `Connect ${label(provider)} first.`);
    const old = settingsOf(before);
    const now = new Date().toISOString();
    const settings = {
      autoSend: values.autoSend,
      autoSendFrom: autoSendStart(old, values, now),
      bookingMode: values.bookingMode,
      inventory: values.inventory,
      inventoryFrom: values.inventory ? (old.inventory && old.inventoryFrom ? old.inventoryFrom : now) : null,
    };
    const [saved] = await tx
      .update(accountingConnections)
      .set({ settings, updatedAt: new Date() })
      .where(and(eq(accountingConnections.merchantId, merchantId), eq(accountingConnections.provider, provider), eq(accountingConnections.agreementNumber, before.agreementNumber)))
      .returning();
    if (!saved) throw new ApiError(409, "The connection was changed. Reload the page and try again.");
    await recordConfigAudit(tx, {
      merchantId,
      actorUserId,
      entityType: "accounting_settings",
      entityId: PROVIDERS[provider].slug,
      action: before.settings && Object.keys(before.settings).length ? "update" : "create",
      oldValues: { autoSend: old.autoSend, autoSendFrom: old.autoSendFrom, bookingMode: old.bookingMode, inventory: old.inventory },
      newValues: { autoSend: settings.autoSend, autoSendFrom: settings.autoSendFrom, bookingMode: settings.bookingMode, inventory: settings.inventory },
    });
  });
  return getOverview(merchantId, provider, actorUserId);
}

import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";

// Built-in mock records for development/testing when Virk API is unavailable
const MOCK_CVR_DATA = {
  // Test fixture mirroring the live Virk answer used by tests/verify.test.js, so CI runs offline.
  "37990485": {
    cvr: "37990485",
    companyName: "Worksome ApS",
    addressStreet: "Mock Test Street",
    addressNumber: "1",
    postCode: "1000",
    city: "København",
    registeredEmail: null,
    isCryptoOnly: false,
    status: "Active",
    statusCode: "NORMAL",
    isActive: true,
  },
  "12345678": {
    cvr: "12345678",
    companyName: "Nordic PayTech ApS",
    addressStreet: "Vestergade",
    addressNumber: "12",
    postCode: "1456",
    city: "København K",
    registeredEmail: "info@nordicpaytech.dk",
    isCryptoOnly: false,
    status: "Active",
    statusCode: "NORMAL",
    isActive: true,
  },
  "87654321": {
    cvr: "87654321",
    companyName: "Danish Merchant Solutions A/S",
    addressStreet: "Strøget",
    addressNumber: "45B",
    postCode: "8000",
    city: "Aarhus C",
    registeredEmail: "contact@danishmerchants.dk",
    isCryptoOnly: false,
    status: "Active",
    statusCode: "NORMAL",
    isActive: true,
  },
  "37990485": {
    cvr: "37990485",
    companyName: "Worksome ApS",
    addressStreet: "Dampfærgevej",
    addressNumber: "9",
    postCode: "2100",
    city: "København Ø",
    registeredEmail: "accounting@worksome.com",
    isCryptoOnly: false,
    status: "Active",
    statusCode: "NORMAL",
    isActive: true,
  },
  "35833714": {
    cvr: "35833714",
    companyName: "DIGITAL PIN ApS",
    addressStreet: "Nørrebrogade",
    addressNumber: "249",
    postCode: "2200",
    city: "København",
    registeredEmail: "contact@digitalpin.dk",
    isCryptoOnly: false,
    status: "Active",
    statusCode: "NORMAL",
    isActive: true,
  },
  // Inactive / Dissolved company for testing deactive status
  "99999999": {
    cvr: "99999999",
    companyName: "Nordic Dissolved Trading ApS (Under Konkurs)",
    addressStreet: "Industrivej",
    addressNumber: "4",
    postCode: "5000",
    city: "Odense C",
    registeredEmail: "legal@nordicdissolved.dk",
    isCryptoOnly: false,
    status: "Deactive",
    statusCode: "OPLØST",
    isActive: false,
    statusDescription: "Company dissolved following bankruptcy proceedings (Under konkurs / Ophørt).",
  },
};

/**
 * Virk keeps every value a company has ever had, each with a validity period. Returns the one that is
 * valid now (newest start first), or null when all of them have ended.
 */
function currentEntry(entries, hasValue = () => true) {
  if (!Array.isArray(entries)) return null;
  const today = new Date().toISOString().slice(0, 10);
  const valid = entries.filter((e) => e && hasValue(e) && (!e.periode?.gyldigTil || String(e.periode.gyldigTil).slice(0, 10) >= today));
  return valid.sort((a, b) => String(b.periode?.gyldigFra ?? "").localeCompare(String(a.periode?.gyldigFra ?? "")))[0] ?? null;
}

/**
 * Parses company data from Erhvervsstyrelsen Virk Elasticsearch response
 */
function parseVirkCompany(hit, cleanCvr) {
  const company = hit?.Vrvirksomhed;
  if (!company) return null;

  const companyName =
    company.virksomhedMetadata?.nyesteNavn?.navn ||
    currentEntry(company.navne)?.navn ||
    "";

  const addr =
    company.virksomhedMetadata?.nyesteBeliggenhedsadresse ||
    currentEntry(company.beliggenhedsadresse) ||
    {};

  const addressStreet = addr.vejnavn || "";

  const numberParts = [];
  if (addr.husnummerFra) numberParts.push(addr.husnummerFra);
  if (addr.bogstavFra) numberParts.push(addr.bogstavFra);
  if (addr.etage) numberParts.push(`${addr.etage}.`);
  if (addr.sidedoer) numberParts.push(addr.sidedoer);
  const addressNumber = numberParts.join(" ");

  const postCode = String(addr.postnummer || "");
  const city = addr.postdistrikt || "";

  // The ownership code goes to this address, so an old address must never be used.
  const registeredEmail = currentEntry(company.elektroniskPost, (e) => e.kontaktoplysning)?.kontaktoplysning ?? null;

  const statusMeta = company.virksomhedMetadata?.nyesteStatus;
  const statusRaw =
    statusMeta?.statustekst ||
    statusMeta?.statuskode ||
    currentEntry(company.virksomhedsstatus)?.status ||
    "NORMAL";

  const upperStatus = String(statusRaw).toUpperCase();
  const isDeactive =
    upperStatus.includes("OPLØST") ||
    upperStatus.includes("OPHOERT") ||
    upperStatus.includes("OPHØRT") ||
    upperStatus.includes("KONKURS") ||
    upperStatus.includes("TVANGSOPLØST") ||
    upperStatus.includes("SLETTET");
  // "Under rekonstruktion" is not a closed company: it keeps trading while it is restructured.

  const isActive = !isDeactive;

  return {
    isCryptoOnly: false,
    cvr: cleanCvr,
    companyName,
    addressStreet,
    addressNumber,
    postCode,
    city,
    registeredEmail,
    status: isActive ? "Active" : "Deactive",
    statusCode: upperStatus,
    isActive,
    statusDescription: isActive
      ? "Active Danish business registered with Erhvervsstyrelsen Virk."
      : `Inactive Danish business (${upperStatus}) in Virk registry.`,
  };
}

function buildVirkAuthHeader() {
  if (env.CVR_API_TOKEN) {
    return env.CVR_API_TOKEN.startsWith("Basic ")
      ? env.CVR_API_TOKEN
      : `Basic ${env.CVR_API_TOKEN}`;
  }
  if (env.CVR_API_USER && env.CVR_API_PASSWORD) {
    const encoded = Buffer.from(`${env.CVR_API_USER}:${env.CVR_API_PASSWORD}`).toString("base64");
    return `Basic ${encoded}`;
  }
  return "";
}

/** Outcome of the latest calls to Virk since this process started, for the system health page. */
const registryCalls = { lastSuccessAt: null, lastFailureAt: null };
export const cvrRegistryStatus = () => ({ ...registryCalls });

/**
 * Looks up Danish company data by CVR number from Erhvervsstyrelsen Virk.
 * Supports special crypto-only bypass ("00000000").
 */
export async function lookupCvr(cvr) {
  const cleanCvr = String(cvr).trim();

  if (!/^\d{8}$/.test(cleanCvr)) {
    throw new ApiError(400, "CVR must be an 8-digit numeric string.");
  }

  if (cleanCvr === "00000000") {
    return {
      isCryptoOnly: true,
      cvr: "00000000",
      companyName: "Crypto Merchant",
      addressStreet: "N/A",
      addressNumber: "N/A",
      postCode: "0000",
      city: "Global",
      registeredEmail: null,
      status: "Active",
      statusCode: "CRYPTO_WHITELIST",
      isActive: true,
      statusDescription: "Pre-approved crypto-only merchant bypass.",
      message: "No Danish CVR (00000000): signup is allowed only for businesses StarPay has approved.",
    };
  }

  // Use the configured scheme as-is (no forced HTTPS->HTTP downgrade of the credentialed request).
  const searchUrl = `${env.CVR_API_BASE_URL}/cvr-permanent/virksomhed/_search`;
  const authHeader = buildVirkAuthHeader();

  if (env.NODE_ENV !== "production" && env.ENABLE_MOCK_CVR && MOCK_CVR_DATA[cleanCvr]) {
    return MOCK_CVR_DATA[cleanCvr];
  }

  const queryBody = {
    _source: [
      "Vrvirksomhed.cvrNummer",
      "Vrvirksomhed.virksomhedMetadata.nyesteNavn.navn",
      "Vrvirksomhed.virksomhedMetadata.nyesteBeliggenhedsadresse",
      "Vrvirksomhed.virksomhedMetadata.nyesteStatus",
      "Vrvirksomhed.virksomhedsstatus",
      "Vrvirksomhed.beliggenhedsadresse",
      "Vrvirksomhed.elektroniskPost",
    ],
    query: {
      term: {
        "Vrvirksomhed.cvrNummer": Number(cleanCvr),
      },
    },
  };

  let upstreamError = null;
  try {
    const headers = {
      "Content-Type": "application/json",
      "User-Agent": "StarPay-Portal - Merchant Verification Service",
    };
    if (authHeader) {
      headers["Authorization"] = authHeader;
    }

    const response = await fetch(searchUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(queryBody),
      signal: AbortSignal.timeout(env.CVR_API_TIMEOUT_MS),
    });

    if (response.ok) {
      const data = await response.json();
      registryCalls.lastSuccessAt = new Date();
      const firstHit = data?.hits?.hits?.[0]?._source;
      if (firstHit) {
        const parsed = parseVirkCompany(firstHit, cleanCvr);
        if (parsed) return parsed;
      }
      // Virk responded 200 OK with no matching company
      if (env.NODE_ENV !== "production" && MOCK_CVR_DATA[cleanCvr]) {
        return MOCK_CVR_DATA[cleanCvr];
      }
      throw new ApiError(404, `No company found for CVR ${cleanCvr}`);
    }

    if (response.status === 401) {
      console.warn(`[Virk CVR API] 401 Unauthorized from ${searchUrl}. Check CVR_API_USER / CVR_API_PASSWORD.`);
    }
    registryCalls.lastFailureAt = new Date();
    upstreamError = new ApiError(502, "CVR registry service returned an unexpected error.");
  } catch (error) {
    if (error instanceof ApiError) throw error;
    console.warn(`[Virk CVR API] Query failed to ${searchUrl}:`, error.message);
    registryCalls.lastFailureAt = new Date();
    upstreamError = new ApiError(503, "CVR registry service is currently unreachable.");
  }

  // Only allow built-in mock records outside production when Virk is unavailable
  if (env.NODE_ENV !== "production" && MOCK_CVR_DATA[cleanCvr]) {
    return MOCK_CVR_DATA[cleanCvr];
  }

  throw upstreamError || new ApiError(404, `No company found for CVR ${cleanCvr}`);
}

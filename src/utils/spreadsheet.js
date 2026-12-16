import ExcelJS from "exceljs";
import { parse as parseCsv } from "csv-parse/sync";
import { ApiError } from "./ApiError.js";
import { parseMoneyInputToDkk, MAX_PRICE_DKK } from "./pricing.js";
import { localDateString } from "./localDate.js";

/** An .xlsx file is a zip archive; these bounds keep a small upload from unpacking into gigabytes. */
export const XLSX_MAX_UNPACKED_BYTES = 50 * 1024 * 1024;
export const XLSX_MAX_ENTRIES = 2000;

/**
 * Reads the zip central directory before ExcelJS (and its unzip library) touches the file, and
 * refuses archives that would unpack too large, hold too many files, use ZIP64 or have file names
 * that climb out of the archive ("../"). Throws a 400 ApiError.
 */
export function assertSafeXlsxArchive(buffer) {
  const bad = (why) => new ApiError(400, `Failed to read Excel (.xlsx) file: ${why}`);
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw bad("the file is empty or not a workbook.");
  // End of central directory: signature 0x06054b50, within the last 64 KiB + 22 bytes.
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad("it is not a valid .xlsx workbook.");
  const entries = buffer.readUInt16LE(eocd + 10);
  const dirOffset = buffer.readUInt32LE(eocd + 16);
  if (entries === 0xffff || dirOffset === 0xffffffff) throw bad("ZIP64 workbooks are not supported.");
  if (entries > XLSX_MAX_ENTRIES) throw bad("the workbook contains too many parts.");
  let pos = dirOffset;
  let total = 0;
  for (let n = 0; n < entries; n++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) throw bad("the workbook is damaged.");
    const unpacked = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const name = buffer.toString("utf8", pos + 46, pos + 46 + nameLen);
    if (unpacked === 0xffffffff) throw bad("ZIP64 workbooks are not supported.");
    if (name.startsWith("/") || name.split(/[\\/]/).includes("..")) throw bad("the workbook contains unsafe file names.");
    total += unpacked;
    if (total > XLSX_MAX_UNPACKED_BYTES) throw bad("the workbook is too large when unpacked (max 50 MB).");
    pos += 46 + nameLen + extraLen + commentLen;
  }
}

export const MAX_IMPORT_ROWS = 2000;

const HEADER_ALIASES = new Map([
  // barcode (required)
  ["barcode", "barcode"],
  ["ean", "barcode"],
  ["ean13", "barcode"],
  ["gtin", "barcode"],
  ["stregkode", "barcode"],

  // name (required)
  ["name", "name"],
  ["productname", "name"],
  ["title", "name"],
  ["varenavn", "name"],
  ["navn", "name"],

  // salePrice (required)
  ["saleprice", "salePrice"],
  ["price", "salePrice"],
  ["salgspris", "salePrice"],
  ["pris", "salePrice"],

  // purchasePrice
  ["purchaseprice", "purchasePrice"],
  ["cost", "purchasePrice"],
  ["costprice", "purchasePrice"],
  ["indkoebspris", "purchasePrice"],
  ["kostpris", "purchasePrice"],

  // category
  ["category", "category"],
  ["categoryname", "category"],
  ["kategori", "category"],

  // productCode
  ["productcode", "productCode"],
  ["sku", "productCode"],
  ["varenr", "productCode"],
  ["kode", "productCode"],

  // unit
  ["unit", "unit"],
  ["enhed", "unit"],

  // description
  ["description", "description"],
  ["beskrivelse", "description"],

  // tax
  ["tax", "tax"],
  ["taxcode", "tax"],
  ["taxrate", "tax"],
  ["vat", "tax"],
  ["vatrate", "tax"],
  ["moms", "tax"],

  // revenueAccount
  ["revenueaccount", "revenueAccount"],
  ["accountcode", "revenueAccount"],
  ["konto", "revenueAccount"],
  ["omsaetningskonto", "revenueAccount"],

  // branch
  ["branch", "branch"],
  ["branchname", "branch"],
  ["afdeling", "branch"],
  ["filial", "branch"],

  // isTaxInclusive
  ["istaxinclusive", "isTaxInclusive"],
  ["taxinclusive", "isTaxInclusive"],
  ["inclvat", "isTaxInclusive"],
  ["inklmoms", "isTaxInclusive"],

  // isStarred
  ["isstarred", "isStarred"],
  ["starred", "isStarred"],
  ["quickkey", "isStarred"],
  ["favorit", "isStarred"],

  // isActive
  ["isactive", "isActive"],
  ["active", "isActive"],
  ["aktiv", "isActive"],

  // sequence
  ["sequence", "sequence"],
  ["sortorder", "sequence"],
  ["raekkefoelge", "sequence"],
]);

function normalizeHeaderKey(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/æ/g, "ae")
    .replace(/ø/g, "oe")
    .replace(/å/g, "aa")
    .replace(/[^a-z0-9]+/g, "");
}

function detectCsvDelimiter(csvText) {
  const firstLine = csvText.split(/\r?\n/).find((l) => l.trim().length > 0) || "";
  let commas = 0;
  let semicolons = 0;
  let inQuotes = false;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ",") commas++;
      else if (ch === ";") semicolons++;
    }
  }
  return semicolons > commas ? ";" : ",";
}

function extractExcelCellValue(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "object") {
    if (val instanceof Date) return val.toISOString();
    if (Array.isArray(val.richText)) {
      return val.richText.map((part) => part.text ?? "").join("").trim();
    }
    if ("result" in val) return extractExcelCellValue(val.result);
    if ("text" in val) {
      return String(val.text ?? "").trim();
    }
    if ("error" in val) {
      return "";
    }
  }
  // A number cell stays a number: as text, 8.125 would be read as the Danish "8.125" = 8125.
  if (typeof val === "number") return val;
  return String(val).trim();
}

/** Money columns of an import row keep number cells as numbers; everything else is text. */
const NUMERIC_IMPORT_FIELDS = new Set(["salePrice", "purchasePrice"]);

/**
 * Parses flexible boolean spreadsheet values (true/false, 1/0, yes/no, ja/nej).
 */
export function parseSpreadsheetBoolean(raw, defaultValue) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { valid: true, value: defaultValue };
  }
  const clean = String(raw).trim().toLowerCase();
  if (["true", "1", "yes", "y", "ja", "j"].includes(clean)) {
    return { valid: true, value: true };
  }
  if (["false", "0", "no", "n", "nej"].includes(clean)) {
    return { valid: true, value: false };
  }
  return { valid: false, value: defaultValue };
}

/**
 * Parses a money value from a spreadsheet cell, allowing numeric cells or "10,00" / "10.00" strings.
 */
export function parseSpreadsheetMoney(raw, defaultValue = undefined) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return defaultValue !== undefined ? { valid: true, value: defaultValue } : { valid: false, value: null };
  }
  const clean = typeof raw === "string" ? raw.replace(/\s*(kr\.?|dkk)\s*$/i, "").trim() : raw;
  const parsed = parseMoneyInputToDkk(clean);
  if (parsed === null || parsed < 0 || parsed > MAX_PRICE_DKK) {
    return { valid: false, value: null };
  }
  // Whole øre: formulas give values like 0.30000000000000004.
  return { valid: true, value: Math.round((parsed + Number.EPSILON) * 100) / 100 };
}

function mapRawTableToRows(indexedMatrix) {
  const nonEmptyRows = indexedMatrix.filter(
    (entry) => Array.isArray(entry.cells) && entry.cells.some((cell) => String(cell ?? "").trim() !== "")
  );

  if (nonEmptyRows.length < 2) {
    throw new ApiError(400, "Spreadsheet must contain a header row and at least one product row.");
  }

  const headerRow = nonEmptyRows[0].cells;
  const columnMap = new Map();

  headerRow.forEach((rawHeader, idx) => {
    const canonical = HEADER_ALIASES.get(normalizeHeaderKey(rawHeader));
    if (canonical && !columnMap.has(canonical)) {
      columnMap.set(canonical, idx);
    }
  });

  const missingRequired = ["barcode", "name", "salePrice"].filter((col) => !columnMap.has(col));
  if (missingRequired.length > 0) {
    throw new ApiError(
      400,
      `Missing required column(s): ${missingRequired.join(", ")}. Download the import template for the expected format.`
    );
  }

  const dataRows = nonEmptyRows.slice(1);
  if (dataRows.length > MAX_IMPORT_ROWS) {
    throw new ApiError(
      400,
      `Import file contains ${dataRows.length} rows, exceeding the maximum of ${MAX_IMPORT_ROWS} rows per upload.`
    );
  }

  return dataRows.map(({ rowNumber, cells }) => {
    const raw = {};
    for (const [field, colIdx] of columnMap.entries()) {
      const cell = cells[colIdx];
      if (typeof cell === "number" && NUMERIC_IMPORT_FIELDS.has(field)) raw[field] = cell;
      else raw[field] = cell !== undefined && cell !== null ? String(cell).trim() : "";
    }
    return {
      rowNumber,
      raw,
    };
  });
}

/**
 * Parses an uploaded .csv or .xlsx Buffer into normalized raw row objects.
 */
export async function parseProductImportFile({ buffer, originalname }) {
  const ext = String(originalname || "").toLowerCase().split(".").pop();

  if (ext === "csv") {
    const text = buffer.toString("utf8").replace(/^\uFEFF/, "");
    if (!text.trim()) {
      throw new ApiError(400, "Uploaded CSV file is empty.");
    }
    const delimiter = detectCsvDelimiter(text);
    let matrix;
    try {
      matrix = parseCsv(text, {
        delimiter,
        columns: false,
        skip_empty_lines: false,
        trim: true,
        relax_quotes: true,
        relax_column_count: true,
      });
    } catch (err) {
      throw new ApiError(400, `Failed to parse CSV file: ${err.message}`);
    }
    return mapRawTableToRows(matrix.map((cells, idx) => ({ rowNumber: idx + 1, cells })));
  }

  if (ext === "xlsx") {
    assertSafeXlsxArchive(buffer);
    const workbook = new ExcelJS.Workbook();
    try {
      await workbook.xlsx.load(buffer);
    } catch {
      throw new ApiError(400, "Failed to read Excel (.xlsx) file. Ensure it is a valid .xlsx workbook.");
    }

    const worksheet = workbook.worksheets[0];
    if (!worksheet || worksheet.rowCount < 2) {
      throw new ApiError(400, "Excel workbook does not contain a header row and product data.");
    }

    const indexedMatrix = [];
    const maxCols = Math.max(worksheet.columnCount || 0, 20);
    worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const cells = [];
      for (let c = 1; c <= maxCols; c++) {
        const cell = row.getCell(c);
        const value = extractExcelCellValue(cell.value);
        // A cell formatted as a percentage holds 0.25 for "25%".
        cells.push(typeof value === "number" && String(cell.numFmt ?? "").includes("%") ? Math.round(value * 1e6) / 1e4 : value);
      }
      indexedMatrix.push({ rowNumber, cells });
    });

    return mapRawTableToRows(indexedMatrix);
  }

  throw new ApiError(400, "Unsupported file format. Only .csv and .xlsx files are allowed.");
}

function escapeCsvCell(value) {
  const str = String(value ?? "");
  const formulaSafe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\r\n;]/.test(formulaSafe)) {
    return `"${formulaSafe.replace(/"/g, '""')}"`;
  }
  return formulaSafe;
}

const TEMPLATE_COLUMNS = [
  { header: "barcode", key: "barcode", width: 16 },
  { header: "name", key: "name", width: 28 },
  { header: "category", key: "category", width: 20 },
  { header: "salePrice", key: "salePrice", width: 12 },
  { header: "purchasePrice", key: "purchasePrice", width: 14 },
  { header: "tax", key: "tax", width: 14 },
  { header: "revenueAccount", key: "revenueAccount", width: 16 },
  { header: "productCode", key: "productCode", width: 14 },
  { header: "unit", key: "unit", width: 10 },
  { header: "description", key: "description", width: 32 },
  { header: "isTaxInclusive", key: "isTaxInclusive", width: 15 },
  { header: "isStarred", key: "isStarred", width: 12 },
  { header: "isActive", key: "isActive", width: 10 },
  { header: "sequence", key: "sequence", width: 10 },
];

const TEMPLATE_SAMPLE_ROWS = [
  {
    barcode: "5701234567001",
    name: "Espresso Double",
    category: "Coffee & Tea",
    salePrice: "32.00",
    purchasePrice: "5.50",
    tax: "MOMS25",
    revenueAccount: "1010",
    productCode: "ESP02",
    unit: "cup",
    description: "Double shot organic Arabica",
    isTaxInclusive: "true",
    isStarred: "true",
    isActive: "true",
    // Empty sequence = next free number (numbers are unique across all products).
    sequence: "",
  },
  {
    barcode: "5701234567002",
    name: "Cardamom Croissant",
    category: "Bakery & Pastries",
    salePrice: "28.00",
    purchasePrice: "6.00",
    tax: "25",
    revenueAccount: "1010",
    productCode: "CRO02",
    unit: "pcs",
    description: "Fresh baked sourdough pastry",
    isTaxInclusive: "true",
    isStarred: "false",
    isActive: "true",
    sequence: "",
  },
];

/**
 * Generates a downloadable .csv or .xlsx product import template Buffer.
 */
export async function buildProductImportTemplate(format = "xlsx") {
  if (format === "csv") {
    const headers = TEMPLATE_COLUMNS.map((c) => escapeCsvCell(c.header)).join(",");
    const rows = TEMPLATE_SAMPLE_ROWS.map((row) =>
      TEMPLATE_COLUMNS.map((c) => escapeCsvCell(row[c.key])).join(",")
    );
    const content = `\uFEFF${[headers, ...rows].join("\r\n")}\r\n`;
    return {
      filename: "starpay-products-template.csv",
      contentType: "text/csv; charset=utf-8",
      buffer: Buffer.from(content, "utf8"),
    };
  }

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "StarPay Portal";

  const sheet = workbook.addWorksheet("Products");
  sheet.columns = TEMPLATE_COLUMNS;
  sheet.getRow(1).font = { bold: true };

  for (const row of TEMPLATE_SAMPLE_ROWS) {
    sheet.addRow(row);
  }

  const guide = workbook.addWorksheet("Instructions");
  guide.columns = [
    { header: "Column", key: "col", width: 18 },
    { header: "Required", key: "req", width: 12 },
    { header: "Accepted Values & Notes", key: "notes", width: 65 },
  ];
  guide.getRow(1).font = { bold: true };
  guide.addRows([
    { col: "barcode", req: "Yes", notes: "Unique barcode / EAN (max 20 characters). Used to match existing products when updating." },
    { col: "name", req: "Yes", notes: "Product display name (max 160 chars)." },
    { col: "category", req: "Recommended", notes: "Category name. Missing categories are auto-created if enabled." },
    { col: "salePrice", req: "Yes", notes: "DKK price (supports 45.00 or 45,00)." },
    { col: "purchasePrice", req: "No", notes: "Cost price in DKK (0 for a new product). When updating, an empty or missing column keeps the current value." },
    { col: "tax", req: "No", notes: "Tax code (e.g. MOMS25), name, or percentage (e.g. 25). Defaults to 25% VAT." },
    { col: "revenueAccount", req: "No", notes: "Chart of accounts code (e.g. 1010) or name." },
    { col: "isTaxInclusive", req: "No", notes: "true/false, yes/no, 1/0, ja/nej (defaults to true)." },
    { col: "isStarred", req: "No", notes: "true/false to pin to POS Quick-Keys (defaults to false)." },
    { col: "isActive", req: "No", notes: "true/false (defaults to true)." },
  ]);

  const buffer = await workbook.xlsx.writeBuffer();
  return {
    filename: "starpay-products-template.xlsx",
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from(buffer),
  };
}

const EXPORT_COLUMNS = [
  { header: "barcode", key: "barcode", width: 18 },
  { header: "name", key: "name", width: 28 },
  { header: "category", key: "category", width: 22 },
  { header: "salePrice", key: "salePrice", width: 13 },
  { header: "purchasePrice", key: "purchasePrice", width: 15 },
  { header: "tax", key: "tax", width: 14 },
  { header: "revenueAccount", key: "revenueAccount", width: 16 },
  { header: "branch", key: "branch", width: 20 },
  { header: "productCode", key: "productCode", width: 14 },
  { header: "unit", key: "unit", width: 10 },
  { header: "description", key: "description", width: 32 },
  { header: "isTaxInclusive", key: "isTaxInclusive", width: 15 },
  { header: "isStarred", key: "isStarred", width: 12 },
  { header: "isActive", key: "isActive", width: 10 },
  { header: "sequence", key: "sequence", width: 10 },
  { header: "netPrice", key: "netPrice", width: 13 },
  { header: "grossPrice", key: "grossPrice", width: 13 },
  { header: "grossMarginPct", key: "grossMarginPct", width: 16 },
];

function toExportRow(product) {
  return {
    barcode: product.barcode,
    name: product.name,
    category: product.category?.name || "",
    salePrice: Number(product.salePrice.toFixed(2)),
    purchasePrice: Number(product.purchasePrice.toFixed(2)),
    tax: product.tax?.code || String(product.taxRate),
    revenueAccount: product.revenueAccount?.code || "",
    branch: product.branchName || "",
    productCode: product.productCode || "",
    unit: product.unit || "pcs",
    description: product.description || "",
    isTaxInclusive: product.isTaxInclusive ? "true" : "false",
    isStarred: product.isStarred ? "true" : "false",
    isActive: product.isActive ? "true" : "false",
    sequence: product.sequence ?? 0,
    netPrice: Number(product.netPrice.toFixed(2)),
    grossPrice: Number(product.grossPrice.toFixed(2)),
    grossMarginPct: Number(product.grossMarginPct.toFixed(1)),
  };
}

/**
 * Generates a downloadable .csv or .xlsx product catalog export Buffer.
 */
export async function buildProductExportFile(
  items,
  { format = "xlsx", delimiter = "comma" } = {}
) {
  const dateStamp = localDateString();
  const rows = items.map(toExportRow);

  if (format === "csv") {
    const sep = delimiter === "semicolon" ? ";" : ",";
    const headers = EXPORT_COLUMNS.map((c) => escapeCsvCell(c.header)).join(sep);
    const bodyLines = rows.map((row) =>
      EXPORT_COLUMNS.map((c) => {
        const val = row[c.key];
        // Semicolon files are for Danish Excel, which expects a decimal comma.
        if (typeof val === "number") return sep === ";" ? String(val).replace(".", ",") : String(val);
        return escapeCsvCell(val);
      }).join(sep)
    );
    const content = `\uFEFF${[headers, ...bodyLines].join("\r\n")}\r\n`;
    return {
      filename: `starpay-products-${dateStamp}.csv`,
      contentType: "text/csv; charset=utf-8",
      buffer: Buffer.from(content, "utf8"),
    };
  }

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "StarPay Portal";

  const sheet = workbook.addWorksheet("Products", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  sheet.columns = EXPORT_COLUMNS;
  sheet.getRow(1).font = { bold: true };

  for (const row of rows) {
    sheet.addRow(row);
  }

  for (const colKey of ["salePrice", "purchasePrice", "netPrice", "grossPrice"]) {
    sheet.getColumn(colKey).numFmt = "0.00";
  }
  sheet.getColumn("grossMarginPct").numFmt = "0.0";

  const buffer = await workbook.xlsx.writeBuffer();
  return {
    filename: `starpay-products-${dateStamp}.xlsx`,
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from(buffer),
  };
}

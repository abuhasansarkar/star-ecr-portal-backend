import {
  listProducts,
  getProductById,
  findProductByBarcode,
  getProductPriceHistory,
  setProductLinks,
  createProduct,
  updateProduct,
  bulkUpdateProducts,
  undoLastChange,
  getSyncDelta,
  importProductsFromSpreadsheet,
  exportProductsToSpreadsheet,
} from "../services/product.service.js";
import { buildProductImportTemplate } from "../utils/spreadsheet.js";
import { seedDemoDataForMerchant } from "../services/seed.service.js";
import { env } from "../config/env.js";
import { ApiError } from "../utils/ApiError.js";
import { ApiResponse } from "../utils/ApiResponse.js";

export async function handleListProducts(req, res, next) {
  try {
    const result = await listProducts(req.user.id, req.validated?.query || req.query);
    return res.status(200).json(new ApiResponse(200, result, "Products retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

/** Scanner look-up: GET /products/barcode/:code (portal and paired tills). */
export async function handleGetProductByBarcode(req, res, next) {
  try {
    const { code } = req.validated?.params || req.params;
    // A till never sells a paused product, whatever it asks for.
    const includeInactive = !req.device && req.validated?.query?.includeInactive === true;
    const product = await findProductByBarcode(req.user.id, code, { includeInactive });
    return res.status(200).json(new ApiResponse(200, product, "Product found"));
  } catch (error) {
    next(error);
  }
}

export async function handleGetProduct(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const product = await getProductById(req.user.id, id);
    return res.status(200).json(new ApiResponse(200, product, "Product retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleGetProductPriceHistory(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const history = await getProductPriceHistory(req.user.id, id);
    return res.status(200).json(new ApiResponse(200, history, "Product price history retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleCreateProduct(req, res, next) {
  try {
    const product = await createProduct(req.user.id, req.body, req.user.id);
    return res.status(201).json(new ApiResponse(201, product, "Product created successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleUpdateProduct(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const product = await updateProduct(req.user.id, id, req.body, req.user.id);
    return res.status(200).json(new ApiResponse(200, product, "Product updated successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleBulkUpdateProducts(req, res, next) {
  try {
    const result = await bulkUpdateProducts(req.user.id, req.body, req.user.id);
    return res.status(200).json(new ApiResponse(200, result, "Bulk update applied successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleUndoProductChange(req, res, next) {
  try {
    const result = await undoLastChange(req.user.id, req.actor?.id ?? req.user.id);
    return res.status(200).json(new ApiResponse(200, result, "Last product change reverted"));
  } catch (error) {
    next(error);
  }
}

export async function handleSyncProductsDelta(req, res, next) {
  try {
    const { sinceVersion, limit } = req.validated?.query || req.query;
    const result = await getSyncDelta(req.user.id, sinceVersion, limit);
    return res.status(200).json(new ApiResponse(200, result, "Catalog delta retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleSeedDemoCatalog(req, res, next) {
  try {
    if (env.NODE_ENV === "production") {
      throw new ApiError(404, "Endpoint POST /api/v1/products/seed-demo not found");
    }
    const result = await seedDemoDataForMerchant(req.user.id);
    return res.status(200).json(new ApiResponse(200, result, "Demo catalog & POS data seeded successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleDownloadImportTemplate(req, res, next) {
  try {
    const { format } = req.validated?.query || req.query;
    const { filename, contentType, buffer } = await buildProductImportTemplate(format);
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.status(200).send(buffer);
  } catch (error) {
    next(error);
  }
}

export async function handleExportProducts(req, res, next) {
  try {
    const options = req.validated?.query || req.query;
    const { filename, contentType, buffer } = await exportProductsToSpreadsheet(req.user.id, options);
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.status(200).send(buffer);
  } catch (error) {
    next(error);
  }
}

export async function handleImportProducts(req, res, next) {
  try {
    const options = req.validated?.body || req.body;
    const result = await importProductsFromSpreadsheet(req.user.id, req.file, options, req.user.id);
    const statusCode = result.dryRun ? 200 : 201;
    const message = result.dryRun
      ? "Spreadsheet parsed and validated for preview."
      : `Import complete: ${result.summary.createdCount} created, ${result.summary.updatedCount} updated, ${result.summary.skippedCount} skipped.`;
    return res.status(statusCode).json(new ApiResponse(statusCode, result, message));
  } catch (error) {
    next(error);
  }
}

export async function handleSetProductLinks(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const body = req.validated?.body || req.body;
    const product = await setProductLinks(req.user.id, id, body.linkedProductIds, req.user.id);
    return res.status(200).json(new ApiResponse(200, product, "Linked products saved"));
  } catch (error) {
    next(error);
  }
}

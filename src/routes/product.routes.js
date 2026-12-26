import { Router } from "express";
import {
  handleListProducts,
  handleGetProduct,
  handleGetProductByBarcode,
  handleGetProductPriceHistory,
  handleSetProductLinks,
  handleCreateProduct,
  handleUpdateProduct,
  handleBulkUpdateProducts,
  handleUndoProductChange,
  handleSyncProductsDelta,
  handleSeedDemoCatalog,
  handleDownloadImportTemplate,
  handleImportProducts,
  handleExportProducts,
} from "../controllers/product.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { uploadSingleSpreadsheet } from "../middlewares/upload.middleware.js";
import {
  listProductsQuerySchema,
  productIdParamSchema,
  barcodeLookupSchema,
  productLinksSchema,
  createProductSchema,
  updateProductSchema,
  bulkUpdateProductsSchema,
  syncDeltaQuerySchema,
  importTemplateQuerySchema,
  importProductsBodySchema,
  exportProductsQuerySchema,
} from "../validations/product.validation.js";

const router = Router();

router.use(requireAuth, requireCompletedMerchant);

router.get("/", validate(listProductsQuerySchema), handleListProducts);
router.get("/sync", validate(syncDeltaQuerySchema), handleSyncProductsDelta);
router.get("/export", validate(exportProductsQuerySchema), handleExportProducts);
router.get("/import/template", validate(importTemplateQuerySchema), handleDownloadImportTemplate);
// Scanner look-up: exact barcode (EAN-8/13, UPC-A, GTIN-14 spellings of one code are treated as equal).
router.get("/barcode/:code", validate(barcodeLookupSchema), handleGetProductByBarcode);
router.post("/import", uploadSingleSpreadsheet, validate(importProductsBodySchema), handleImportProducts);
router.post("/", validate(createProductSchema), handleCreateProduct);
router.post("/bulk-update", validate(bulkUpdateProductsSchema), handleBulkUpdateProducts);
router.post("/undo", handleUndoProductChange);
router.post("/seed-demo", handleSeedDemoCatalog);
router.get("/:id/price-history", validate(productIdParamSchema), handleGetProductPriceHistory);
router.put("/:id/links", validate(productLinksSchema), handleSetProductLinks);
router.get("/:id", validate(productIdParamSchema), handleGetProduct);
router.patch("/:id", validate(updateProductSchema), handleUpdateProduct);
// No DELETE: products are deactivated (isActive = false), never deleted.

export default router;

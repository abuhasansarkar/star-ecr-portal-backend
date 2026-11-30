import { Router } from "express";
import {
  handleListCategories,
  handleListCategoryProducts,
  handleCreateCategoryProducts,
  handleCreateCategory,
  handleUpdateCategory,
  handleDeleteCategory,
} from "../controllers/catalogMeta.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import {
  productIdParamSchema,
  listCategoriesQuerySchema,
  listCategoryProductsSchema,
  batchCreateCategoryProductsSchema,
  createCategorySchema,
  updateCategorySchema,
} from "../validations/product.validation.js";

const router = Router();

router.use(requireAuth, requireCompletedMerchant);

router.get("/", validate(listCategoriesQuerySchema), handleListCategories);
router.post("/", validate(createCategorySchema), handleCreateCategory);
router.get("/:id/products", validate(listCategoryProductsSchema), handleListCategoryProducts);
router.post("/:id/products", validate(batchCreateCategoryProductsSchema), handleCreateCategoryProducts);
router.patch("/:id", validate(updateCategorySchema), handleUpdateCategory);
router.delete("/:id", validate(productIdParamSchema), handleDeleteCategory);

export default router;

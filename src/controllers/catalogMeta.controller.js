import {
  listCategories,
  createCategory,
  updateCategory,
  deleteCategory,
  listTaxes,
  createTax,
  updateTax,
  deleteTax,
  listRevenueAccounts,
  createRevenueAccount,
  updateRevenueAccount,
  deleteRevenueAccount,
} from "../services/catalogMeta.service.js";
import { listProductsByCategory, createProductsInCategory } from "../services/product.service.js";
import {
  getRegisterSyncStatus,
  recordRegisterHeartbeat,
  updateRegister,
  deleteRegister,
} from "../services/register.service.js";
import { ApiResponse } from "../utils/ApiResponse.js";

// Categories
export async function handleListCategories(req, res, next) {
  try {
    const items = await listCategories(req.user.id, req.validated?.query || req.query);
    return res.status(200).json(new ApiResponse(200, items, "Categories retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleListCategoryProducts(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const result = await listProductsByCategory(req.user.id, id, req.validated?.query || req.query);
    return res.status(200).json(new ApiResponse(200, result, "Category products retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleCreateCategoryProducts(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const items = Array.isArray(req.body.products) ? req.body.products : [req.body];
    const created = await createProductsInCategory(req.user.id, id, items, req.user.id);
    return res
      .status(201)
      .json(new ApiResponse(201, created, `${created.length} product(s) created in category`));
  } catch (error) {
    next(error);
  }
}

export async function handleCreateCategory(req, res, next) {
  try {
    const item = await createCategory(req.user.id, req.body);
    return res.status(201).json(new ApiResponse(201, item, "Category created successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleUpdateCategory(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const item = await updateCategory(req.user.id, id, req.body);
    return res.status(200).json(new ApiResponse(200, item, "Category updated successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleDeleteCategory(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const result = await deleteCategory(req.user.id, id);
    return res.status(200).json(new ApiResponse(200, result, "Category deleted successfully"));
  } catch (error) {
    next(error);
  }
}

// Taxes
export async function handleListTaxes(req, res, next) {
  try {
    const items = await listTaxes(req.user.id);
    return res.status(200).json(new ApiResponse(200, items, "Taxes retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleCreateTax(req, res, next) {
  try {
    const item = await createTax(req.user.id, req.body);
    return res.status(201).json(new ApiResponse(201, item, "Tax created successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleUpdateTax(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const item = await updateTax(req.user.id, id, req.body);
    return res.status(200).json(new ApiResponse(200, item, "Tax updated successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleDeleteTax(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const result = await deleteTax(req.user.id, id);
    return res.status(200).json(new ApiResponse(200, result, "Tax deleted successfully"));
  } catch (error) {
    next(error);
  }
}

// Revenue Accounts
export async function handleListRevenueAccounts(req, res, next) {
  try {
    const items = await listRevenueAccounts(req.user.id);
    return res.status(200).json(new ApiResponse(200, items, "Revenue accounts retrieved successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleCreateRevenueAccount(req, res, next) {
  try {
    const item = await createRevenueAccount(req.user.id, req.body);
    return res.status(201).json(new ApiResponse(201, item, "Revenue account created successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleUpdateRevenueAccount(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const item = await updateRevenueAccount(req.user.id, id, req.body);
    return res.status(200).json(new ApiResponse(200, item, "Revenue account updated successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleDeleteRevenueAccount(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const result = await deleteRevenueAccount(req.user.id, id);
    return res.status(200).json(new ApiResponse(200, result, "Revenue account deleted successfully"));
  } catch (error) {
    next(error);
  }
}

// POS Registers
export async function handleGetRegisterSyncStatus(req, res, next) {
  try {
    const status = await getRegisterSyncStatus(req.user.id);
    return res.status(200).json(new ApiResponse(200, status, "Register sync status retrieved"));
  } catch (error) {
    next(error);
  }
}

export async function handleRegisterHeartbeat(req, res, next) {
  try {
    const register = await recordRegisterHeartbeat(req.user.id, req.body);
    return res.status(200).json(new ApiResponse(200, register, "Register heartbeat recorded"));
  } catch (error) {
    next(error);
  }
}

export async function handleUpdateRegister(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const register = await updateRegister(req.user.id, id, req.body);
    return res.status(200).json(new ApiResponse(200, register, "POS register updated successfully"));
  } catch (error) {
    next(error);
  }
}

export async function handleDeleteRegister(req, res, next) {
  try {
    const { id } = req.validated?.params || req.params;
    const result = await deleteRegister(req.user.id, id);
    return res.status(200).json(new ApiResponse(200, result, "POS register deleted successfully"));
  } catch (error) {
    next(error);
  }
}

import { Router } from "express";
import {
  handleAnonymizeCustomer,
  handleChangePoints,
  handleCreateCustomer,
  handleExportCustomer,
  handleGetCustomer,
  handleListCustomers,
  handleUpdateCustomer,
} from "../controllers/saas.controller.js";
import { requireAuth, requireCompletedMerchant } from "../middlewares/auth.middleware.js";
import { rejectDevices } from "../middlewares/device.middleware.js";
import { validate } from "../middlewares/validate.middleware.js";
import { changePointsSchema, createCustomerSchema, customerIdSchema, listCustomersSchema, updateCustomerSchema } from "../validations/saas.validation.js";

const router = Router();
router.use(requireAuth, requireCompletedMerchant);

// A paired POS may look customers up and sign new ones up at the till (see the device allowlist).
router.get("/", validate(listCustomersSchema), handleListCustomers);
router.post("/", validate(createCustomerSchema), handleCreateCustomer);
router.get("/:id", validate(customerIdSchema), handleGetCustomer);
// GDPR access request: everything stored about the customer (portal only).
router.get("/:id/export", rejectDevices, validate(customerIdSchema), handleExportCustomer);
router.patch("/:id", rejectDevices, validate(updateCustomerSchema), handleUpdateCustomer);
router.delete("/:id", rejectDevices, validate(customerIdSchema), handleAnonymizeCustomer);
// Tills may give rewards / correct points for a signed-in staff member whose role has customerBalance.
router.post("/:id/points", validate(changePointsSchema), handleChangePoints);

export default router;

import { Router } from "express";
import { handleCvrLookup } from "../controllers/cvr.controller.js";
import { validate } from "../middlewares/validate.middleware.js";
import { cvrLookupSchema } from "../validations/auth.validation.js";

const router = Router();

// GET /api/v1/cvr/lookup?cvr=XXXXXXXX
router.get("/lookup", validate(cvrLookupSchema), handleCvrLookup);

export default router;


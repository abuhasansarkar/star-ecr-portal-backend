import { adminRouter, supportRouter } from "./platform.routes.js";
import { Router } from "express";
import authRoutes from "./auth.routes.js";
import cvrRoutes from "./cvr.routes.js";
import productRoutes from "./product.routes.js";
import categoryRoutes from "./category.routes.js";
import taxRoutes from "./tax.routes.js";
import revenueAccountRoutes from "./revenueAccount.routes.js";
import registerRoutes from "./register.routes.js";
import branchRoutes from "./branch.routes.js";
import staffRoutes from "./staff.routes.js";
import paymentMethodRoutes from "./paymentMethod.routes.js";
import shiftRoutes from "./shift.routes.js";
import transactionRoutes from "./transaction.routes.js";
import complianceRoutes from "./compliance.routes.js";
import reportRoutes from "./report.routes.js";
import syncRoutes from "./sync.routes.js";
import deviceRoutes from "./device.routes.js";
import teamRoutes from "./team.routes.js";
import paymentRoutes from "./payment.routes.js";
import inventoryRoutes from "./inventory.routes.js";
import customerRoutes from "./customer.routes.js";
import loyaltyRoutes from "./loyalty.routes.js";
import notificationRoutes from "./notification.routes.js";
import skatRoutes from "./skat.routes.js";
import settingsRoutes from "./settings.routes.js";
import billingRoutes from "./billing.routes.js";
import accountingRoutes from "./accounting.routes.js";
import { checkDatabaseHealth } from "../config/db.js";
import { env } from "../config/env.js";
import { ApiResponse } from "../utils/ApiResponse.js";
import { ApiError } from "../utils/ApiError.js";
import { APP_VERSION, STARTED_AT } from "../utils/version.js";

const router = Router();

// Health Check (includes PostgreSQL connectivity probe)
router.get("/health", async (req, res, next) => {
  try {
    await checkDatabaseHealth();
    return res.status(200).json(
      new ApiResponse(
        200,
        {
          status: "healthy",
          database: "connected",
          version: APP_VERSION,
          environment: env.NODE_ENV,
          startedAt: STARTED_AT,
          uptime: process.uptime(),
          timestamp: new Date().toISOString(),
        },
        "StarPay Backend API is operational"
      )
    );
  } catch (error) {
    return next(new ApiError(503, "Database health check failed"));
  }
});

// OAuth Provider Status (development diagnostic endpoint only)
router.get("/health/oauth", (req, res, next) => {
  if (env.NODE_ENV === "production") {
    return next(new ApiError(404, "Endpoint GET /api/v1/health/oauth not found"));
  }

  const googleConfigured = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

  return res.status(200).json(
    new ApiResponse(
      200,
      {
        providers: {
          google: googleConfigured ? "configured" : "not_configured",
          github: "not_configured",
        },
        envLoaded: {
          GOOGLE_CLIENT_ID: env.GOOGLE_CLIENT_ID
            ? `...${env.GOOGLE_CLIENT_ID.slice(-6)}`
            : "MISSING",
          BETTER_AUTH_URL: env.BETTER_AUTH_URL || "MISSING",
          CLIENT_URL: env.CLIENT_URL || "MISSING",
        },
      },
      "OAuth provider status"
    )
  );
});

// Resource Routers
router.use("/admin",adminRouter);
router.use("/support",supportRouter);
router.use("/auth", authRoutes);
router.use("/cvr", cvrRoutes);
router.use("/products", productRoutes);
router.use("/categories", categoryRoutes);
router.use("/taxes", taxRoutes);
router.use("/revenue-accounts", revenueAccountRoutes);
router.use("/registers", registerRoutes);
router.use("/branches", branchRoutes);
router.use("/staff", staffRoutes);
router.use("/payment-methods", paymentMethodRoutes);
router.use("/shifts", shiftRoutes);
router.use("/transactions", transactionRoutes);
router.use("/compliance", complianceRoutes);
router.use("/skat", skatRoutes);
router.use("/reports", reportRoutes);
router.use("/sync", syncRoutes);
router.use("/devices", deviceRoutes);
router.use("/team", teamRoutes);
router.use("/payments", paymentRoutes);
router.use("/inventory", inventoryRoutes);
router.use("/customers", customerRoutes);
router.use("/loyalty", loyaltyRoutes);
router.use("/notifications", notificationRoutes);
router.use("/billing", billingRoutes);
router.use("/accounting", accountingRoutes);
router.use("/settings", settingsRoutes);

export default router;

import { startPush } from "./src/services/pushLive.js";
import { env } from "./src/config/env.js";
import app from "./src/app.js";
import { initializeDatabase, pool } from "./src/config/db.js";
import { checkProductionConfig } from "./src/config/productionCheck.js";
import { logAuthUrlStartupWarnings } from "./src/config/authUrlCheck.js";
import { startScheduler } from "./src/jobs/scheduler.js";
import { errorFields, log } from "./src/utils/logger.js";

const port = env.PORT;

// Last-resort handlers: log with context instead of dying silently. An uncaught exception leaves
// the process in an unknown state, so exit and let the orchestrator (Docker/systemd) restart it.
process.on("unhandledRejection", (reason) => {
  log("error", "Unhandled promise rejection", errorFields(reason));
});
process.on("uncaughtException", (error) => {
  log("error", "Uncaught exception, exiting", errorFields(error));
  process.exit(1);
});

async function startServer() {
  try {
    // 1. Configuration report (production only; REQUIRE_COMPLETE_CONFIG=true makes gaps fatal)
    checkProductionConfig();
    // Google sign-in / cookies with a localhost BETTER_AUTH_URL (all environments)
    logAuthUrlStartupWarnings();

    // 2. Verify PostgreSQL connection & schema version
    await initializeDatabase();
    console.log("PostgreSQL database connected & verified.");

    // 3. Start HTTP listener
    const server = app.listen(port, () => {
      console.log(`StarPay Backend API server listening on PORT: ${port}`);
    });
    // Slightly above typical load-balancer idle timeouts so keep-alive sockets are not cut mid-request.
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
    server.on("error", async (error) => {
      if (error.code === "EADDRINUSE") {
        console.error(
          `Port ${port} is already in use. Stop the other process (often the Docker container "starpay-backend": docker stop starpay-backend) or set PORT to a free port.`
        );
      } else {
        console.error("HTTP server error:", error);
      }
      await pool.end().catch(() => undefined);
      process.exit(1);
    });

    // 4. Background jobs (renewals, overdue invoices, offline registers, alert emails)
    const stopScheduler = startScheduler();
    const stopPush = startPush(server);

    // 5. Graceful shutdown
    let shuttingDown = false;
    const handleShutdown = async (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`\nReceived ${signal}. Shutting down gracefully...`);

      const forceTimer = setTimeout(() => {
        console.error("Forced shutdown after timeout.");
        process.exit(1);
      }, 15000);
      forceTimer.unref();

      await stopPush().catch(() => undefined);
      server.closeIdleConnections?.();
      server.close(async () => {
        console.log("HTTP server closed.");
        await stopScheduler().catch(() => undefined);
        await pool.end();
        console.log("PostgreSQL pool closed.");
        clearTimeout(forceTimer);
        process.exit(0);
      });
    };

    process.on("SIGTERM", () => handleShutdown("SIGTERM"));
    process.on("SIGINT", () => handleShutdown("SIGINT"));
  } catch (error) {
    console.error("Failed to start server:", error.message || error);
    await pool.end().catch(() => undefined);
    process.exit(1);
  }
}

startServer();

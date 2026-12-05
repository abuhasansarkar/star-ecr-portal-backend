import { env } from "./src/config/env.js";
import app from "./src/app.js";
import { initializeDatabase, pool } from "./src/config/db.js";

const port = env.PORT;

async function startServer() {
  try {
    // 1. Verify PostgreSQL connection & initialize tables
    await initializeDatabase();
    console.log("PostgreSQL database connected & verified.");

    // 2. Start HTTP listener
    const server = app.listen(port, () => {
      console.log(`StarPay Backend API server listening on PORT: ${port}`);
    });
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

    // 3. Graceful shutdown
    let shuttingDown = false;
    const handleShutdown = async (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`\nReceived ${signal}. Shutting down gracefully...`);

      const forceTimer = setTimeout(() => {
        console.error("Forced shutdown after timeout.");
        process.exit(1);
      }, 10000);
      forceTimer.unref();

      server.closeIdleConnections?.();
      server.close(async () => {
        console.log("HTTP server closed.");
        await pool.end();
        console.log("PostgreSQL pool closed.");
        clearTimeout(forceTimer);
        process.exit(0);
      });
    };

    process.on("SIGTERM", () => handleShutdown("SIGTERM"));
    process.on("SIGINT", () => handleShutdown("SIGINT"));
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
}

startServer();

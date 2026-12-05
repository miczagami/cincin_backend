/**
 * CinCin API — Server Entry Point
 *
 * Phase 4 update: Initialises cron scheduler for automated jobs
 * (expired season checks, engagement summaries, weekly digests).
 */

require("dotenv").config();
const http = require("http");
const app = require("./app");
const config = require("./config");
const { initSocketServer, startLiveGames, closeSocketServer } = require("./config/socketServer");
const { initCronJobs, stopCronJobs } = require("./jobs/cronScheduler");
const { warnIfMonitoringNotStarted, flushReports } = require("./monitoring");
const { startSettings, stopSettings } = require("./services/settingsService");

warnIfMonitoringNotStarted();

const PORT = config.port || 4000;

// Create HTTP server (Express handles REST, Socket.io handles WS)
const httpServer = http.createServer(app);

// Phase 3: Initialise WebSocket server
const io = initSocketServer(httpServer);

// Store io instance on app for access from routes if needed
app.set("io", io);

// Settings staff changed in the admin dashboard: loaded before the API serves, then kept fresh.
// A failed or slow load never stops the API starting: after SETTINGS_WAIT_MS it serves with the
// defaults, and takes the stored settings up once they load (startSettings).
const SETTINGS_WAIT_MS = 5000;
const settingsLoaded = Promise.race([
  startSettings(),
  new Promise((resolve) => setTimeout(resolve, SETTINGS_WAIT_MS).unref()),
]);

settingsLoaded.then(() => httpServer.listen(PORT, () => {
  console.log(`
  ╔═══════════════════════════════════════════╗
  ║  CinCin API — Phase 4                    ║
  ║  HTTP + WebSocket on port ${String(PORT).padEnd(14)}║
  ║  Environment: ${config.env.padEnd(26)}║
  ║  Stripe: ${(config.stripe.secretKey ? "configured" : "mock mode").padEnd(31)}║
  ║  Cron: ${(config.cron.enabled ? "enabled" : "disabled").padEnd(33)}║
  ╚═══════════════════════════════════════════╝
  `);

  // Multi-device games a restart left running, or another server runs: their deadlines run here
  // too (#37)
  startLiveGames();

  // Phase 4: Start cron scheduler
  if (config.cron.enabled) {
    initCronJobs();
  }
}));

// Graceful shutdown
process.on("SIGTERM", async () => {
  console.log("[Server] SIGTERM received. Shutting down...");
  stopSettings();
  stopCronJobs();
  // Players connected now are not leaving: they rejoin the server that takes over, and have the
  // reconnect window to do so (#37)
  await closeSocketServer(() => {
    console.log("[Server] Socket.io closed");
  });
  httpServer.close(async () => {
    console.log("[Server] HTTP server closed");
    await flushReports(2000); // events still queued for Sentry
    process.exit(0);
  });
});

module.exports = httpServer;

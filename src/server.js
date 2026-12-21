// Entry point: read the settings and config.yaml, then start the checks and the web server.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { about, createApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { log } from "./log.js";
import { SettingsError, readSettings } from "./settings.js";
import { openStore } from "./store.js";

let settings;
let config;
try {
  settings = readSettings();
  config = loadConfig(settings.configPath);
} catch (error) {
  if (error instanceof SettingsError || error instanceof ConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}

mkdirSync(settings.dataDir, { recursive: true });
const store = openStore(join(settings.dataDir, "olive-uptime.db"));
const app = createApp({ settings, config, store, log });

app.server.listen(settings.port, () => {
  log("info", "Olive Uptime started", {
    version: about.version,
    port: settings.port,
    endpoints: config.endpoints.length,
    login: app.auth.enabled ? "on" : "off",
    slack: app.notifier.configured ? "on" : "off",
  });
  if (!app.auth.enabled) log("warn", "the login is off: everyone who can reach this address sees the dashboard");
  if (!app.notifier.configured) log("warn", "SLACK_WEBHOOK_URL is not set: alarms are logged, not sent");
  app.monitor.start();

  if (app.auth.enabled) {
    app.auth.ready().then(
      () => log("info", "identity provider found", { issuer: settings.login.issuerUrl.href }),
      (error) => log("warn", "identity provider not found yet, the sign-in page tries again", { error: error?.code ?? error?.message }),
    );
  }
});

function shutdown(signal) {
  log("info", "stopping", { signal });
  app.monitor.stop();
  app.server.close(() => {
    store.close();
    process.exit(0);
  });
  app.server.closeAllConnections();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

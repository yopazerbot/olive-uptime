// Puts the parts together. server.js starts this with the real settings; the tests start it with their own.

import { readFileSync } from "node:fs";
import { createAuth } from "./auth.js";
import { createHttpServer } from "./http.js";
import { runCheck } from "./check.js";
import { createMonitor } from "./monitor.js";
import { createSlack } from "./slack.js";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
export const about = { version: manifest.version, homepage: manifest.homepage };

export function createApp({ settings, config, store, check, fetchImpl, now, log = () => {} }) {
  const notifier = createSlack({ webhookUrl: settings.slackWebhookUrl, publicUrl: settings.publicUrl, fetchImpl, log });
  const userAgent = "olive-uptime/" + about.version;
  const monitor = createMonitor({
    config,
    store,
    notifier,
    check: check ?? ((endpoint) => runCheck(endpoint, { userAgent })),
    now,
    log,
  });
  const auth = createAuth({ login: settings.login, publicUrl: settings.publicUrl, store, now, log });
  const server = createHttpServer({ settings, title: config.title, monitor, auth, about, log });
  return { monitor, auth, server, notifier };
}

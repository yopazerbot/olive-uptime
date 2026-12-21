// Shows the dashboard with made-up endpoints: npm run demo
//
// Nothing is requested over the network. The check results are simulated, the history of 90 days is generated,
// and everything is kept in memory. The monitor, the storage and the dashboard are the real ones.

import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import { log } from "../src/log.js";
import { readSettings } from "../src/settings.js";
import { SLOT_SECONDS, openStore } from "../src/store.js";

const CONFIG = `
title: Uptime monitor

defaults:
  interval: 20s

endpoints:
  - name: shop.example
    group: Shop
    url: https://shop.example/
  - name: www.shop.example
    group: Shop
    url: https://www.shop.example/
    expect: redirect
  - name: shop.example health
    group: Shop
    url: https://shop.example/healthz
    expect:
      status: 200
      json:
        ok: true
  - name: checkout.shop.example
    group: Shop
    url: https://checkout.shop.example/

  - name: api.shop.example
    group: API
    url: https://api.shop.example/v1/status
  - name: partners.shop.example
    group: API
    url: https://partners.shop.example/

  - name: staging.shop.example
    group: Test
    url: https://staging.shop.example/
    expect: 401
    alarm: false
  - name: preview.shop.example
    group: Test
    url: https://preview.shop.example/
    alarm: false
`;

// Per endpoint: typical response time, days left on the certificate, and what goes wrong.
const PROFILES = {
  "shop_shop-example": { ms: 85, cert: 61, status: 200 },
  "shop_www-shop-example": { ms: 38, cert: 61, status: 301 },
  "shop_shop-example-health": { ms: 52, cert: 61, status: 200 },
  "shop_checkout-shop-example": { ms: 410, cert: 148, status: 200 },
  "api_api-shop-example": { ms: 130, cert: 203, status: 200 },
  "api_partners-shop-example": { ms: 240, cert: 9, status: 200 },
  "test_staging-shop-example": { ms: 95, cert: 44, status: 401 },
  "test_preview-shop-example": { ms: 180, cert: 44, status: 200, flaky: 0.12 },
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// A small generator with a fixed seed, so the demo looks the same on every start.
function generator(seed) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const random = generator(20260115);
// The demo runs without a login. With the four login variables set it asks for one, to try an identity provider.
const LOGIN_VARIABLES = ["PUBLIC_URL", "OIDC_ISSUER_URL", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_PROVIDER_NAME", "OIDC_ALLOWED_SUBJECTS"];
const login = Object.fromEntries(LOGIN_VARIABLES.filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
const settings = readSettings({
  DASHBOARD_LOGIN: login.OIDC_ISSUER_URL ? "on" : "off",
  PORT: process.env.PORT ?? "8080",
  ...login,
});
const config = parseConfig(CONFIG);
const store = openStore(":memory:");
const now = Date.now();

function simulate(endpoint) {
  const profile = PROFILES[endpoint.key];
  const failed = profile.flaky && random() < profile.flaky;
  const problems = [];
  if (failed) problems.push("HTTP 502 (expected " + endpoint.expect.statuses.join(", ") + ")");
  if (profile.cert < endpoint.certificateDays) problems.push("certificate expires in " + profile.cert + " days (limit " + endpoint.certificateDays + ")");
  return {
    at: Date.now(),
    ok: problems.length === 0,
    status: failed ? 502 : profile.status,
    durationMs: Math.round(profile.ms * (0.8 + random() * 0.5)),
    certDays: profile.cert,
    problems,
  };
}

// Outages in the past: [endpoint, hours ago, minutes long, reason].
const OUTAGES = [
  ["api_api-shop-example", 9 * 24 + 5, 47, "HTTP 503 (expected 200)"],
  ["shop_checkout-shop-example", 31 * 24 + 2, 130, "no answer within 10 s"],
  ["shop_shop-example", 52 * 24 + 11, 18, "HTTP 500 (expected 200)"],
  ["test_preview-shop-example", 30, 95, "HTTP 502 (expected 200)"],
];

function seedHistory() {
  const lastSlot = Math.floor(now / 1000 / SLOT_SECONDS) * SLOT_SECONDS;
  for (const endpoint of config.endpoints) {
    const profile = PROFILES[endpoint.key];
    const outages = OUTAGES.filter(([key]) => key === endpoint.key).map(([, hoursAgo, minutes]) => {
      const start = now - hoursAgo * HOUR;
      return [start, start + minutes * MINUTE];
    });
    // The certificate of partners.shop.example fell under the limit of 14 days five days ago.
    const certFailsFrom = profile.cert < 14 ? now - (14 - profile.cert) * DAY : Infinity;

    for (let slot = lastSlot - 90 * 24 * 4 * SLOT_SECONDS; slot < lastSlot; slot += SLOT_SECONDS) {
      const start = slot * 1000;
      const end = start + SLOT_SECONDS * 1000;
      const checks = 15;
      let failures = 0;
      for (const [from, to] of outages) {
        const overlap = Math.min(end, to) - Math.max(start, from);
        if (overlap > 0) failures = Math.max(failures, Math.min(checks, Math.ceil(overlap / MINUTE)));
      }
      if (start >= certFailsFrom) failures = checks;
      if (profile.flaky && failures === 0 && random() < 0.2) failures = 1 + Math.floor(random() * 3);

      // Slower in the afternoon, and a slow stretch for the checkout three days ago.
      const hour = new Date(start).getUTCHours();
      let ms = profile.ms * (0.85 + 0.3 * Math.sin(((hour - 8) / 24) * 2 * Math.PI) ** 2 + random() * 0.25);
      if (endpoint.key === "shop_checkout-shop-example" && now - start < 3.4 * DAY && now - start > 3.1 * DAY) ms *= 3.2;
      store.addToSlot(endpoint.key, slot, checks, failures, Math.round(ms) * (checks - failures));
    }

    for (const [key, hoursAgo, minutes, problem] of OUTAGES) {
      if (key !== endpoint.key) continue;
      const startedAt = now - hoursAgo * HOUR;
      const id = store.openIncident({ endpoint: key, name: endpoint.name, group: endpoint.group, startedAt, problem, silent: true });
      store.closeIncident(id, startedAt + minutes * MINUTE);
    }
  }
}

seedHistory();
const app = createApp({ settings, config, store, check: simulate, log });

// The endpoint with the expiring certificate is already down when the demo starts.
const expiring = config.endpoints.find((endpoint) => endpoint.key === "api_partners-shop-example");
for (let index = 0; index < expiring.alarmAfter; index += 1) {
  await app.monitor.handleResult(expiring, { ...simulate(expiring), at: now - 5 * DAY + index * MINUTE });
}

app.server.listen(settings.port, () => {
  app.monitor.start();
  console.log("\nOlive Uptime demo: http://localhost:" + settings.port);
  console.log("The endpoints are made up. Nothing is requested over the network.\n");
});

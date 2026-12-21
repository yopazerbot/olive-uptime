import { test } from "node:test";
import assert from "node:assert/strict";
import { createMonitor } from "../src/monitor.js";
import { createSlack, downText, duration, missedText, upText } from "../src/slack.js";
import { openStore } from "../src/store.js";
import { configOf } from "./helpers.js";

const MINUTE = 60_000;
const START = Date.UTC(2026, 0, 15, 12, 0, 0);

// A monitor with a clock the test moves, and a notifier that records what it was asked to send.
function setup({ endpoints = [{ name: "shop", group: "Shop", url: "https://shop.example/" }], slack = "works" } = {}) {
  const store = openStore(":memory:");
  const config = configOf(endpoints);
  const clock = { now: START };
  const sent = [];
  const notifier = {
    configured: slack !== "absent",
    accepts: slack === "works",
    async down(endpoint, incident) {
      sent.push(["down", endpoint.name, incident.problem]);
      return this.accepts;
    },
    async up(endpoint, incident) {
      sent.push(["up", endpoint.name, incident.endedAt - incident.startedAt]);
      return this.accepts;
    },
    async missed(endpoint, incident) {
      sent.push(["missed", endpoint.name, incident.endedAt - incident.startedAt]);
      return this.accepts;
    },
  };
  const monitor = createMonitor({ config, store, notifier, now: () => clock.now });

  // Feeds one result per letter, a minute apart: "F" is a failed check, "S" a good one.
  async function feed(pattern, endpoint = config.endpoints[0]) {
    for (const letter of pattern) {
      const ok = letter === "S";
      await monitor.handleResult(endpoint, {
        at: clock.now,
        ok,
        status: ok ? 200 : 503,
        durationMs: 120,
        certDays: 60,
        problems: ok ? [] : ["HTTP 503 (expected 200)"],
      });
      clock.now += MINUTE;
    }
  }

  const row = (key = config.endpoints[0].key) =>
    monitor.snapshot("24h").groups.flatMap((group) => group.endpoints).find((endpoint) => endpoint.key === key);

  return { store, config, clock, sent, notifier, monitor, feed, row };
}

test("two failed checks do not alarm", async () => {
  const { feed, sent, row } = setup();
  await feed("FF");
  assert.deepEqual(sent, []);
  assert.equal(row().state, "failing");
  assert.equal(row().failures, 2);
});

test("the third failed check in a row alarms once", async () => {
  const { feed, sent, row } = setup();
  await feed("FFF");
  assert.deepEqual(sent, [["down", "shop", "HTTP 503 (expected 200)"]]);
  assert.equal(row().state, "down");
  assert.equal(row().since, START);
  await feed("FFFFF");
  assert.equal(sent.length, 1);
});

test("a good check between failures starts the count again", async () => {
  const { feed, sent, row } = setup();
  await feed("FFSFF");
  assert.deepEqual(sent, []);
  await feed("F");
  assert.equal(sent.length, 1);
  assert.equal(row().since, START + 3 * MINUTE);
});

test("recovery needs two good checks in a row and reports the downtime", async () => {
  const { feed, sent, row } = setup();
  await feed("FFFS");
  assert.equal(sent.length, 1);
  assert.equal(row().state, "down");
  await feed("FS");
  assert.equal(sent.length, 1);
  await feed("S");
  assert.deepEqual(sent[1], ["up", "shop", 6 * MINUTE]);
  assert.equal(row().state, "up");
  await feed("SSS");
  assert.equal(sent.length, 2);
});

test("an alarm that Slack refuses is sent again after the next check", async () => {
  const { feed, sent, notifier } = setup({ slack: "refuses" });
  await feed("FFFF");
  assert.equal(sent.length, 2);
  notifier.accepts = true;
  await feed("F");
  assert.equal(sent.length, 3);
  await feed("F");
  assert.equal(sent.length, 3);
});

test("an incident that ended before its alarm was sent gets one message", async () => {
  const { feed, sent, notifier } = setup({ slack: "refuses" });
  await feed("FFFSS");
  notifier.accepts = true;
  sent.length = 0;
  await feed("S");
  assert.deepEqual(sent, [["missed", "shop", 4 * MINUTE]]);
  await feed("S");
  assert.equal(sent.length, 1);
});

test("an incident that ended over an hour ago is not reported any more", async () => {
  const { feed, sent, notifier, clock } = setup({ slack: "refuses" });
  await feed("FFFSS");
  notifier.accepts = true;
  sent.length = 0;
  clock.now += 2 * 60 * MINUTE;
  await feed("S");
  assert.deepEqual(sent, []);
});

test("without a webhook nothing is sent, and an open incident is sent once the webhook is there", async () => {
  const { feed, sent, notifier, row } = setup({ slack: "absent" });
  await feed("FFF");
  assert.deepEqual(sent, []);
  assert.equal(row().state, "down");
  notifier.configured = true;
  notifier.accepts = true;
  await feed("F");
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], "down");
});

test("an endpoint with alarm: false is shown as down without a message", async () => {
  const { feed, sent, row, monitor } = setup({
    endpoints: [{ name: "staging", group: "Shop", url: "https://staging.shop.example/", alarm: false }],
  });
  await feed("FFFSS");
  assert.deepEqual(sent, []);
  assert.equal(row().state, "up");
  assert.equal(monitor.snapshot("24h").incidents.length, 1);
});

test("alarm-after and recover-after change the counts", async () => {
  const { feed, sent } = setup({
    endpoints: [{ name: "shop", group: "Shop", url: "https://shop.example/", "alarm-after": 1, "recover-after": 1 }],
  });
  await feed("F");
  assert.equal(sent.length, 1);
  await feed("S");
  assert.equal(sent.length, 2);
});

test("the dashboard data counts checks, failures and the average response time", async () => {
  const { feed, monitor, row } = setup({
    endpoints: [
      { name: "shop", group: "Shop", url: "https://shop.example/" },
      { name: "api", group: "Shop", url: "https://api.shop.example/" },
    ],
  });
  await feed("SSSFS");
  const snapshot = monitor.snapshot("24h");
  assert.deepEqual(snapshot.summary, { total: 2, up: 1, down: 0, failing: 0, pending: 1 });
  assert.equal(snapshot.range.cells, 96);
  assert.equal(snapshot.groups.length, 1);
  const shop = row();
  assert.equal(shop.checks, 5);
  assert.equal(shop.failed, 1);
  assert.equal(shop.averageMs, 120);
  assert.equal(shop.certDays, 60);
  assert.deepEqual(shop.cells.at(-1), [5, 1, 120]);
  assert.equal(shop.cells.length, 96);
  assert.equal(row("shop_api").state, "pending");
  assert.equal(monitor.snapshot("unknown").range.name, "24h");
  assert.equal(monitor.snapshot("90d").range.cellSeconds, 86_400);
});

test("the details of an endpoint list its checks and incidents, never its headers", async () => {
  const { feed, monitor, config } = setup({
    endpoints: [{ name: "api", group: "Shop", url: "https://api.shop.example/", headers: { Authorization: "Bearer secret-token" } }],
  });
  await feed("FFFSS");
  const detail = monitor.detail(config.endpoints[0].key);
  assert.equal(detail.checks.length, 5);
  assert.equal(detail.checks[0].ok, true);
  assert.equal(detail.incidents.length, 1);
  assert.equal(detail.incidents[0].endedAt - detail.incidents[0].startedAt, 4 * MINUTE);
  assert.ok(!JSON.stringify(detail).includes("secret-token"));
  assert.ok(!JSON.stringify(monitor.snapshot("24h")).includes("secret-token"));
  assert.equal(monitor.detail("unknown"), null);
});

test("an endpoint that left the config loses its open incident without a message", async () => {
  const first = setup();
  await first.feed("FFF");
  first.sent.length = 0;
  const config = configOf([{ name: "other", group: "Shop", url: "https://other.example/" }]);
  const monitor = createMonitor({ config, store: first.store, notifier: first.notifier, now: () => first.clock.now });
  assert.equal(monitor.snapshot("24h").incidents[0].endedAt, first.clock.now);
  assert.deepEqual(first.sent, []);
  assert.equal(first.store.getState("shop_shop"), null);
});

test("the monitor is healthy while checks keep finishing", async () => {
  const { monitor, clock, feed } = setup();
  assert.equal(monitor.healthy(), true);
  clock.now += 10 * MINUTE;
  assert.equal(monitor.healthy(), false);
});

test("old checks and sessions are removed, totals stay for the history", async () => {
  const { store, feed, clock, monitor } = setup();
  await feed("SS");
  store.createSession("hash", "subject", "Name", clock.now, clock.now + MINUTE);
  clock.now += 3 * 24 * 60 * MINUTE;
  store.prune(clock.now, 90);
  assert.equal(store.recentChecks("shop_shop", 10).length, 0);
  assert.equal(store.getSession("hash", START), null);
  const week = monitor.snapshot("7d").groups[0].endpoints[0];
  assert.equal(week.checks, 2);
  store.prune(clock.now + 100 * 24 * 60 * MINUTE, 90);
  clock.now += 100 * 24 * 60 * MINUTE;
  assert.equal(monitor.snapshot("90d").groups[0].endpoints[0].checks, 0);
});

// Slack texts

const endpoint = { key: "shop_shop-example", name: "shop.example", group: "Shop <A&B>", displayUrl: "https://shop.example/?a=1&b=2", alarmAfter: 3 };
const incident = { startedAt: START, endedAt: START + 18 * MINUTE, problem: "HTTP 503 (expected 200)" };

test("the alarm text names the endpoint, the reason, the start and the address", () => {
  assert.equal(
    downText(endpoint, incident, "https://status.example.com"),
    [
      ":red_circle: *shop.example* (Shop &lt;A&amp;B&gt;) does not answer as expected",
      "HTTP 503 (expected 200)",
      "Since <!date^1768478400^{date_short_pretty} at {time}|2026-01-15 12:00 UTC>. 3 checks in a row failed.",
      "https://shop.example/?a=1&amp;b=2",
      "<https://status.example.com/#shop_shop-example|Open the dashboard>",
    ].join("\n"),
  );
});

test("the recovery text gives the downtime", () => {
  assert.match(upText(endpoint, incident), /answers again\nDown for 18 minutes\. Started <!date\^1768478400/);
  assert.match(missedText(endpoint, incident), /was down for 18 minutes\nHTTP 503/);
});

test("durations read as plain words", () => {
  assert.equal(duration(20_000), "less than a minute");
  assert.equal(duration(MINUTE), "1 minute");
  assert.equal(duration(125 * MINUTE), "2 hours 5 minutes");
  assert.equal(duration(120 * MINUTE), "2 hours");
  assert.equal(duration(76 * 60 * MINUTE), "3 days 4 hours");
});

test("the Slack client posts JSON and reports whether Slack took it", async () => {
  const calls = [];
  const answers = [new Response("ok"), new Response("no", { status: 500 })];
  const slack = createSlack({
    webhookUrl: "https://hooks.example.com/services/x",
    publicUrl: new URL("https://status.example.com"),
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return answers.shift() ?? Promise.reject(new Error("offline"));
    },
  });
  assert.equal(slack.configured, true);
  assert.equal(await slack.down(endpoint, incident), true);
  assert.equal(await slack.up(endpoint, incident), false);
  assert.equal(await slack.missed(endpoint, incident), false);
  assert.equal(calls[0].url, "https://hooks.example.com/services/x");
  assert.match(calls[0].body.text, /does not answer as expected/);
  assert.equal(createSlack({ webhookUrl: "" }).configured, false);
});

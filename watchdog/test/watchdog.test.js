import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { run } from "../src/watchdog.js";

const MONITOR = "https://monitor.test/health";
const SLACK = "https://slack.test/webhook";

let realFetch;
let realLog;
let realError;

beforeEach(() => {
  realFetch = globalThis.fetch;
  realLog = console.log;
  realError = console.error;
  console.log = () => {};
  console.error = () => {};
});

afterEach(() => {
  globalThis.fetch = realFetch;
  console.log = realLog;
  console.error = realError;
});

// A KV namespace that holds one value and counts the writes.
function fakeKV() {
  let stored = null;
  return {
    writes: 0,
    async get() {
      return stored === null ? null : JSON.parse(stored);
    },
    async put(key, value) {
      stored = value;
      this.writes += 1;
    },
  };
}

// monitor: an HTTP status, or "throw" for a network error. slack: an HTTP status.
function stubFetch(answers) {
  const calls = { monitor: 0, slack: [] };
  globalThis.fetch = async (url, init = {}) => {
    if (url === SLACK) {
      calls.slack.push(JSON.parse(init.body).text);
      return new Response("ok", { status: answers.slack ?? 200 });
    }
    calls.monitor += 1;
    if (answers.monitor === "throw") throw new TypeError("network down");
    return new Response("{}", { status: answers.monitor });
  };
  return calls;
}

function env(overrides = {}) {
  return { MONITOR_HEALTH_URL: MONITOR, SLACK_WEBHOOK_URL: SLACK, STATE: fakeKV(), ...overrides };
}

test("a healthy monitor sends nothing and writes nothing", async () => {
  const e = env();
  const calls = stubFetch({ monitor: 200 });
  const state = await run(e);
  assert.deepEqual(state, { failures: 0, alarmed: false, since: null });
  assert.equal(calls.slack.length, 0);
  assert.equal(e.STATE.writes, 0);
});

test("one failed check does not alarm yet", async () => {
  const e = env();
  const calls = stubFetch({ monitor: 502 });
  const state = await run(e);
  assert.equal(state.failures, 1);
  assert.equal(state.alarmed, false);
  assert.equal(calls.slack.length, 0);
});

test("the second failed check in a row alarms once", async () => {
  const e = env();
  const calls = stubFetch({ monitor: 502 });
  await run(e);
  const state = await run(e);
  assert.equal(state.alarmed, true);
  assert.equal(calls.slack.length, 1);
  assert.match(calls.slack[0], /does not answer/);
  assert.match(calls.slack[0], /HTTP 502/);

  const writes = e.STATE.writes;
  await run(e);
  await run(e);
  assert.equal(calls.slack.length, 1, "no repeat while the monitor stays down");
  assert.equal(e.STATE.writes, writes, "no KV write while nothing changes");
});

test("a network error counts as a failed check", async () => {
  const e = env();
  const calls = stubFetch({ monitor: "throw" });
  await run(e);
  await run(e);
  assert.equal(calls.slack.length, 1);
  assert.match(calls.slack[0], /network down/);
});

test("recovery sends one message and clears the state", async () => {
  const e = env();
  const down = stubFetch({ monitor: 502 });
  await run(e);
  const alarmed = await run(e);
  assert.equal(down.slack.length, 1);

  const up = stubFetch({ monitor: 200 });
  const state = await run(e);
  assert.deepEqual(state, { failures: 0, alarmed: false, since: null });
  assert.equal(up.slack.length, 1);
  assert.match(up.slack[0], /answers again/);
  assert.ok(up.slack[0].includes(alarmed.since));

  await run(e);
  assert.equal(up.slack.length, 1, "no repeat while the monitor stays up");
});

test("one failure followed by a good check never alarms", async () => {
  const e = env();
  stubFetch({ monitor: 502 });
  await run(e);
  const calls = stubFetch({ monitor: 200 });
  const state = await run(e);
  assert.deepEqual(state, { failures: 0, alarmed: false, since: null });
  assert.equal(calls.slack.length, 0);
});

test("without a webhook the alarm stays open and is sent once the webhook is set", async () => {
  const e = env({ SLACK_WEBHOOK_URL: undefined });
  stubFetch({ monitor: 502 });
  await run(e);
  const state = await run(e);
  assert.equal(state.alarmed, false);

  e.SLACK_WEBHOOK_URL = SLACK;
  const calls = stubFetch({ monitor: 502 });
  const later = await run(e);
  assert.equal(later.alarmed, true);
  assert.equal(calls.slack.length, 1);
});

test("an alarm that Slack refuses is tried again on the next run", async () => {
  const e = env();
  const refused = stubFetch({ monitor: 502, slack: 500 });
  await run(e);
  const state = await run(e);
  assert.equal(refused.slack.length, 1);
  assert.equal(state.alarmed, false);

  const accepted = stubFetch({ monitor: 502, slack: 200 });
  const later = await run(e);
  assert.equal(accepted.slack.length, 1);
  assert.equal(later.alarmed, true);
});

test("a recovery message that Slack refuses is tried again on the next run", async () => {
  const e = env();
  stubFetch({ monitor: 502 });
  await run(e);
  await run(e);

  const refused = stubFetch({ monitor: 200, slack: 500 });
  const state = await run(e);
  assert.equal(refused.slack.length, 1);
  assert.equal(state.alarmed, true);

  const accepted = stubFetch({ monitor: 200, slack: 200 });
  const later = await run(e);
  assert.equal(accepted.slack.length, 1);
  assert.deepEqual(later, { failures: 0, alarmed: false, since: null });
});

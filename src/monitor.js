// Runs the checks on their intervals, decides when an endpoint is down, and builds what the dashboard shows.

import { runCheck } from "./check.js";
import { describeExpect } from "./config.js";

export const RANGES = {
  "24h": { cellSeconds: 900, cells: 96 },
  "7d": { cellSeconds: 7200, cells: 84 },
  "30d": { cellSeconds: 28_800, cells: 90 },
  "90d": { cellSeconds: 86_400, cells: 90 },
};

const MISSED_ALARM_MAX_AGE_MS = 3600 * 1000;
const PRUNE_EVERY_MS = 3600 * 1000;

export function createMonitor({ config, store, notifier, check = runCheck, now = Date.now, log = () => {}, concurrency = 10 }) {
  const endpoints = config.endpoints;
  const byKey = new Map(endpoints.map((endpoint) => [endpoint.key, endpoint]));
  const longestIntervalMs = Math.max(...endpoints.map((endpoint) => endpoint.intervalMs));
  const startedAt = now();
  const timers = new Set();
  const waiting = [];
  let active = 0;
  let running = false;
  let lastCheckAt = null;
  let pruneTimer = null;

  store.forgetEndpointsExcept([...byKey.keys()], startedAt);

  // No more than `concurrency` requests are open at the same time.
  function acquire() {
    if (active < concurrency) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => waiting.push(resolve));
  }

  function release() {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }

  async function checkNow(endpoint) {
    await acquire();
    let result;
    try {
      result = await check(endpoint);
    } catch (error) {
      result = { at: now(), ok: false, status: null, durationMs: 0, certDays: null, problems: ["check failed (" + error.message + ")"] };
    } finally {
      release();
    }
    lastCheckAt = now();
    await handleResult(endpoint, result);
    return result;
  }

  // An endpoint is down after alarm-after failed checks in a row. It is up again after recover-after good checks in a row.
  async function handleResult(endpoint, result) {
    const problem = result.ok ? null : result.problems.join("; ");
    const previous = store.getState(endpoint.key);
    const next = {
      failures: previous?.failures ?? 0,
      successes: previous?.successes ?? 0,
      failingSince: previous?.failingSince ?? null,
      incidentId: previous?.incidentId ?? null,
    };

    if (result.ok) {
      next.successes += 1;
      next.failures = 0;
      if (next.incidentId === null) {
        next.failingSince = null;
      } else if (next.successes >= endpoint.recoverAfter) {
        store.closeIncident(next.incidentId, result.at);
        log("info", "endpoint answers again", { endpoint: endpoint.key });
        next.incidentId = null;
        next.failingSince = null;
      }
    } else {
      next.failures += 1;
      next.successes = 0;
      next.failingSince ??= result.at;
      if (next.incidentId === null && next.failures >= endpoint.alarmAfter) {
        next.incidentId = store.openIncident({
          endpoint: endpoint.key,
          name: endpoint.name,
          group: endpoint.group,
          startedAt: next.failingSince,
          problem,
          silent: !endpoint.alarm,
        });
        log("warn", "endpoint is down", { endpoint: endpoint.key, problem });
        if (endpoint.alarm && !notifier.configured) {
          log("warn", "alarm not sent: SLACK_WEBHOOK_URL is not set", { endpoint: endpoint.key });
        }
      }
    }

    store.recordCheck(endpoint.key, result, problem, next);
    await sendPending(endpoint);
  }

  // A message that Slack did not accept stays pending and is tried again after the next check.
  async function sendPending(endpoint) {
    for (const incident of store.pendingNotifications(endpoint.key)) {
      const ended = incident.endedAt !== null;
      if (!notifier.configured) {
        if (ended) store.markNotified(incident.id, { down: true, up: true });
        continue;
      }
      if (!ended) {
        if (await notifier.down(endpoint, incident)) store.markNotified(incident.id, { down: true, up: false });
      } else if (incident.downNotified) {
        if (await notifier.up(endpoint, incident)) store.markNotified(incident.id, { down: true, up: true });
      } else if (now() - incident.endedAt > MISSED_ALARM_MAX_AGE_MS) {
        store.markNotified(incident.id, { down: true, up: true });
      } else if (await notifier.missed(endpoint, incident)) {
        store.markNotified(incident.id, { down: true, up: true });
      }
    }
  }

  function schedule(endpoint, delay) {
    if (!running) return;
    const timer = setTimeout(async () => {
      timers.delete(timer);
      const began = now();
      try {
        await checkNow(endpoint);
      } catch (error) {
        log("error", "check could not be stored", { endpoint: endpoint.key, error: error.message });
      }
      schedule(endpoint, Math.max(1000, endpoint.intervalMs - (now() - began)));
    }, delay);
    timers.add(timer);
  }

  function start() {
    running = true;
    // Spread the first checks over a few seconds.
    endpoints.forEach((endpoint, index) => schedule(endpoint, Math.round((index / endpoints.length) * 5000)));
    pruneTimer = setInterval(() => {
      try {
        store.prune(now(), config.historyDays);
      } catch (error) {
        log("error", "old history could not be removed", { error: error.message });
      }
    }, PRUNE_EVERY_MS);
    pruneTimer.unref();
    store.prune(now(), config.historyDays);
  }

  function stop() {
    running = false;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    clearInterval(pruneTimer);
  }

  // Healthy while checks keep finishing and the storage can be written.
  function healthy() {
    const quietLimit = Math.max(5 * 60_000, 3 * longestIntervalMs);
    const reference = lastCheckAt ?? startedAt;
    return now() - reference < quietLimit && store.writable();
  }

  function stateOf(saved) {
    if (!saved || saved.lastAt === null) return "pending";
    if (saved.incidentId !== null) return "down";
    return saved.lastOk ? "up" : "failing";
  }

  function snapshot(rangeName) {
    const name = RANGES[rangeName] ? rangeName : "24h";
    const range = RANGES[name];
    const seconds = Math.floor(now() / 1000);
    const end = (Math.floor(seconds / range.cellSeconds) + 1) * range.cellSeconds;
    const start = end - range.cells * range.cellSeconds;
    const cells = store.cells(start, end, range.cellSeconds);
    const states = store.states();
    const incidents = store.incidents(start * 1000, 50);
    const startOf = new Map(incidents.filter((incident) => incident.endedAt === null).map((incident) => [incident.endpoint, incident]));

    const summary = { total: endpoints.length, up: 0, down: 0, failing: 0, pending: 0 };
    const groups = [];
    for (const endpoint of endpoints) {
      const saved = states.get(endpoint.key);
      const state = stateOf(saved);
      summary[state] += 1;

      const own = cells.get(endpoint.key) ?? new Array(range.cells).fill(0);
      let checks = 0;
      let failures = 0;
      let okMs = 0;
      for (const cell of own) {
        if (!cell) continue;
        checks += cell[0];
        failures += cell[1];
        if (cell[2] !== null) okMs += cell[2] * (cell[0] - cell[1]);
      }

      let group = groups.find((candidate) => candidate.name === endpoint.group);
      if (!group) groups.push((group = { name: endpoint.group, endpoints: [] }));
      const open = startOf.get(endpoint.key);
      group.endpoints.push({
        key: endpoint.key,
        name: endpoint.name,
        url: endpoint.displayUrl,
        state,
        alarm: endpoint.alarm,
        alarmAfter: endpoint.alarmAfter,
        failures: saved?.failures ?? 0,
        since: state === "down" ? open?.startedAt ?? saved.failingSince : state === "failing" ? saved.failingSince : null,
        problem: state === "down" ? open?.problem ?? saved.lastProblem : state === "failing" ? saved.lastProblem : null,
        lastAt: saved?.lastAt ?? null,
        lastMs: saved?.lastMs ?? null,
        certDays: saved?.certDays ?? null,
        checks,
        failed: failures,
        averageMs: checks - failures > 0 ? Math.round(okMs / (checks - failures)) : null,
        cells: own,
      });
    }

    return {
      title: config.title,
      at: now(),
      range: { name, start: start * 1000, cellSeconds: range.cellSeconds, cells: range.cells },
      summary,
      groups,
      incidents: incidents.map(({ id, endpoint, name: endpointName, group, startedAt: started, endedAt, problem }) => ({
        id, endpoint, name: endpointName, group, startedAt: started, endedAt, problem,
      })),
    };
  }

  function detail(key) {
    const endpoint = byKey.get(key);
    if (!endpoint) return null;
    return {
      key,
      name: endpoint.name,
      group: endpoint.group,
      url: endpoint.displayUrl,
      expects: describeExpect(endpoint),
      intervalSeconds: endpoint.intervalMs / 1000,
      alarm: endpoint.alarm,
      alarmAfter: endpoint.alarmAfter,
      recoverAfter: endpoint.recoverAfter,
      checks: store.recentChecks(key, 20),
      incidents: store.incidentsOf(key, 10).map(({ id, startedAt: started, endedAt, problem }) => ({
        id, startedAt: started, endedAt, problem,
      })),
    };
  }

  return { start, stop, healthy, snapshot, detail, checkNow, handleResult };
}

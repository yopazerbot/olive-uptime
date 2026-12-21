// Checks that the monitor answers and tells Slack when that changes.
// One run is one check. The state between runs is one KV key.

const FAILURES_BEFORE_ALARM = 2;
const STATE_KEY = "state";
const EMPTY_STATE = { failures: 0, alarmed: false, since: null };

export async function run(env) {
  const check = await checkMonitor(env.MONITOR_HEALTH_URL);
  const state = (await env.STATE.get(STATE_KEY, "json")) ?? EMPTY_STATE;
  const next = { ...state };

  if (check.ok) {
    next.failures = 0;
    if (state.alarmed) {
      const sent = await postToSlack(
        env,
        ":white_check_mark: *Uptime monitor answers again.* It did not answer since " + state.since + ".",
      );
      // Keep the alarm flag when Slack failed, so the next run tries again.
      next.alarmed = !sent;
    }
    if (!next.alarmed) next.since = null;
  } else {
    next.failures = Math.min(state.failures + 1, FAILURES_BEFORE_ALARM);
    next.since = state.since ?? new Date().toISOString();
    if (next.failures >= FAILURES_BEFORE_ALARM && !state.alarmed) {
      next.alarmed = await postToSlack(
        env,
        ":rotating_light: *Uptime monitor does not answer* (" + check.detail + ") since " + next.since + ".\n" +
          "Checked from Cloudflare: " + env.MONITOR_HEALTH_URL + "\n" +
          "No endpoint alarms are sent while the monitor is down.",
      );
    }
  }

  // KV allows 1,000 writes a day on the free plan. Write only when something changed.
  if (JSON.stringify(next) !== JSON.stringify(state)) {
    await env.STATE.put(STATE_KEY, JSON.stringify(next));
  }

  console.log(JSON.stringify({ message: "watchdog run", ok: check.ok, detail: check.detail, ...next }));
  return next;
}

async function checkMonitor(url) {
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": "olive-uptime-watchdog" },
      signal: AbortSignal.timeout(15000),
    });
    await response.body?.cancel();
    return { ok: response.status === 200, detail: "HTTP " + response.status };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.name + ": " + error.message : String(error) };
  }
}

async function postToSlack(env, text) {
  if (!env.SLACK_WEBHOOK_URL) {
    console.error(JSON.stringify({ message: "SLACK_WEBHOOK_URL is not set, alarm not sent", text }));
    return false;
  }
  try {
    const response = await fetch(env.SLACK_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(10000),
    });
    await response.body?.cancel();
    if (!response.ok) {
      console.error(JSON.stringify({ message: "Slack refused the alarm", status: response.status }));
    }
    return response.ok;
  } catch (error) {
    console.error(JSON.stringify({ message: "Slack call failed", error: error instanceof Error ? error.message : String(error) }));
    return false;
  }
}

// Alarm messages to a Slack incoming webhook.

export function createSlack({ webhookUrl, publicUrl = null, fetchImpl = fetch, log = () => {} }) {
  const dashboard = publicUrl ? publicUrl.origin : null;

  async function post(text) {
    try {
      const response = await fetchImpl(webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(10_000),
      });
      await response.body?.cancel();
      if (!response.ok) log("warn", "Slack refused a message", { status: response.status });
      return response.ok;
    } catch (error) {
      log("warn", "Slack cannot be reached", { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  return {
    configured: Boolean(webhookUrl),
    down: (endpoint, incident) => post(downText(endpoint, incident, dashboard)),
    up: (endpoint, incident) => post(upText(endpoint, incident)),
    missed: (endpoint, incident) => post(missedText(endpoint, incident)),
  };
}

export function downText(endpoint, incident, dashboard) {
  const lines = [
    ":red_circle: *" + escape(endpoint.name) + "* (" + escape(endpoint.group) + ") does not answer as expected",
    escape(incident.problem),
    "Since " + slackTime(incident.startedAt) + ". " + plural(endpoint.alarmAfter, "check") + " in a row failed.",
    escape(endpoint.displayUrl),
  ];
  if (dashboard) lines.push("<" + dashboard + "/#" + endpoint.key + "|Open the dashboard>");
  return lines.join("\n");
}

export function upText(endpoint, incident) {
  return [
    ":large_green_circle: *" + escape(endpoint.name) + "* (" + escape(endpoint.group) + ") answers again",
    "Down for " + duration(incident.endedAt - incident.startedAt) + ". Started " + slackTime(incident.startedAt) + ".",
  ].join("\n");
}

// For an incident that ended before its alarm could be sent.
export function missedText(endpoint, incident) {
  return [
    ":white_circle: *" + escape(endpoint.name) + "* (" + escape(endpoint.group) + ") was down for " +
      duration(incident.endedAt - incident.startedAt),
    escape(incident.problem),
    "Started " + slackTime(incident.startedAt) + ". It answers again. The alarm could not be sent at the time.",
  ].join("\n");
}

export function duration(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return plural(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return plural(hours, "hour") + (minutes % 60 ? " " + plural(minutes % 60, "minute") : "");
  const days = Math.floor(hours / 24);
  return plural(days, "day") + (hours % 24 ? " " + plural(hours % 24, "hour") : "");
}

function plural(count, word) {
  return count + " " + word + (count === 1 ? "" : "s");
}

// Slack shows this in the time zone of the reader. The text after the bar is the fallback.
function slackTime(ms) {
  const fallback = new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  return "<!date^" + Math.floor(ms / 1000) + "^{date_short_pretty} at {time}|" + fallback + ">";
}

function escape(text) {
  return String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

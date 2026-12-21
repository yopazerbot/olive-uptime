// Reads and checks config.yaml. Every problem is reported in one message, with the place it was found.

import { readFileSync } from "node:fs";
import { parse } from "yaml";

export const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

const TOP_KEYS = ["title", "history-days", "defaults", "endpoints"];
const SETTING_KEYS = ["interval", "timeout", "alarm", "alarm-after", "recover-after", "certificate-days"];
const ENDPOINT_KEYS = ["name", "group", "url", "expect", "method", "headers", ...SETTING_KEYS];
const EXPECT_KEYS = ["status", "body", "body-contains", "json"];

const BUILT_IN = {
  interval: "60s",
  timeout: "10s",
  alarm: true,
  "alarm-after": 3,
  "recover-after": 2,
  "certificate-days": 14,
};

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

export class ConfigError extends Error {
  constructor(path, problems) {
    super(path + " has " + (problems.length === 1 ? "a problem" : problems.length + " problems") + ":\n" +
      problems.map((problem) => "- " + problem).join("\n"));
    this.name = "ConfigError";
    this.problems = problems;
  }
}

export function loadConfig(path, env = process.env) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new ConfigError(path, ["the file cannot be read (" + (error.code ?? error.message) + ")"]);
  }
  return parseConfig(text, env, path);
}

export function parseConfig(text, env = {}, path = "config.yaml") {
  let raw;
  try {
    raw = parse(text, { merge: true });
  } catch (error) {
    throw new ConfigError(path, ["not valid YAML: " + String(error.message).split("\n")[0]]);
  }
  if (!isMap(raw)) throw new ConfigError(path, ["the file must hold an endpoints list"]);

  const problems = [];
  unknownKeys(raw, TOP_KEYS, "", problems);

  const title = raw.title === undefined ? "Uptime monitor" : String(raw.title).trim();
  if (!title) problems.push("title is empty");

  const historyDays = raw["history-days"] ?? 90;
  if (!Number.isInteger(historyDays) || historyDays < 1 || historyDays > 365) {
    problems.push("history-days must be a whole number between 1 and 365");
  }

  const defaults = raw.defaults ?? {};
  if (!isMap(defaults)) problems.push("defaults must hold settings such as interval and timeout");
  else unknownKeys(defaults, SETTING_KEYS, "defaults", problems);

  const endpoints = [];
  if (!Array.isArray(raw.endpoints) || raw.endpoints.length === 0) {
    problems.push("endpoints must be a list with at least one endpoint");
  } else {
    const seen = new Map();
    raw.endpoints.forEach((item, index) => {
      const endpoint = readEndpoint(item, index, isMap(defaults) ? defaults : {}, env, problems);
      if (!endpoint) return;
      if (seen.has(endpoint.key)) {
        problems.push(endpoint.where + ": the same group and name are used by " + seen.get(endpoint.key));
        return;
      }
      seen.set(endpoint.key, endpoint.where);
      endpoints.push(endpoint);
    });
  }

  if (problems.length > 0) throw new ConfigError(path, problems);
  for (const endpoint of endpoints) delete endpoint.where;
  return { title, historyDays, endpoints };
}

function readEndpoint(item, index, defaults, env, problems) {
  const label = isMap(item) && typeof item.name === "string" ? " (" + item.name + ")" : "";
  const where = "endpoints[" + (index + 1) + "]" + label;
  if (!isMap(item)) {
    problems.push(where + ": must hold a name and a url");
    return null;
  }
  const before = problems.length;
  unknownKeys(item, ENDPOINT_KEYS, where, problems);

  const name = typeof item.name === "string" || typeof item.name === "number" ? String(item.name).trim() : "";
  if (!name) problems.push(where + ": name is missing");

  const group = item.group === undefined || item.group === null ? "Endpoints" : String(item.group).trim();
  if (!group) problems.push(where + ": group is empty");

  const displayUrl = typeof item.url === "string" ? item.url.trim() : "";
  let url = "";
  if (!displayUrl) {
    problems.push(where + ": url is missing");
  } else {
    url = substitute(displayUrl, env, where + ": url", problems);
    let parsed = null;
    try {
      parsed = new URL(url);
    } catch {
      problems.push(where + ": url is not a valid address");
    }
    if (parsed && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      problems.push(where + ": url must start with http:// or https://");
    }
  }

  const method = item.method === undefined ? "GET" : String(item.method).toUpperCase();
  if (method !== "GET" && method !== "HEAD") problems.push(where + ": method must be GET or HEAD");

  const headers = {};
  if (item.headers !== undefined) {
    if (!isMap(item.headers)) {
      problems.push(where + ": headers must be a list of names with values");
    } else {
      for (const [headerName, headerValue] of Object.entries(item.headers)) {
        if (!HEADER_NAME.test(headerName)) {
          problems.push(where + ': "' + headerName + '" is not a valid header name');
          continue;
        }
        if (typeof headerValue !== "string" && typeof headerValue !== "number") {
          problems.push(where + ": header " + headerName + " must have a text value");
          continue;
        }
        const value = substitute(String(headerValue), env, where + ": header " + headerName, problems);
        if (/[\r\n]/.test(value)) problems.push(where + ": header " + headerName + " holds a line break");
        headers[headerName.toLowerCase()] = value;
      }
    }
  }

  const setting = (key) => item[key] ?? defaults[key] ?? BUILT_IN[key];

  const intervalMs = readDuration(setting("interval"), where + ": interval", problems);
  const timeoutMs = readDuration(setting("timeout"), where + ": timeout", problems);
  if (intervalMs !== null && (intervalMs < 10_000 || intervalMs > 86_400_000)) {
    problems.push(where + ": interval must be between 10s and 24h");
  }
  if (timeoutMs !== null && (timeoutMs < 1000 || timeoutMs > 60_000)) {
    problems.push(where + ": timeout must be between 1s and 60s");
  }
  if (intervalMs !== null && timeoutMs !== null && timeoutMs > intervalMs) {
    problems.push(where + ": timeout is longer than interval");
  }

  const alarm = setting("alarm");
  if (typeof alarm !== "boolean") problems.push(where + ": alarm must be true or false");

  const alarmAfter = readCount(setting("alarm-after"), 1, 100, where + ": alarm-after", problems);
  const recoverAfter = readCount(setting("recover-after"), 1, 100, where + ": recover-after", problems);
  const certificateDays = readCount(setting("certificate-days"), 0, 365, where + ": certificate-days", problems);

  const expect = readExpect(item.expect, where + ": expect", problems);
  if (method === "HEAD" && (expect.body !== null || expect.bodyContains !== null || expect.json.length > 0)) {
    problems.push(where + ": a HEAD request has no body to check");
  }

  if (problems.length > before) return null;

  return {
    where,
    key: slug(group) + "_" + slug(name),
    name,
    group,
    url,
    displayUrl,
    method,
    headers,
    intervalMs,
    timeoutMs,
    alarm,
    alarmAfter,
    recoverAfter,
    certificateDays,
    expect,
  };
}

function readExpect(value, where, problems) {
  const expect = { statuses: [200], followRedirects: true, body: null, bodyContains: null, json: [] };

  if (isMap(value)) {
    unknownKeys(value, EXPECT_KEYS, where, problems);
    if (value.status !== undefined) expect.statuses = readStatuses(value.status, where + ".status", problems);
    if (value.body !== undefined) expect.body = readText(value.body, where + ".body", problems);
    if (value["body-contains"] !== undefined) {
      expect.bodyContains = readText(value["body-contains"], where + ".body-contains", problems);
    }
    if (value.json !== undefined) {
      if (!isMap(value.json)) problems.push(where + ".json must hold field names with the values to expect");
      else flatten(value.json, [], expect.json, where + ".json", problems);
    }
  } else if (value !== undefined && value !== null) {
    expect.statuses = readStatuses(value, where, problems);
  }

  // A redirect status can only be seen when the redirect is not followed.
  expect.followRedirects = !expect.statuses.some((status) => status >= 300 && status < 400);
  return expect;
}

function readStatuses(value, where, problems) {
  if (value === "redirect") return [...REDIRECT_STATUSES];
  const list = Array.isArray(value) ? value : [value];
  const valid = list.length > 0 && list.every((status) => Number.isInteger(status) && status >= 100 && status <= 599);
  if (!valid) {
    problems.push(where + ' must be an HTTP status such as 200, a list such as [200, 204], or "redirect"');
    return [200];
  }
  return list;
}

function readText(value, where, problems) {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value).trim();
  problems.push(where + " must be text");
  return null;
}

function flatten(map, path, out, where, problems) {
  for (const [key, value] of Object.entries(map)) {
    if (isMap(value)) {
      flatten(value, [...path, key], out, where, problems);
    } else if (value === null || ["string", "number", "boolean"].includes(typeof value)) {
      out.push({ path: [...path, key], value });
    } else {
      problems.push(where + "." + [...path, key].join(".") + " must be text, a number, true, false or null");
    }
  }
}

function readDuration(value, where, problems) {
  if (typeof value === "number" && value > 0) return Math.round(value * 1000);
  const match = typeof value === "string" ? /^(\d+)\s*(ms|s|m|h)$/.exec(value.trim()) : null;
  if (!match) {
    problems.push(where + " must be a duration such as 30s, 5m or 1h");
    return null;
  }
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2]];
  return Number(match[1]) * unit;
}

function readCount(value, min, max, where, problems) {
  if (Number.isInteger(value) && value >= min && value <= max) return value;
  problems.push(where + " must be a whole number between " + min + " and " + max);
  return min;
}

// ${NAME} takes its value from an environment variable, so a token never has to be in the file.
function substitute(text, env, where, problems) {
  return text.replace(VARIABLE, (whole, name) => {
    const value = env[name];
    if (value === undefined || value === "") {
      problems.push(where + ": environment variable " + name + " is not set");
      return "";
    }
    return value;
  });
}

function unknownKeys(map, known, where, problems) {
  for (const key of Object.keys(map)) {
    if (!known.includes(key)) {
      problems.push((where ? where + ": " : "") + '"' + key + '" is not a known setting (known: ' + known.join(", ") + ")");
    }
  }
}

function isMap(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function slug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "x";
}

// The expectations of one endpoint as short sentences, for the dashboard.
export function describeExpect(endpoint) {
  const { expect } = endpoint;
  const lines = [];
  const statuses = expect.statuses;
  const list = statuses.length === 1
    ? String(statuses[0])
    : statuses.slice(0, -1).join(", ") + " or " + statuses[statuses.length - 1];
  lines.push("HTTP status " + list + (expect.followRedirects ? "" : " (redirects are not followed)"));
  if (expect.body !== null) lines.push('Body is "' + expect.body + '"');
  if (expect.bodyContains !== null) lines.push('Body holds "' + expect.bodyContains + '"');
  for (const { path, value } of expect.json) lines.push("JSON field " + path.join(".") + " is " + JSON.stringify(value));
  if (endpoint.certificateDays > 0 && endpoint.url.startsWith("https:")) {
    lines.push("Certificate valid for at least " + endpoint.certificateDays + " more days");
  }
  return lines;
}

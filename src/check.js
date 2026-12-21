// One check of one endpoint: request the address, then compare the answer with what config.yaml expects.

import http from "node:http";
import https from "node:https";

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 1024 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const DAY_MS = 86_400_000;

// A failure with a message that is already written for the dashboard.
class CheckProblem extends Error {}

export async function runCheck(endpoint, { userAgent = "olive-uptime" } = {}) {
  const at = Date.now();
  const started = performance.now();
  const result = { at, ok: false, status: null, durationMs: 0, certDays: null, problems: [] };

  try {
    const answer = await request(endpoint, AbortSignal.timeout(endpoint.timeoutMs), userAgent);
    result.status = answer.status;
    result.certDays = answer.certDays;
    result.problems = compare(endpoint, answer);
  } catch (error) {
    result.problems = [describeFailure(error, endpoint)];
  }

  result.durationMs = Math.round(performance.now() - started);
  result.ok = result.problems.length === 0;
  return result;
}

async function request(endpoint, signal, userAgent) {
  const { expect } = endpoint;
  const wantsBody = expect.body !== null || expect.bodyContains !== null || expect.json.length > 0;
  const firstUrl = new URL(endpoint.url);
  let url = firstUrl;
  let certDays = null;

  for (let hop = 0; ; hop += 1) {
    // Headers from config.yaml can hold a token. They go to the configured address only.
    const own = url.origin === firstUrl.origin ? endpoint.headers : {};
    const headers = { "user-agent": userAgent, accept: "*/*", ...own };
    const follows = (status, location) => expect.followRedirects && REDIRECTS.has(status) && Boolean(location);

    const answer = await requestOnce(url, {
      method: endpoint.method,
      headers,
      signal,
      readBody: (status, location) => wantsBody && !follows(status, location),
    });

    if (hop === 0 && answer.certValidTo !== null) certDays = Math.floor((answer.certValidTo - Date.now()) / DAY_MS);
    if (!follows(answer.status, answer.location)) return { status: answer.status, body: answer.body, certDays };

    if (hop >= MAX_REDIRECTS) throw new CheckProblem("more than " + MAX_REDIRECTS + " redirects");
    let next;
    try {
      next = new URL(answer.location, url);
    } catch {
      throw new CheckProblem("redirect to an address that is not valid");
    }
    if (next.protocol !== "http:" && next.protocol !== "https:") throw new CheckProblem("redirect to an address that is not HTTP");
    url = next;
  }
}

function requestOnce(url, { method, headers, signal, readBody }) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    // agent: false opens a new connection for every check, so DNS, TCP and TLS are part of what is measured.
    const req = client.request(url, { method, headers, signal, agent: false }, (res) => {
      let certValidTo = null;
      if (url.protocol === "https:") {
        const certificate = res.socket.getPeerCertificate();
        const parsed = certificate && certificate.valid_to ? Date.parse(certificate.valid_to) : NaN;
        if (!Number.isNaN(parsed)) certValidTo = parsed;
      }
      const answer = { status: res.statusCode, location: res.headers.location, body: null, certValidTo };

      if (!readBody(answer.status, answer.location)) {
        res.destroy();
        resolve(answer);
        return;
      }

      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          res.destroy();
          reject(new CheckProblem("body is larger than 1 MB"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        answer.body = Buffer.concat(chunks).toString("utf8");
        resolve(answer);
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

function compare(endpoint, answer) {
  const { expect } = endpoint;
  const problems = [];

  if (!expect.statuses.includes(answer.status)) {
    problems.push("HTTP " + answer.status + " (expected " + expect.statuses.join(", ") + ")");
  } else {
    const body = (answer.body ?? "").trim();
    if (expect.body !== null && body !== expect.body) problems.push('body is not "' + expect.body + '"');
    if (expect.bodyContains !== null && !body.includes(expect.bodyContains)) {
      problems.push('body does not hold "' + expect.bodyContains + '"');
    }
    if (expect.json.length > 0) problems.push(...compareJson(expect.json, body));
  }

  const certificate = certificateProblem(answer.certDays, endpoint.certificateDays);
  if (certificate) problems.push(certificate);
  return problems;
}

function compareJson(fields, body) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return ["body is not JSON"];
  }
  const problems = [];
  for (const { path, value } of fields) {
    let found = data;
    for (const key of path) found = found !== null && typeof found === "object" ? found[key] : undefined;
    if (found !== value) {
      const shown = found === undefined ? "missing" : JSON.stringify(found).slice(0, 40);
      problems.push("JSON field " + path.join(".") + " is " + shown + " (expected " + JSON.stringify(value) + ")");
    }
  }
  return problems;
}

export function certificateProblem(certDays, limitDays) {
  if (certDays === null || limitDays <= 0 || certDays >= limitDays) return null;
  return "certificate expires in " + certDays + (certDays === 1 ? " day" : " days") + " (limit " + limitDays + ")";
}

const FAILURES = {
  ENOTFOUND: "DNS: the hostname does not exist",
  EAI_AGAIN: "DNS: no answer for the hostname",
  ECONNREFUSED: "connection refused",
  ECONNRESET: "connection closed by the other side",
  EHOSTUNREACH: "host cannot be reached",
  ENETUNREACH: "network cannot be reached",
  ETIMEDOUT: "connection timed out",
  EPIPE: "connection closed by the other side",
  CERT_HAS_EXPIRED: "certificate has expired",
  CERT_NOT_YET_VALID: "certificate is not valid yet",
  ERR_TLS_CERT_ALTNAME_INVALID: "certificate does not match the hostname",
  DEPTH_ZERO_SELF_SIGNED_CERT: "certificate is self-signed",
  SELF_SIGNED_CERT_IN_CHAIN: "certificate chain holds a self-signed certificate",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "certificate is not trusted",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "certificate is not trusted",
  HPE_INVALID_CONSTANT: "answer is not valid HTTP",
};

function describeFailure(error, endpoint) {
  if (error instanceof CheckProblem) return error.message;
  const name = error?.name;
  const code = error?.code ?? error?.cause?.code;
  if (name === "AbortError" || name === "TimeoutError" || code === "ABORT_ERR") {
    return "no answer within " + endpoint.timeoutMs / 1000 + " s";
  }
  if (code === "ECONNRESET" && /socket hang up/i.test(error.message ?? "")) return "connection closed before an answer";
  if (FAILURES[code]) return FAILURES[code];
  if (typeof code === "string" && code.startsWith("ERR_SSL")) return "TLS handshake failed";
  return "request failed (" + (code ?? error?.message ?? "unknown error") + ")";
}

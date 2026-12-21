import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ConfigError, describeExpect, parseConfig } from "../src/config.js";
import { SettingsError, readSettings } from "../src/settings.js";

function problemsOf(text, env = {}) {
  try {
    parseConfig(text, env);
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
  return [];
}

test("the config.yaml of the repository is valid", () => {
  const config = parseConfig(readFileSync(new URL("../config.yaml", import.meta.url), "utf8"));
  assert.equal(config.endpoints.length, 1);
  assert.equal(config.title, "Uptime monitor");
});

test("an endpoint with only a name and a url gets the built-in settings", () => {
  const config = parseConfig("endpoints:\n  - name: shop\n    url: https://shop.example/\n");
  assert.deepEqual(config.endpoints[0], {
    key: "endpoints_shop",
    name: "shop",
    group: "Endpoints",
    url: "https://shop.example/",
    displayUrl: "https://shop.example/",
    method: "GET",
    headers: {},
    intervalMs: 60_000,
    timeoutMs: 10_000,
    alarm: true,
    alarmAfter: 3,
    recoverAfter: 2,
    certificateDays: 14,
    expect: { statuses: [200], followRedirects: true, body: null, bodyContains: null, json: [] },
  });
  assert.equal(config.historyDays, 90);
});

test("defaults apply to every endpoint and an endpoint can set its own value", () => {
  const config = parseConfig(`
defaults:
  interval: 5m
  alarm: false
endpoints:
  - name: a
    url: https://a.example/
  - name: b
    url: https://b.example/
    interval: 30s
    alarm: true
`);
  assert.equal(config.endpoints[0].intervalMs, 300_000);
  assert.equal(config.endpoints[0].alarm, false);
  assert.equal(config.endpoints[1].intervalMs, 30_000);
  assert.equal(config.endpoints[1].alarm, true);
});

test("expect takes a status, a list, the word redirect, or a set of checks", () => {
  const config = parseConfig(`
endpoints:
  - { name: a, url: "https://a.example/", expect: 401 }
  - { name: b, url: "https://b.example/", expect: [200, 204] }
  - { name: c, url: "https://c.example/", expect: redirect }
  - name: d
    url: https://d.example/health
    expect:
      status: 200
      body-contains: ready
      json:
        ok: true
        database:
          status: up
`);
  const [a, b, c, d] = config.endpoints.map((endpoint) => endpoint.expect);
  assert.deepEqual(a.statuses, [401]);
  assert.deepEqual(b.statuses, [200, 204]);
  assert.deepEqual(c.statuses, [301, 302, 303, 307, 308]);
  assert.equal(c.followRedirects, false);
  assert.equal(a.followRedirects, true);
  assert.equal(d.bodyContains, "ready");
  assert.deepEqual(d.json, [{ path: ["ok"], value: true }, { path: ["database", "status"], value: "up" }]);
});

test("a value from the environment is used for the check and never shown", () => {
  const config = parseConfig(
    'endpoints:\n  - name: api\n    url: "https://api.example/status?key=${API_KEY}"\n    headers:\n      Authorization: "Bearer ${API_TOKEN}"\n',
    { API_KEY: "k-123", API_TOKEN: "t-456" },
  );
  const [endpoint] = config.endpoints;
  assert.equal(endpoint.url, "https://api.example/status?key=k-123");
  assert.equal(endpoint.displayUrl, "https://api.example/status?key=${API_KEY}");
  assert.deepEqual(endpoint.headers, { authorization: "Bearer t-456" });
});

test("every problem is reported at once, with its place", () => {
  const problems = problemsOf(`
tittle: typo
endpoints:
  - name: a
    url: ftp://a.example/
  - name: b
    url: https://b.example/
    interval: soon
    expect: 99
  - url: https://c.example/
  - name: d
    url: "https://d.example/\${MISSING}"
  - name: e
    url: https://e.example/
    timeout: 30s
    interval: 20s
  - name: f
    url: https://f.example/
    method: POST
`);
  const all = problems.join("\n");
  assert.match(all, /"tittle" is not a known setting/);
  assert.match(all, /endpoints\[1\] \(a\): url must start with http/);
  assert.match(all, /endpoints\[2\] \(b\): interval must be a duration/);
  assert.match(all, /endpoints\[2\] \(b\): expect must be an HTTP status/);
  assert.match(all, /endpoints\[3\]: name is missing/);
  assert.match(all, /endpoints\[4\] \(d\): url: environment variable MISSING is not set/);
  assert.match(all, /endpoints\[5\] \(e\): timeout is longer than interval/);
  assert.match(all, /endpoints\[6\] \(f\): method must be GET or HEAD/);
});

test("two endpoints with the same group and name are refused", () => {
  const problems = problemsOf("endpoints:\n  - { name: a, url: 'https://a.example/' }\n  - { name: A, url: 'https://b.example/' }\n");
  assert.equal(problems.length, 1);
  assert.match(problems[0], /same group and name/);
});

test("a file without endpoints, or one that is not YAML, is refused", () => {
  assert.match(problemsOf("title: x\n")[0], /endpoints must be a list/);
  assert.match(problemsOf("endpoints: [\n")[0], /not valid YAML/);
  assert.match(problemsOf("just text")[0], /must hold an endpoints list/);
});

test("a HEAD check cannot have a body expectation", () => {
  const problems = problemsOf("endpoints:\n  - name: a\n    url: https://a.example/\n    method: HEAD\n    expect: { body: ok }\n");
  assert.match(problems[0], /HEAD request has no body/);
});

test("the expectations are described in plain sentences", () => {
  const config = parseConfig("endpoints:\n  - name: a\n    url: https://a.example/\n    expect: { status: redirect }\n  - name: b\n    url: http://b.example/\n    expect: { json: { ok: true } }\n");
  assert.deepEqual(describeExpect(config.endpoints[0]), [
    "HTTP status 301, 302, 303, 307 or 308 (redirects are not followed)",
    "Certificate valid for at least 14 more days",
  ]);
  assert.deepEqual(describeExpect(config.endpoints[1]), ["HTTP status 200", "JSON field ok is true"]);
});

// Settings from the environment

const LOGIN = {
  PUBLIC_URL: "https://status.example.com",
  OIDC_ISSUER_URL: "https://login.example.com/tenant/v2.0",
  OIDC_CLIENT_ID: "client",
  OIDC_CLIENT_SECRET: "secret",
};

function settingProblems(env) {
  try {
    readSettings(env);
  } catch (error) {
    assert.ok(error instanceof SettingsError);
    return error.problems.join("\n");
  }
  return "";
}

test("without login settings the monitor refuses to start", () => {
  const problems = settingProblems({});
  for (const name of Object.keys(LOGIN)) assert.match(problems, new RegExp(name + " is not set"));
});

test("one missing login setting is enough to refuse", () => {
  const { OIDC_CLIENT_SECRET, ...rest } = LOGIN;
  assert.match(settingProblems(rest), /OIDC_CLIENT_SECRET is not set/);
});

test("complete login settings are accepted", () => {
  const settings = readSettings({ ...LOGIN, OIDC_ALLOWED_SUBJECTS: " a , b ", PORT: "9000" });
  assert.equal(settings.port, 9000);
  assert.equal(settings.publicUrl.origin, "https://status.example.com");
  assert.equal(settings.login.scopes, "openid profile email");
  assert.deepEqual(settings.login.allowedSubjects, ["a", "b"]);
  assert.equal(settings.login.sessionMs, 8 * 3600 * 1000);
});

test("the login can only be switched off with the exact word", () => {
  assert.equal(readSettings({ DASHBOARD_LOGIN: "off" }).login, null);
  assert.match(settingProblems({ DASHBOARD_LOGIN: "false" }), /DASHBOARD_LOGIN must be "on" or "off"/);
});

test("plain HTTP is refused for the public address and the identity provider", () => {
  assert.match(settingProblems({ ...LOGIN, PUBLIC_URL: "http://status.example.com" }), /PUBLIC_URL must start with https/);
  assert.match(settingProblems({ ...LOGIN, OIDC_ISSUER_URL: "http://login.example.com" }), /OIDC_ISSUER_URL must start with https/);
  assert.match(settingProblems({ ...LOGIN, PUBLIC_URL: "https://example.com/status" }), /without a path/);
  assert.match(settingProblems({ ...LOGIN, SLACK_WEBHOOK_URL: "http://hooks.example.com/x" }), /SLACK_WEBHOOK_URL must start with https/);
  assert.equal(readSettings({ ...LOGIN, PUBLIC_URL: "http://localhost:8080" }).publicUrl.origin, "http://localhost:8080");
});

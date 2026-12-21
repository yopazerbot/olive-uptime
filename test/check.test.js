import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { certificateProblem, runCheck } from "../src/check.js";
import { endpointOf, freePort, startTarget } from "./helpers.js";

let target;
let other;

before(async () => {
  other = await startTarget({
    "/landing": (req, res) => res.end("landed"),
  });
  target = await startTarget({
    "/ok": (req, res) => res.end("ok\n"),
    "/down": (req, res) => {
      res.writeHead(503);
      res.end("maintenance");
    },
    "/json": (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, database: { status: "up" }, queue: 3 }));
    },
    "/login-needed": (req, res) => {
      res.writeHead(401);
      res.end();
    },
    "/moved": (req, res) => {
      res.writeHead(301, { location: "/ok" });
      res.end();
    },
    "/elsewhere": (req, res) => {
      res.writeHead(302, { location: other.origin + "/landing" });
      res.end();
    },
    "/loop": (req, res) => {
      res.writeHead(302, { location: "/loop" });
      res.end();
    },
    "/silent": () => {},
    "/large": (req, res) => res.end(Buffer.alloc(1_500_000, "a")),
  });
});

after(async () => {
  await target.stop();
  await other.stop();
});

const check = (path, fields = {}) => runCheck(endpointOf({ url: target.origin + path, ...fields }));

test("HTTP 200 passes without further settings", async () => {
  const result = await check("/ok");
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.deepEqual(result.problems, []);
  assert.equal(result.certDays, null);
  assert.ok(result.durationMs >= 0);
});

test("another status fails and names both statuses", async () => {
  const result = await check("/down");
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, ["HTTP 503 (expected 200)"]);
});

test("an expected 401 passes", async () => {
  assert.equal((await check("/login-needed", { expect: 401 })).ok, true);
});

test("the body can be compared as a whole or in part", async () => {
  assert.equal((await check("/ok", { expect: { body: "ok" } })).ok, true);
  assert.deepEqual((await check("/ok", { expect: { body: "fine" } })).problems, ['body is not "fine"']);
  assert.equal((await check("/down", { expect: { status: 503, "body-contains": "maint" } })).ok, true);
  assert.deepEqual((await check("/ok", { expect: { "body-contains": "ready" } })).problems, ['body does not hold "ready"']);
});

test("JSON fields are compared by name, also nested", async () => {
  assert.equal((await check("/json", { expect: { json: { ok: true, database: { status: "up" } } } })).ok, true);
  assert.deepEqual((await check("/json", { expect: { json: { ok: false, missing: 1 } } })).problems, [
    "JSON field ok is true (expected false)",
    "JSON field missing is missing (expected 1)",
  ]);
  assert.deepEqual((await check("/ok", { expect: { json: { ok: true } } })).problems, ["body is not JSON"]);
});

test("a redirect is followed to its end", async () => {
  const result = await check("/moved");
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
});

test("expect: redirect sees the redirect itself", async () => {
  const result = await check("/moved", { expect: "redirect" });
  assert.equal(result.ok, true);
  assert.equal(result.status, 301);
  assert.deepEqual((await check("/ok", { expect: "redirect" })).problems, ["HTTP 200 (expected 301, 302, 303, 307, 308)"]);
});

test("a redirect loop ends after five redirects", async () => {
  assert.deepEqual((await check("/loop")).problems, ["more than 5 redirects"]);
});

test("headers from the config stay with the configured address", async () => {
  const fields = { headers: { Authorization: "Bearer secret-token" } };
  other.seen.length = 0;
  target.seen.length = 0;

  assert.equal((await check("/elsewhere", fields)).ok, true);
  assert.equal(target.seen[0].headers.authorization, "Bearer secret-token");
  assert.equal(other.seen[0].headers.authorization, undefined);

  target.seen.length = 0;
  assert.equal((await check("/moved", fields)).ok, true);
  assert.equal(target.seen[1].path, "/ok");
  assert.equal(target.seen[1].headers.authorization, "Bearer secret-token");
});

test("every request names the monitor in its user agent", async () => {
  target.seen.length = 0;
  await runCheck(endpointOf({ url: target.origin + "/ok" }), { userAgent: "olive-uptime/test" });
  assert.equal(target.seen[0].headers["user-agent"], "olive-uptime/test");
});

test("a HEAD check sends HEAD", async () => {
  target.seen.length = 0;
  assert.equal((await check("/ok", { method: "HEAD" })).ok, true);
  assert.equal(target.seen[0].method, "HEAD");
});

test("no answer within the timeout fails", async () => {
  const endpoint = endpointOf({ url: target.origin + "/silent" });
  endpoint.timeoutMs = 300;
  const result = await runCheck(endpoint);
  assert.deepEqual(result.problems, ["no answer within 0.3 s"]);
  assert.ok(result.durationMs >= 250 && result.durationMs < 2000);
});

test("a closed port fails with a plain reason", async () => {
  const port = await freePort();
  const result = await runCheck(endpointOf({ url: "http://127.0.0.1:" + port + "/" }));
  assert.deepEqual(result.problems, ["connection refused"]);
  assert.equal(result.status, null);
});

test("a body over 1 MB is not read to the end", async () => {
  assert.deepEqual((await check("/large", { expect: { "body-contains": "b" } })).problems, ["body is larger than 1 MB"]);
  assert.equal((await check("/large")).ok, true);
});

test("the certificate limit counts whole days", () => {
  assert.equal(certificateProblem(14, 14), null);
  assert.equal(certificateProblem(13, 14), "certificate expires in 13 days (limit 14)");
  assert.equal(certificateProblem(1, 14), "certificate expires in 1 day (limit 14)");
  assert.equal(certificateProblem(3, 0), null);
  assert.equal(certificateProblem(null, 14), null);
});

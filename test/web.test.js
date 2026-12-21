import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { readSettings } from "../src/settings.js";
import { openStore } from "../src/store.js";
import { browser, close, configOf, freePort, startProvider } from "./helpers.js";

const CLIENT_ID = "dashboard-client";
const CLIENT_SECRET = "dashboard-secret";

let provider;
let claims = { sub: "subject-1", oid: "object-1", name: "Ada Lovelace" };
const running = [];

before(async () => {
  provider = await startProvider({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, claims: () => claims });
});

after(async () => {
  for (const app of running) await close(app.server);
  await provider.stop();
});

// Starts the monitor on a free port. No checks run: the tests feed results themselves.
async function start({ env = {}, title = "Uptime monitor", clock = { now: Date.now() } } = {}) {
  const port = await freePort();
  const origin = "http://127.0.0.1:" + port;
  const settings = readSettings({
    PUBLIC_URL: origin,
    OIDC_ISSUER_URL: provider.issuer,
    OIDC_CLIENT_ID: CLIENT_ID,
    OIDC_CLIENT_SECRET: CLIENT_SECRET,
    OIDC_PROVIDER_NAME: "Example ID",
    ...env,
  });
  const config = configOf([{ name: "shop", group: "Shop", url: "https://shop.example/" }], { title });
  const store = openStore(":memory:");
  const app = createApp({ settings, config, store, now: () => clock.now });
  await new Promise((resolve) => app.server.listen(port, "127.0.0.1", resolve));
  running.push(app);
  return { app, origin, store, config, clock, visitor: browser(origin) };
}

// Walks the sign-in the way a browser does: monitor, identity provider, back to the monitor.
async function signIn(visitor) {
  const toProvider = await visitor.request("/login");
  assert.equal(toProvider.status, 303);
  const atProvider = await fetch(toProvider.headers.get("location"), { redirect: "manual" });
  assert.equal(atProvider.status, 302);
  const back = new URL(atProvider.headers.get("location"));
  return visitor.request(back.pathname + back.search);
}

test("the health route is open and says the monitor is up", async () => {
  const { visitor } = await start();
  const response = await visitor.request("/health");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: "up" });
});

test("every answer carries the security headers", async () => {
  const { visitor } = await start();
  for (const path of ["/health", "/signin", "/assets/app.js", "/nothing-here"]) {
    const response = await visitor.request(path);
    assert.match(response.headers.get("content-security-policy"), /default-src 'none'/, path);
    assert.match(response.headers.get("content-security-policy"), /frame-ancestors 'none'/, path);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", path);
    assert.equal(response.headers.get("x-frame-options"), "DENY", path);
    assert.equal(response.headers.get("referrer-policy"), "same-origin", path);
  }
});

test("without a session the dashboard and its data are closed", async () => {
  const { visitor } = await start();
  const page = await visitor.request("/");
  assert.equal(page.status, 303);
  assert.equal(page.headers.get("location"), "/signin");
  assert.equal((await visitor.request("/api/status")).status, 401);
  assert.equal((await visitor.request("/api/endpoints/shop_shop")).status, 401);
});

test("the sign-in page and its files are open", async () => {
  const { visitor } = await start();
  const page = await visitor.request("/signin");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<a class="button" href="\/login">Sign in with Example ID<\/a>/);
  const types = {
    "/assets/app.css": "text/css; charset=utf-8",
    "/assets/app.js": "text/javascript; charset=utf-8",
    "/assets/favicon.svg": "image/svg+xml",
    "/assets/fonts/inter-latin-wght-normal.woff2": "font/woff2",
  };
  for (const [path, type] of Object.entries(types)) {
    const response = await visitor.request(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("content-type"), type, path);
  }
  assert.equal((await visitor.request("/assets/../src/server.js")).status, 404);
  assert.equal((await visitor.request("/assets/fonts/Inter-LICENSE.txt")).status, 404);
});

test("a complete sign-in opens the dashboard", async () => {
  const { visitor, origin } = await start();
  const done = await signIn(visitor);
  assert.equal(done.status, 303);
  assert.equal(done.headers.get("location"), "/");

  const asked = provider.authorizeRequests.at(-1);
  assert.equal(asked.get("response_type"), "code");
  assert.equal(asked.get("client_id"), CLIENT_ID);
  assert.equal(asked.get("redirect_uri"), origin + "/auth/callback");
  assert.equal(asked.get("scope"), "openid profile email");
  assert.equal(asked.get("code_challenge_method"), "S256");
  assert.ok(asked.get("code_challenge") && asked.get("state") && asked.get("nonce"));

  const page = await visitor.request("/");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Ada Lovelace/);
  assert.match(html, /Sign out/);
  assert.equal(page.headers.get("cache-control"), "no-store");

  const status = await visitor.request("/api/status?range=7d");
  assert.equal(status.status, 200);
  const data = await status.json();
  assert.equal(data.range.name, "7d");
  assert.equal(data.groups[0].endpoints[0].name, "shop");

  const detail = await visitor.request("/api/endpoints/shop_shop");
  assert.equal((await detail.json()).url, "https://shop.example/");
  assert.equal((await visitor.request("/api/endpoints/nothing")).status, 404);
  assert.equal((await visitor.request("/api/endpoints/%E0%A4%A")).status, 404);

  assert.equal((await visitor.request("/signin")).status, 303);
});

test("the session cookie cannot be read by scripts and is stored as a hash", async () => {
  const { visitor, store } = await start();
  const toProvider = await visitor.request("/login");
  const loginCookie = toProvider.headers.getSetCookie()[0];
  assert.match(loginCookie, /HttpOnly/);
  assert.match(loginCookie, /SameSite=Lax/);
  assert.match(loginCookie, /Max-Age=600/);

  const atProvider = await fetch(toProvider.headers.get("location"), { redirect: "manual" });
  const back = new URL(atProvider.headers.get("location"));
  const done = await visitor.request(back.pathname + back.search);
  const sessionCookie = done.headers.getSetCookie().find((line) => line.startsWith("olive-uptime="));
  assert.match(sessionCookie, /HttpOnly/);
  assert.match(sessionCookie, /SameSite=Lax/);
  const token = visitor.jar.get("olive-uptime");
  assert.equal(store.getSession(token, Date.now()), null);
  assert.equal(visitor.jar.has("olive-uptime-login"), false);
});

test("an answer with the wrong state is refused", async () => {
  const { visitor } = await start();
  const toProvider = await visitor.request("/login");
  const atProvider = await fetch(toProvider.headers.get("location"), { redirect: "manual" });
  const back = new URL(atProvider.headers.get("location"));
  back.searchParams.set("state", "forged");
  const done = await visitor.request(back.pathname + back.search);
  assert.equal(done.status, 403);
  assert.match(await done.text(), /could not be completed/);
  assert.equal((await visitor.request("/api/status")).status, 401);
});

test("an answer without the sign-in cookie, or with a changed one, is refused", async () => {
  const { visitor, origin } = await start();
  const toProvider = await visitor.request("/login");
  const atProvider = await fetch(toProvider.headers.get("location"), { redirect: "manual" });
  const back = new URL(atProvider.headers.get("location"));

  const stranger = browser(origin);
  assert.equal((await stranger.request(back.pathname + back.search)).status, 403);

  const [body, mac] = visitor.jar.get("olive-uptime-login").split(".");
  const changed = JSON.parse(Buffer.from(body, "base64url").toString());
  changed.state = back.searchParams.get("state");
  changed.expires += 1;
  visitor.jar.set("olive-uptime-login", Buffer.from(JSON.stringify(changed)).toString("base64url") + "." + mac);
  const done = await visitor.request(back.pathname + back.search);
  assert.equal(done.status, 403);
  assert.match(await done.text(), /took too long or started in another browser/);
});

test("a refusal by the identity provider ends on the sign-in page", async () => {
  const { visitor } = await start();
  await visitor.request("/login");
  const done = await visitor.request("/auth/callback?error=access_denied&error_description=No");
  assert.equal(done.status, 403);
  assert.match(await done.text(), /identity provider refused/);
});

test("an ID token signed with another key is refused", async () => {
  const { visitor } = await start();
  await provider.forgeNextToken();
  const refused = await signIn(visitor);
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /could not be completed/);
  assert.equal((await visitor.request("/api/status")).status, 401);

  assert.equal((await signIn(visitor)).status, 303);
});

test("with a list of subjects only those accounts get in", async () => {
  const closed = await start({ env: { OIDC_ALLOWED_SUBJECTS: "someone-else" } });
  const refused = await signIn(closed.visitor);
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /no access to this dashboard/);
  assert.equal((await closed.visitor.request("/api/status")).status, 401);

  const bySubject = await start({ env: { OIDC_ALLOWED_SUBJECTS: "someone-else, subject-1" } });
  assert.equal((await signIn(bySubject.visitor)).status, 303);

  const byObjectId = await start({ env: { OIDC_ALLOWED_SUBJECTS: "object-1" } });
  assert.equal((await signIn(byObjectId.visitor)).status, 303);
});

test("signing out ends the session on the server", async () => {
  const { visitor, origin } = await start();
  await signIn(visitor);
  const token = visitor.jar.get("olive-uptime");

  const foreign = await visitor.request("/logout", { method: "POST", headers: { origin: "https://evil.example" } });
  assert.equal(foreign.status, 403);
  assert.equal((await visitor.request("/api/status")).status, 200);

  // A browser sends "Origin: null" from a sandboxed frame, and from a page with the policy "no-referrer".
  const opaque = await visitor.request("/logout", { method: "POST", headers: { origin: "null" } });
  assert.equal(opaque.status, 403);
  assert.equal((await visitor.request("/api/status")).status, 200);

  const out = await visitor.request("/logout", { method: "POST", headers: { origin } });
  assert.equal(out.status, 303);
  assert.equal(out.headers.get("location"), "/signin");
  assert.equal(visitor.jar.has("olive-uptime"), false);

  visitor.jar.set("olive-uptime", token);
  assert.equal((await visitor.request("/api/status")).status, 401);
});

test("a session ends after its hours", async () => {
  const clock = { now: Date.now() };
  const { visitor } = await start({ clock, env: { SESSION_HOURS: "2" } });
  await signIn(visitor);
  clock.now += 119 * 60_000;
  assert.equal((await visitor.request("/api/status")).status, 200);
  clock.now += 2 * 60_000;
  assert.equal((await visitor.request("/api/status")).status, 401);
});

test("text from the config is escaped in the page", async () => {
  const { visitor } = await start({ title: '<script>alert("x")</script>' });
  const signin = await (await visitor.request("/signin")).text();
  assert.ok(!signin.includes("<script>alert"));
  assert.match(signin, /&lt;script&gt;alert/);
  claims = { sub: "subject-1", name: "<img src=x onerror=alert(1)>" };
  await signIn(visitor);
  const page = await (await visitor.request("/")).text();
  claims = { sub: "subject-1", oid: "object-1", name: "Ada Lovelace" };
  assert.ok(!page.includes("<img src=x"));
  assert.match(page, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test("with the login switched off the dashboard is open and says so", async () => {
  const { visitor } = await start({ env: { DASHBOARD_LOGIN: "off" } });
  const page = await visitor.request("/");
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /The login is off\. Everyone who can reach this address sees this page\./);
  assert.ok(!html.includes("Sign out"));
  assert.equal((await visitor.request("/api/status")).status, 200);
  assert.equal((await visitor.request("/login")).status, 404);
  assert.equal((await visitor.request("/logout", { method: "POST" })).status, 404);
});

test("unknown paths and methods are refused", async () => {
  const { visitor } = await start();
  assert.equal((await visitor.request("/admin")).status, 404);
  assert.equal((await visitor.request("/", { method: "POST" })).status, 405);
  assert.equal((await visitor.request("/health", { method: "DELETE" })).status, 405);
  assert.equal((await visitor.request("/api/status", { method: "PUT" })).status, 405);
});

test("the health route reports down when no check finishes", async () => {
  const clock = { now: Date.now() };
  const { visitor } = await start({ clock });
  clock.now += 10 * 60_000;
  const response = await visitor.request("/health");
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: "down" });
});

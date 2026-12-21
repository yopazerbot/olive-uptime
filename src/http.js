// The web server: health route, login routes, dashboard and its API.
//
// Open without a login: /health, /signin, /login, /auth/callback and /assets (stylesheet, script, fonts).
// Everything else asks for a session.

import http from "node:http";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dashboardPage, signInPage } from "./pages.js";

const TYPES = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

export function createHttpServer({ settings, title, monitor, auth, about, log = () => {} }) {
  const assets = loadAssets(new URL("../public/", import.meta.url));
  const secure = settings.publicUrl?.protocol === "https:";

  function send(res, status, type, body, headers = {}) {
    res.writeHead(status, {
      "content-type": type,
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      "content-security-policy": CONTENT_SECURITY_POLICY,
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      // Other sites get no referrer. Within this site the browser keeps the Origin header on the
      // sign-out form; with "no-referrer" it sends "Origin: null" and the check on /logout refuses it.
      "referrer-policy": "same-origin",
      "cross-origin-opener-policy": "same-origin",
      ...(secure ? { "strict-transport-security": "max-age=31536000" } : {}),
      ...headers,
    });
    res.end(res.req.method === "HEAD" ? undefined : body);
  }

  const json = (res, status, value, headers) => send(res, status, "application/json; charset=utf-8", JSON.stringify(value), headers);
  const text = (res, status, message) => send(res, status, "text/plain; charset=utf-8", message);
  const withCookies = (cookies) => (cookies.length > 0 ? { "set-cookie": cookies } : {});
  const redirect = (res, location, cookies = []) => send(res, 303, "text/plain; charset=utf-8", "", { location, ...withCookies(cookies) });

  function signIn(res, status, message, cookies = []) {
    const page = signInPage({ title, providerName: auth.providerName, message, about });
    send(res, status, "text/html; charset=utf-8", page, withCookies(cookies));
  }

  async function route(req, res) {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      return text(res, 400, "Bad request");
    }
    const path = url.pathname;
    const read = req.method === "GET" || req.method === "HEAD";

    if (path === "/health") {
      if (!read) return text(res, 405, "Method not allowed");
      const up = monitor.healthy();
      return json(res, up ? 200 : 503, { status: up ? "up" : "down" });
    }

    if (path.startsWith("/assets/")) {
      const asset = read ? assets.get(path) : null;
      if (!asset) return text(res, 404, "Not found");
      if (req.headers["if-none-match"] === asset.etag) return send(res, 304, asset.type, "", { etag: asset.etag, "cache-control": "no-cache" });
      return send(res, 200, asset.type, asset.body, { etag: asset.etag, "cache-control": "no-cache" });
    }

    const session = auth.enabled ? auth.session(req) : { name: "" };

    if (read && path === "/signin") {
      return session ? redirect(res, "/") : signIn(res, 200, "");
    }

    if (auth.enabled && read && path === "/login") {
      try {
        const step = await auth.begin();
        return redirect(res, step.location, step.cookies);
      } catch (error) {
        log("error", "the identity provider cannot be reached", { error: error?.code ?? error?.message ?? String(error) });
        return signIn(res, 502, "The identity provider cannot be reached. Try again in a minute.");
      }
    }

    if (auth.enabled && read && path === "/auth/callback") {
      const outcome = await auth.complete(req, url);
      return outcome.ok ? redirect(res, "/", outcome.cookies) : signIn(res, 403, outcome.message, outcome.cookies);
    }

    if (auth.enabled && req.method === "POST" && path === "/logout") {
      // The session cookie is SameSite=Lax, so another site cannot send it with a POST. The Origin check is a second lock.
      const origin = req.headers.origin;
      if (origin && origin !== settings.publicUrl.origin) return text(res, 403, "Forbidden");
      return redirect(res, "/signin", auth.end(req).cookies);
    }

    if (path === "/") {
      if (!read) return text(res, 405, "Method not allowed");
      if (!session) return redirect(res, "/signin");
      const page = dashboardPage({ title, userName: session.name, loginEnabled: auth.enabled, about });
      return send(res, 200, "text/html; charset=utf-8", page);
    }

    if (path === "/api/status" || path.startsWith("/api/endpoints/")) {
      if (!read) return text(res, 405, "Method not allowed");
      if (!session) return json(res, 401, { error: "sign in first" });
      if (path === "/api/status") return json(res, 200, monitor.snapshot(url.searchParams.get("range") ?? "24h"));
      let key = "";
      try {
        key = decodeURIComponent(path.slice("/api/endpoints/".length));
      } catch {
        // A key that cannot be decoded matches no endpoint.
      }
      const detail = monitor.detail(key);
      return detail ? json(res, 200, detail) : json(res, 404, { error: "unknown endpoint" });
    }

    return text(res, 404, "Not found");
  }

  return http.createServer((req, res) => {
    route(req, res).catch((error) => {
      log("error", "request failed", { path: String(req.url).split("?")[0].slice(0, 200), error: error?.message ?? String(error) });
      if (res.headersSent) res.destroy();
      else text(res, 500, "Internal error");
    });
  });
}

// The files of public/ are read once at start. A request can only name a file from this list.
function loadAssets(directory) {
  const assets = new Map();
  const add = (folder, prefix) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        add(new URL(entry.name + "/", folder), prefix + entry.name + "/");
        continue;
      }
      const type = TYPES[entry.name.slice(entry.name.lastIndexOf("."))];
      if (!type) continue;
      const body = readFileSync(new URL(entry.name, folder));
      const etag = '"' + createHash("sha256").update(body).digest("base64url").slice(0, 22) + '"';
      assets.set("/assets/" + prefix + entry.name, { type, body, etag });
    }
  };
  add(directory, "");
  return assets;
}

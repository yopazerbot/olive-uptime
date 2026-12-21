// Shared pieces for the tests: a config builder, small HTTP servers and a stand-in identity provider.

import http from "node:http";
import net from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { parseConfig } from "../src/config.js";

// JSON is valid YAML, so the tests can build a config from plain objects.
export function configOf(endpoints, extra = {}, env = {}) {
  return parseConfig(JSON.stringify({ ...extra, endpoints }), env);
}

export function endpointOf(fields, env = {}) {
  return configOf([{ name: "test", ...fields }], {}, env).endpoints[0];
}

export function listen(server) {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
}

export function close(server) {
  return new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections?.();
  });
}

export async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await close(server);
  return port;
}

// A server whose answer per path is given by `routes`: path -> (req, res) handler.
export async function startTarget(routes) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    seen.push({ path, method: req.method, headers: req.headers });
    const handler = routes[path];
    if (!handler) {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    handler(req, res);
  });
  const port = await listen(server);
  return { server, seen, origin: "http://127.0.0.1:" + port, stop: () => close(server) };
}

// An OpenID Connect provider with the three routes the login needs. It signs real ID tokens.
export async function startProvider({ clientId, clientSecret, claims }) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
  const codes = new Map();
  const authorizeRequests = [];
  let issuer = "";
  let forgedKey = null;

  const json = (res, status, value) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, issuer);
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(res, 200, {
        issuer,
        authorization_endpoint: issuer + "/authorize",
        token_endpoint: issuer + "/token",
        jwks_uri: issuer + "/jwks",
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/jwks") return json(res, 200, { keys: [jwk] });

    if (url.pathname === "/authorize") {
      authorizeRequests.push(url.searchParams);
      const code = randomUUID();
      codes.set(code, {
        challenge: url.searchParams.get("code_challenge"),
        nonce: url.searchParams.get("nonce"),
        redirectUri: url.searchParams.get("redirect_uri"),
      });
      const back = new URL(url.searchParams.get("redirect_uri"));
      back.searchParams.set("code", code);
      back.searchParams.set("state", url.searchParams.get("state"));
      res.writeHead(302, { location: back.href });
      return res.end();
    }

    if (url.pathname === "/token" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const form = new URLSearchParams(raw);
      const grant = codes.get(form.get("code"));
      codes.delete(form.get("code"));
      const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
      const valid = grant &&
        form.get("client_id") === clientId &&
        form.get("client_secret") === clientSecret &&
        form.get("redirect_uri") === grant.redirectUri &&
        challenge === grant.challenge;
      if (!valid) return json(res, 400, { error: "invalid_grant" });
      const idToken = await new SignJWT({ nonce: grant.nonce, ...claims() })
        .setProtectedHeader({ alg: "RS256", kid: "test-key" })
        .setIssuer(issuer)
        .setAudience(clientId)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(forgedKey ?? privateKey);
      forgedKey = null;
      return json(res, 200, { access_token: "not-used", token_type: "Bearer", expires_in: 300, id_token: idToken });
    }

    res.writeHead(404);
    res.end();
  });

  const port = await listen(server);
  issuer = "http://127.0.0.1:" + port;
  // The next ID token is signed with a key the provider does not publish.
  const forgeNextToken = async () => {
    forgedKey = (await generateKeyPair("RS256")).privateKey;
  };
  return { issuer, authorizeRequests, forgeNextToken, stop: () => close(server) };
}

// A browser stand-in: keeps cookies and never follows a redirect by itself.
export function browser(origin) {
  const jar = new Map();
  return {
    jar,
    async request(path, { method = "GET", headers = {} } = {}) {
      const cookie = [...jar].map(([name, value]) => name + "=" + value).join("; ");
      const response = await fetch(new URL(path, origin), {
        method,
        redirect: "manual",
        headers: { ...(cookie ? { cookie } : {}), ...headers },
      });
      for (const line of response.headers.getSetCookie()) {
        const pair = line.split(";")[0];
        const index = pair.indexOf("=");
        const name = pair.slice(0, index);
        const value = pair.slice(index + 1);
        if (value === "" || /Max-Age=0/i.test(line)) jar.delete(name);
        else jar.set(name, value);
      }
      return response;
    },
  };
}

// Dashboard login with OpenID Connect (authorization code flow with PKCE) and server-side sessions.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as oidc from "openid-client";

const LOGIN_SECONDS = 600;

export function createAuth({ login, publicUrl, store, now = Date.now, log = () => {} }) {
  if (!login) return { enabled: false, providerName: "" };

  const secure = publicUrl.protocol === "https:";
  // The __Host- prefix makes the browser accept the cookie only from this exact host, over HTTPS.
  const sessionCookie = secure ? "__Host-olive-uptime" : "olive-uptime";
  const loginCookie = secure ? "__Host-olive-uptime-login" : "olive-uptime-login";
  const redirectUri = publicUrl.origin + "/auth/callback";
  const signingKey = loadSigningKey(store);
  let provider = null;

  async function discover() {
    if (!provider) {
      // The library trusts the TLS connection to the token endpoint by default.
      // This also checks the signature of the ID token against the keys of the issuer.
      const execute = [oidc.enableNonRepudiationChecks];
      if (login.issuerUrl.protocol === "http:") execute.push(oidc.allowInsecureRequests);
      provider = await oidc.discovery(login.issuerUrl, login.clientId, login.clientSecret, undefined, { execute });
    }
    return provider;
  }

  function cookie(name, value, maxAgeSeconds) {
    return name + "=" + value + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + maxAgeSeconds + (secure ? "; Secure" : "");
  }

  function sign(payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return body + "." + createHmac("sha512", signingKey).update(body).digest("base64url");
  }

  function verify(value) {
    const [body, mac] = String(value ?? "").split(".");
    if (!body || !mac) return null;
    const expected = createHmac("sha512", signingKey).update(body).digest();
    const given = Buffer.from(mac, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
    try {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
      return payload.expires > now() ? payload : null;
    } catch {
      return null;
    }
  }

  const hash = (token) => createHash("sha512").update(token).digest("hex");

  return {
    enabled: true,
    providerName: login.providerName,

    // Whether the identity provider can be reached. Logged at start, never fatal: the checks run without it.
    async ready() {
      await discover();
    },

    // First step: the address at the identity provider, and a short-lived cookie that ties the answer to this browser.
    async begin() {
      const config = await discover();
      const verifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const target = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri,
        scope: login.scopes,
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: "S256",
        state,
        nonce,
      });
      const pending = sign({ state, nonce, verifier, expires: now() + LOGIN_SECONDS * 1000 });
      return { location: target.href, cookies: [cookie(loginCookie, pending, LOGIN_SECONDS)] };
    },

    // Second step: check the answer of the identity provider and open a session.
    async complete(req, url) {
      const cookies = [cookie(loginCookie, "", 0)];
      const pending = verify(readCookie(req, loginCookie));
      if (!pending) return { ok: false, cookies, message: "The sign-in took too long or started in another browser. Try again." };

      if (url.searchParams.has("error")) {
        log("warn", "the identity provider refused a sign-in", {
          error: String(url.searchParams.get("error")).slice(0, 100),
          description: String(url.searchParams.get("error_description") ?? "").slice(0, 300),
        });
        return { ok: false, cookies, message: "The identity provider refused the sign-in." };
      }

      let claims;
      try {
        const config = await discover();
        const current = new URL(url.pathname + url.search, publicUrl.origin);
        const tokens = await oidc.authorizationCodeGrant(config, current, {
          pkceCodeVerifier: pending.verifier,
          expectedState: pending.state,
          expectedNonce: pending.nonce,
          idTokenExpected: true,
        });
        claims = tokens.claims();
      } catch (error) {
        log("warn", "sign-in failed", { error: error?.code ?? error?.message ?? String(error) });
        return { ok: false, cookies, message: "The sign-in could not be completed. Try again." };
      }

      const subject = String(claims.sub);
      const objectId = typeof claims.oid === "string" ? claims.oid : null;
      const allowed = login.allowedSubjects;
      if (allowed.length > 0 && !allowed.includes(subject) && !(objectId && allowed.includes(objectId))) {
        log("warn", "sign-in refused: subject is not in OIDC_ALLOWED_SUBJECTS", { subject, oid: objectId });
        return { ok: false, cookies, message: "This account has no access to this dashboard." };
      }

      const name = [claims.name, claims.preferred_username, claims.email].find((value) => typeof value === "string" && value) ?? "";
      const token = randomBytes(32).toString("base64url");
      const created = now();
      store.createSession(hash(token), subject, name.slice(0, 200), created, created + login.sessionMs);
      log("info", "signed in", { subject });
      cookies.push(cookie(sessionCookie, token, Math.floor(login.sessionMs / 1000)));
      return { ok: true, cookies };
    },

    session(req) {
      const token = readCookie(req, sessionCookie);
      return token ? store.getSession(hash(token), now()) : null;
    },

    end(req) {
      const token = readCookie(req, sessionCookie);
      if (token) store.deleteSession(hash(token));
      return { cookies: [cookie(sessionCookie, "", 0)] };
    },
  };
}

// The key that signs the sign-in cookie. Made once and kept in the database, so a restart does not break a sign-in.
function loadSigningKey(store) {
  let key = store.getMeta("cookie-key");
  if (!key) {
    key = randomBytes(64).toString("hex");
    store.setMeta("cookie-key", key);
  }
  return Buffer.from(key, "hex");
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

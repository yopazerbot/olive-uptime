// Settings from environment variables. Secrets live here, never in config.yaml.

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOGIN_VARIABLES = ["PUBLIC_URL", "OIDC_ISSUER_URL", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"];

export class SettingsError extends Error {
  constructor(problems) {
    super("Olive Uptime does not start:\n" + problems.map((problem) => "- " + problem).join("\n"));
    this.name = "SettingsError";
    this.problems = problems;
  }
}

export function readSettings(env = process.env) {
  const problems = [];
  const text = (name) => String(env[name] ?? "").trim();

  const port = Number(text("PORT") || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("PORT must be a number between 1 and 65535");

  const loginSwitch = (text("DASHBOARD_LOGIN") || "on").toLowerCase();
  if (loginSwitch !== "on" && loginSwitch !== "off") problems.push('DASHBOARD_LOGIN must be "on" or "off"');

  const publicUrl = text("PUBLIC_URL") ? readUrl("PUBLIC_URL", text("PUBLIC_URL"), problems, { originOnly: true }) : null;

  let login = null;
  if (loginSwitch !== "off") {
    const missing = LOGIN_VARIABLES.filter((name) => !text(name));
    for (const name of missing) problems.push(name + " is not set");
    if (missing.length > 0) {
      problems.push("The dashboard needs a login. DASHBOARD_LOGIN=off runs it without one, open to everyone who can reach the address.");
    }

    const sessionHours = Number(text("SESSION_HOURS") || 8);
    if (!(sessionHours >= 1 && sessionHours <= 720)) problems.push("SESSION_HOURS must be a number between 1 and 720");

    login = {
      issuerUrl: text("OIDC_ISSUER_URL") ? readUrl("OIDC_ISSUER_URL", text("OIDC_ISSUER_URL"), problems) : null,
      clientId: text("OIDC_CLIENT_ID"),
      clientSecret: text("OIDC_CLIENT_SECRET"),
      scopes: text("OIDC_SCOPES") || "openid profile email",
      allowedSubjects: text("OIDC_ALLOWED_SUBJECTS").split(",").map((item) => item.trim()).filter(Boolean),
      providerName: text("OIDC_PROVIDER_NAME"),
      sessionMs: sessionHours * 3600 * 1000,
    };
    if (!login.scopes.split(/\s+/).includes("openid")) problems.push('OIDC_SCOPES must contain "openid"');
  }

  const slackWebhookUrl = text("SLACK_WEBHOOK_URL");
  if (slackWebhookUrl && !slackWebhookUrl.startsWith("https://")) problems.push("SLACK_WEBHOOK_URL must start with https://");

  if (problems.length > 0) throw new SettingsError(problems);

  return {
    port,
    publicUrl,
    login,
    slackWebhookUrl,
    configPath: text("CONFIG_PATH") || "config.yaml",
    dataDir: text("DATA_DIR") || "data",
  };
}

function readUrl(name, value, problems, { originOnly = false } = {}) {
  let url;
  try {
    url = new URL(value);
  } catch {
    problems.push(name + " is not a valid URL");
    return null;
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    problems.push(name + " must start with https://");
    return null;
  }
  if (originOnly && (url.pathname !== "/" || url.search || url.hash)) {
    problems.push(name + " must be an address without a path, such as https://status.example.com");
    return null;
  }
  return url;
}

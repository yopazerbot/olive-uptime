// The two HTML pages. Everything that changes on the dashboard is drawn by public/app.js.

export function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function head(title) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)}</title>
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/app.css">`;
}

function footer(about) {
  return `<footer class="foot">
  <p>Olive Uptime ${escapeHtml(about.version)}. Open source by Olive Security. <a href="${escapeHtml(about.homepage)}" rel="noopener noreferrer">Source code</a></p>
</footer>`;
}

export function signInPage({ title, providerName, message, about }) {
  const button = providerName ? "Sign in with " + providerName : "Sign in";
  return `${head("Sign in: " + title)}
</head>
<body class="signin">
<main class="signin-box">
  <h1>${escapeHtml(title)}</h1>
  ${message ? `<p class="signin-message" role="alert">${escapeHtml(message)}</p>` : ""}
  <p><a class="button" href="/login">${escapeHtml(button)}</a></p>
</main>
${footer(about)}
</body>
</html>
`;
}

export function dashboardPage({ title, userName, loginEnabled, about }) {
  const user = loginEnabled
    ? `<form class="bar-user" method="post" action="/logout">
    ${userName ? `<span class="bar-user-name">${escapeHtml(userName)}</span>` : ""}
    <button class="link" type="submit">Sign out</button>
  </form>`
    : "";
  const open = loginEnabled
    ? ""
    : `<p class="open-notice" role="note">The login is off. Everyone who can reach this address sees this page.</p>`;
  return `${head(title)}
<script src="/assets/app.js" defer></script>
</head>
<body>
<header class="bar">
  <p class="bar-name">${escapeHtml(title)}</p>
  ${user}
</header>
${open}
<main>
  <section class="state" aria-live="polite">
    <h1 id="state-line">Loading the checks.</h1>
    <p id="state-detail"></p>
  </section>
  <section id="attention" class="attention" hidden></section>
  <div class="tools">
    <div id="ranges" class="ranges" role="group" aria-label="Period"></div>
    <ul class="legend" aria-label="How to read the bars">
      <li><span class="swatch swatch-ok"></span>Response time</li>
      <li><span class="swatch swatch-part"></span>Some checks failed</li>
      <li><span class="swatch swatch-down"></span>All checks failed</li>
    </ul>
  </div>
  <div id="groups"></div>
  <section id="incidents" class="incidents"></section>
</main>
${footer(about)}
<div id="tip" class="tip" role="status" hidden></div>
</body>
</html>
`;
}

// Draws the dashboard from /api/status and refreshes it every 30 seconds.
// All text from the server goes into the page as text nodes, never as HTML.

(() => {
  "use strict";

  const RANGES = [
    ["24h", "24 hours"],
    ["7d", "7 days"],
    ["30d", "30 days"],
    ["90d", "90 days"],
  ];
  const STATE_WORDS = { up: "Up", down: "Down", failing: "Last check failed", pending: "No check yet" };
  const REFRESH_MS = 30_000;
  const CELL_WIDTH = 4;
  const STRIP_HEIGHT = 28;
  const SLOW_MS = 3000;
  const SVG = "http://www.w3.org/2000/svg";

  const byId = (id) => document.getElementById(id);
  const openRows = new Set();
  const known = (name) => RANGES.some(([key]) => key === name);
  // The address can name the period and one endpoint to open: /?range=30d#shop_api
  const asked = new URLSearchParams(location.search).get("range");
  let range = known(asked) ? asked : known(stored("range")) ? stored("range") : "24h";
  let linked = decodeURIComponent(location.hash.slice(1));
  if (linked) openRows.add(linked);
  let latest = null;

  const whole = new Intl.NumberFormat();
  const share = new Intl.NumberFormat(undefined, { style: "percent", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  const clockSeconds = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const dayClock = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  function stored(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function remember(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // The choice is kept for this page view only.
    }
  }

  function h(tag, attributes, ...children) {
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes ?? {})) {
      if (value === null || value === undefined || value === false) continue;
      if (name === "class") element.className = value;
      else element.setAttribute(name, value === true ? "" : value);
    }
    element.append(...children.filter((child) => child !== null && child !== undefined && child !== false));
    return element;
  }

  function sameDay(a, b) {
    return new Date(a).toDateString() === new Date(b).toDateString();
  }

  // The time alone for today, the date with the time for other days.
  function when(ms) {
    return sameDay(ms, Date.now()) ? clock.format(ms) : dayClock.format(ms);
  }

  function plural(count, word) {
    return whole.format(count) + " " + word + (count === 1 ? "" : "s");
  }

  function duration(ms) {
    const minutes = Math.round(ms / 60_000);
    if (minutes < 1) return "less than a minute";
    if (minutes < 60) return plural(minutes, "minute");
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return plural(hours, "hour") + (minutes % 60 ? " " + plural(minutes % 60, "minute") : "");
    const days = Math.floor(hours / 24);
    return plural(days, "day") + (hours % 24 ? " " + plural(hours % 24, "hour") : "");
  }

  function every(seconds) {
    return seconds % 60 === 0 ? "Every " + plural(seconds / 60, "minute") : "Every " + plural(seconds, "second");
  }

  function goodShare(checks, failed) {
    if (checks === 0) return "";
    if (failed === 0) return "100%";
    // Rounded down, so one failed check never shows as 100,00%.
    return share.format(Math.floor(((checks - failed) / checks) * 10_000) / 10_000);
  }

  function rangeLabel(name) {
    return RANGES.find(([key]) => key === name)[1];
  }

  async function getJson(path) {
    const response = await fetch(path, { credentials: "same-origin", cache: "no-store" });
    if (response.status === 401) {
      location.assign("/signin");
      throw new Error("signed out");
    }
    if (!response.ok) throw new Error("HTTP " + response.status);
    return response.json();
  }

  // State sentence

  function renderState(data) {
    const { total, up, down, failing, pending } = data.summary;
    const line = byId("state-line");
    let sentence;
    if (pending === total) sentence = "Waiting for the first checks.";
    else if (down > 0) sentence = down + " of " + plural(total, "endpoint") + (down === 1 ? " does" : " do") + " not answer as expected.";
    else if (failing > 0) sentence = failing + " of " + plural(total, "endpoint") + " failed the last check.";
    else if (up === total) sentence = total === 1 ? "The endpoint answers as expected." : "All " + total + " endpoints answer as expected.";
    else sentence = up + " of " + plural(total, "endpoint") + " checked. All answer as expected.";
    line.textContent = sentence;
    line.className = down > 0 ? "is-down" : "";

    const parts = ["Updated at " + clockSeconds.format(data.at) + "."];
    if (down > 0 && failing > 0) parts.push(plural(failing, "more endpoint") + " failed the last check.");
    byId("state-detail").textContent = parts.join(" ");
    document.title = (down > 0 ? "(" + down + " down) " : "") + data.title;
  }

  function renderAttention(data) {
    const items = [];
    for (const group of data.groups) {
      for (const endpoint of group.endpoints) {
        if (endpoint.state !== "down" && endpoint.state !== "failing") continue;
        items.push(h("li", null, h("strong", null, endpoint.name), " (" + group.name + "). " + stateNote(endpoint)));
      }
    }
    const box = byId("attention");
    box.hidden = items.length === 0;
    box.replaceChildren(h("ul", null, ...items));
  }

  function stateNote(endpoint) {
    if (endpoint.state === "down") {
      return "Down since " + when(endpoint.since) + ", " + duration(Date.now() - endpoint.since) + ". " + sentence(endpoint.problem);
    }
    if (endpoint.state === "failing") {
      const count = endpoint.alarm ? endpoint.failures + " of " + endpoint.alarmAfter + " failed checks before the alarm. " : "Last check failed. ";
      return count + sentence(endpoint.problem);
    }
    if (endpoint.state === "pending") return "No check yet.";
    return "";
  }

  function sentence(text) {
    if (!text) return "";
    return text.charAt(0).toUpperCase() + text.slice(1) + ".";
  }

  // Period switch

  function renderRanges() {
    byId("ranges").replaceChildren(
      ...RANGES.map(([name, label]) => {
        const button = h("button", { type: "button", "aria-pressed": String(name === range) }, label);
        button.addEventListener("click", () => {
          range = name;
          remember("range", name);
          renderRanges();
          refresh();
        });
        return button;
      }),
    );
  }

  // Rows

  function renderGroups(data) {
    const head = h(
      "div",
      { class: "row row-head", "aria-hidden": "true" },
      h("span", null, "Endpoint"),
      h("span", null, "Last " + rangeLabel(data.range.name)),
      h("span", { class: "num" }, "Good checks"),
      h("span", { class: "num col-ms" }, "Response"),
      h("span", { class: "num col-cert" }, "Certificate"),
    );
    const groups = data.groups.map((group) =>
      h("section", { class: "group" }, h("h2", null, group.name), ...group.endpoints.map((endpoint) => row(endpoint, data.range))),
    );
    byId("groups").replaceChildren(head, ...groups);
  }

  function row(endpoint, rangeInfo) {
    const note = endpoint.state === "up" ? "" : stateNote(endpoint);
    const certificate = endpoint.certDays === null ? "" : plural(endpoint.certDays, "day");
    const summary = h(
      "summary",
      { class: "row" },
      h(
        "span",
        { class: "name" },
        h("span", { class: "mark mark-" + endpoint.state, role: "img", "aria-label": STATE_WORDS[endpoint.state] }),
        h("span", { class: "name-text" }, endpoint.name, note && h("small", null, note)),
      ),
      strip(endpoint, rangeInfo),
      h("span", { class: "num" }, goodShare(endpoint.checks, endpoint.failed)),
      h("span", { class: "num col-ms" }, endpoint.averageMs === null ? "" : whole.format(endpoint.averageMs) + " ms"),
      h("span", { class: "num col-cert" + (endpoint.certDays !== null && endpoint.certDays < 14 ? " is-warning" : "") }, certificate),
    );
    const panel = h("div", { class: "panel" });
    const details = h("details", { class: "endpoint endpoint-" + endpoint.state, id: endpoint.key }, summary, panel);
    if (openRows.has(endpoint.key)) {
      details.open = true;
      loadDetail(endpoint.key, panel);
    }
    details.addEventListener("toggle", () => {
      if (details.open) {
        openRows.add(endpoint.key);
        loadDetail(endpoint.key, panel);
      } else {
        openRows.delete(endpoint.key);
      }
    });
    return details;
  }

  // One bar per cell. The height shows the response time; a period with failed checks fills the full height.

  function barHeight(ms) {
    const scaled = Math.min(1, Math.log(1 + ms / 40) / Math.log(1 + SLOW_MS / 40));
    return 3 + (STRIP_HEIGHT - 6) * scaled;
  }

  function strip(endpoint, rangeInfo) {
    const svg = document.createElementNS(SVG, "svg");
    svg.setAttribute("class", "strip");
    svg.setAttribute("viewBox", "0 0 " + rangeInfo.cells * CELL_WIDTH + " " + STRIP_HEIGHT);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("role", "img");
    svg.setAttribute(
      "aria-label",
      endpoint.checks === 0
        ? "No checks in the last " + rangeLabel(rangeInfo.name)
        : "Last " + rangeLabel(rangeInfo.name) + ": " + plural(endpoint.checks, "check") + ", " + whole.format(endpoint.failed) + " failed",
    );

    endpoint.cells.forEach((cell, index) => {
      let height = 1;
      let kind = "cell-none";
      if (cell && cell[1] > 0) {
        height = STRIP_HEIGHT;
        kind = cell[1] === cell[0] ? "cell-down" : "cell-part";
      } else if (cell) {
        height = barHeight(cell[2]);
        kind = "cell-ok";
      }
      const bar = document.createElementNS(SVG, "rect");
      bar.setAttribute("x", index * CELL_WIDTH);
      bar.setAttribute("y", STRIP_HEIGHT - height);
      bar.setAttribute("width", CELL_WIDTH - 1);
      bar.setAttribute("height", height);
      bar.setAttribute("class", kind);
      svg.append(bar);
    });

    svg.addEventListener("pointermove", (event) => showTip(event, svg, endpoint, rangeInfo));
    svg.addEventListener("pointerleave", hideTip);
    return svg;
  }

  function showTip(event, svg, endpoint, rangeInfo) {
    const box = svg.getBoundingClientRect();
    const index = Math.min(rangeInfo.cells - 1, Math.max(0, Math.floor(((event.clientX - box.left) / box.width) * rangeInfo.cells)));
    const start = rangeInfo.start + index * rangeInfo.cellSeconds * 1000;
    const end = start + rangeInfo.cellSeconds * 1000;
    const cell = endpoint.cells[index];
    const span = dayClock.format(start) + " to " + (sameDay(start, end) ? clock.format(end) : dayClock.format(end));
    let text = span + ". No checks.";
    if (cell) {
      text = span + ". " + plural(cell[0], "check") + ", " + whole.format(cell[1]) + " failed.";
      if (cell[2] !== null) text += " " + whole.format(cell[2]) + " ms on average.";
    }

    const tip = byId("tip");
    tip.textContent = text;
    tip.hidden = false;
    const width = tip.offsetWidth;
    tip.style.left = Math.max(8, Math.min(window.innerWidth - width - 8, event.clientX - width / 2)) + "px";
    tip.style.top = Math.max(8, box.top - tip.offsetHeight - 6) + "px";
  }

  function hideTip() {
    byId("tip").hidden = true;
  }

  // Details of one endpoint

  async function loadDetail(key, panel) {
    if (panel.dataset.state) return;
    panel.dataset.state = "loading";
    panel.replaceChildren(h("p", { class: "muted" }, "Loading the details."));
    try {
      const detail = await getJson("/api/endpoints/" + encodeURIComponent(key));
      panel.replaceChildren(facts(detail), recentChecks(detail));
      panel.dataset.state = "loaded";
    } catch {
      panel.replaceChildren(h("p", { class: "muted" }, "The details could not be loaded."));
      delete panel.dataset.state;
    }
  }

  function facts(detail) {
    const linkable = /^https?:\/\//.test(detail.url) && !detail.url.includes("${");
    const address = linkable ? h("a", { href: detail.url, target: "_blank", rel: "noopener noreferrer" }, detail.url) : detail.url;
    const alarm = detail.alarm
      ? "Slack message after " + plural(detail.alarmAfter, "failed check") + " in a row"
      : "No Slack message. This endpoint is on the dashboard only.";
    const list = h(
      "dl",
      null,
      h("dt", null, "Address"),
      h("dd", null, address),
      h("dt", null, "Expected"),
      h("dd", null, h("ul", null, ...detail.expects.map((line) => h("li", null, line)))),
      h("dt", null, "Checked"),
      h("dd", null, every(detail.intervalSeconds)),
      h("dt", null, "Alarm"),
      h("dd", null, alarm),
    );
    if (detail.incidents.length > 0) {
      list.append(
        h("dt", null, "Incidents"),
        h("dd", null, h("ul", null, ...detail.incidents.map((incident) => h("li", null, incidentLine(incident))))),
      );
    }
    return list;
  }

  function incidentLine(incident) {
    const length = incident.endedAt === null ? "not ended" : duration(incident.endedAt - incident.startedAt);
    return dayClock.format(incident.startedAt) + ", " + length + ". " + sentence(incident.problem);
  }

  function recentChecks(detail) {
    if (detail.checks.length === 0) return h("p", { class: "muted" }, "No check yet.");
    const rows = detail.checks.map((check) =>
      h(
        "tr",
        null,
        h("td", null, sameDay(check.at, Date.now()) ? clockSeconds.format(check.at) : dayClock.format(check.at)),
        h("td", { class: check.ok ? null : "is-failed" }, check.ok ? "HTTP " + check.status : sentence(check.problem)),
        h("td", { class: "num" }, whole.format(check.ms) + " ms"),
      ),
    );
    return h(
      "div",
      null,
      h("h3", null, "Last " + plural(detail.checks.length, "check")),
      h(
        "table",
        null,
        h("thead", null, h("tr", null, h("th", null, "Time"), h("th", null, "Answer"), h("th", { class: "num" }, "Response"))),
        h("tbody", null, ...rows),
      ),
    );
  }

  // Incidents of all endpoints

  function renderIncidents(data) {
    const label = "the last " + rangeLabel(data.range.name);
    const box = byId("incidents");
    if (data.incidents.length === 0) {
      box.replaceChildren(h("h2", null, "Incidents"), h("p", null, "No incidents in " + label + "."));
      return;
    }
    const rows = data.incidents.map((incident) =>
      h(
        "tr",
        null,
        h("td", null, dayClock.format(incident.startedAt)),
        h("td", null, incident.name + " (" + incident.group + ")"),
        h("td", null, incident.endedAt === null ? "Not ended" : duration(incident.endedAt - incident.startedAt)),
        h("td", null, sentence(incident.problem)),
      ),
    );
    box.replaceChildren(
      h("h2", null, "Incidents in " + label),
      h(
        "table",
        null,
        h("thead", null, h("tr", null, h("th", null, "Started"), h("th", null, "Endpoint"), h("th", null, "Duration"), h("th", null, "Reason"))),
        h("tbody", null, ...rows),
      ),
    );
  }

  // Refresh

  async function refresh() {
    try {
      const data = await getJson("/api/status?range=" + encodeURIComponent(range));
      latest = data;
      hideTip();
      renderState(data);
      renderAttention(data);
      renderGroups(data);
      renderIncidents(data);
      if (linked) {
        document.getElementById(linked)?.scrollIntoView({ block: "center" });
        linked = "";
      }
    } catch (error) {
      if (error.message === "signed out") return;
      const since = latest ? " The page shows the state of " + clockSeconds.format(latest.at) + "." : "";
      byId("state-detail").textContent = "The monitor does not answer this page." + since;
    }
  }

  renderRanges();
  refresh();
  setInterval(() => {
    if (!document.hidden) refresh();
  }, REFRESH_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
  });
})();

// Storage in one SQLite file, through the SQLite module that ships with Node.js.
//
// checks     every check of the last 48 hours
// slots      totals per endpoint per 15 minutes, kept for history-days
// states     the current run of failures or successes per endpoint
// incidents  each period in which an endpoint was down
// sessions   dashboard sessions (the SHA-512 of the cookie value, never the value itself)

import { DatabaseSync } from "node:sqlite";

export const SLOT_SECONDS = 900;
const CHECK_KEEP_MS = 48 * 3600 * 1000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS checks (
  endpoint TEXT NOT NULL,
  at INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  status INTEGER,
  duration_ms INTEGER NOT NULL,
  problem TEXT,
  PRIMARY KEY (endpoint, at)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS slots (
  endpoint TEXT NOT NULL,
  slot INTEGER NOT NULL,
  checks INTEGER NOT NULL,
  failures INTEGER NOT NULL,
  ok_ms_sum INTEGER NOT NULL,
  PRIMARY KEY (endpoint, slot)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS states (
  endpoint TEXT PRIMARY KEY,
  failures INTEGER NOT NULL,
  successes INTEGER NOT NULL,
  failing_since INTEGER,
  incident_id INTEGER,
  last_at INTEGER,
  last_ok INTEGER,
  last_status INTEGER,
  last_ms INTEGER,
  last_problem TEXT,
  cert_days INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS incidents (
  id INTEGER PRIMARY KEY,
  endpoint TEXT NOT NULL,
  name TEXT NOT NULL,
  grp TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  problem TEXT NOT NULL,
  down_notified INTEGER NOT NULL DEFAULT 0,
  up_notified INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS incidents_by_endpoint ON incidents (endpoint, started_at);

CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
`;

export function openStore(path) {
  const db = new DatabaseSync(path);
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(SCHEMA);

  const sql = {
    insertCheck: db.prepare("INSERT OR REPLACE INTO checks (endpoint, at, ok, status, duration_ms, problem) VALUES (?, ?, ?, ?, ?, ?)"),
    addToSlot: db.prepare(`
      INSERT INTO slots (endpoint, slot, checks, failures, ok_ms_sum) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (endpoint, slot) DO UPDATE SET
        checks = checks + excluded.checks,
        failures = failures + excluded.failures,
        ok_ms_sum = ok_ms_sum + excluded.ok_ms_sum`),
    recentChecks: db.prepare("SELECT at, ok, status, duration_ms AS ms, problem FROM checks WHERE endpoint = ? ORDER BY at DESC LIMIT ?"),
    cells: db.prepare(`
      SELECT endpoint, (slot - ?) / ? AS cell, SUM(checks) AS checks, SUM(failures) AS failures, SUM(ok_ms_sum) AS ok_ms
      FROM slots WHERE slot >= ? AND slot < ? GROUP BY endpoint, cell`),

    getState: db.prepare("SELECT * FROM states WHERE endpoint = ?"),
    allStates: db.prepare("SELECT * FROM states"),
    saveState: db.prepare(`
      INSERT OR REPLACE INTO states
        (endpoint, failures, successes, failing_since, incident_id, last_at, last_ok, last_status, last_ms, last_problem, cert_days)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    deleteState: db.prepare("DELETE FROM states WHERE endpoint = ?"),

    openIncident: db.prepare(`
      INSERT INTO incidents (endpoint, name, grp, started_at, problem, down_notified, up_notified)
      VALUES (?, ?, ?, ?, ?, ?, ?)`),
    closeIncident: db.prepare("UPDATE incidents SET ended_at = ? WHERE id = ? AND ended_at IS NULL"),
    closeSilently: db.prepare("UPDATE incidents SET ended_at = ?, down_notified = 1, up_notified = 1 WHERE endpoint = ? AND ended_at IS NULL"),
    markNotified: db.prepare("UPDATE incidents SET down_notified = ?, up_notified = ? WHERE id = ?"),
    pending: db.prepare(`
      SELECT * FROM incidents
      WHERE endpoint = ? AND (down_notified = 0 OR (ended_at IS NOT NULL AND up_notified = 0))
      ORDER BY started_at`),
    incidents: db.prepare("SELECT * FROM incidents WHERE started_at >= ? OR ended_at IS NULL OR ended_at >= ? ORDER BY started_at DESC LIMIT ?"),
    incidentsOf: db.prepare("SELECT * FROM incidents WHERE endpoint = ? ORDER BY started_at DESC LIMIT ?"),
    openEndpoints: db.prepare("SELECT DISTINCT endpoint FROM incidents WHERE ended_at IS NULL"),

    getMeta: db.prepare("SELECT value FROM meta WHERE key = ?"),
    setMeta: db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)"),

    createSession: db.prepare("INSERT INTO sessions (id_hash, subject, name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)"),
    getSession: db.prepare("SELECT subject, name, expires_at FROM sessions WHERE id_hash = ?"),
    deleteSession: db.prepare("DELETE FROM sessions WHERE id_hash = ?"),

    pruneChecks: db.prepare("DELETE FROM checks WHERE at < ?"),
    pruneSlots: db.prepare("DELETE FROM slots WHERE slot < ?"),
    pruneIncidents: db.prepare("DELETE FROM incidents WHERE ended_at IS NOT NULL AND ended_at < ?"),
    pruneSessions: db.prepare("DELETE FROM sessions WHERE expires_at < ?"),
  };

  function transaction(work) {
    db.exec("BEGIN");
    try {
      const value = work();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  const incident = (row) => ({
    id: row.id,
    endpoint: row.endpoint,
    name: row.name,
    group: row.grp,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    problem: row.problem,
    downNotified: row.down_notified === 1,
    upNotified: row.up_notified === 1,
  });

  const state = (row) => ({
    failures: row.failures,
    successes: row.successes,
    failingSince: row.failing_since,
    incidentId: row.incident_id,
    lastAt: row.last_at,
    lastOk: row.last_ok === null ? null : row.last_ok === 1,
    lastStatus: row.last_status,
    lastMs: row.last_ms,
    lastProblem: row.last_problem,
    certDays: row.cert_days,
  });

  return {
    // One check result, with the new state of its endpoint, in one transaction.
    recordCheck(key, result, problem, next) {
      transaction(() => {
        sql.insertCheck.run(key, result.at, result.ok ? 1 : 0, result.status, result.durationMs, problem);
        const slot = Math.floor(result.at / 1000 / SLOT_SECONDS) * SLOT_SECONDS;
        sql.addToSlot.run(key, slot, 1, result.ok ? 0 : 1, result.ok ? result.durationMs : 0);
        sql.saveState.run(
          key, next.failures, next.successes, next.failingSince, next.incidentId,
          result.at, result.ok ? 1 : 0, result.status, result.durationMs, problem, result.certDays,
        );
      });
    },

    // Totals for a slot that is not built from single checks (used by the demo and the tests).
    addToSlot(key, slot, checks, failures, okMsSum) {
      sql.addToSlot.run(key, slot, checks, failures, okMsSum);
    },

    recentChecks(key, limit) {
      return sql.recentChecks.all(key, limit).map((row) => ({ ...row, ok: row.ok === 1 }));
    },

    // Per endpoint a list of cells. A cell is 0 (no checks) or [checks, failures, average ms of the good checks].
    cells(start, end, cellSeconds) {
      const count = Math.round((end - start) / cellSeconds);
      const byEndpoint = new Map();
      for (const row of sql.cells.all(start, cellSeconds, start, end)) {
        if (!byEndpoint.has(row.endpoint)) byEndpoint.set(row.endpoint, new Array(count).fill(0));
        const good = row.checks - row.failures;
        byEndpoint.get(row.endpoint)[row.cell] = [row.checks, row.failures, good > 0 ? Math.round(row.ok_ms / good) : null];
      }
      return byEndpoint;
    },

    getState(key) {
      const row = sql.getState.get(key);
      return row ? state(row) : null;
    },

    states() {
      return new Map(sql.allStates.all().map((row) => [row.endpoint, state(row)]));
    },

    openIncident({ endpoint, name, group, startedAt, problem, silent }) {
      const flag = silent ? 1 : 0;
      return Number(sql.openIncident.run(endpoint, name, group, startedAt, problem, flag, flag).lastInsertRowid);
    },

    closeIncident(id, endedAt) {
      sql.closeIncident.run(endedAt, id);
    },

    markNotified(id, { down, up }) {
      sql.markNotified.run(down ? 1 : 0, up ? 1 : 0, id);
    },

    pendingNotifications(key) {
      return sql.pending.all(key).map(incident);
    },

    incidents(since, limit) {
      return sql.incidents.all(since, since, limit).map(incident);
    },

    incidentsOf(key, limit) {
      return sql.incidentsOf.all(key, limit).map(incident);
    },

    // Endpoints that left config.yaml: close their open incidents without a message and drop their state.
    forgetEndpointsExcept(keys, now) {
      const known = new Set(keys);
      transaction(() => {
        for (const { endpoint } of sql.openEndpoints.all()) {
          if (!known.has(endpoint)) sql.closeSilently.run(now, endpoint);
        }
        for (const { endpoint } of sql.allStates.all()) {
          if (!known.has(endpoint)) sql.deleteState.run(endpoint);
        }
      });
    },

    getMeta(key) {
      return sql.getMeta.get(key)?.value ?? null;
    },

    setMeta(key, value) {
      sql.setMeta.run(key, value);
    },

    createSession(idHash, subject, name, now, expiresAt) {
      sql.createSession.run(idHash, subject, name, now, expiresAt);
    },

    getSession(idHash, now) {
      const row = sql.getSession.get(idHash);
      if (!row || row.expires_at <= now) return null;
      return { subject: row.subject, name: row.name };
    },

    deleteSession(idHash) {
      sql.deleteSession.run(idHash);
    },

    prune(now, historyDays) {
      const historyStart = now - historyDays * 86_400_000;
      sql.pruneChecks.run(now - CHECK_KEEP_MS);
      sql.pruneSlots.run(Math.floor(historyStart / 1000));
      sql.pruneIncidents.run(historyStart);
      sql.pruneSessions.run(now);
    },

    // True when the file can be written.
    writable() {
      try {
        sql.setMeta.run("heartbeat", String(Date.now()));
        return true;
      } catch {
        return false;
      }
    },

    close() {
      db.close();
    },
  };
}

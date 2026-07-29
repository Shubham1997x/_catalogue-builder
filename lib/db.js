const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");

// Deliberately outside WORK_ROOT so it's never swept up by an rsync/tar of a
// client folder, and outside the template/builder dirs so a `git init` there
// never picks up app secrets.
const DB_DIR = process.env.CATALOGUE_BUILDER_DB_DIR || path.join(process.env.HOME || "/root", ".catalogue-builder");
const DB_PATH = path.join(DB_DIR, "builder.sqlite");

fs.mkdirSync(DB_DIR, { recursive: true });
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS clients (
    slug TEXT PRIMARY KEY,
    client_name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_opened_at TEXT,
    last_deploy_url TEXT,
    last_deploy_at TEXT,
    last_deploy_duration_ms INTEGER,
    first_deploy_at TEXT
  );
  CREATE TABLE IF NOT EXISTS app_config (
    key TEXT PRIMARY KEY,
    value TEXT
  );
  CREATE TABLE IF NOT EXISTS users (
    username TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS auth_tokens (
    token TEXT PRIMARY KEY,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
`);

// auth_tokens predates the named-accounts model on any install that already
// existed — CREATE TABLE IF NOT EXISTS above doesn't add columns to a table
// that's already there, so add it explicitly. Old tokens (from the
// single-shared-password era) have no meaningful username to attach, so they
// were logged out along with everyone else when this shipped — clear them.
(function migrateAuthTokensUsernameColumn() {
  const columns = db.prepare("PRAGMA table_info(auth_tokens)").all().map((c) => c.name);
  if (columns.includes("username")) return;
  db.exec("DELETE FROM auth_tokens");
  db.exec("ALTER TABLE auth_tokens ADD COLUMN username TEXT NOT NULL DEFAULT ''");
})();

// Migrate an older single-shared-password install (app_config.password_hash)
// into a named "admin" user, once, so whoever already completed onboarding
// doesn't have to redo it after this upgrade.
(function migrateSharedPasswordToUsers() {
  const userCount = db.prepare("SELECT COUNT(*) AS n FROM users").get().n;
  if (userCount > 0) return;
  const row = db.prepare("SELECT value FROM app_config WHERE key = 'password_hash'").get();
  if (!row || !row.value) return;
  db.prepare("INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)").run(
    "admin",
    row.value,
    new Date().toISOString()
  );
  db.prepare("DELETE FROM app_config WHERE key = 'password_hash'").run();
})();

try {
  fs.chmodSync(DB_PATH, 0o600);
} catch {
  // best-effort — not fatal if the filesystem doesn't support it
}

const CLIENT_COLUMNS = [
  "client_name",
  "created_at",
  "last_opened_at",
  "last_deploy_url",
  "last_deploy_at",
  "last_deploy_duration_ms",
  "first_deploy_at",
];

// camelCase <-> snake_case at the boundary so every other module keeps using
// the same field names sessions.json already used (clientName, createdAt, ...).
const CAMEL_TO_SNAKE = {
  clientName: "client_name",
  createdAt: "created_at",
  lastOpenedAt: "last_opened_at",
  lastDeployUrl: "last_deploy_url",
  lastDeployAt: "last_deploy_at",
  lastDeployDurationMs: "last_deploy_duration_ms",
  firstDeployAt: "first_deploy_at",
};

function rowToCamel(row) {
  if (!row) return row;
  return {
    slug: row.slug,
    clientName: row.client_name,
    createdAt: row.created_at,
    lastOpenedAt: row.last_opened_at,
    lastDeployUrl: row.last_deploy_url,
    lastDeployAt: row.last_deploy_at,
    lastDeployDurationMs: row.last_deploy_duration_ms,
    firstDeployAt: row.first_deploy_at,
  };
}

function listClients() {
  const rows = db.prepare("SELECT * FROM clients").all();
  return rows.map(rowToCamel);
}

function getClient(slug) {
  return rowToCamel(db.prepare("SELECT * FROM clients WHERE slug = ?").get(slug));
}

// Mirrors the old upsertSession(slug, patch): partial patch merges onto
// whatever's already stored (or sensible defaults for a brand-new row).
function upsertClient(slug, patch) {
  const existing = db.prepare("SELECT * FROM clients WHERE slug = ?").get(slug);
  const now = new Date().toISOString();
  const merged = existing
    ? { ...existing }
    : {
        slug,
        client_name: slug,
        created_at: now,
        last_opened_at: null,
        last_deploy_url: null,
        last_deploy_at: null,
        last_deploy_duration_ms: null,
        first_deploy_at: null,
      };
  for (const [camelKey, value] of Object.entries(patch || {})) {
    const snakeKey = CAMEL_TO_SNAKE[camelKey];
    if (snakeKey) merged[snakeKey] = value;
  }
  db.prepare(
    `INSERT INTO clients (slug, ${CLIENT_COLUMNS.join(", ")})
     VALUES (@slug, ${CLIENT_COLUMNS.map((c) => "@" + c).join(", ")})
     ON CONFLICT(slug) DO UPDATE SET ${CLIENT_COLUMNS.map((c) => `${c} = excluded.${c}`).join(", ")}`
  ).run(merged);
  return rowToCamel(db.prepare("SELECT * FROM clients WHERE slug = ?").get(slug));
}

function getConfig(key) {
  const row = db.prepare("SELECT value FROM app_config WHERE key = ?").get(key);
  return row ? row.value : null;
}

function setConfig(key, value) {
  db.prepare(
    "INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(key, value);
}

function isOnboarded() {
  return db.prepare("SELECT COUNT(*) AS n FROM users").get().n > 0;
}

function getWorkRoot() {
  return getConfig("work_root") || "/root";
}

function createUser(username, passwordHash) {
  db.prepare("INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)").run(
    username,
    passwordHash,
    new Date().toISOString()
  );
}

function getUser(username) {
  return db.prepare("SELECT * FROM users WHERE username = ?").get(username);
}

function listUsernames() {
  return db.prepare("SELECT username FROM users ORDER BY created_at").all().map((r) => r.username);
}

function createAuthToken(token, username, ttlMs) {
  const now = new Date();
  const expires = new Date(now.getTime() + ttlMs);
  db.prepare("INSERT INTO auth_tokens (token, username, created_at, expires_at) VALUES (?, ?, ?, ?)").run(
    token,
    username,
    now.toISOString(),
    expires.toISOString()
  );
}

// Returns the owning username, or null if the token is missing/expired.
function getTokenUsername(token) {
  const row = db.prepare("SELECT username, expires_at FROM auth_tokens WHERE token = ?").get(token);
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare("DELETE FROM auth_tokens WHERE token = ?").run(token);
    return null;
  }
  return row.username;
}

function revokeToken(token) {
  db.prepare("DELETE FROM auth_tokens WHERE token = ?").run(token);
}

// One-time, idempotent: only runs if sessions.json is still present AND the
// clients table is empty, so a deliberate `DELETE FROM clients` for testing
// doesn't re-trigger an import from a stale file. Renames (not deletes) the
// source file afterward as an audit trail.
function migrateSessionsJsonIfPresent(sessionsFilePath) {
  if (!fs.existsSync(sessionsFilePath)) return;
  const count = db.prepare("SELECT COUNT(*) AS n FROM clients").get().n;
  if (count > 0) return;

  let list;
  try {
    list = JSON.parse(fs.readFileSync(sessionsFilePath, "utf8"));
  } catch {
    return;
  }
  if (!Array.isArray(list)) return;

  const insertMany = db.transaction((entries) => {
    for (const entry of entries) {
      if (!entry || !entry.slug) continue;
      upsertClient(entry.slug, entry);
    }
  });
  insertMany(list);

  try {
    fs.renameSync(sessionsFilePath, sessionsFilePath + ".migrated");
  } catch {
    // non-fatal — data is already in SQLite either way
  }
}

module.exports = {
  listClients,
  getClient,
  upsertClient,
  getConfig,
  setConfig,
  isOnboarded,
  getWorkRoot,
  createUser,
  getUser,
  listUsernames,
  createAuthToken,
  getTokenUsername,
  revokeToken,
  migrateSessionsJsonIfPresent,
  DB_PATH,
};

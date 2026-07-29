const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { execFile, execFileSync } = require("child_process");
const { WebSocketServer } = require("ws");
const pty = require("node-pty");
const { slugify } = require("./lib/slug");
const { deploy } = require("./lib/deploy");
const db = require("./lib/db");
const auth = require("./lib/auth");
const { detectListeningPorts, killProcessTree, collectDescendants } = require("./lib/port-detect");

const PORT = process.env.CATALOGUE_BUILDER_PORT || 4790;
const SESSIONS_FILE = path.join(__dirname, "sessions.json");

// Reserved pseudo-slug for the template-editor session (see §7 of the plan) —
// resolves to TEMPLATE_DIR instead of WORK_ROOT/<slug>. Never valid as a
// client slug so a real client can't collide with it.
const TEMPLATE_SLUG = "_template";

db.migrateSessionsJsonIfPresent(SESSIONS_FILE);

function workRoot() {
  return db.getWorkRoot();
}
function templateDir() {
  return path.join(workRoot(), "_template-catalogue");
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  return Object.fromEntries(
    header.split(";").map((p) => p.trim()).filter(Boolean).map((p) => {
      const i = p.indexOf("=");
      return [decodeURIComponent(p.slice(0, i)), decodeURIComponent(p.slice(i + 1))];
    })
  );
}

// Returns the logged-in username, or null. Kept as a single source of truth
// so both HTTP routes and the upgrade handler resolve identity the same way.
function authedUsername(req) {
  const token = parseCookies(req).cb_token;
  return auth.isAuthed(token);
}
function isAuthed(req) {
  return !!authedUsername(req);
}

// Per-user Claude Code config directories, so each named account's own
// `claude login` session (and Anthropic account) stays isolated from every
// other account's, even though all pty processes run as the same OS user.
const CLAUDE_USERS_DIR = path.join(process.env.HOME || "/root", ".claude-users");
// Skills (like /new-catalogue) live in the shared, machine-wide Claude config
// (installed once, not per-user) — isolating credentials per user must not
// also hide these, or every account but the one they happened to be copied
// under sees "Unknown command". Synced into each user's own config dir below.
const SHARED_CLAUDE_SKILLS_DIR = path.join(process.env.HOME || "/root", ".claude", "skills");
function claudeConfigDirFor(username) {
  const dir = path.join(CLAUDE_USERS_DIR, username);
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(SHARED_CLAUDE_SKILLS_DIR)) {
    try {
      fs.cpSync(SHARED_CLAUDE_SKILLS_DIR, path.join(dir, "skills"), { recursive: true, force: true });
    } catch {
      // best-effort — a stale/missing copy here just means that user falls
      // back to whatever they already had, not a hard failure to spawn
    }
  }
  return dir;
}

// Slugs only ever come from slugify() (see lib/slug.js), which only emits
// lowercase alphanumerics and hyphens. Anything else arriving via a query
// param (the /pty and /deploy-ws WebSocket endpoints take slug straight from
// the URL) is untrusted input and must be rejected before it reaches
// path.join(WORK_ROOT, slug) — otherwise `../../whatever` escapes WORK_ROOT.
function isSafeSlug(slug) {
  return typeof slug === "string" && /^[a-z0-9-]+$/.test(slug);
}

const app = express();
app.use(express.json());

// --- Onboarding gate: runs before the login gate. Until setup is complete,
// only the setup page/API and static assets are reachable. ---
app.use((req, res, next) => {
  if (db.isOnboarded()) {
    next();
    return;
  }
  if (
    req.path === "/api/setup" ||
    req.path === "/setup.html" ||
    req.path === "/style.css" ||
    req.path.startsWith("/vendor/")
  ) {
    next();
    return;
  }
  if (req.path.startsWith("/api/")) {
    res.status(403).json({ error: "Setup required", setupRequired: true });
    return;
  }
  res.redirect("/setup.html");
});

function isSafeUsername(name) {
  return typeof name === "string" && /^[a-z0-9._-]{2,32}$/i.test(name);
}

app.post("/api/setup", (req, res) => {
  if (db.isOnboarded()) {
    res.status(400).json({ error: "Setup has already been completed." });
    return;
  }
  const { username, password, workRoot: requestedWorkRoot } = req.body || {};
  if (!isSafeUsername(username)) {
    res.status(400).json({ error: "Username must be 2-32 letters/numbers/./_/-." });
    return;
  }
  if (!password || password.length < 8) {
    res.status(400).json({ error: "Password must be at least 8 characters." });
    return;
  }
  db.createUser(username, auth.hashPassword(password));
  db.setConfig("work_root", (requestedWorkRoot || "").trim() || "/root");
  res.json({ ok: true });
});

app.post("/api/login", (req, res) => {
  const { username, password } = req.body || {};
  const token = auth.login(username, password);
  if (!token) {
    res.status(401).json({ error: "Wrong username or password" });
    return;
  }
  res.setHeader("Set-Cookie", `cb_token=${token}; HttpOnly; Path=/; Max-Age=${auth.TOKEN_TTL_MS / 1000}; SameSite=Lax`);
  res.json({ ok: true });
});

// Adding teammates requires being logged in already — this is the only gate
// on who can create a named account, same trust boundary the old single
// shared password had (anyone who's in can let more people in).
app.post("/api/users", (req, res) => {
  const requester = authedUsername(req);
  if (!requester) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }
  const { username, password } = req.body || {};
  if (!isSafeUsername(username)) {
    res.status(400).json({ error: "Username must be 2-32 letters/numbers/./_/-." });
    return;
  }
  if (!password || password.length < 8) {
    res.status(400).json({ error: "Password must be at least 8 characters." });
    return;
  }
  if (db.getUser(username)) {
    res.status(409).json({ error: "That username is already taken." });
    return;
  }
  db.createUser(username, auth.hashPassword(password));
  res.json({ ok: true });
});

app.get("/api/users", (req, res) => {
  if (!authedUsername(req)) {
    res.status(401).json({ error: "Not authenticated" });
    return;
  }
  res.json({ usernames: db.listUsernames() });
});

app.post("/api/logout", (req, res) => {
  const token = parseCookies(req).cb_token;
  if (token) db.revokeToken(token);
  res.setHeader("Set-Cookie", "cb_token=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax");
  res.json({ ok: true });
});

app.use((req, res, next) => {
  if (
    req.path === "/api/login" ||
    req.path === "/login.html" ||
    req.path === "/style.css" ||
    req.path === "/api/setup" ||
    req.path === "/setup.html"
  ) {
    next();
    return;
  }
  if (!isAuthed(req)) {
    if (req.path.startsWith("/api/")) {
      res.status(401).json({ error: "Not authenticated" });
      return;
    }
    res.redirect("/login.html");
    return;
  }
  next();
});

// This app's own JS/CSS/HTML change frequently during active development —
// no-store keeps the browser from silently running a stale mix of them
// against each other after an edit.
app.use(express.static(path.join(__dirname, "public"), { cacheControl: false, setHeaders: (res) => res.setHeader("Cache-Control", "no-store") }));
app.use("/vendor/xterm", express.static(path.join(__dirname, "node_modules", "@xterm", "xterm")));
app.use("/vendor/xterm-addon-fit", express.static(path.join(__dirname, "node_modules", "@xterm", "addon-fit")));

app.get("/api/sessions", (req, res) => {
  const list = db.listClients().sort((a, b) => new Date(b.lastOpenedAt || b.createdAt) - new Date(a.lastOpenedAt || a.createdAt));
  res.json(list);
});

// Read on demand (never included in /api/sessions) so the admin password
// only leaves the server when someone deliberately clicks "show".
app.get("/api/admin-password", (req, res) => {
  const slug = req.query.slug;
  if (!isSafeSlug(slug)) {
    res.status(400).json({ error: "invalid slug" });
    return;
  }
  const envPath = path.join(workRoot(), slug, ".env");
  if (!fs.existsSync(envPath)) {
    res.status(404).json({ error: "no .env yet" });
    return;
  }
  const match = fs.readFileSync(envPath, "utf8").match(/^ADMIN_PASSWORD=["']?([^"'\r\n]*)["']?/m);
  if (!match) {
    res.status(404).json({ error: "no ADMIN_PASSWORD set yet" });
    return;
  }
  res.json({ password: match[1] });
});

// Newest file mtime in the project, skipping the directories a deploy
// itself regenerates (node_modules/.next installed remotely, .git is local
// bookkeeping) — so installing deps or building doesn't look like a source
// change. Used to tell "Deploy" (never shipped), "Redeploy" (edited since
// the last successful deploy) and "Up to date" (nothing changed) apart.
const DEPLOY_STATUS_SKIP_DIRS = new Set(["node_modules", ".next", ".git"]);
function latestMtimeMs(dir) {
  let latest = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!DEPLOY_STATUS_SKIP_DIRS.has(entry.name)) stack.push(path.join(current, entry.name));
        continue;
      }
      try {
        const mtime = fs.statSync(path.join(current, entry.name)).mtimeMs;
        if (mtime > latest) latest = mtime;
      } catch {
        // file vanished mid-scan, ignore
      }
    }
  }
  return latest;
}

// A deploy can "succeed" by this tool's own definition (the script exited 0,
// pm2 start was issued, nginx reloaded) while the app it started immediately
// crash-loops — pm2 start itself doesn't wait around to check. Without this,
// deploy-status only compares file mtimes against the last deploy timestamp,
// so a dead-but-previously-"deployed" site looks like "Up to date" forever
// and the Deploy button stays disabled with no way to retry from the UI.
function isPm2ProcessOnline(slug) {
  try {
    const list = JSON.parse(execFileSync("pm2", ["jlist"], { encoding: "utf8" }));
    const p = list.find((x) => x.name === slug);
    return !!(p && p.pm2_env && p.pm2_env.status === "online");
  } catch {
    return true; // can't tell — don't force a redeploy on a pm2 read failure
  }
}

app.get("/api/deploy-status", (req, res) => {
  const slug = req.query.slug;
  const projectDir = path.join(workRoot(), slug || "");
  if (!isSafeSlug(slug) || !fs.existsSync(projectDir)) {
    res.status(400).json({ error: "unknown slug" });
    return;
  }
  const s = db.getClient(slug);
  const deployed = !!(s && s.lastDeployUrl);
  const lastDeployAtMs = s && s.lastDeployAt ? new Date(s.lastDeployAt).getTime() : 0;
  const hasChanges = !deployed || latestMtimeMs(projectDir) > lastDeployAtMs || !isPm2ProcessOnline(slug);
  res.json({ deployed, hasChanges });
});

// Excludes visually-ambiguous characters (0/O, 1/l/I) so it's still typeable
// by hand if someone has to read it off screen and enter it elsewhere.
const PASSWORD_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
function generatePassword(length = 14) {
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) out += PASSWORD_CHARS[bytes[i] % PASSWORD_CHARS.length];
  return out;
}

// Sets a fresh random ADMIN_PASSWORD/SESSION_SECRET in the freshly-copied
// project's .env, replacing the template's shared placeholder values —
// done here (not left for Claude to pick during setup) so every client gets
// a real random password immediately, with no dependence on the agent
// remembering to generate one, let alone a strong one.
function randomizeEnvSecrets(projectDir) {
  const envPath = path.join(projectDir, ".env");
  let content;
  try {
    content = fs.readFileSync(envPath, "utf8");
  } catch {
    return;
  }
  content = content.replace(/^ADMIN_PASSWORD=.*$/m, `ADMIN_PASSWORD="${generatePassword()}"`);
  content = content.replace(/^SESSION_SECRET=.*$/m, `SESSION_SECRET="${crypto.randomBytes(24).toString("hex")}"`);
  fs.writeFileSync(envPath, content);
}

// --- Step 1: create a client folder from the template (pure file-copy, no need for an agent turn) ---
app.post("/api/create", (req, res) => {
  const { clientName, slug: requestedSlug } = req.body || {};
  if (!clientName || !clientName.trim()) {
    res.status(400).json({ error: "clientName is required" });
    return;
  }
  // Let the caller override the auto-generated slug (e.g. to keep the
  // deployed subdomain short); fall back to deriving it if omitted, blank,
  // or not a valid subdomain segment. TEMPLATE_SLUG is reserved for the
  // template-editor session and can never be a client.
  const slug = requestedSlug && isSafeSlug(requestedSlug) ? requestedSlug : slugify(clientName);
  if (!slug || slug === TEMPLATE_SLUG) {
    res.status(400).json({ error: slug === TEMPLATE_SLUG ? `"${TEMPLATE_SLUG}" is reserved` : "Could not derive a slug from that name" });
    return;
  }
  const dest = path.join(workRoot(), slug);
  const now = new Date().toISOString();
  if (fs.existsSync(dest)) {
    db.upsertClient(slug, { clientName, lastOpenedAt: now });
    res.json({ slug, dir: dest, alreadyExists: true });
    return;
  }

  execFile(
    "rsync",
    ["-a", "--exclude=node_modules", "--exclude=.next", templateDir() + "/", dest + "/"],
    (err, stdout, stderr) => {
      if (err) {
        res.status(500).json({ error: `rsync failed`, stdout, stderr: stderr || err.message });
        return;
      }
      randomizeEnvSecrets(dest);
      db.upsertClient(slug, { clientName, createdAt: now, lastOpenedAt: now });
      res.json({ slug, dir: dest, alreadyExists: false });
    }
  );
});

// --- Dropped product images land here, one file per request, into the
// project's intake/ folder (picked up by /new-catalogue as the image source).
// filename may include subfolder segments (e.g. "Category/Subcategory/img.png")
// so that a dropped folder's structure survives into intake/ — /new-catalogue
// uses those folder names as category/subcategory hints. Each segment is
// validated independently so ".."/absolute-path segments can't escape intake/.
function isSafePathSegment(name) {
  return typeof name === "string" && name.length > 0 && name.length < 200 && name !== "." && name !== "..";
}
function isSafeUploadFilename(name) {
  if (typeof name !== "string" || name.length === 0 || name.length > 1000) return false;
  if (name.includes("\\") || name.startsWith("/")) return false;
  return name.split("/").every(isSafePathSegment);
}
app.post("/api/upload-image", express.raw({ type: () => true, limit: "20mb" }), (req, res) => {
  const slug = req.query.slug;
  const filename = req.query.filename;
  if (!isSafeSlug(slug) || !fs.existsSync(path.join(workRoot(), slug))) {
    res.status(400).json({ error: "unknown slug" });
    return;
  }
  if (!isSafeUploadFilename(filename)) {
    res.status(400).json({ error: "invalid filename" });
    return;
  }
  const dir = path.join(workRoot(), slug, "intake");
  const destPath = path.join(dir, filename);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, req.body);
  res.json({ ok: true });
});

// --- Deploy (manual trigger only) ---
app.post("/api/deploy", (req, res) => {
  const { slug } = req.body || {};
  if (!isSafeSlug(slug) || !fs.existsSync(path.join(workRoot(), slug))) {
    res.status(400).json({ error: "unknown slug" });
    return;
  }
  // Streamed over the /deploy-ws WebSocket instead; this just kicks it off
  // isn't used directly — see the deploy-ws handler below, which both starts
  // and streams the deploy for a given slug.
  res.json({ started: true });
});

const server = http.createServer(app);

// --- Interactive Claude Code terminal, scoped to the new client's folder ---
//
// The pty process is keyed by slug and outlives any single WebSocket: a
// browser refresh (or a dropped connection) just detaches the client. The
// shell — and whatever dev server Claude started inside it — keeps running,
// and reconnecting replays the scrollback + last known preview URL so the
// session picks back up instead of looking wiped. Only kill the shell if
// nobody reconnects within IDLE_KILL_MS.
const IDLE_KILL_MS = 15 * 60 * 1000;
const SCROLLBACK_CAP = 200_000;
const ptySessions = new Map(); // slug -> { shell, scrollback, previewUrl, clients: Set<ws>, killTimer }

function attachClient(session, ws) {
  session.clients.add(ws);
  if (session.killTimer) {
    clearTimeout(session.killTimer);
    session.killTimer = null;
  }
  if (session.scrollback && ws.readyState === ws.OPEN) ws.send(Buffer.from(session.scrollback, "utf8"));
  if (session.previewUrl && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "preview", url: session.previewUrl }));
}

// shell.kill() alone doesn't reach anything Claude Code started as a detached
// background process (e.g. a dev server) — walk and kill the whole real
// process tree so nothing outlives the session as an orphan. Shared by the
// idle-timeout path and the explicit "Close session" button.
function killSession(session, slug) {
  if (session.killTimer) clearTimeout(session.killTimer);
  killProcessTree(session.shell.pid);
  try {
    session.shell.kill();
  } catch {
    // already gone
  }
  ptySessions.delete(slug);
}

function detachClient(session, slug, ws) {
  session.clients.delete(ws);
  if (session.clients.size === 0 && !session.killTimer) {
    session.killTimer = setTimeout(() => killSession(session, slug), IDLE_KILL_MS);
  }
}

// Lets the UI end a session on demand (freeing its dev server's memory
// immediately) instead of only ever waiting out IDLE_KILL_MS.
app.post("/api/close-session", (req, res) => {
  const slug = req.query.slug;
  if ((!isSafeSlug(slug) && slug !== TEMPLATE_SLUG) || slug === undefined) {
    res.status(400).json({ error: "invalid slug" });
    return;
  }
  const session = ptySessions.get(slug);
  if (!session) {
    res.json({ ok: true, wasRunning: false });
    return;
  }
  for (const ws of session.clients) {
    try {
      ws.close();
    } catch {
      // already closed
    }
  }
  killSession(session, slug);
  res.json({ ok: true, wasRunning: true });
});

app.get("/api/detect-port", (req, res) => {
  const slug = req.query.slug;
  if (!isSafeSlug(slug) && slug !== TEMPLATE_SLUG) {
    res.status(400).json({ error: "invalid slug" });
    return;
  }
  const session = ptySessions.get(slug);
  if (!session) {
    res.status(404).json({ error: "no running session for this project" });
    return;
  }
  try {
    res.json({ ports: detectListeningPorts(session.shell.pid) });
  } catch {
    res.status(500).json({ error: "port detection failed" });
  }
});

const ptyWss = new WebSocketServer({ noServer: true });
ptyWss.on("connection", (ws, req) => {
  const url = new URL(req.url, "http://localhost");
  const slug = url.searchParams.get("slug");
  if (!isSafeSlug(slug) && slug !== TEMPLATE_SLUG) {
    ws.send("\r\n[catalogue-builder] Invalid project slug, closing.\r\n");
    ws.close();
    return;
  }
  const projectDir = slug === TEMPLATE_SLUG ? templateDir() : path.join(workRoot(), slug);
  if (!fs.existsSync(projectDir)) {
    ws.send("\r\n[catalogue-builder] Unknown project folder, closing.\r\n");
    ws.close();
    return;
  }

  const initMessage = url.searchParams.get("init");
  // ws.username was set by the upgrade handler from the authenticated cookie
  // — each named account gets its own Claude config dir, so their own
  // `claude login` session (and Anthropic account) is what runs here, never
  // a shared API key.
  const username = ws.username;

  if (slug !== TEMPLATE_SLUG) db.upsertClient(slug, { lastOpenedAt: new Date().toISOString() });

  let session = ptySessions.get(slug);
  if (!session) {
    const shell = pty.spawn("claude", [], {
      name: "xterm-256color",
      cols: 100,
      rows: 30,
      cwd: projectDir,
      env: { ...process.env, CLAUDE_CONFIG_DIR: claudeConfigDirFor(username) },
    });
    session = { shell, scrollback: "", previewUrl: null, clients: new Set(), killTimer: null };
    ptySessions.set(slug, session);

    if (initMessage) {
      // Just waiting for "quiet for 700ms" isn't enough: a brand-new user
      // (fresh CLAUDE_CONFIG_DIR, no stored login) hits Claude Code's own
      // first-run flow first — welcome banner, theme picker, trust prompt,
      // then `claude login` itself — and each of those screens pauses too.
      // Firing on the first pause types the command into the theme picker,
      // not the chat prompt, and the whole session silently goes nowhere.
      // So: only start the idle countdown once the real interactive
      // prompt's hint bar ("? for shortcuts") has actually appeared in the
      // output — that string is unique to the ready prompt, never shown on
      // the onboarding/theme/login screens — then wait for a short quiet
      // spell so the typed text lands after rendering settles, not mid-frame.
      const text = Buffer.from(initMessage, "base64").toString("utf8") + "\r";
      const READY_MARKER = "shortcuts";
      let fired = false;
      let idleTimer = null;
      let buf = "";
      const fire = () => {
        if (fired) return;
        fired = true;
        clearTimeout(idleTimer);
        disposable.dispose();
        shell.write(text);
      };
      const disposable = shell.onData((chunk) => {
        buf = (buf + chunk).slice(-5000);
        if (buf.includes(READY_MARKER)) {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(fire, 700);
        }
      });
      // Safety net only — a first-time user may take real minutes to finish
      // their own login (open a URL, sign in, paste a code back), so this
      // is deliberately long rather than assuming quick readiness.
      setTimeout(fire, 5 * 60 * 1000);
    }

    // Terminal bytes go out as binary frames; control messages (like the
    // preview URL once `npm run dev` prints it) go out as JSON text frames
    // — this lets the client tell the two apart without a custom framing
    // format. Broadcast to every attached client (usually just one).
    shell.onData((data) => {
      session.scrollback = (session.scrollback + data).slice(-SCROLLBACK_CAP);
      // Dev servers often print more than one localhost:PORT line as they
      // start (e.g. "port 3000 in use, trying 3001... using 3010") — locking
      // onto the *first* match (as this used to) sticks with whichever port
      // happened to be mentioned first, not the one actually listening. Take
      // the most recent match instead, and keep updating on every chunk so a
      // later, correct port can still override an earlier wrong one.
      const matches = [...session.scrollback.slice(-2000).matchAll(/https?:\/\/localhost:(\d+)/g)];
      if (matches.length) {
        // This text is parsed out of the dev server's own stdout, which
        // prints its own "localhost" — but the browser rendering the
        // preview is remote (this is server-hosted now), so translate to
        // the preview-<port> proxy the same way /api/detect-port's client
        // does, not the literal string the dev server printed.
        const port = matches[matches.length - 1][1];
        const url = `https://preview-${port}.wantace.org`;
        if (url !== session.previewUrl) {
          session.previewUrl = url;
          for (const c of session.clients) {
            if (c.readyState === c.OPEN) c.send(JSON.stringify({ type: "preview", url: session.previewUrl }));
          }
        }
      }
      for (const c of session.clients) {
        if (c.readyState === c.OPEN) c.send(Buffer.from(data, "utf8"));
      }
    });
    shell.onExit(() => {
      for (const c of session.clients) {
        if (c.readyState === c.OPEN) c.close();
      }
      ptySessions.delete(slug);
    });
  }

  attachClient(session, ws);

  ws.on("message", (msg) => {
    let p;
    try {
      p = JSON.parse(msg.toString());
    } catch {
      session.shell.write(msg.toString());
      return;
    }
    if (p.type === "input") session.shell.write(p.data);
    else if (p.type === "resize") session.shell.resize(p.cols, p.rows);
  });

  ws.on("close", () => detachClient(session, slug, ws));
});

// --- Deploy log stream ---
const deployWss = new WebSocketServer({ noServer: true });
deployWss.on("connection", (ws, req) => {
  const url = new URL(req.url, "http://localhost");
  const slug = url.searchParams.get("slug");
  if (!isSafeSlug(slug) || !fs.existsSync(path.join(workRoot(), slug))) {
    ws.send("Unknown project.\n");
    ws.close();
    return;
  }
  const onLog = (line) => {
    if (ws.readyState === ws.OPEN) ws.send(line);
  };
  const startedAt = Date.now();
  deploy(slug, onLog)
    .then(({ url: liveUrl }) => {
      const durationMs = Date.now() - startedAt;
      const nowIso = new Date().toISOString();
      onLog(`\n✅ Deployed in ${(durationMs / 1000).toFixed(1)}s: ${liveUrl}\n`);
      const existing = db.getClient(slug);
      db.upsertClient(slug, {
        lastDeployUrl: liveUrl,
        lastDeployAt: nowIso,
        lastDeployDurationMs: durationMs,
        // Only set once — this is "how long from creating the project to it
        // first going live," not something a redeploy should overwrite.
        firstDeployAt: existing && existing.firstDeployAt ? existing.firstDeployAt : nowIso,
      });
      ws.close();
    })
    .catch((err) => {
      onLog(`\n❌ Deploy failed: ${err.message}\n`);
      ws.close();
    });
});

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://localhost");
  const username = authedUsername(req);
  if (!username) {
    socket.destroy();
    return;
  }
  if (url.pathname === "/pty") {
    ptyWss.handleUpgrade(req, socket, head, (ws) => {
      ws.username = username;
      ptyWss.emit("connection", ws, req);
    });
  } else if (url.pathname === "/deploy-ws") {
    deployWss.handleUpgrade(req, socket, head, (ws) => deployWss.emit("connection", ws, req));
  } else {
    socket.destroy();
  }
});

// One-time, at startup only: ptySessions always starts empty on boot, so any
// process whose cwd resolves under a project/template dir at this exact
// moment cannot belong to a session this run of the server knows about — it's
// an orphan left behind by a background process (e.g. a dev server) that
// outlived a previous run's pty session (see killProcessTree). Excludes
// anything pm2 manages (and its descendants), since ~90 unrelated production
// sites also live directly under WORK_ROOT/<slug> and must never be touched.
function sweepOrphanedProcesses() {
  if (!db.isOnboarded()) return;

  let pm2Protected = new Set();
  try {
    const pm2List = JSON.parse(execFileSync("pm2", ["jlist"], { encoding: "utf8" }));
    for (const proc of pm2List) {
      if (proc.pid) pm2Protected = new Set([...pm2Protected, ...collectDescendants(proc.pid)]);
    }
  } catch {
    console.log("Orphan sweep: couldn't read pm2 jlist, skipping to be safe.");
    return;
  }

  const candidateDirs = [templateDir(), ...db.listClients().map((c) => path.join(workRoot(), c.slug))];

  let pids;
  try {
    pids = fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).map(Number);
  } catch {
    return;
  }

  const killed = new Set();
  for (const pid of pids) {
    if (pm2Protected.has(pid) || killed.has(pid)) continue;
    let cwd;
    try {
      cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      continue;
    }
    const ownedByUs = candidateDirs.some((dir) => cwd === dir || cwd.startsWith(dir + path.sep));
    if (!ownedByUs) continue;

    console.log(`Orphan sweep: killing stray process tree rooted at pid ${pid} (cwd ${cwd})`);
    for (const descendant of collectDescendants(pid)) killed.add(descendant);
    killProcessTree(pid);
  }
}

server.listen(PORT, () => {
  console.log(`catalogue-builder running at http://localhost:${PORT}`);
  console.log(db.isOnboarded() ? "Onboarding already completed." : "Onboarding required — visit /setup.html.");
  sweepOrphanedProcesses();
});

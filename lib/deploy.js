const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const db = require("./db");

// Fails fast (before touching anything) if the slug collides with something
// this tool didn't create: an nginx vhost that isn't the proxy_pass style this
// tool (and the older hand-built bombaybags/wangari/deepa-traders convention)
// uses, or a pm2 process name rooted at a different directory. Without this
// check a same-named foreign app (e.g. a static site under a different
// deploy convention) silently keeps its own broken nginx config while pm2
// gets reused, which is invisible until someone hits the URL and gets a 500.
// Re-deploying the same slug is always fine (that's just an update), so this
// only rejects on evidence the slug is owned by something else.
function preflightScript(slug, workRoot) {
  return `
SLUG="${slug}"
DIR="${workRoot}/$SLUG"

NGINX_FILE="/etc/nginx/sites-available/$SLUG"
if [ -f "$NGINX_FILE" ] && ! grep -q "proxy_pass http://localhost" "$NGINX_FILE"; then
  echo "CONFLICT: nginx vhost for $SLUG already exists and isn't a proxy_pass vhost (looks like a different tool's site)"
  exit 1
fi

if pm2 jlist 2>/dev/null | node -e "
  let raw = '';
  process.stdin.on('data', c => raw += c);
  process.stdin.on('end', () => {
    let list = [];
    try { list = JSON.parse(raw); } catch {}
    const p = list.find(x => x.name === '$SLUG');
    if (p && p.pm2_env && p.pm2_env.pm_cwd !== '$DIR') process.exit(1);
    process.exit(0);
  });
"; then
  :
else
  echo "CONFLICT: a pm2 process named $SLUG already exists and isn't rooted at $DIR"
  exit 1
fi

echo "PREFLIGHT_OK"
`;
}

// Local script: pick a free port, build, (re)start under pm2, write/enable the
// nginx vhost, reload nginx. Mirrors the existing hand-built convention seen on
// this server for bombaybags/wangari/deepa-traders. Runs directly on this
// machine now (no SSH) since the builder and the deploy target are the same
// box — projectDir under WORK_ROOT already IS /root/<slug>, so there's nothing
// to transfer, just build in place.
function deployScript(slug, workRoot) {
  return `
set -e
SLUG="${slug}"
DIR="${workRoot}/$SLUG"

cd "$DIR"
pnpm install
pnpm exec prisma generate
pnpm run build

# Read the port straight out of this slug's own nginx vhost (if it exists)
# rather than parsing pm2's stored start args — the latter is fragile across
# package-manager/arg-forwarding conventions (that's exactly what broke
# before: pnpm doesn't strip "--" the way npm does), while the nginx
# proxy_pass line is the authoritative record of what's actually live.
EXISTING_PORT=$(grep -oE 'proxy_pass http://(localhost|127\\.0\\.0\\.1):[0-9]+' "/etc/nginx/sites-available/$SLUG" 2>/dev/null | grep -oE '[0-9]+$' | head -1 || true)

if [ -n "$EXISTING_PORT" ]; then
  PORT="$EXISTING_PORT"
else
  USED_PORTS=$( (pm2 jlist 2>/dev/null | grep -oE ':[0-9]{4}' | tr -d ':'; grep -rhoE 'proxy_pass http://(localhost|127\\.0\\.0\\.1):[0-9]+' /etc/nginx/sites-available/ 2>/dev/null | grep -oE '[0-9]+$') | sort -un)
  PORT=4000
  while echo "$USED_PORTS" | grep -qx "$PORT"; do
    PORT=$((PORT+1))
  done
fi

pm2 delete "$SLUG" >/dev/null 2>&1 || true
# Wait for the port to actually be released before rebinding it, otherwise a
# quick delete+start can race the OS and the new process dies with EADDRINUSE.
for i in $(seq 1 20); do
  ss -ltn 2>/dev/null | grep -q ":$PORT " || break
  sleep 0.5
done
# PORT env var (not a -p flag) so this doesn't depend on how pnpm forwards
# args through "run start --" to the underlying "next start" — pnpm doesn't
# strip the "--" the way npm does, so "pnpm run start -- -p $PORT" actually
# invokes "next start -- -p $PORT", and next reads "-p" as its positional
# project-directory argument (crash-loops on "Invalid project directory").
# "next start" already reads process.env.PORT when no -p is given.
pm2 start bash --name "$SLUG" --cwd "$DIR" -- -c "PORT=$PORT pnpm run start"
pm2 save

# pm2 start succeeding just means pm2 accepted the process — it doesn't wait
# to see if the app itself crashes right after boot (e.g. a bad start command
# restart-looping forever). Give it a moment, then actually confirm something
# is listening on $PORT before calling this a success; otherwise every future
# deploy-status check would see file mtimes unchanged since "success" and
# report the (actually dead) site as "up to date" with no way to retry.
STARTED=0
for i in $(seq 1 10); do
  ss -ltn 2>/dev/null | grep -q ":$PORT " && { STARTED=1; break; }
  sleep 1
done
if [ "$STARTED" -ne 1 ]; then
  echo "--- pm2 logs for $SLUG (process didn't come up) ---"
  pm2 logs "$SLUG" --lines 30 --nostream || true
  echo "DEPLOY_PROCESS_NOT_LISTENING"
  exit 1
fi

NGINX_FILE="/etc/nginx/sites-available/$SLUG"
cat > "$NGINX_FILE" <<NGINX
# managed-by: catalogue-builder
server {
    listen 80;
    server_name ${slug}.wantace.org;
    return 301 https://\\$host\\$request_uri;
}

server {
    listen 443 ssl;
    server_name ${slug}.wantace.org;

    ssl_certificate /etc/letsencrypt/live/wantace.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/wantace.org/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

    location / {
        proxy_pass http://localhost:$PORT;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \\$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \\$host;
        proxy_set_header X-Real-IP \\$remote_addr;
        proxy_set_header X-Forwarded-For \\$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \\$scheme;
    }
}
NGINX
ln -sf "$NGINX_FILE" "/etc/nginx/sites-enabled/$SLUG"

nginx -t
systemctl reload nginx

echo "DEPLOYED_PORT=$PORT"
echo "DEPLOYED_URL=https://${slug}.wantace.org"
`;
}

function runBash(script, onData) {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-c", script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => {
      out += d.toString();
      if (onData) onData(d.toString());
    });
    child.stderr.on("data", (d) => {
      out += d.toString();
      if (onData) onData(d.toString());
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}

/**
 * Deploys WORK_ROOT/<slug> in place: this machine IS the deploy target (the
 * builder and the client sites it deploys share the same box), so there's no
 * transfer step — just build, (re)start under pm2, and wire up nginx.
 * @param {string} slug
 * @param {(line: string) => void} onLog
 */
async function deploy(slug, onLog) {
  if (!/^[a-z0-9-]+$/.test(slug || "")) {
    throw new Error(`Invalid slug: ${slug}`);
  }
  const workRoot = db.getWorkRoot();
  const projectDir = path.join(workRoot, slug);
  if (!fs.existsSync(projectDir)) {
    throw new Error(`No such project: ${projectDir}`);
  }
  if (!fs.existsSync(path.join(projectDir, ".env"))) {
    throw new Error(`No .env file in ${projectDir}. The app needs it (DB URL etc.) at runtime, so this would build but crash.`);
  }

  onLog("Checking for slug conflicts...\n");
  const preflight = await runBash(preflightScript(slug, workRoot));
  if (preflight.code !== 0 || !preflight.out.includes("PREFLIGHT_OK")) {
    onLog(preflight.out + "\n");
    throw new Error(`Slug "${slug}" conflicts with something already on this server. Pick a different slug.`);
  }

  onLog("Building in place (already on this machine)...\n");
  const build = await runBash(deployScript(slug, workRoot), onLog);
  if (build.code !== 0) {
    throw new Error(`Build/deploy failed (exit ${build.code})`);
  }
  const urlMatch = build.out.match(/DEPLOYED_URL=(\S+)/);
  return { url: urlMatch ? urlMatch[1] : null };
}

module.exports = { deploy };

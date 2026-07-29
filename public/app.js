const sidebarList = document.getElementById("session-list");
const panelsEl = document.getElementById("panels");
const newSessionBtn = document.getElementById("new-session-btn");
const editTemplateBtn = document.getElementById("edit-template-btn");

// Reserved pseudo-slug (mirrors server.js's TEMPLATE_SLUG) for the
// template-editor session — resolves server-side to the master template
// directory instead of a per-client project.
const TEMPLATE_SLUG = "_template";
const settingsBtn = document.getElementById("settings-btn");
const settingsModal = document.getElementById("settings-modal");
const logoutBtn = document.getElementById("logout-btn");
const newUserUsernameInput = document.getElementById("new-user-username");
const newUserPasswordInput = document.getElementById("new-user-password");
const addUserError = document.getElementById("add-user-error");
const addUserSuccess = document.getElementById("add-user-success");

const createFormTemplate = document.getElementById("create-form-template");
const sessionPanelTemplate = document.getElementById("session-panel-template");

// slug -> { ws, term, fitAddon, panelEl, deployBtn, deployLog, previewFrame, previewLink }
const openTerminals = new Map();
let activePanelKey = null; // slug, or "__new__" for the create-form panel

// Each named account runs its own `claude login` the first time it opens a
// terminal (see server.js's per-user CLAUDE_CONFIG_DIR) — no API key ever
// touches the browser. This modal just adds more named accounts.
function openSettings() {
  newUserUsernameInput.value = "";
  newUserPasswordInput.value = "";
  addUserError.hidden = true;
  addUserSuccess.hidden = true;
  settingsModal.hidden = false;
  newUserUsernameInput.focus();
}
function closeSettings() {
  settingsModal.hidden = true;
}
settingsBtn.addEventListener("click", openSettings);
document.getElementById("api-key-cancel").addEventListener("click", closeSettings);
document.getElementById("api-key-save").addEventListener("click", async () => {
  addUserError.hidden = true;
  addUserSuccess.hidden = true;
  const username = newUserUsernameInput.value.trim();
  const password = newUserPasswordInput.value;
  const res = await fetch("/api/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.ok) {
    newUserUsernameInput.value = "";
    newUserPasswordInput.value = "";
    addUserSuccess.hidden = false;
  } else {
    addUserError.textContent = body.error || "Failed to add teammate.";
    addUserError.hidden = false;
  }
});

function showPanel(key) {
  activePanelKey = key;
  if (key === "__new__") {
    localStorage.removeItem("cb_last_active_slug");
  } else {
    localStorage.setItem("cb_last_active_slug", key);
  }
  panelsEl.querySelectorAll(".panel").forEach((el) => (el.hidden = true));
  const entry = key === "__new__" ? newFormPanelEl : openTerminals.get(key)?.panelEl;
  if (entry) {
    entry.hidden = false;
    const term = openTerminals.get(key);
    if (term) {
      // xterm needs to be visible to measure itself correctly.
      requestAnimationFrame(() => term.fitAddon.fit());
    }
  }
  sidebarList.querySelectorAll(".session-item").forEach((el) => {
    el.classList.toggle("active", el.dataset.slug === key);
  });
}

// Mirrors lib/slug.js closely enough for a live preview; the server has the
// final say (and re-derives from clientName if this comes back invalid).
const SLUG_SUFFIXES = [
  "private limited",
  "pvt\\.? ltd\\.?",
  "public limited",
  "limited",
  "llp",
  "incorporated",
  "corporation",
  "enterprises",
  "industries",
  "trading company",
  "trading co\\.?",
  "company",
  "corp\\.?",
  "co\\.?",
  "inc\\.?",
  "ltd\\.?",
].sort((a, b) => b.length - a.length);
function suggestSlug(name) {
  let base = name.trim().toLowerCase();
  for (const suffix of SLUG_SUFFIXES) {
    base = base.replace(new RegExp(`\\s+${suffix}\\s*$`, "i"), "");
  }
  let slug = base.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (slug.length > 24) {
    const words = slug.split("-");
    let truncated = "";
    for (const w of words) {
      const next = truncated ? `${truncated}-${w}` : w;
      if (next.length > 24 && truncated) break;
      truncated = next;
    }
    slug = truncated || slug.slice(0, 24);
  }
  return slug;
}

// --- New client form ---
let newFormPanelEl = null;
function mountCreateForm() {
  if (newFormPanelEl) {
    panelsEl.removeChild(newFormPanelEl);
  }
  newFormPanelEl = createFormTemplate.content.firstElementChild.cloneNode(true);
  panelsEl.appendChild(newFormPanelEl);
  const form = newFormPanelEl.querySelector(".create-form");
  setupDropZone(newFormPanelEl);

  const clientNameInput = form.querySelector('input[name="clientName"]');
  const slugInput = form.querySelector('input[name="slug"]');
  let slugEditedByUser = false;
  slugInput.addEventListener("input", () => {
    slugEditedByUser = true;
  });
  clientNameInput.addEventListener("input", () => {
    if (!slugEditedByUser) slugInput.value = suggestSlug(clientNameInput.value);
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    submitCreateForm(form, newFormPanelEl);
  });
}

async function submitCreateForm(form, panelEl) {
  const data = Object.fromEntries(new FormData(form).entries());
  const droppedFiles = panelEl.__droppedFiles || [];

  const usesDropZone = data.sourceType === "images" || data.sourceType === "pdf";
  if (usesDropZone && droppedFiles.length === 0 && !data.sourceValue.trim()) {
    alert(data.sourceType === "pdf" ? "Drag in the PDF file, or type a path that already exists on the server." : "Drag in some product images, or type a folder path that already exists on the server.");
    return;
  }
  if (!usesDropZone && !data.sourceValue.trim()) {
    alert("Product source is required.");
    return;
  }

  const res = await fetch("/api/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientName: data.clientName }),
  });
  const body = await res.json();
  if (!res.ok) {
    alert(body.error || "Failed to create project");
    return;
  }

  data.uploaded = false;
  if (data.sourceType === "images" && droppedFiles.length > 0) {
    await uploadDroppedImages(body.slug, droppedFiles);
    data.sourceValue = `${body.dir}/intake`;
    data.uploaded = true;
  } else if (data.sourceType === "pdf" && droppedFiles.length > 0) {
    await uploadDroppedImages(body.slug, droppedFiles);
    // Only the first file matters for a PDF source — the uploaded path on
    // the server, not the local path it came from (that path means nothing
    // on the server the builder now runs on).
    data.sourceValue = `${body.dir}/intake/${droppedFiles[0].name}`;
    data.uploaded = true;
  }

  await loadSessions();
  openTerminal(body.slug, buildInitMessage(data));
}

async function uploadDroppedImages(slug, files) {
  for (const file of files) {
    const bytes = await file.arrayBuffer();
    // relativePath (set in setupDropZone's readEntryFiles, when the file came
    // from a dropped folder) preserves category/subcategory subfolder names
    // into intake/ so /new-catalogue can use them; falls back to the bare
    // name for plain file picks/drops which have no folder structure.
    const filename = file.relativePath || file.name;
    await fetch(`/api/upload-image?slug=${encodeURIComponent(slug)}&filename=${encodeURIComponent(filename)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: bytes,
    });
  }
}

function setupDropZone(panelEl) {
  const zone = panelEl.querySelector(".drop-zone");
  const zoneText = panelEl.querySelector(".drop-zone-text");
  const fileInput = panelEl.querySelector(".file-input");
  const fileList = panelEl.querySelector(".drop-file-list");
  const sourceValueInput = panelEl.querySelector(".source-value-input");
  const radios = panelEl.querySelectorAll('input[name="sourceType"]');
  panelEl.__droppedFiles = [];

  function currentSourceType() {
    return panelEl.querySelector('input[name="sourceType"]:checked').value;
  }

  function renderFileList() {
    fileList.innerHTML = "";
    panelEl.__droppedFiles.forEach((file, i) => {
      const li = document.createElement("li");
      li.textContent = file.name;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "ghost small";
      remove.textContent = "✕";
      remove.addEventListener("click", () => {
        panelEl.__droppedFiles.splice(i, 1);
        renderFileList();
      });
      li.appendChild(remove);
      fileList.appendChild(li);
    });
  }

  // A dropped folder doesn't hand over its contents through
  // dataTransfer.files — the browser only exposes the directory itself as
  // an empty-typed entry there. The real contents have to be read via the
  // (Chromium/Firefox-supported, non-standard but ubiquitous) webkitGetAsEntry
  // directory-entry API, recursing into subfolders.
  function readEntryFiles(entry) {
    return new Promise((resolve) => {
      if (entry.isFile) {
        entry.file(
          (file) => {
            // fullPath is rooted at the dropped item itself (e.g.
            // "/monitor/Category/Subcategory/img.png"), which is exactly the
            // structure we want to preserve into intake/ — strip only the
            // leading slash.
            try {
              file.relativePath = entry.fullPath.replace(/^\//, "");
            } catch {}
            resolve([file]);
          },
          () => resolve([])
        );
        return;
      }
      if (entry.isDirectory) {
        const reader = entry.createReader();
        const collected = [];
        const readBatch = () => {
          reader.readEntries(async (batch) => {
            console.log(`[drop-debug]   dir "${entry.fullPath}" batch:`, batch.map((c) => `${c.name} (${c.isDirectory ? "dir" : "file"})`));
            if (batch.length === 0) {
              resolve(collected);
              return;
            }
            for (const child of batch) {
              collected.push(...(await readEntryFiles(child)));
            }
            readBatch(); // readEntries can require multiple calls to exhaust a large folder
          }, (err) => {
            console.log(`[drop-debug]   dir "${entry.fullPath}" readEntries ERROR:`, err);
            resolve(collected);
          });
        };
        readBatch();
        return;
      }
      resolve([]);
    });
  }

  async function filesFromDataTransfer(dataTransfer) {
    const items = dataTransfer.items;
    console.log("[drop-debug] items.length =", items && items.length, "webkitGetAsEntry present =", !!(items && items.length && items[0].webkitGetAsEntry));
    if (!items || !items.length || !items[0].webkitGetAsEntry) {
      console.log("[drop-debug] falling back to dataTransfer.files, count =", dataTransfer.files.length);
      return [...dataTransfer.files];
    }
    const entries = [...items].map((item) => item.webkitGetAsEntry()).filter(Boolean);
    console.log("[drop-debug] top-level entries:", entries.map((e) => `${e.name} (${e.isDirectory ? "dir" : "file"})`));
    const files = [];
    for (const entry of entries) {
      const found = await readEntryFiles(entry);
      console.log(`[drop-debug] readEntryFiles(${entry.name}) ->`, found.map((f) => f.name));
      files.push(...found);
    }
    console.log("[drop-debug] total files before filtering:", files.length, files.map((f) => `${f.name} (${f.type})`));
    return files;
  }

  // Windows' MIME sniffing for File objects pulled out of a dropped folder
  // is registry-based and often blank for extensions it doesn't recognize
  // (commonly .jpg/.webp) — relying on file.type alone silently drops every
  // file except the lucky one whose extension happens to resolve, which
  // looks exactly like "only the first file got added." Fall back to the
  // extension whenever the MIME type is missing/wrong.
  function isImageFile(file) {
    if (file.type.startsWith("image/")) return true;
    return /\.(jpe?g|png|gif|webp|bmp|svg|avif|tiff?)$/i.test(file.name);
  }
  function isPdfFile(file) {
    if (file.type === "application/pdf") return true;
    return /\.pdf$/i.test(file.name);
  }

  // PDF source is a single file — a new drop/pick replaces whatever was
  // there before rather than accumulating, since only one PDF makes sense.
  function addFiles(fileListArg) {
    const isPdf = currentSourceType() === "pdf";
    if (isPdf) panelEl.__droppedFiles = [];
    for (const file of fileListArg) {
      if (isPdf ? isPdfFile(file) : isImageFile(file)) {
        panelEl.__droppedFiles.push(file);
        if (isPdf) break;
      }
    }
    renderFileList();
  }

  function updateVisibility() {
    const type = currentSourceType();
    const isImages = type === "images";
    const isPdf = type === "pdf";
    zone.hidden = !isImages && !isPdf;
    if (isPdf) {
      fileInput.accept = "application/pdf";
      fileInput.multiple = false;
      zoneText.textContent = "Drag & drop the PDF here, or";
      sourceValueInput.placeholder = "or a PDF path that already exists on the server";
    } else if (isImages) {
      fileInput.accept = "image/*";
      fileInput.multiple = true;
      zoneText.textContent = "Drag & drop product images here, or";
      sourceValueInput.placeholder = "or a folder path that already exists on the server";
    } else {
      sourceValueInput.placeholder = "website URL";
    }
    // Switching source type invalidates whatever was queued for the other kind.
    panelEl.__droppedFiles = [];
    renderFileList();
  }
  radios.forEach((r) => r.addEventListener("change", updateVisibility));
  updateVisibility();

  ["dragenter", "dragover"].forEach((evt) =>
    zone.addEventListener(evt, (e) => {
      e.preventDefault();
      zone.classList.add("drag-over");
    })
  );
  ["dragleave", "drop"].forEach((evt) =>
    zone.addEventListener(evt, (e) => {
      e.preventDefault();
      zone.classList.remove("drag-over");
    })
  );
  zone.addEventListener("drop", async (e) => addFiles(await filesFromDataTransfer(e.dataTransfer)));
  fileInput.addEventListener("change", (e) => addFiles(e.target.files));
}

function buildInitMessage(fields) {
  const uploadedNote = fields.uploaded ? " (already uploaded to intake/ on the server)" : " (this path must already exist on the server itself, not the browser's own machine)";
  const sourceLine = {
    images: `Local image folder${uploadedNote}: ${fields.sourceValue}${fields.uploaded ? " — if it has subfolders, their names are category/subcategory folders (e.g. intake/Monitors/Gaming/img.jpg means category \"Monitors\", subcategory \"Gaming\"), use them to organize products" : ""}`,
    url: `Website to scrape (use Firecrawl): ${fields.sourceValue}`,
    pdf: `Product PDF/catalog file${uploadedNote}: ${fields.sourceValue}${fields.uploaded ? ` — run node scripts/extract-pdf-images.mjs "${fields.sourceValue}" to render it into intake/images/...` : ""}`,
  }[fields.sourceType];

  return [
    `/new-catalogue ${fields.clientName}`,
    ``,
    `The template has already been copied to this folder via rsync, and`,
    `.env already has a fresh random ADMIN_PASSWORD/SESSION_SECRET set — skip`,
    `both of those. Still do the rest of Step 2 (package.json name, pnpm`,
    `install, git init + initial commit).`,
    ``,
    `Client details already gathered, don't ask again:`,
    `- WhatsApp: ${fields.whatsapp || "(not provided, use a placeholder)"}`,
    `- Owner: ${fields.owner || "(not provided)"}`,
    `- Email: ${fields.email || "(not provided)"}`,
    `- Address: ${fields.address || "(not provided)"}`,
    `- Brand feel: ${fields.brandVibe || "(infer from name/industry)"}`,
    `- Product source: ${sourceLine}`,
  ].join("\n");
}

// --- Sidebar / history ---
let sessionsCache = [];
async function loadSessions() {
  const res = await fetch("/api/sessions");
  const sessions = await res.json();
  sessionsCache = sessions;
  sidebarList.innerHTML = "";

  if (sessions.length === 0) {
    const empty = document.createElement("p");
    empty.className = "sidebar-empty";
    empty.textContent = "No clients registered yet — create one to get started.";
    sidebarList.appendChild(empty);
    return sessions;
  }

  for (const s of sessions) {
    const item = document.createElement("div");
    item.className = "session-item";
    item.dataset.slug = s.slug;
    item.innerHTML = `
      <div class="session-row">
        <span class="session-name">${escapeHtml(s.clientName || s.slug)}</span>
        <span class="status-stamp ${s.lastDeployUrl ? "is-live" : "is-draft"}">${s.lastDeployUrl ? "Live" : "Draft"}</span>
      </div>
      <div class="session-details">
        <span>created ${formatDate(s.createdAt)}</span>
        ${
          s.lastDeployUrl
            ? `<a class="session-live-link" href="${escapeHtml(s.lastDeployUrl)}" target="_blank">${escapeHtml(s.lastDeployUrl.replace(/^https?:\/\//, ""))} ↗</a>
               <span>deployed ${formatDate(s.lastDeployAt)}</span>`
            : ""
        }
      </div>
    `;
    const liveLink = item.querySelector(".session-live-link");
    if (liveLink) liveLink.addEventListener("click", (e) => e.stopPropagation());
    item.querySelector(".session-row").addEventListener("click", () => openTerminal(s.slug, null));

    sidebarList.appendChild(item);
  }
  return sessions;
}
function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function formatDate(iso) {
  if (!iso) return "—";
  return new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function formatDuration(ms) {
  if (!ms || ms < 0) return null;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function renderLiveInfo(panelEl, slug) {
  const s = sessionsCache.find((x) => x.slug === slug);
  const link = panelEl.querySelector(".live-link");
  const urlText = panelEl.querySelector(".live-url-text");
  if (s && s.lastDeployUrl) {
    link.href = s.lastDeployUrl;
    urlText.textContent = s.lastDeployUrl.replace(/^https?:\/\//, "");
    link.hidden = false;
  } else {
    link.hidden = true;
  }

  const deployTimeRow = panelEl.querySelector(".deploy-time-row");
  const deployTimeValue = panelEl.querySelector(".deploy-time-value");
  const deployDuration = s && formatDuration(s.lastDeployDurationMs);
  if (deployDuration) {
    deployTimeValue.textContent = deployDuration;
    deployTimeRow.hidden = false;
  } else {
    deployTimeRow.hidden = true;
  }

  const buildTimeRow = panelEl.querySelector(".build-time-row");
  const buildTimeValue = panelEl.querySelector(".build-time-value");
  const buildDuration = s && s.createdAt && s.firstDeployAt && formatDuration(new Date(s.firstDeployAt) - new Date(s.createdAt));
  if (buildDuration) {
    buildTimeValue.textContent = buildDuration;
    buildTimeRow.hidden = false;
  } else {
    buildTimeRow.hidden = true;
  }
}

// --- Terminal sessions (multiple can stay open/running at once) ---
function openTerminal(slug, initMessage) {
  if (openTerminals.has(slug)) {
    showPanel(slug);
    return;
  }
  const isTemplate = slug === TEMPLATE_SLUG;

  const panelEl = sessionPanelTemplate.content.firstElementChild.cloneNode(true);
  panelEl.querySelector(".slug-label").textContent = isTemplate ? "master template" : slug;
  panelsEl.appendChild(panelEl);
  if (isTemplate) {
    // No deploy concept for the template itself — editing it isn't shipped
    // anywhere on its own, so hide everything that assumes a client project.
    panelEl.querySelector(".deploy-btn").hidden = true;
    panelEl.querySelector(".deployed-info-row").hidden = true;
  } else {
    renderLiveInfo(panelEl, slug);
  }

  const term = new Terminal({ convertEol: true, fontSize: 13 });
  const fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  const termEl = panelEl.querySelector(".terminal-el");
  term.open(termEl);

  const resizeObserver = new ResizeObserver(() => {
    if (activePanelKey === slug) fitAddon.fit();
  });
  resizeObserver.observe(termEl);

  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const initB64 = initMessage ? btoa(unescape(encodeURIComponent(initMessage))) : "";
  const wsUrl = `${proto}//${location.host}/pty?slug=${encodeURIComponent(slug)}${initB64 ? `&init=${encodeURIComponent(initB64)}` : ""}`;
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";

  const entry = { ws, term, fitAddon, panelEl, previewUrl: null };
  openTerminals.set(slug, entry);

  const decoder = new TextDecoder();
  ws.onopen = () => {
    fitAddon.fit();
    ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
  };
  ws.onmessage = (ev) => {
    if (typeof ev.data === "string") {
      const msg = JSON.parse(ev.data);
      if (msg.type === "preview") {
        entry.previewUrl = msg.url;
        showPreview(panelEl, msg.url);
      }
      return;
    }
    term.write(decoder.decode(ev.data));
  };
  ws.onclose = () => term.write("\r\n\r\n[session ended]\r\n");

  term.onData((data) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "input", data }));
  });
  term.onResize(() => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
  });

  const previewBtn = panelEl.querySelector(".preview-btn");
  previewBtn.addEventListener("click", async () => {
    const frame = panelEl.querySelector(".preview-frame");
    if (entry.previewUrl) {
      if (frame.hidden) {
        showPreview(panelEl, entry.previewUrl);
      } else {
        // Already showing — treat a second click as "reload it", since the
        // most common reason to press this again is to see a fresh change.
        frame.src = entry.previewUrl;
      }
      return;
    }

    // No URL auto-detected from terminal text yet — ask the server to find
    // this session's own dev-server port via its process tree instead of
    // making you guess (there's no way to know which port is yours when
    // several sessions are running dev servers at once).
    const originalLabel = previewBtn.textContent;
    previewBtn.disabled = true;
    previewBtn.textContent = "Detecting...";
    try {
      const res = await fetch(`/api/detect-port?slug=${encodeURIComponent(slug)}`);
      const body = await res.json();
      if (res.ok && body.ports && body.ports.length > 0) {
        // A dev server that had to hop past a busy port picks the highest
        // one it tried, so prefer that if several turn up.
        const port = Math.max(...body.ports);
        // Not http://localhost:${port} — this code runs in the *viewer's*
        // browser, and this app is server-hosted now, so "localhost" there
        // means the viewer's own machine, not the droplet. preview-<port>
        // is proxied by nginx straight to 127.0.0.1:<port> on the server.
        entry.previewUrl = `https://preview-${port}.wantace.org`;
        showPreview(panelEl, entry.previewUrl);
      } else {
        alert("No dev server detected for this session yet. Start it (e.g. `pnpm run dev`) in the terminal first.");
      }
    } catch {
      alert("Couldn't reach the server to detect the port.");
    } finally {
      previewBtn.disabled = false;
      previewBtn.textContent = originalLabel;
    }
  });

  const closeSessionBtn = panelEl.querySelector(".close-session-btn");
  closeSessionBtn.addEventListener("click", async () => {
    if (!confirm(`Close this session? This kills the terminal and any dev server it started (freeing that memory) instead of waiting for the 15-minute idle timeout. You can always reopen ${isTemplate ? "the template editor" : slug} fresh afterward.`)) {
      return;
    }
    closeSessionBtn.disabled = true;
    closeSessionBtn.textContent = "Closing...";
    try {
      await fetch(`/api/close-session?slug=${encodeURIComponent(slug)}`, { method: "POST" });
    } catch {
      // best-effort — the server-side idle timer will still catch it eventually
    }
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    resizeObserver.disconnect();
    openTerminals.delete(slug);
    panelEl.remove();
    if (activePanelKey === slug) {
      const next = openTerminals.keys().next();
      showPanel(next.done ? "__new__" : next.value);
    }
  });

  if (!isTemplate) {
    const deployBtn = panelEl.querySelector(".deploy-btn");
    const deployLog = panelEl.querySelector(".deploy-log");
    let deploying = false;

    // Only offer to (re)deploy when there's actually something to ship: never
    // deployed yet ("Deploy"), edited since the last deploy ("Redeploy"), or
    // nothing's changed ("Up to date", disabled) — instead of an always-on
    // button that re-ships an unchanged site.
    async function refreshDeployStatus() {
      if (deploying) return;
      try {
        const res = await fetch(`/api/deploy-status?slug=${encodeURIComponent(slug)}`);
        const body = await res.json();
        if (!res.ok) return;
        if (!body.deployed) {
          deployBtn.textContent = "Deploy";
          deployBtn.disabled = false;
        } else if (body.hasChanges) {
          deployBtn.textContent = "Redeploy";
          deployBtn.disabled = false;
        } else {
          deployBtn.textContent = "Up to date";
          deployBtn.disabled = true;
        }
      } catch {
        // transient network hiccup — keep showing whatever we last knew
      }
    }
    refreshDeployStatus();
    setInterval(refreshDeployStatus, 4000);

    deployBtn.addEventListener("click", () => {
      deploying = true;
      deployBtn.disabled = true;
      deployBtn.textContent = "Deploying...";
      deployLog.hidden = false;
      deployLog.textContent = `Deploying ${slug}...\n`;
      const dws = new WebSocket(`${proto}//${location.host}/deploy-ws?slug=${encodeURIComponent(slug)}`);
      dws.onmessage = (ev) => {
        deployLog.textContent += ev.data;
        deployLog.scrollTop = deployLog.scrollHeight;
      };
      dws.onclose = () => {
        deploying = false;
        if (deployLog.textContent.includes("✅")) {
          deployBtn.classList.add("just-stamped");
          setTimeout(() => deployBtn.classList.remove("just-stamped"), 900);
        }
        loadSessions().then(() => renderLiveInfo(panelEl, slug));
        refreshDeployStatus();
      };
    });

    const pwToggle = panelEl.querySelector(".password-toggle");
    const pwValue = panelEl.querySelector(".password-value");
    pwToggle.addEventListener("click", async () => {
      if (!pwValue.hidden) {
        pwValue.hidden = true;
        pwToggle.textContent = "Show admin password";
        return;
      }
      pwToggle.textContent = "Loading...";
      const pres = await fetch(`/api/admin-password?slug=${encodeURIComponent(slug)}`);
      const pbody = await pres.json();
      if (!pres.ok) {
        pwToggle.textContent = pbody.error || "Not available yet";
        setTimeout(() => (pwToggle.textContent = "Show admin password"), 1500);
        return;
      }
      pwValue.textContent = pbody.password;
      pwValue.hidden = false;
      pwToggle.textContent = "Hide admin password";
    });
  }

  showPanel(slug);
}

function showPreview(panelEl, url) {
  const frame = panelEl.querySelector(".preview-frame");
  const urlBar = panelEl.querySelector(".pane-url");
  const openLink = panelEl.querySelector(".pane-open-link");
  const refreshBtn = panelEl.querySelector(".pane-refresh");
  const empty = panelEl.querySelector(".pane-empty");

  frame.src = url;
  frame.hidden = false;
  empty.hidden = true;
  urlBar.textContent = url;
  openLink.href = url;
  openLink.hidden = false;
  refreshBtn.hidden = false;
  refreshBtn.onclick = () => {
    frame.src = url;
  };
}

logoutBtn.addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST" });
  location.href = "/login.html";
});

newSessionBtn.addEventListener("click", () => {
  mountCreateForm();
  showPanel("__new__");
});
editTemplateBtn.addEventListener("click", () => openTerminal(TEMPLATE_SLUG, null));

mountCreateForm();
loadSessions().then((sessions) => {
  const lastSlug = localStorage.getItem("cb_last_active_slug");
  if (lastSlug && sessions.some((s) => s.slug === lastSlug)) {
    openTerminal(lastSlug, null);
  } else {
    showPanel("__new__");
  }
});

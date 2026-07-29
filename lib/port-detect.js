const fs = require("fs");

// Linux replacement for the old PowerShell Win32_Process/Get-NetTCPConnection
// script: walk the pty's descendant PIDs via /proc, then cross-reference
// against listening TCP sockets by inode. Pure /proc reads (no shelling out
// to ps/ss) so it's fast and doesn't need a timeout like the PowerShell call did.

function readChildren(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8");
    return raw.trim().split(/\s+/).filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

function collectDescendants(rootPid) {
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length) {
    const pid = queue.shift();
    for (const child of readChildren(pid)) {
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  return seen;
}

// Parses /proc/net/tcp{,6}: each line's local_address is "<hex ip>:<hex port>",
// st "0A" means LISTEN, and inode cross-references back to owning PIDs via
// /proc/<pid>/fd/* symlinks ("socket:[<inode>]").
function listeningInodes(procNetPath) {
  const inodes = new Map(); // inode -> port
  let raw;
  try {
    raw = fs.readFileSync(procNetPath, "utf8");
  } catch {
    return inodes;
  }
  const lines = raw.split("\n").slice(1);
  for (const line of lines) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10) continue;
    const [, localAddress, , st, , , , , , inode] = fields;
    if (st !== "0A") continue; // TCP_LISTEN
    const portHex = localAddress.split(":")[1];
    if (!portHex) continue;
    const port = parseInt(portHex, 16);
    inodes.set(inode, port);
  }
  return inodes;
}

function fdSocketInodes(pid) {
  const inodes = [];
  let entries;
  try {
    entries = fs.readdirSync(`/proc/${pid}/fd`);
  } catch {
    return inodes;
  }
  for (const fd of entries) {
    let target;
    try {
      target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch {
      continue;
    }
    const match = target.match(/^socket:\[(\d+)\]$/);
    if (match) inodes.push(match[1]);
  }
  return inodes;
}

// Scoped per-session (rootPid), same guarantee as the old implementation:
// only returns ports actually owned by this session's own process tree.
function detectListeningPorts(rootPid) {
  const descendants = collectDescendants(rootPid);
  const listening = new Map([...listeningInodes("/proc/net/tcp"), ...listeningInodes("/proc/net/tcp6")]);

  const ports = new Set();
  for (const pid of descendants) {
    for (const inode of fdSocketInodes(pid)) {
      if (listening.has(inode)) ports.add(listening.get(inode));
    }
  }
  return [...ports];
}

// Kills a pty session's entire process tree, not just the shell itself.
// Claude Code's own background-execution mechanism deliberately detaches
// long-running commands (e.g. a dev server) from the shell's process
// group/session so they survive things like a reconnect — which means
// shell.kill() (a SIGHUP on the pty) never reaches them, and they're
// reparented to init and run forever once the shell dies. Walking real
// kernel parent/child links (not process-group/session membership) via
// the same /proc BFS as detectListeningPorts reaches them regardless of
// how they were detached.
function killProcessTree(rootPid) {
  const descendants = [...collectDescendants(rootPid)].sort((a, b) => b - a);
  for (const pid of descendants) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

module.exports = { detectListeningPorts, killProcessTree, collectDescendants };

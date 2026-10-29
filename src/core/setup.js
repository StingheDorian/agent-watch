// First-run setup: which AIs have left logs on this PC, and which project
// folders they worked in, so the wizard can suggest sensible choices.

const fs = require('fs');
const os = require('os');
const path = require('path');

const RECENT_MS = 30 * 24 * 3600_000; // "used lately" for the wizard

// One row per adapter: does it have logs at all, how many were touched
// lately, and when the newest one was.
function detectAgents(adapters, now = Date.now()) {
  return adapters.map((adapter) => {
    let logs = 0;
    let recent = 0;
    let last = 0;
    let items = [];
    try { items = adapter.discover(); } catch {}
    for (const item of items) {
      let st;
      try { st = fs.statSync(item.file); } catch { continue; }
      if (!st.size) continue;
      logs++;
      if (now - st.mtimeMs < RECENT_MS) recent++;
      last = Math.max(last, st.mtimeMs);
    }
    return { agent: adapter.agent, label: adapter.label, found: logs > 0, logs, recent, last };
  });
}

// Project folders the agents worked in, busiest first. Temp folders and the
// app's own chat folders are not projects; the home folder and drive roots
// are far too big to watch.
function suggestFolders(sessions, limit = 8, home = os.homedir()) {
  const tooBroad = new Set([path.resolve(home).toLowerCase()]);
  const byKey = new Map();
  for (const s of sessions) {
    if (!s.cwd || s.agent === 'folders' || /[\\/](temp|tmp)[\\/]|agent-watch[\\/]chats/i.test(s.cwd)) continue;
    const full = path.resolve(s.cwd);
    if (tooBroad.has(full.toLowerCase()) || path.dirname(full) === full) continue;
    const key = s.cwd.toLowerCase();
    const entry = byKey.get(key) || { path: s.cwd, sessions: 0, last: 0 };
    entry.sessions++;
    entry.last = Math.max(entry.last, s.lastActivity || 0);
    byKey.set(key, entry);
  }
  return [...byKey.values()]
    .filter((f) => fs.existsSync(f.path))
    .sort((a, b) => b.sessions - a.sessions || b.last - a.last)
    .slice(0, limit);
}

module.exports = { detectAgents, suggestFolders };

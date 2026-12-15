// Tool-agnostic: watches folders you choose and shows every file change.
// Works for agents without readable logs (Cursor, Windsurf, Aider, scripts…).

const fs = require('fs');
const path = require('path');
const { Session } = require('../core/session');

const IGNORE = /(^|[\\/])(\.git|node_modules|__pycache__|\.venv|venv|dist|build|out|release(-[\w-]+)?|\.next|\.cache|\.idea|\.vs)([\\/]|$)/;
// Electron opens anything named *.asar as an archive on stat and keeps the
// handle, which locks build output (electron-builder then fails with EBUSY).
const ASAR = /\.asar(\.unpacked)?([\\/]|$)/i;
const QUIET_MS = 60_000; // a burst of edits ends after a minute of silence

class FolderWatcher {
  constructor(onChange) {
    this.onChange = onChange;
    this.watchers = new Map(); // folder -> { watcher, session }
  }

  setFolders(folders) {
    for (const [folder, w] of this.watchers) {
      if (!folders.includes(folder)) {
        w.watcher.close();
        this.watchers.delete(folder);
      }
    }
    for (const folder of folders) {
      if (this.watchers.has(folder)) continue;
      const session = new Session({ id: 'folder:' + folder, agent: 'folders', file: folder });
      session.cwd = folder;
      session.title = 'File changes in ' + path.basename(folder);
      let watcher;
      try {
        watcher = fs.watch(folder, { recursive: true }, (type, name) => name && this.changed(session, folder, name));
        watcher.on('error', () => {});
      } catch (err) {
        session.push({ kind: 'system', text: `Cannot watch folder: ${err.message}` });
        watcher = { close() {} };
      }
      this.watchers.set(folder, { watcher, session });
    }
  }

  changed(session, folder, name) {
    if (IGNORE.test(name) || ASAR.test(name)) return;
    const full = path.join(folder, name);
    let exists = true;
    try {
      if (fs.statSync(full).isDirectory()) return;
    } catch {
      exists = false;
    }
    const now = Date.now();
    // Editors fire several events per save; collapse repeats within 2s.
    const last = session.events[session.events.length - 1];
    if (last && last.files && last.files[0] === full && now - last.ts < 2000) return session.touch(now);
    session.toolStart(now, { tool: exists ? 'Changed' : 'Deleted', text: name, label: `${exists ? 'Changed' : 'Deleted'} ${path.basename(name)}`, files: [full], edit: true });
    this.onChange();
  }

  tick(now = Date.now()) {
    for (const { session } of this.watchers.values()) {
      if (session.turnActive && now - session.lastActivity > QUIET_MS) session.endTurn(session.lastActivity);
    }
  }

  sessions() {
    return [...this.watchers.values()].map((w) => w.session);
  }

  close() {
    for (const w of this.watchers.values()) w.watcher.close();
    this.watchers.clear();
  }
}

module.exports = { FolderWatcher, IGNORE, ASAR };

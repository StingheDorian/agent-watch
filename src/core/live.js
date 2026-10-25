// Ground truth for Claude Code: `claude agents --json` lists every running
// session (interactive and background) with a busy/idle status. Polled so the
// app can show real state instead of guessing from log timing.

const { EventEmitter } = require('events');
const { run } = require('./launcher');

const POLL_MS = 5000;

class Live extends EventEmitter {
  constructor(claudeExe) {
    super();
    this.exe = claudeExe;
    this.map = new Map(); // sessionId -> { status, kind, shortId, name, state, pids }
    this.updatedAt = 0;
    this.busy = false;
  }

  start() {
    if (!this.exe) return;
    this.poll();
    this.timer = setInterval(() => this.poll(), POLL_MS);
  }

  stop() {
    clearInterval(this.timer);
  }

  async poll() {
    if (this.busy) return;
    this.busy = true;
    try {
      const r = await run(this.exe, ['agents', '--json']);
      const list = JSON.parse(r.out.trim() || '[]');
      const map = new Map();
      for (const a of list) {
        if (!a.sessionId) continue;
        const prev = map.get(a.sessionId);
        // One session can have several processes (e.g. VS Code + a terminal);
        // busy wins, and a background process is the one you can attach to.
        map.set(a.sessionId, {
          status: prev && prev.status === 'busy' ? 'busy' : a.status,
          kind: prev && prev.kind === 'background' ? 'background' : a.kind,
          shortId: (prev && prev.shortId) || a.id || null,
          name: a.name,
          state: a.state || (prev && prev.state) || null,
          cwd: a.cwd,
          // Every process serving this session (VS Code + terminal, say).
          pids: [...((prev && prev.pids) || []), a.pid].filter(Boolean),
        });
      }
      this.map = map;
      this.updatedAt = Date.now();
      this.emit('update', map);
    } catch {
      // Leave the previous snapshot; a failed poll shouldn't flip every status.
    } finally {
      this.busy = false;
    }
  }

  get(sessionId) {
    return this.map.get(String(sessionId).replace(/^claude:/, '')) || null;
  }

  fresh() {
    return Date.now() - this.updatedAt < POLL_MS * 3;
  }
}

module.exports = { Live };

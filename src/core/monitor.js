// Discovers sessions from every adapter, follows their log files and reports
// status transitions (started working, needs you, finished).

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Session } = require('./session');
const { LineTail, parseLines } = require('./tail');
const { FolderWatcher } = require('../adapters/folders');

const ADAPTERS = [require('../adapters/claude'), require('../adapters/codex'), require('../adapters/copilot'), require('../adapters/ollama')];

const POLL_MS = 1500;
const DISCOVER_MS = 8000;
const MAX_SESSIONS = 80;
const NEEDS_GUESS_MS = 30_000; // a guessed "Needs you?" must hold this long before we ping
const COLLISION_MS = 15 * 60_000; // edits this close together count as a collision

class Monitor extends EventEmitter {
  constructor(settings) {
    super();
    this.settings = settings;
    this.tracked = new Map(); // id -> { session, tail, adapter, state }
    this.lastStatus = new Map();
    this.hubSessions = new Map();
    this.hubRuns = new Map();
    this.folders = new FolderWatcher(() => this.emitUpdate());
    this.dirty = true;
  }

  start() {
    this.applySettings(this.settings);
    this.discover();
    this.poll(true);
    this.pollTimer = setInterval(() => this.poll(), POLL_MS);
    this.discoverTimer = setInterval(() => this.discover(), DISCOVER_MS);
  }

  stop() {
    clearInterval(this.pollTimer);
    clearInterval(this.discoverTimer);
    this.folders.close();
  }

  applySettings(settings) {
    this.settings = settings;
    this.folders.setFolders(settings.folders || []);
    for (const [id, t] of this.tracked) {
      if (!this.enabled(t.adapter.agent)) this.tracked.delete(id);
    }
    this.dirty = true;
  }

  enabled(agent) {
    return (this.settings.agents || {})[agent] !== false;
  }

  discover() {
    const cutoff = Date.now() - (this.settings.lookbackHours || 48) * 3600_000;
    const found = [];
    for (const adapter of ADAPTERS) {
      if (!this.enabled(adapter.agent)) continue;
      for (const item of adapter.discover()) {
        const known = this.tracked.get(item.id);
        if (known && known.tail.file === item.file) continue;
        if (known) {
          // Same session, new file (Codex compressed it): rebuild it from the
          // new file rather than replaying it on top of the old state.
          this.tracked.delete(item.id);
          this.lastStatus.delete(item.id);
        }
        let st;
        try {
          st = fs.statSync(item.file);
        } catch {
          continue;
        }
        if (st.mtimeMs < cutoff || st.size === 0) continue;
        found.push({ ...item, adapter, mtime: st.mtimeMs });
      }
    }
    // Rank existing logs alongside new ones, so old sessions cannot occupy
    // every slot forever. Keep active turns while rotating inactive history.
    const candidates = [...found];
    for (const [id, t] of this.tracked) {
      let mtime = t.session.lastActivity;
      try { mtime = Math.max(mtime, fs.statSync(t.tail.file).mtimeMs); } catch {}
      const active = t.session.status().key === 'working' || t.session.status().key === 'attention';
      candidates.push({ id, mtime, active });
    }
    candidates.sort((a, b) => Number(!!b.active) - Number(!!a.active) || b.mtime - a.mtime);
    const keep = new Set(candidates.slice(0, MAX_SESSIONS).map((item) => item.id));
    for (const id of this.tracked.keys()) {
      if (keep.has(id)) continue;
      this.tracked.delete(id);
      this.lastStatus.delete(id);
      this.dirty = true;
    }
    found.sort((a, b) => b.mtime - a.mtime);
    const room = Math.max(0, MAX_SESSIONS - this.tracked.size);
    for (const item of found.filter((item) => keep.has(item.id)).slice(0, room)) this.admit(item);
    if (found.length) this.dirty = true;
  }

  admit(item) {
    const session = new Session({ id: item.id, agent: item.adapter.agent, file: item.file });
    if (item.cwd) session.cwd = item.cwd;
    if (item.threadId) session.threadId = item.threadId;
    session.lastActivity = item.mtime; // refined once the log is read
    const state = item.adapter.createState();
    state.mtime = item.mtime; // fallback time for records without timestamps
    this.tracked.set(item.id, { session, tail: new LineTail(item.file), adapter: item.adapter, state, fresh: true });
  }

  // Track one session even if it is older than the lookback window or was
  // rotated out, e.g. a Room's session after the Room sat idle for a week.
  // Returns true if the session is tracked afterwards.
  ensure(id) {
    if (this.tracked.has(id)) return true;
    for (const adapter of ADAPTERS) {
      if (!this.enabled(adapter.agent) || !id.startsWith(adapter.agent + ':')) continue;
      const item = adapter.discover().find((x) => x.id === id);
      if (!item) continue;
      let mtime = Date.now();
      try { mtime = fs.statSync(item.file).mtimeMs; } catch { return false; }
      this.admit({ ...item, adapter, mtime });
      this.poll();
      this.dirty = true;
      return true;
    }
    return false;
  }

  poll(initial = false) {
    for (const t of this.tracked.values()) {
      const lines = t.tail.read();
      if (lines.length) {
        const before = t.session.version;
        // Historical records keep their own timestamps; reset the guess first.
        if (t.fresh) t.session.lastActivity = 0;
        // Most agents log JSON lines; raw adapters (Ollama) read plain text.
        if (t.adapter.raw) for (const line of lines) t.adapter.handle(t.session, line, t.state);
        else parseLines(lines, (rec) => t.adapter.handle(t.session, rec, t.state));
        if (t.fresh && !t.session.lastActivity) t.session.lastActivity = fs.statSync(t.tail.file).mtimeMs;
        if (t.session.version !== before) this.dirty = true;
      }
      if (t.fresh) {
        t.fresh = false;
        t.state.live = true;
      }
    }
    for (const t of this.tracked.values()) if (t.adapter.tick) t.adapter.tick(t.session, t.state);
    this.folders.tick();
    this.checkTransitions(initial);
    this.checkCollisions(initial);
    this.emitUpdate();
  }

  allSessions() {
    const list = [...this.tracked.values()].map((t) => t.session);
    if (this.enabled('ollama')) list.push(...this.hubSessions.values());
    if (this.enabled('folders')) list.push(...this.folders.sessions());
    return list;
  }

  // Hub Ollama conversations have separate identities from the server log.
  // Build their focus views from bridge events instead of merging every chat.
  ollamaEvent(ev) {
    if (ev.agent !== 'ollama') return;
    if (ev.kind === 'started') {
      const session = new Session({ id: ev.raw, agent: 'ollama', file: '' });
      session.cwd = ev.cwd || '';
      this.hubSessions.set(ev.raw, session);
      this.hubRuns.set(ev.sessionId, ev.raw);
    }
    const id = this.hubRuns.get(ev.sessionId) || ev.sessionId.replace(/#room$/, '');
    const session = this.hubSessions.get(id);
    if (!session) return;
    const now = Date.now();
    if (ev.kind === 'sent') session.userPrompt(now, ev.text);
    else if (ev.kind === 'reply-delta') {
      session.lastReply = (session.lastReply || '') + ev.text;
    } else if (ev.kind === 'reply') session.reply(now, ev.text);
    else if (ev.kind === 'closed') {
      session.endTurn(now);
      this.hubRuns.delete(ev.sessionId);
    }
    this.dirty = true;
  }

  // One "needs you" ping per request (session + when the wait began). Sure
  // signals ping at once; guesses only once they have held for a while.
  checkNeeds(s, now, initial) {
    const st = s.status(now);
    if (st.key !== 'attention') return;
    const notified = this.notifiedNeeds || (this.notifiedNeeds = new Set());
    const key = `${s.id}|${st.since || 0}`;
    if (notified.has(key)) return;
    if (!initial && !st.sure && now - (st.since || now) < NEEDS_GUESS_MS) return;
    notified.add(key);
    if (!initial) this.emit('needs', { session: s.summary(now) });
  }

  checkTransitions(initial) {
    const now = Date.now();
    for (const s of this.allSessions()) {
      const status = s.status(now).key;
      const prev = this.lastStatus.get(s.id);
      this.lastStatus.set(s.id, status);
      this.checkNeeds(s, now, initial);
      if (initial || prev === undefined || prev === status) continue;
      this.dirty = true;
      this.emit('transition', { session: s.summary(now), from: prev, to: status });
    }
  }

  // Two sessions that aren't working together editing the same file within
  // COLLISION_MS. Teammates (one hub task, or the Room) are meant to share
  // files, so they count as one. The folder watcher sees everyone's edits.
  findCollisions(now = Date.now()) {
    const team = this.teamOf ? this.teamOf() : new Map(); // sessionId -> team key
    const byFile = new Map();
    for (const s of this.allSessions()) {
      if (s.agent === 'folders') continue;
      for (const [file, f] of s.files) {
        if (!f.lastEdit || now - f.lastEdit > COLLISION_MS) continue;
        const key = process.platform === 'win32' ? file.toLowerCase() : file;
        const hit = byFile.get(key) || { file, name: path.basename(file), sessions: [] };
        hit.sessions.push({ id: s.id, agent: s.agent, title: s.summary(now).title, lastEdit: f.lastEdit });
        byFile.set(key, hit);
      }
    }
    return [...byFile.entries()]
      .filter(([, hit]) => new Set(hit.sessions.map((x) => team.get(x.id) || x.id)).size > 1)
      .map(([key, hit]) => ({ key: key + '|' + hit.sessions.map((x) => x.id).sort().join('|'), ...hit, last: Math.max(...hit.sessions.map((x) => x.lastEdit)) }))
      .sort((a, b) => b.last - a.last);
  }

  checkCollisions(initial) {
    const list = this.findCollisions();
    const seen = this.seenCollisions || (this.seenCollisions = new Set());
    for (const c of list) {
      if (seen.has(c.key)) continue;
      seen.add(c.key);
      if (!initial) this.emit('collision', c);
    }
    if (list.map((c) => c.key).join() !== (this.collisions || []).map((c) => c.key).join()) this.dirty = true;
    this.collisions = list;
  }

  emitUpdate() {
    // Status depends on the clock, so refresh at least every few polls.
    this.ticks = (this.ticks || 0) + 1;
    if (!this.dirty && this.ticks % 4) return;
    this.dirty = false;
    this.emit('update', this.snapshot());
  }

  snapshot() {
    const now = Date.now();
    const sessions = this.allSessions()
      .map((s) => s.summary(now))
      .filter((s) => !s.empty || s.agent === 'folders')
      .sort((a, b) => rank(a) - rank(b) || b.lastActivity - a.lastActivity);
    const counts = { working: 0, attention: 0, finished: 0, idle: 0, stalled: 0 };
    for (const s of sessions) counts[s.status.key]++;
    return { now, sessions, counts, collisions: this.collisions || [] };
  }

  // Applies `claude agents` status to Claude sessions. An idle process with an
  // open turn and nothing pending means the reply is done; close the turn now
  // rather than waiting for the turn_duration record.
  applyLive(live) {
    const fresh = live.fresh();
    let unknown = false;
    for (const t of this.tracked.values()) {
      if (t.session.agent !== 'claude') continue;
      const s = t.session;
      const entry = live.get(s.id.slice('claude:'.length));
      s.liveInfo = { entry, fresh };
      if (fresh && entry && entry.status === 'idle' && s.turnActive && !s.pending.size && Date.now() - s.lastActivity > 3000) {
        s.endTurn(s.lastActivity);
      }
    }
    for (const id of live.map.keys()) if (!this.tracked.has('claude:' + id)) unknown = true;
    if (unknown) this.discover();
    this.dirty = true;
  }

  // Headless runs (claude -p) don't record a turn-end marker; the caller
  // knows when the process exits and closes the turn here.
  endTurn(id) {
    const s = this.allSessions().find((x) => x.id === id);
    if (s && s.turnActive) {
      s.endTurn(Date.now());
      this.dirty = true;
    }
  }

  detail(id) {
    const s = this.allSessions().find((x) => x.id === id);
    if (!s) return null;
    return { ...s.detail(), durationPool: this.durationPool(s) };
  }

  // Past turn lengths used to estimate the current one: this session's own
  // history counts triple, then every other session of the same agent.
  durationPool(s) {
    const own = s.turnDurations.slice(-60);
    const others = [];
    for (const t of this.tracked.values()) {
      if (t.session !== s && t.session.agent === s.agent) others.push(...t.session.turnDurations);
    }
    return [...own, ...own, ...own, ...others.slice(-400)].sort((a, b) => a - b);
  }
}

const ORDER = { attention: 0, working: 1, finished: 2, stalled: 3, idle: 4 };
function rank(s) {
  return ORDER[s.status.key] ?? 5;
}

module.exports = { Monitor, ADAPTERS };

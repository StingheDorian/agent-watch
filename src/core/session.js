// Normalized session model shared by every agent adapter.
// Adapters translate their own log format into calls on this object.

const path = require('path');

const MAX_EVENTS = 600;
const MAX_SPANS = 200;
const MAX_TOKEN_LOG = 4000;

// How long an unanswered tool call may sit before we suspect the agent is
// blocked on the user (permission prompt). Commands, fetches and subagents
// legitimately run long; in auto-approving modes prompts are rare anyway.
const SLOW_TOOLS = /^(Bash|PowerShell|Shell|run_in_terminal|Monitor|Agent|Task|WebFetch|WebSearch|mcp__.*)$/;
const AUTO_MODES = new Set(['auto', 'bypassPermissions', 'acceptEdits', 'dontAsk']);
// A turn with no activity for this long is treated as stalled / abandoned.
const STALE_AFTER_MS = 10 * 60_000;
const GONE_AFTER_MS = 60 * 60_000; // a task silent this long was abandoned, not stalled
// "Finished" stays highlighted for this long, then fades to idle.
const FINISHED_FOR_MS = 30 * 60_000;

// Tools that always mean "the agent is waiting on you".
const ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

class Session {
  constructor({ id, agent, file }) {
    this.id = id;
    this.agent = agent;
    this.file = file;
    this.title = '';
    this.cwd = '';
    this.model = '';
    this.permissionMode = '';
    this.startedAt = 0;
    this.lastActivity = 0;
    this.turnActive = false;
    this.turnStartedAt = 0;
    this.lastTurnEndedAt = 0;
    this.lastTurnMs = 0;
    this.turnDurations = []; // finished turns, for time estimates
    this.plan = null; // { at, steps: [{ text, status }] } from the agent's own todo list
    this.events = [];
    this.pending = new Map(); // toolCallId -> event
    this.files = new Map(); // path -> { reads, edits, last }
    this.toolCounts = {};
    this.tokens = { input: 0, output: 0, cached: 0 };
    this.tokenLog = []; // [ts, freshTokens] per model call, for tokens-per-minute
    this.spans = []; // { start, end, prompt } per turn, for the timeline
    this.cost = null; // agent-specific credits/cost when known
    this.turns = 0;
    this.errors = 0;
    this.firstPrompt = '';
    this.lastPrompt = '';
    this.lastReply = '';
    this.version = 0;
  }

  touch(ts) {
    const t = toMs(ts);
    if (!t) return;
    if (!this.startedAt || t < this.startedAt) this.startedAt = t;
    if (t > this.lastActivity) this.lastActivity = t;
  }

  push(ev) {
    ev.ts = toMs(ev.ts) || this.lastActivity || Date.now();
    this.touch(ev.ts);
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.version++;
    return ev;
  }

  userPrompt(ts, text) {
    text = clean(text);
    if (!text) return;
    if (!this.firstPrompt) this.firstPrompt = text;
    this.lastPrompt = text;
    this.startTurn(ts);
    const span = this.spans[this.spans.length - 1];
    if (span && !span.prompt) span.prompt = clean(text, 120);
    this.push({ ts, kind: 'user', text });
  }

  reply(ts, text) {
    text = clean(text);
    if (!text) return;
    this.lastReply = text;
    this.push({ ts, kind: 'assistant', text });
  }

  startTurn(ts) {
    if (!this.turnActive) {
      this.turnActive = true;
      this.turnStartedAt = toMs(ts) || Date.now();
      this.turns++;
      this.spans.push({ start: this.turnStartedAt, end: 0, prompt: '' });
      if (this.spans.length > MAX_SPANS) this.spans.shift();
    }
    this.touch(ts);
    this.version++;
  }

  endTurn(ts, durationMs) {
    const t = toMs(ts) || Date.now();
    // The app may have closed this turn early (live status went idle); the
    // real turn_duration record then just corrects it instead of duplicating.
    if (!this.turnActive && durationMs && this.lastTurnEndedAt && Math.abs(t - this.lastTurnEndedAt) < 120_000) {
      this.lastTurnMs = durationMs;
      this.turnDurations[this.turnDurations.length - 1] = durationMs;
      const done = [...this.events].reverse().find((e) => e.kind === 'turn');
      if (done) done.text = `Finished in ${fmtDur(durationMs)}`;
      this.lastTurnEndedAt = t;
      const last = this.spans[this.spans.length - 1];
      if (last) last.end = t;
      this.version++;
      return;
    }
    if (this.turnActive || durationMs) {
      this.lastTurnMs = durationMs || (this.turnStartedAt ? t - this.turnStartedAt : 0);
      if (this.lastTurnMs > 0) this.turnDurations.push(this.lastTurnMs);
      this.push({ ts: t, kind: 'turn', text: 'Finished' + (this.lastTurnMs ? ` in ${fmtDur(this.lastTurnMs)}` : '') });
    }
    const open = this.spans[this.spans.length - 1];
    if (open && !open.end) open.end = t;
    this.turnActive = false;
    this.lastTurnEndedAt = t;
    this.pending.clear();
    this.version++;
  }

  // Fresh tokens = everything except cache reads (those are cheap re-reads of
  // context and would drown out real usage).
  addTokens(ts, fresh) {
    if (!(fresh > 0)) return;
    this.tokenLog.push([toMs(ts) || Date.now(), fresh]);
    if (this.tokenLog.length > MAX_TOKEN_LOG) this.tokenLog.splice(0, this.tokenLog.length - MAX_TOKEN_LOG);
  }

  toolStart(ts, { id, tool, text, label, files = [], edit = false }) {
    this.startTurn(ts);
    this.toolCounts[tool] = (this.toolCounts[tool] || 0) + 1;
    for (const f of files) this.fileTouched(f, edit, ts);
    const ev = this.push({ ts, kind: 'tool', tool, text: clean(text, 400), label: clean(label, 140), files, edit, status: 'running' });
    if (id) this.pending.set(id, ev);
    else ev.status = 'done';
    return ev;
  }

  toolEnd(ts, id, { error = false, output = '' } = {}) {
    const ev = this.pending.get(id);
    this.touch(ts);
    if (!ev) return;
    this.pending.delete(id);
    ev.status = error ? 'error' : 'done';
    ev.endedAt = toMs(ts);
    if (output) ev.output = clean(output, 600);
    if (error) this.errors++;
    this.version++;
  }

  setPlan(ts, steps) {
    this.plan = { at: toMs(ts) || Date.now(), steps: steps.filter((s) => s.text) };
    this.version++;
  }

  fileTouched(file, edit, ts) {
    if (!file) return;
    file = normPath(file);
    const rec = this.files.get(file) || { reads: 0, edits: 0, last: 0, lastEdit: 0 };
    rec.last = toMs(ts) || Date.now();
    if (edit) {
      rec.edits++;
      rec.lastEdit = rec.last;
    } else rec.reads++;
    this.files.set(file, rec);
  }

  // Derived status, computed at read time so it ages correctly.
  status(now = Date.now()) {
    const live = this.liveInfo;
    if (live && live.fresh) {
      const e = live.entry;
      const ask = [...this.pending.values()].find((ev) => ASK_TOOLS.has(ev.tool));
      if (e && ask) return { key: 'attention', label: 'Asking you', since: ask.ts, sure: true };
      if (e && e.status === 'idle' && this.turnActive && this.pending.size) {
        // Process is idle yet a tool call is unanswered: a permission prompt.
        const oldest = [...this.pending.values()][0];
        if (now - oldest.ts > 3000) return { key: 'attention', label: 'Needs your OK', since: oldest.ts, hint: `${oldest.tool} waiting for approval`, sure: true };
      }
      if (e && e.status && e.status !== 'busy' && e.status !== 'idle') return { key: 'attention', label: 'Needs you', hint: e.status, since: this.lastActivity, sure: true };
      if (e && e.status === 'busy' && !this.turnActive) return { key: 'working', label: 'Working', since: this.lastActivity };
    }
    const quiet = now - this.lastActivity;
    if (this.turnActive) {
      if (quiet > GONE_AFTER_MS) return { key: 'idle', label: 'Stopped', hint: `nothing for ${fmtDur(quiet)}` };
      if (quiet > STALE_AFTER_MS) return { key: 'stalled', label: 'Stalled', hint: `quiet for ${fmtDur(quiet)}` };
      let oldest = null;
      for (const ev of this.pending.values()) if (!oldest || ev.ts < oldest.ts) oldest = ev;
      if (oldest) {
        if (ASK_TOOLS.has(oldest.tool)) return { key: 'attention', label: 'Asking you', since: oldest.ts, sure: true };
        const auto = AUTO_MODES.has(this.permissionMode);
        const limit = SLOW_TOOLS.test(oldest.tool) ? (auto ? 600_000 : 120_000) : auto ? 60_000 : 10_000;
        if (now - oldest.ts > limit)
          return { key: 'attention', label: 'Needs you?', since: oldest.ts, hint: `${oldest.tool} waiting ${fmtDur(now - oldest.ts)}` };
      }
      return { key: 'working', label: 'Working', since: this.turnStartedAt };
    }
    if (this.lastTurnEndedAt && now - this.lastTurnEndedAt < FINISHED_FOR_MS)
      return { key: 'finished', label: 'Finished', since: this.lastTurnEndedAt };
    return { key: 'idle', label: 'Idle' };
  }

  currentStep() {
    let ev = [...this.pending.values()].pop();
    for (let i = this.events.length - 1; !ev && i >= 0 && i > this.events.length - 40; i--) if (this.events[i].kind === 'tool') ev = this.events[i];
    return ev ? clean(ev.label || ev.tool, 70) : '';
  }

  currentAction() {
    const last = [...this.pending.values()].pop();
    if (last) return `${last.tool}: ${last.text}`;
    if (!this.turnActive) return this.lastReply ? 'Said: ' + this.lastReply : '';
    for (let i = this.events.length - 1; i >= 0; i--) {
      const e = this.events[i];
      if (e.kind === 'tool') return `${e.tool}: ${e.text}`;
      if (e.kind === 'assistant') return e.text;
    }
    return 'Thinking…';
  }

  summary(now = Date.now()) {
    return {
      id: this.id,
      agent: this.agent,
      title: roomTitle(this.firstPrompt) || clean(this.title || this.firstPrompt || '(untitled session)', 120),
      cwd: this.cwd,
      project: this.cwd ? path.basename(this.cwd) : '',
      model: this.model,
      status: this.status(now),
      action: clean(this.currentAction(), 160),
      // Short human label of the current step, e.g. "Edit app.js".
      step: this.turnActive ? this.currentStep() : '',
      // Files edited during the current task, newest first (for the colony).
      recentFiles: [...this.files.entries()]
        .filter(([, f]) => f.edits && f.last >= this.turnStartedAt - 1000)
        .sort((x, y) => y[1].last - x[1].last)
        .slice(0, 6)
        .map(([p, f]) => ({ path: p, name: path.basename(p), last: f.last, edits: f.edits })),
      startedAt: this.startedAt,
      lastActivity: this.lastActivity,
      turns: this.turns,
      errors: this.errors,
      tokens: this.tokens,
      cost: this.cost,
      fileCount: this.files.size,
      editCount: [...this.files.values()].reduce((n, f) => n + f.edits, 0),
      version: this.version,
      empty: this.events.length === 0,
      // For the colony view: steps fed this task, and a running total so the UI
      // can tell when a new step happened without fetching the full detail.
      turnSteps: this.events.filter((e) => e.kind === 'tool' && e.ts >= this.turnStartedAt - 1000).length,
      toolTotal: Object.values(this.toolCounts).reduce((n, v) => n + v, 0),
      turnStartedAt: this.turnStartedAt,
      live: this.liveInfo && this.liveInfo.entry ? { kind: this.liveInfo.entry.kind, shortId: this.liveInfo.entry.shortId, status: this.liveInfo.entry.status } : null,
    };
  }

  detail(now = Date.now()) {
    return {
      ...this.summary(now),
      file: this.file,
      lastPrompt: this.lastPrompt,
      lastTurnMs: this.lastTurnMs,
      turnStartedAt: this.turnStartedAt,
      turnActive: this.turnActive,
      turnDurations: this.turnDurations,
      permissionMode: this.permissionMode,
      threadId: this.threadId || null,
      plan: this.plan,
      events: this.events,
      files: [...this.files.entries()]
        .map(([p, r]) => ({ path: p, ...r }))
        .sort((a, b) => b.last - a.last),
      toolCounts: this.toolCounts,
    };
  }
}

// Hub group-room sessions start with setup instructions; name them plainly.
function roomTitle(prompt) {
  const m = /^You are (Claude|GPT) in a group room in the Agent Watch hub/.exec(prompt || '');
  return m ? `Room · ${m[1]}` : '';
}

function toMs(ts) {
  if (!ts) return 0;
  if (typeof ts === 'number') return ts < 1e12 ? ts * 1000 : ts;
  const t = Date.parse(ts);
  return Number.isNaN(t) ? 0 : t;
}

function clean(text, max = 2000) {
  if (text == null) return '';
  if (typeof text !== 'string') text = JSON.stringify(text);
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function normPath(p) {
  p = String(p);
  if (p.startsWith('file:///')) p = decodeURIComponent(p.slice(8));
  if (/^\/[a-zA-Z]:/.test(p)) p = p.slice(1);
  return p.replace(/\//g, path.sep);
}

function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

module.exports = { Session, toMs, clean, normPath, fmtDur };

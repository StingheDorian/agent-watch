// The cowork area's state: a task board and a group room, saved under the
// app's data folder. Work is done by the bridge; this module decides what to
// send where and listens to the bridge's events to keep cards and the room
// up to date.

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const NAMES = { claude: 'Claude', codex: 'GPT', ollama: 'Ollama' };
const STATUSES = ['queued', 'working', 'review', 'done', 'failed'];

class Cowork extends EventEmitter {
  constructor({ bridge, dataDir, continueSession }) {
    super();
    this.bridge = bridge;
    this.file = path.join(dataDir, 'cowork.json');
    // continueSession(sessionId, text) sends a follow-up; main owns the lookup
    // (it needs the watcher's session details).
    this.continueSession = continueSession;
    // Ollama's chat history lives in memory inside Bridge. Rehydrate it from
    // the saved Room transcript the first time Ollama speaks after an app restart.
    this.ollamaNeedsContext = true;
    // bridge key -> { type: 'task', taskId } | { type: 'room', agent }. Kept for
    // the app's lifetime: a run's "started" can arrive after its "closed".
    this.routes = new Map();
    this.load();
  }

  load() {
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {}
    this.tasks = data.tasks || [];
    this.spaces = Array.isArray(data.spaces) ? data.spaces : [];
    this.room = data.room || { messages: [], sessions: {}, seen: {} };
    // Anything that was running when the app closed can't still be ours.
    for (const t of this.tasks) if (t.status === 'working') t.status = 'review';
    this.room.busy = {};
    this.room.auto = null;
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        fs.writeFileSync(this.file, JSON.stringify({ tasks: this.tasks, spaces: this.spaces, room: { ...this.room, busy: undefined } }, null, 2));
      } catch {}
    }, 300);
    this.emit('change');
  }

  state() {
    return { tasks: this.tasks, spaces: this.spaces, room: this.room };
  }

  createSpace({ name, cwd, agents, allowWeb }) {
    name = String(name || '').trim().slice(0, 80);
    if (!name) throw new Error('Give this workspace a name.');
    if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error('Choose an existing working folder.');
    const space = {
      id: 's' + Date.now().toString(36),
      name,
      cwd: fs.realpathSync(cwd),
      agents: [...new Set((agents || []).filter((agent) => NAMES[agent]))],
      allowWeb: !!allowWeb,
      createdAt: Date.now(),
    };
    this.spaces.unshift(space);
    this.save();
    return space;
  }

  updateSpace(id, patch = {}) {
    const space = this.spaces.find((item) => item.id === id);
    if (!space) throw new Error('Workspace not found.');
    if (patch.cwd != null) {
      if (!fs.existsSync(patch.cwd) || !fs.statSync(patch.cwd).isDirectory()) throw new Error('Choose an existing working folder.');
      space.cwd = fs.realpathSync(patch.cwd);
    }
    if (patch.agents) space.agents = [...new Set(patch.agents.filter((agent) => NAMES[agent]))];
    if (patch.allowWeb != null) space.allowWeb = !!patch.allowWeb;
    this.save();
    return space;
  }

  deleteSpace(id) {
    this.spaces = this.spaces.filter((space) => space.id !== id);
    this.save();
  }

  // ---- board -------------------------------------------------------------------

  addTask({ title, prompt, cwd, kind, agents, allowWeb }) {
    prompt = String(prompt || '').trim();
    if (!prompt) throw new Error('Describe the task.');
    const task = {
      id: 't' + Date.now().toString(36),
      title: String(title || '').trim() || prompt.split('\n')[0].slice(0, 80),
      prompt,
      cwd: cwd || '',
      kind: kind === 'chat' ? 'chat' : 'work',
      allowWeb: !!allowWeb,
      agents: (agents || []).filter((a) => NAMES[a]),
      status: 'queued',
      runs: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.tasks.unshift(task);
    this.save();
    return task;
  }

  runTask(id, agents) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw new Error('Task not found.');
    agents = (agents && agents.length ? agents : task.agents).filter((a) => NAMES[a]);
    if (!agents.length) throw new Error('Assign the task to at least one agent first.');
    if (task.kind === 'work' && agents.some((agent) => agent !== 'ollama') && !task.cwd) throw new Error('Pick a folder for this task.');
    if (task.kind === 'work' && agents.includes('ollama') && !task.cwd) throw new Error('Choose a folder to grant Ollama workspace access.');
    task.agents = agents;
    for (const agent of agents) {
      const key = this.bridge.start({ agent, kind: task.kind, cwd: task.cwd, allowWeb: task.allowWeb, text: task.prompt });
      task.runs.push({ agent, key, sessionId: null, state: 'running', startedAt: Date.now() });
      this.routes.set(key, { type: 'task', taskId: task.id });
    }
    task.status = 'working';
    task.updatedAt = Date.now();
    this.save();
  }

  moveTask(id, status) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task || !STATUSES.includes(status)) return;
    task.status = status;
    task.updatedAt = Date.now();
    this.save();
  }

  deleteTask(id) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) return;
    for (const r of task.runs) if (r.state === 'running') this.bridge.stop(r.key);
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.save();
  }

  // ---- room --------------------------------------------------------------------

  // The user speaks; each chosen AI gets everything it hasn't seen yet.
  // With autopilot (turns > 0) the hub then relays replies between the AIs
  // for that many turns, so the user doesn't have to.
  roomSay(text, agents, turns = 0) {
    text = String(text || '').trim();
    if (!text) throw new Error('Type something.');
    agents = agents.filter((a) => NAMES[a]);
    this.room.participants = agents;
    this.room.messages.push({ id: 'm' + Date.now().toString(36), from: 'you', text, ts: Date.now() });
    this.setAuto(agents, turns);
    this.save();
    for (const agent of agents) this.roomAsk(agent);
  }

  // Each AI responds to what the others said last (optionally on autopilot).
  roomDiscuss(agents, turns = 0) {
    agents = agents.filter((a) => NAMES[a]);
    this.room.participants = agents;
    this.setAuto(agents, turns);
    for (const agent of agents) this.roomAsk(agent, true);
  }

  setAuto(agents, turns) {
    this.room.auto = turns > 0 && agents.length > 1 ? { left: turns, total: turns, agents } : null;
  }

  roomStopAuto() {
    if (!this.room.auto) return;
    this.room.auto = null;
    this.roomNote('autopilot stopped');
  }

  roomNote(text) {
    this.room.messages.push({ id: 'm' + Date.now().toString(36) + 's', from: 'system', text, ts: Date.now() });
    this.save();
  }

  // After one AI finishes, hand the floor to the other if autopilot allows.
  autoNext(justSpoke) {
    const auto = this.room.auto;
    if (!auto) return;
    for (const other of auto.agents) {
      if (other === justSpoke || this.room.busy[other] || auto.left <= 0) continue;
      auto.left--;
      this.roomAsk(other, true, true);
    }
    if (auto.left <= 0 && !auto.agents.some((a) => this.room.busy[a])) {
      this.room.auto = null;
      this.roomNote(`autopilot finished after ${auto.total} turns — your move`);
    }
    this.save();
  }

  roomAsk(agent, discuss = false, onAuto = false) {
    if (this.room.busy[agent]) return;
    const msgs = this.room.messages;
    const seen = this.room.seen[agent] || 0;
    const sessionId = this.room.sessions[agent];
    const restoreOllamaContext = agent === 'ollama' && sessionId && this.ollamaNeedsContext;
    const fresh = (restoreOllamaContext ? msgs.filter((m) => m.from !== 'system').slice(-12) : msgs.slice(seen)).filter((m) => m.from !== agent || restoreOllamaContext);
    if (!fresh.length) return;
    const present = [...new Set([...(this.room.participants || ['claude', 'codex']), agent])];
    const other = present.filter((a) => a !== agent).map((a) => NAMES[a]).join(' and ') || 'the others';
    const label = (m) => (m.from === 'you' ? 'User' : NAMES[m.from]);
    let prompt = fresh.map((m) => `[${label(m)}]: ${m.text}`).join('\n\n');
    if (!this.room.sessions[agent]) {
      prompt =
        `You are ${NAMES[agent]} in a group room in the Agent Watch hub, together with the user and ${other}. ` +
        `Messages are labelled [User], ${present.map((a) => `[${NAMES[a]}]`).join(', ')}. Reply as ${NAMES[agent]}, conversationally and concisely; ` +
        `you may agree, disagree with or build on what ${other} said. Do not prefix your reply with your name. ` +
        `Write only your own reply — never write lines for anyone else, and never invent what others said. ` +
        `The hub can relay replies between you and ${other} automatically, so address ${other} directly when you want its view.\n\n` +
        prompt;
    }
    if (onAuto) {
      const left = this.room.auto ? this.room.auto.left : 0;
      prompt +=
        `\n\n(Autopilot: the hub relays your reply straight to ${other}; ${left} relayed turn${left === 1 ? '' : 's'} left before the user steps in. ` +
        `Talk to ${other} directly and use your turn to move the current conversation or task forward. Don't just say you'll wait, switch topics, or end the task early.)`;
    } else if (discuss) prompt += `\n\n(Respond to ${other}'s latest message.)`;
    if (agent === 'ollama') {
      prompt =
        `You are Ollama, an active participant in this ongoing group conversation with ${other}. ` +
        `Respond directly to the latest messages and contribute something useful. Don't ask what to do next or suggest changing topics. ` +
        `If the group is co-writing a story or other content, write the next few sentences and leave an opening for the others; don't wrap it up unless the user asks.\n\n` +
        prompt;
      if (onAuto) {
        prompt +=
          `\n\n(Important: this is one step in an ongoing autopilot exchange, not the ending. Advance the current story or topic; do not conclude, summarize, switch tasks, or ask the user what happens next. ` +
          `For a story, add a new event and leave it unresolved for ${other} to continue.)`;
      }
    }
    this.room.seen[agent] = msgs.length;
    if (restoreOllamaContext) this.ollamaNeedsContext = false;
    this.room.busy[agent] = true;
    this.emit('change');

    try {
      if (sessionId) {
        this.routes.set(agent === 'ollama' ? `${sessionId}#room` : sessionId, { type: 'room', agent });
        this.continueSession(sessionId, prompt);
      } else {
        const key = this.bridge.start({ agent, kind: 'chat', text: prompt, conv: 'room' });
        this.routes.set(key, { type: 'room', agent });
      }
    } catch (err) {
      this.room.busy[agent] = false;
      this.room.messages.push({ id: 'm' + Date.now().toString(36), from: 'system', text: `${NAMES[agent]}: ${err.message}`, ts: Date.now() });
      this.save();
    }
  }

  roomClear() {
    // Detach routes before stopping: stop may itself emit final events.
    const keys = [];
    for (const [key, route] of this.routes) {
      if (route.type !== 'room') continue;
      this.routes.delete(key);
      keys.push(key);
    }
    for (const key of keys) this.bridge.stop(key);
    this.room = { messages: [], sessions: {}, seen: {}, busy: {}, auto: null };
    this.ollamaNeedsContext = true;
    this.save();
  }

  // ---- bridge events ---------------------------------------------------------------

  // sessionId -> team key, for sessions the hub put together on purpose.
  teamMap() {
    const team = new Map();
    for (const task of this.tasks) for (const run of task.runs || []) if (run.sessionId) team.set(run.sessionId, 'task:' + task.id);
    for (const id of Object.values(this.room.sessions || {})) if (id) team.set(id, 'room');
    return team;
  }

  onEvent(ev) {
    const route = this.routes.get(ev.sessionId);
    if (!route) return;
    if (route.type === 'room') return this.onRoomEvent(route.agent, ev);
    const task = this.tasks.find((t) => t.id === route.taskId);
    const run = task && task.runs.find((r) => r.key === ev.sessionId);
    if (!run) return;
    if (ev.kind === 'started' && ev.newSessionId) run.sessionId = ev.newSessionId;
    else if (ev.kind === 'reply') run.lastReply = ev.text.slice(0, 400);
    else if (ev.kind === 'closed') {
      run.state = ev.code ? 'failed' : 'done';
      run.endedAt = Date.now();
      if (ev.code && ev.text) run.error = ev.text;
      if (task.runs.every((r) => r.state !== 'running')) {
        task.status = task.runs.some((r) => r.state === 'done') ? 'review' : 'failed';
      }
    } else return;
    task.updatedAt = Date.now();
    this.save();
  }

  onRoomEvent(agent, ev) {
    if (ev.kind === 'started' && ev.newSessionId) {
      this.room.sessions[agent] = ev.newSessionId;
    } else if (ev.kind === 'reply') {
      // Small local models sometimes script the others' lines too
      // ("[Claude]: ..."); keep only what this AI said itself.
      const cut = ev.text.search(/\n?\s*\[(User|Claude|GPT|Ollama)\]\s*:/);
      if (cut === 0) return;
      if (cut > 0) ev = { ...ev, text: ev.text.slice(0, cut).trim() };
      // Several text blocks in one turn become one message.
      const last = this.room.messages[this.room.messages.length - 1];
      const turnKey = ev.sessionId + ':' + (this.room.turn || 0);
      if (last && last.from === agent && last.turnKey === turnKey) last.text += '\n\n' + ev.text;
      else this.room.messages.push({ id: 'm' + Date.now().toString(36) + agent, from: agent, text: ev.text, ts: Date.now(), turnKey });
    } else if (ev.kind === 'sent') {
      this.room.turn = (this.room.turn || 0) + 1;
      return;
    } else if (ev.kind === 'closed') {
      this.room.busy[agent] = false;
      if (ev.code && ev.text) {
        this.room.messages.push({ id: 'm' + Date.now().toString(36), from: 'system', text: `${NAMES[agent]} stopped: ${ev.text}`, ts: Date.now() });
        this.room.auto = null; // don't keep relaying into a failure
      } else if (this.room.auto) {
        // A short pause so replies can be read and the session settles.
        const room = this.room;
        setTimeout(() => { if (this.room === room) this.autoNext(agent); }, 1500);
      }
    } else if (ev.kind === 'error') {
      this.room.messages.push({ id: 'm' + Date.now().toString(36), from: 'system', text: `${NAMES[agent]}: ${ev.text}`, ts: Date.now() });
    } else return;
    this.save();
  }
}

module.exports = { Cowork };

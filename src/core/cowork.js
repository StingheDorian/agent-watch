// The cowork area's state: a task board and group Rooms, saved under the
// app's data folder. Work is done by the bridge; this module decides what to
// send where and listens to the bridge's events to keep cards and Rooms up
// to date.
//
// Each Room is one mission: its own conversation, work folders, team (which
// AIs, each with a role and edit or read-only access) and workflow:
//   free    — you pick who answers each message; autopilot can relay.
//   discuss — everyone answers and nobody may change files.
//   build   — one pass per message: Lead plans, Researcher digs, Builder
//             implements, Reviewer checks, each seeing the others' replies.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Review } = require('./review');

const NAMES = { claude: 'Claude', codex: 'GPT', ollama: 'Ollama' };
const STATUSES = ['queued', 'working', 'review', 'done', 'failed'];

const ROLES = {
  lead: { label: 'Lead', brief: 'You are the Lead: turn the goal into concrete steps, say who should do what, and keep the team on track. Don’t do all the work yourself.' },
  researcher: { label: 'Researcher', brief: 'You are the Researcher: find the facts, docs, code locations and options the team needs, and report them concisely.' },
  builder: { label: 'Builder', brief: 'You are a Builder: carry out the agreed changes in the work folders, then say briefly what you changed and what is left.' },
  reviewer: { label: 'Reviewer', brief: 'You are the Reviewer: check the others’ work (read the changed files), point out bugs and risks, and say clearly whether it is ready.' },
  member: { label: 'Member', brief: '' },
};
const BUILD_ORDER = ['lead', 'researcher', 'builder', 'reviewer', 'member'];
const WORKFLOWS = ['free', 'discuss', 'build'];
const NEW_SESSION_CONTEXT = 60; // conversation messages a fresh Room session starts with
const NOTES_FILE = 'ROOM_NOTES.md'; // shared facts, kept in the first work folder
const NOTES_MAX = 12000;
// Tool-activity lines ("Claude: PowerShell") are UI noise, not conversation.
const isToolNote = (m) => m.tool || m.control || (m.from === 'system' && /^(Claude|GPT|Ollama): [\w.:-]+$/.test(m.text));
// A message that only tells the AIs to stop: "stop", "Stop talking now!",
// "enough", "ok stop please", "halt", German "stopp" / "hört auf" / "Schluss".
// "stop using var" is an instruction, not a stop, so it doesn't match.
const STOP_WORD = /^(stop+|halt|pause|enough|quiet|silence|shut up|be quiet|cut it out|that'?s enough|stopp+|aufhören|hört auf|hoer?t auf|ruhe|schluss|genug)$/;
const STOP_FILLER = new Set(['ok', 'okay', 'hey', 'please', 'pls', 'now', 'right', 'it', 'talking', 'chatting', 'everyone', 'everybody', 'all', 'both', 'of', 'you', 'guys', 'there', 'thanks', 'thank', 'the', 'conversation', 'discussion', 'to', 'each', 'other', 'and', 'wait', 'for', 'me', 'jetzt', 'bitte', 'alle', 'beide', 'danke', 'mal', 'sofort', 'reden']);
function isStopRequest(text) {
  const words = String(text).toLowerCase().replace(/[^\p{L}\s']/gu, ' ').split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 8) return false;
  // Some stop word or phrase, and nothing around it but filler.
  for (let i = 0; i < words.length; i++) {
    for (let n = Math.min(3, words.length - i); n >= 1; n--) {
      if (!STOP_WORD.test(words.slice(i, i + n).join(' '))) continue;
      if ([...words.slice(0, i), ...words.slice(i + n)].every((x) => STOP_FILLER.has(x))) return true;
    }
  }
  return false;
}
// ---- autopilot loop guard ----
// On autopilot the AIs may answer [PASS] (nothing to add) or [DONE] (settled).
// Models don't always use them, so the hub also treats acknowledgements,
// near-repeats and error text as "nothing new". When every AI's latest turn
// is quiet or done, the relay stops instead of burning the remaining turns.
const AUTO_INFINITE_CAP = 50; // ∞ autopilot still stops here
const PASS = /^[\s*_`>(]*\[PASS\][\s*_`.)!]*$/i;
const DONE = /\[DONE\]:?/gi;
const ACK_WHOLE = /^(agreed|ok(ay)?|sounds good|thanks?( you)?|great|perfect|fair( enough)?|got it|same( here)?|yes|yep|right|noted|understood|will do|done|cool|nice|exactly|absolutely)(,? (gpt|claude|ollama|everyone|all))?[.!]*$/i;
const ACK_PHRASE = /\b(holding|standing by|stand by|nothing (new |more |further |else )?to add|leave it there|no further (input|comments?|points?|additions?)|waiting (for|on) (the )?user|over to (you|the user)|i'?ll wait|let'?s wait|until the user (replies|responds|weighs in)|that covers it|we'?re aligned|i'?ve (said|covered) (my|what))\b/i;
const ERROR_TEXT = /^(failed to authenticate|authentication (failed|error)|api error|error:|request failed|rate[ -]limit|usage limit|you'?ve (hit|reached) your|overloaded|internal server error|service unavailable|invalid api key|\d{3} \{)/i;

function words(text) {
  return new Set(String(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
}
// "pass" | "done" | "quiet" (ack or repeat) | "error" | "content"
function classifyTurn(text, previous) {
  const t = String(text || '').trim();
  if (!t || PASS.test(t)) return 'pass';
  if (/\[DONE\]/i.test(t)) return 'done';
  if (t.length < 400 && ERROR_TEXT.test(t)) return 'error';
  if (!/```/.test(t)) {
    const plain = t.replace(/[*_`>#()\[\]"“”]/g, '').trim();
    if (!/[\p{L}\p{N}]/u.test(plain)) return 'quiet'; // only emoji / punctuation
    if (plain.length <= 160 && (ACK_WHOLE.test(plain) || ACK_PHRASE.test(plain))) return 'quiet';
  }
  if (previous) {
    // Near-repeat of this AI's own last turn.
    const a = words(t);
    const b = words(previous);
    let same = 0;
    for (const w of a) if (b.has(w)) same++;
    if (a.size && same / (a.size + b.size - same) >= 0.8) return 'quiet';
  }
  return 'content';
}

// How every AI in a Room should work; sent with each session's first turn.
const WORKING_RULES =
  "Don't assume facts about the user's setup, goals or constraints: check them with your tools when you can, otherwise ask, and label any remaining guess as a guess. " +
  "Aim for ambitious, creative, out-of-the-box solutions and concrete results (real options, real numbers) rather than only safe caveats; name the risks, but don't let them shrink the answer.";
// Live-only Room state, never written to disk.
const TRANSIENT = ['busy', 'auto', 'pipeline', 'buildLoop', 'scriptApprovals', 'browserApprovals', 'signInWait', 'waitBusy'];
const BUSY_RETRY_MS = 15_000; // a Room turn waits for a session busy in another window
const BUSY_RETRIES = 40; // …for up to 10 minutes
const BUILD_ROUNDS = 3; // default automatic Builder → Reviewer rounds per request
const REVIEW_VERDICT =
  'End your reply with exactly one of these lines: "VERDICT: READY" (nothing blocking), ' +
  '"VERDICT: CHANGES" (the Builder must fix what you named; the hub sends it straight back to them), ' +
  'or "VERDICT: USER" (only the user can decide or provide something).';

function normalizeTeam(team) {
  const out = [];
  for (const member of Array.isArray(team) ? team : []) {
    if (!member || !NAMES[member.agent] || out.some((m) => m.agent === member.agent)) continue;
    out.push({ agent: member.agent, role: ROLES[member.role] ? member.role : 'member', access: member.access === 'read' ? 'read' : 'edit' });
  }
  return out;
}

function makeRoom(data = {}) {
  const room = {
    id: 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    title: 'Room',
    direction: '',
    folders: [],
    allowScripts: false,
    allowBrowser: false,
    ollamaModel: null,
    workflow: 'free',
    autoTurns: 12,
    messages: [],
    sessions: {},
    seen: {},
    savedAt: 0,
    createdAt: Date.now(),
    ...data,
  };
  room.direction = String(room.direction || room.mission || '');
  delete room.mission;
  if (!WORKFLOWS.includes(room.workflow)) room.workflow = 'free';
  room.team = normalizeTeam(room.team);
  if (!room.team.length) room.team = normalizeTeam((room.participants && room.participants.length ? room.participants : ['claude', 'codex']).map((agent) => ({ agent })));
  room.busy = {};
  room.auto = null;
  room.pipeline = null;
  room.buildLoop = null;
  room.scriptApprovals = [];
  room.browserApprovals = [];
  return room;
}

class Cowork extends EventEmitter {
  constructor({ bridge, browserControl, dataDir, continueSession, getSessionFiles = () => [] }) {
    super();
    this.bridge = bridge;
    this.browserControl = browserControl;
    this.file = path.join(dataDir, 'cowork.json');
    // continueSession(sessionId, text) sends a follow-up; main owns the lookup
    // (it needs the watcher's session details).
    this.continueSession = continueSession;
    this.getSessionFiles = getSessionFiles;
    // Ollama's chat history lives in memory inside Bridge. Rooms listed here
    // have had it rehydrated from their transcript since the app started.
    this.ollamaRestored = new Set();
    // bridge key -> { type: 'task', taskId } | { type: 'room', agent, roomId }.
    // Kept for the app's lifetime: a run's "started" can arrive after its "closed".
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
    if (Array.isArray(data.rooms) && data.rooms.length) {
      this.rooms = data.rooms.map((room) => makeRoom(room));
    } else {
      // One Room and separate Missions before: the Room keeps its id-less
      // conversation, and each Mission becomes a Room of its own.
      this.rooms = [makeRoom(data.room || {})];
      for (const space of this.spaces) {
        this.rooms.push(makeRoom({
          title: space.name,
          direction: space.goal,
          folders: space.cwd && fs.existsSync(space.cwd) ? [space.cwd] : [],
          team: (space.agents || []).map((agent) => ({ agent })),
          missionId: space.id,
          createdAt: space.createdAt || Date.now(),
        }));
      }
      this.migratedFrom = data.room ? 1 : 0;
    }
    this.activeRoomId = this.rooms.some((room) => room.id === data.activeRoomId) ? data.activeRoomId : this.rooms[0].id;
    // Anything that was running when the app closed can't still be ours.
    for (const t of this.tasks) if (t.status === 'working') t.status = 'review';
  }

  get room() {
    return this.rooms.find((room) => room.id === this.activeRoomId) || this.rooms[0];
  }

  set room(next) {
    const index = this.rooms.findIndex((room) => room.id === this.room.id);
    this.rooms[index] = next;
    this.activeRoomId = next.id;
  }

  roomById(id) {
    return this.rooms.find((room) => room.id === id) || this.room;
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        const previousSavedAt = this.room.savedAt;
        this.flushSave();
        if (this.room.savedAt !== previousSavedAt) this.emit('change');
      } catch {}
    }, 300);
    this.emit('change');
  }

  flushSave() {
    clearTimeout(this.saveTimer);
    if (this.migratedFrom && fs.existsSync(this.file)) {
      // Keep the single-Room file once, in case anyone needs to go back.
      const backup = this.file.replace(/\.json$/, '.v1-backup.json');
      if (!fs.existsSync(backup)) fs.copyFileSync(this.file, backup);
    }
    this.migratedFrom = 0;
    this.room.savedAt = Date.now();
    const rooms = this.rooms.map((room) => {
      const copy = { ...room };
      for (const key of TRANSIENT) delete copy[key];
      return copy;
    });
    fs.writeFileSync(this.file, JSON.stringify({ tasks: this.tasks, spaces: this.spaces, rooms, activeRoomId: this.activeRoomId }, null, 2));
    return this.room.savedAt;
  }

  saveRoom() {
    const savedAt = this.flushSave();
    this.emit('change');
    return savedAt;
  }

  state() {
    return {
      tasks: this.tasks,
      spaces: this.spaces.map((space) => this.missionState(space)),
      room: this.room,
      activeRoomId: this.room.id,
      rooms: this.rooms.map((room) => ({
        id: room.id,
        title: room.title,
        workflow: room.workflow,
        team: room.team,
        busy: Object.values(room.busy || {}).some(Boolean),
        closed: !!room.closed,
        messages: room.messages.length,
        last: room.messages.length ? room.messages[room.messages.length - 1].ts : room.createdAt,
      })),
    };
  }

  missionState(space) {
    const tasks = this.tasks.filter((task) => task.missionId === space.id);
    const counts = Object.fromEntries(STATUSES.map((status) => [status, tasks.filter((task) => task.status === status).length]));
    const discussing = this.rooms.some((room) => room.missionId === space.id && Object.values(room.busy || {}).some(Boolean));
    const phase = discussing ? 'discussing' : counts.working ? 'working' : counts.review || counts.failed ? 'review' : tasks.length && counts.done === tasks.length ? 'done' : 'ready';
    return { ...space, phase, taskCounts: counts, taskCount: tasks.length };
  }

  createSpace({ name, goal, cwd, agents, allowWeb }) {
    name = String(name || '').trim().slice(0, 80);
    if (!name) throw new Error('Give this workspace a name.');
    goal = String(goal || '').trim().slice(0, 2000);
    if (!goal) throw new Error('Describe the mission goal.');
    if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error('Choose an existing working folder.');
    const space = {
      id: 's' + Date.now().toString(36),
      name,
      goal,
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
    if (patch.name != null) space.name = String(patch.name || '').trim().slice(0, 80) || space.name;
    if (patch.goal != null) space.goal = String(patch.goal || '').trim().slice(0, 2000);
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

  addTask({ title, prompt, cwd, kind, agents, allowWeb, missionId }) {
    prompt = String(prompt || '').trim();
    if (!prompt) throw new Error('Describe the task.');
    const task = {
      id: 't' + Date.now().toString(36),
      title: String(title || '').trim() || prompt.split('\n')[0].slice(0, 80),
      prompt,
      cwd: cwd || '',
      kind: kind === 'chat' ? 'chat' : 'work',
      allowWeb: !!allowWeb,
      missionId: this.spaces.some((space) => space.id === missionId) ? missionId : null,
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
    task.reviewBase = task.kind === 'work' ? Review.prepare(task.cwd) : null;
    task.review = task.kind === 'work' && !task.reviewBase.available && !task.reviewBase.pending ? task.reviewBase : null;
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
    if (status === 'done' && task.review && task.review.available) task.review = { ...task.review, available: false, decision: 'kept' };
    task.updatedAt = Date.now();
    this.save();
  }

  undoTask(id) {
    const task = this.tasks.find((item) => item.id === id);
    if (!task || !task.review || !task.review.available) throw new Error((task && task.review && task.review.reason) || 'Undo is not available for this task.');
    const count = Review.undo(task.review);
    task.review = { ...task.review, available: false, decision: 'undone' };
    task.status = 'done';
    task.updatedAt = Date.now();
    this.save();
    return count;
  }

  async finishReview(task) {
    if (!task.reviewBase || !task.reviewBase.pending) return;
    const stillPresent = this.tasks.find((item) => item.id === task.id);
    if (!stillPresent) return;
    const sessionIds = task.runs.map((run) => run.sessionId).filter(Boolean);
    const files = sessionIds.flatMap((sessionId) => this.getSessionFiles(sessionId) || []);
    task.review = Review.finish(task.reviewBase, files);
    task.reviewBase = null;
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

  // ---- rooms -------------------------------------------------------------------

  createRoom(setup = {}) {
    const room = makeRoom();
    const previous = this.activeRoomId;
    this.rooms.unshift(room);
    this.activeRoomId = room.id;
    try {
      this.updateRoom({ title: 'New room', ...setup });
    } catch (err) {
      this.rooms = this.rooms.filter((item) => item !== room);
      this.activeRoomId = previous;
      throw err;
    }
    return this.room;
  }

  // Switching to a closed Room reopens it.
  switchRoom(id) {
    const room = this.rooms.find((item) => item.id === id);
    if (!room) throw new Error('That Room no longer exists.');
    room.closed = false;
    this.activeRoomId = id;
    this.save();
    return this.room;
  }

  // Closing stops the Room's AIs and files it under "Closed rooms"; its
  // conversation and sessions stay, so reopening carries on where it was.
  closeRoom(id) {
    const room = this.rooms.find((item) => item.id === id);
    if (!room) return;
    this.roomStop(null, room, false);
    room.closed = true;
    if (this.activeRoomId === id) {
      const open = this.rooms.find((item) => !item.closed);
      if (open) this.activeRoomId = open.id;
      else {
        const fresh = makeRoom();
        this.rooms.unshift(fresh);
        this.activeRoomId = fresh.id;
      }
    }
    this.save();
  }

  // Stop now, keeping the conversation: one AI, or everyone plus any relay or
  // Build pass still queued. Sessions survive, so the next message carries on.
  roomStop(agent = null, room = this.room, note = true) {
    const keys = this.stopRoomRuns(room, agent);
    const stopped = Object.keys(room.busy || {}).filter((a) => room.busy[a] && (!agent || a === agent));
    for (const a of stopped) room.busy[a] = false;
    // Turns waiting for a session that's busy elsewhere are dropped too.
    if (room.waitBusy) for (const a of Object.keys(room.waitBusy)) if (!agent || a === agent) delete room.waitBusy[a];
    const queued = !agent && (room.auto || room.pipeline);
    if (!agent) {
      room.auto = null;
      room.pipeline = null;
      room.buildLoop = null;
      delete room.signInWait; // don't restart anything after a later sign-in
    } else if (room.pipeline) room.pipeline = room.pipeline.filter((a) => a !== agent);
    room.buildLoop = null; // any Stop hands control back to the user
    if (room.auto && agent) room.auto.agents = room.auto.agents.filter((a) => a !== agent);
    for (const m of room.messages) delete m.streamed;
    if (note && (keys.length || stopped.length || queued)) {
      const who = agent ? NAMES[agent] : stopped.length ? stopped.map((a) => NAMES[a]).join(' and ') : 'the relay';
      room.messages.push({ id: 'm' + Date.now().toString(36) + 's', from: 'system', text: `Stopped ${who} — your move.`, ts: Date.now() });
    }
    this.save();
  }

  deleteRoom(id) {
    const room = this.rooms.find((item) => item.id === id);
    if (!room) return;
    this.stopRoomRuns(room);
    this.ollamaRestored.delete(room.id);
    this.rooms = this.rooms.filter((item) => item !== room);
    if (!this.rooms.some((item) => !item.closed)) this.rooms.unshift(makeRoom());
    if (this.activeRoomId === id) this.activeRoomId = this.rooms.find((item) => !item.closed).id;
    this.save();
  }

  // Detach routes before stopping: stop may itself emit final events.
  stopRoomRuns(room, onlyAgent = null) {
    const keys = [];
    for (const [key, route] of this.routes) {
      if (route.type !== 'room' || (route.roomId || this.room.id) !== room.id) continue;
      if (onlyAgent && route.agent !== onlyAgent) continue;
      this.routes.delete(key);
      keys.push(key);
    }
    for (const key of keys) this.bridge.stop(key);
    return keys;
  }

  // The user speaks. In "free" the chosen AIs answer (autopilot may relay);
  // "discuss" asks the whole team; "build" runs one pass through the roles.
  roomSay(text, agents, turns = 0, missionId = null) {
    const room = this.room;
    text = String(text || '').trim();
    if (!text) throw new Error('Type something.');
    agents = room.workflow === 'free' ? agents.filter((a) => NAMES[a]) : room.team.map((m) => m.agent);
    room.participants = agents;
    room.missionId = this.spaces.some((space) => space.id === missionId) ? missionId : room.missionId && missionId == null ? room.missionId : null;
    // "stop", "enough", "stop talking" … works like the Stop button: nobody
    // answers it, autopilot isn't restarted, and the AIs never see it.
    const stop = isStopRequest(text);
    room.messages.push({ id: 'm' + Date.now().toString(36), from: 'you', text, ts: Date.now(), missionId: room.missionId || null, ...(stop && { control: true }) });
    if (stop) {
      this.roomStop(null, room, false);
      room.messages.push({ id: 'm' + Date.now().toString(36) + 's', from: 'system', text: 'Stopped — nobody answers until you write again.', ts: Date.now(), control: true });
      this.emit('change');
      return;
    }
    if (room.workflow === 'build') {
      room.auto = null;
      room.pipeline = this.buildOrder(room);
      const rounds = room.buildRounds == null ? BUILD_ROUNDS : room.buildRounds;
      room.buildLoop = rounds > 0 ? { round: 0, max: rounds } : null;
      this.save();
      return this.nextBuildStep(room);
    }
    this.setAuto(agents, turns, room);
    this.save();
    for (const agent of agents) this.roomAsk(agent, false, false, room);
  }

  // Each AI responds to what the others said last (optionally on autopilot).
  roomDiscuss(agents, turns = 0, missionId = null) {
    const room = this.room;
    agents = (room.workflow === 'free' ? agents : room.team.map((m) => m.agent)).filter((a) => NAMES[a]);
    if (!agents.length) throw new Error('Choose at least one agent.');
    room.messages.push({ id: 'm' + Date.now().toString(36), from: 'you', text: 'Continue the discussion. Build on the latest points and move the shared mission forward; do not repeat what has already been said.', ts: Date.now(), missionId: room.missionId || null });
    room.participants = agents;
    if (missionId != null) room.missionId = this.spaces.some((space) => space.id === missionId) ? missionId : null;
    room.pipeline = null;
    room.buildLoop = null;
    this.setAuto(agents, turns, room);
    this.save();
    for (const agent of agents) this.roomAsk(agent, true, false, room);
  }

  buildOrder(room) {
    return BUILD_ORDER.flatMap((role) => room.team.filter((m) => m.role === role).map((m) => m.agent));
  }

  nextBuildStep(room) {
    const agent = room.pipeline && room.pipeline.shift();
    if (!room.pipeline || !room.pipeline.length) room.pipeline = null;
    if (!agent) return;
    const member = this.member(room, agent);
    const role = ROLES[member.role].label;
    const verdict = member.role === 'reviewer' && room.buildLoop ? ` ${REVIEW_VERDICT}` : '';
    if (verdict) room.buildLoop.reviewFrom = room.messages.length; // this turn's reply starts here
    const round = member.role === 'builder' && room.buildLoop && room.buildLoop.round ? ` Review round ${room.buildLoop.round} of ${room.buildLoop.max}: fix what the Reviewer flagged.` : '';
    this.roomAsk(agent, false, false, room, `(Build step: you are the ${role}. Do your part now, based on the request and the team’s replies above.${round}${verdict})`);
  }

  // After the Reviewer's turn: "VERDICT: CHANGES" sends the work back to the
  // Builder and Reviewer again, up to the Room's round limit; anything else
  // (READY, USER, no verdict) ends the loop and hands back to the user.
  continueBuild(agent, room) {
    const loop = room.buildLoop;
    if (!loop || this.member(room, agent).role !== 'reviewer') return;
    // Only this review turn counts, and only its final non-empty line, so a
    // quoted example or an older review can't trigger another round.
    const reply = room.messages.slice(loop.reviewFrom ?? room.messages.length).filter((m) => m.from === agent).at(-1);
    const lastLine = reply ? reply.text.trim().split(/\r?\n/).filter((l) => l.trim()).at(-1) || '' : '';
    const verdict = /^[\s*_`>#-]*VERDICT:\s*[*_`]*\s*(READY|CHANGES|USER)\b[\s*_`.]*$/i.exec(lastLine);
    room.buildLoop = null;
    if (!verdict || verdict[1].toUpperCase() !== 'CHANGES') return;
    const byRole = (role) => room.team.filter((m) => m.role === role).map((m) => m.agent);
    const builders = byRole('builder');
    if (!builders.length) return;
    if (loop.round >= loop.max) {
      room.messages.push({ id: 'm' + Date.now().toString(36) + 's', from: 'system', text: `Stopped after ${loop.max} review round${loop.max === 1 ? '' : 's'} with changes still requested — your call.`, ts: Date.now() });
      this.save();
      return;
    }
    room.buildLoop = { round: loop.round + 1, max: loop.max };
    room.pipeline = [...builders, ...byRole('reviewer')];
    room.messages.push({ id: 'm' + Date.now().toString(36) + 's', from: 'system', text: `Review round ${room.buildLoop.round} of ${loop.max}: back to the Builder.`, ts: Date.now() });
    this.save();
    this.nextBuildStep(room);
  }

  setAuto(agents, turns, room = this.room) {
    room.auto = room.workflow !== 'build' && (turns > 0 || turns === -1) && agents.length > 1
      ? { left: turns === -1 ? AUTO_INFINITE_CAP : turns, total: turns === -1 ? -1 : turns, infinite: turns === -1, agents, turn: {}, prev: {}, last: {} }
      : null;
  }

  roomStopAuto() {
    this.roomStop();
  }

  member(room, agent) {
    return room.team.find((m) => m.agent === agent) || { agent, role: 'member', access: 'edit' };
  }

  // What this AI may do with the Room's folders right now.
  accessOf(room, agent) {
    if (!(room.folders || []).length) return 'chat';
    return room.workflow === 'discuss' || this.member(room, agent).access === 'read' ? 'read' : 'work';
  }

  updateRoom(patch = {}, id = this.room.id) {
    const room = this.roomById(id);
    const before = { scripts: !!room.allowScripts, browser: !!room.allowBrowser, model: room.ollamaModel || null, access: room.team.map((m) => `${m.agent}:${m.role}:${m.access}`).join() + '|' + room.workflow };
    // Check the new team and workflow before changing anything, so a refused
    // setup leaves the Room exactly as it was.
    const team = patch.team != null ? normalizeTeam(patch.team) : room.team;
    if (!team.length) throw new Error('Add at least one AI to the team.');
    const workflow = patch.workflow != null ? patch.workflow : room.workflow;
    if (!WORKFLOWS.includes(workflow)) throw new Error('Unknown workflow.');
    if (workflow === 'build' && !team.some((m) => m.access === 'edit' && ['builder', 'lead', 'member'].includes(m.role))) {
      throw new Error('Build needs someone who may edit: give a Builder (or the Lead) edit access.');
    }
    let foldersChanged = false;
    if (patch.title != null) room.title = String(patch.title || '').trim().slice(0, 80) || 'Room';
    if (patch.direction != null) room.direction = String(patch.direction || '').trim().slice(0, 4000);
    if (patch.folders != null) {
      if (!Array.isArray(patch.folders) || patch.folders.length > 8) throw new Error('Add up to 8 work folders.');
      const folders = [...new Set(patch.folders.map((folder) => {
        if (typeof folder !== 'string' || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error('A selected work folder is no longer available.');
        return fs.realpathSync(folder);
      }))];
      foldersChanged = JSON.stringify(folders) !== JSON.stringify(room.folders || []);
      room.folders = folders;
    }
    room.team = team;
    room.workflow = workflow;
    if (patch.autoTurns != null) room.autoTurns = patch.autoTurns === -1 ? -1 : Math.max(0, Math.min(50, Number(patch.autoTurns) || 0));
    if (patch.buildRounds != null) room.buildRounds = Math.max(0, Math.min(10, Number(patch.buildRounds) || 0));
    if (patch.allowScripts != null) room.allowScripts = !!patch.allowScripts && (room.folders || []).length > 0;
    if (patch.allowBrowser != null) room.allowBrowser = !!patch.allowBrowser;
    if (patch.ollamaModel != null) room.ollamaModel = patch.ollamaModel === 'auto' ? null : String(patch.ollamaModel).trim().slice(0, 128) || null;
    if (!(room.folders || []).length) room.allowScripts = false;
    const scriptsChanged = before.scripts !== !!room.allowScripts;
    const browserChanged = before.browser !== !!room.allowBrowser;
    const modelChanged = before.model !== (room.ollamaModel || null);
    // Roles and workflow are given to each AI when its session starts, and
    // access is fixed by its CLI flags, so either change means fresh sessions.
    const teamChanged = before.access !== room.team.map((m) => `${m.agent}:${m.role}:${m.access}`).join() + '|' + room.workflow;
    const scopeChanged = foldersChanged || scriptsChanged || browserChanged || teamChanged;
    if (scopeChanged || modelChanged) {
      // Existing CLI sessions cannot have their permissions expanded or
      // narrowed safely. Stop them and recreate sessions with the new scope.
      const keys = this.stopRoomRuns(room, scopeChanged ? null : 'ollama');
      if (browserChanged && this.browserControl) this.browserControl.reset();
      if (!scopeChanged) {
        delete room.sessions.ollama;
        delete room.seen.ollama;
        delete room.busy.ollama;
        this.ollamaRestored.delete(room.id);
      } else {
        room.sessions = {};
        room.seen = {};
        room.busy = {};
      }
      room.auto = null;
      room.pipeline = null;
      room.buildLoop = null;
      room.scriptApprovals = [];
      room.browserApprovals = [];
      if (keys.length) {
        const text = !scopeChanged ? 'Room Ollama model changed. It will use the selected model on your next message.' : teamChanged ? 'Team or workflow changed. Agents will restart with their new roles and access on your next message.' : browserChanged ? 'Room browser permission changed. Agents will restart with the updated access on your next message.' : foldersChanged ? 'Work folders changed. Room agents will restart with the updated access on your next message.' : 'Room script permission changed. Agents will restart with the updated access on your next message.';
        room.messages.push({ id: 'm' + Date.now().toString(36) + 's', from: 'system', text, ts: Date.now() });
      }
    }
    this.save();
    return room;
  }

  roomNote(text, room = this.room) {
    room.messages.push({ id: 'm' + Date.now().toString(36) + 's', from: 'system', text, ts: Date.now() });
    this.save();
  }

  resolveScriptApproval(approvalId, approved) {
    const room = this.rooms.find((item) => (item.scriptApprovals || []).some((a) => a.id === approvalId));
    const approval = room && room.scriptApprovals.find((item) => item.id === approvalId);
    if (!approval) throw new Error('This script request has expired.');
    if (!this.bridge.resolveProjectScriptApproval(approvalId, approved)) throw new Error('This script request has expired.');
    room.scriptApprovals = room.scriptApprovals.filter((item) => item.id !== approvalId);
    if (!approved) room.messages.push({ id: 'm' + Date.now().toString(36) + 's', from: 'system', text: `Declined npm run ${approval.script}.`, ts: Date.now() });
    this.save();
  }

  requestBrowserApproval(request) {
    this.room.browserApprovals.push(request);
    this.save();
  }

  async openRoomBrowser() {
    if (!this.room.allowBrowser) throw new Error('Enable “Allow agents to use the isolated browser” in Room setup first.');
    return this.browserControl.show();
  }

  resolveBrowserApproval(approvalId, approved) {
    const room = this.rooms.find((item) => (item.browserApprovals || []).some((a) => a.id === approvalId));
    const request = room && room.browserApprovals.find((item) => item.id === approvalId);
    if (!request) throw new Error('This browser request has expired.');
    if (!this.browserControl || !this.browserControl.resolveApproval(approvalId, approved)) throw new Error('This browser request has expired.');
    room.browserApprovals = room.browserApprovals.filter((item) => item.id !== approvalId);
    if (!approved) room.messages.push({ id: 'm' + Date.now().toString(36) + 'b', from: 'system', text: `Declined browser action: ${request.description}`, ts: Date.now() });
    this.save();
  }

  // After one AI finishes, hand the floor to the other if autopilot allows.
  autoNext(justSpoke, room = this.room) {
    const auto = room.auto;
    if (!auto) return;
    const turn = (auto.turn ||= {});
    const prev = (auto.prev ||= {});
    const last = (auto.last ||= {});
    const said = turn[justSpoke] || '';
    delete turn[justSpoke];
    // An error event with no reply at all is a failed turn, not a pass.
    const failed = auto.failed && auto.failed[justSpoke];
    if (auto.failed) delete auto.failed[justSpoke];
    const kind = failed && !said.trim() ? 'error' : classifyTurn(said, prev[justSpoke]);
    last[justSpoke] = kind;
    if (kind !== 'pass') prev[justSpoke] = said;
    const stop = (text) => {
      room.auto = null;
      this.roomNote(text, room);
    };
    const names = (list) => list.map((a) => NAMES[a] || a).join(' and ');
    if (kind === 'error') {
      // Relaying an error only makes the others answer it.
      stop(`autopilot stopped — ${NAMES[justSpoke]}’s reply looks like an error, so it wasn’t passed on. Your move.`);
      return this.save();
    }
    // A [PASS] gives its turn back.
    if (kind === 'pass' && !auto.infinite && auto.total > 0) auto.left = Math.min(auto.total, auto.left + 1);
    // Everyone's latest turn says nothing new (or "done"): stop relaying.
    const agents = auto.agents || [];
    if (agents.length > 1 && agents.every((a) => ['pass', 'quiet', 'done'].includes(last[a]))) {
      const done = agents.filter((a) => last[a] === 'done');
      stop(done.length
        ? `autopilot stopped — ${names(done)} called it done and nobody had more to add. Your move.`
        : `autopilot stopped — ${names(agents)} had nothing new to add. Your move.`);
      return this.save();
    }
    for (const other of agents) {
      if (other === justSpoke || room.busy[other] || auto.left <= 0) continue;
      auto.left--;
      this.roomAsk(other, true, true, room);
    }
    if (!agents.some((a) => room.busy[a])) {
      if (auto.left <= 0) {
        stop(auto.infinite ? `autopilot stopped after ${AUTO_INFINITE_CAP} turns, the limit for ∞ — your move` : `autopilot finished after ${auto.total} turns — your move`);
      } else {
        // Nobody had anything new to answer (or the send failed): don't
        // leave autopilot "on" with nothing running.
        stop('autopilot stopped — nobody had anything new to answer. Your move.');
      }
    }
    this.save();
  }

  // Who's in the room, as each AI is told when its session starts.
  teamIntro(room, agent, present) {
    const describe = (a) => {
      const m = this.member(room, a);
      const role = m.role === 'member' ? '' : ROLES[m.role].label + ', ';
      const access = this.accessOf(room, a);
      return `${NAMES[a]} (${role}${access === 'work' ? 'may edit the work folders' : access === 'read' ? 'read-only' : 'no file access'})`;
    };
    const lines = [`Team: ${present.map(describe).join('; ')}.`];
    const brief = ROLES[this.member(room, agent).role].brief;
    if (brief) lines.push(brief);
    if (room.workflow === 'discuss') lines.push('This Room is in Discuss mode: talk, plan and decide; nobody changes files.');
    if (room.workflow === 'build') lines.push('This Room is in Build mode: for each request the team works in order (Lead, Researcher, Builder, Reviewer), each seeing the replies before theirs. Do only your own part.');
    return lines.join(' ');
  }

  // Index from which a fresh session's history starts: the last
  // NEW_SESSION_CONTEXT conversation messages, skipping tool noise.
  contextStart(msgs) {
    let count = 0;
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (isToolNote(msgs[i])) continue;
      if (++count > NEW_SESSION_CONTEXT) return i + 1;
    }
    return 0;
  }

  // The Room's shared notes file, so lasting facts (the user's setup,
  // decisions) survive restarts. Fresh sessions always get it; running
  // sessions get it again whenever the file's contents change. `sig`
  // identifies the contents sent, recorded once the send succeeds.
  notesBlock(room, agent) {
    const folder = (room.folders || [])[0];
    if (!folder) return { text: '', sig: null, keep: '' };
    const file = path.join(folder, NOTES_FILE);
    const canEdit = this.accessOf(room, agent) === 'work';
    const keep = canEdit
      ? `Keep lasting facts (the user's setup, measurements, decisions, rejected options) in ${file}: add them as soon as they come up, so nobody has to ask again after a restart.`
      : `Shared facts are kept in ${file}; ask a Builder to add anything lasting that is missing.`;
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8').trim(); } catch { /* no notes yet */ }
    if (!raw) return { text: '', sig: null, keep };
    const sig = crypto.createHash('sha1').update(raw).digest('hex');
    let body = raw;
    if (raw.length > NOTES_MAX) {
      body = raw.slice(0, NOTES_MAX) +
        `\n\n[Hub: the notes file is ${raw.length} characters; only the first ${NOTES_MAX} are shown. ` +
        `${canEdit ? 'Condense it now' : 'Ask a Builder to condense it'} so no facts are lost.]`;
      if (room.notesOverflow !== sig) {
        room.notesOverflow = sig;
        room.messages.push({ id: 'm' + Date.now().toString(36) + 'n', from: 'system', text: `${NOTES_FILE} is ${raw.length} characters, over the ${NOTES_MAX} the agents are shown. Facts past that point are cut off until it is condensed.`, ts: Date.now() });
      }
    }
    return { text: `Room notes (${file}), read these before asking the user anything:\n${body}`, sig, keep };
  }

  roomAsk(agent, discuss = false, onAuto = false, room = this.room, note = '') {
    if (room.busy[agent]) return;
    const msgs = room.messages;
    const sessionId = room.sessions[agent];
    // A new session gets the recent conversation (tool noise excluded), not a
    // Room's whole history. A restart (folders, team, access changed) also
    // clears `seen`, so the recent history is replayed rather than lost.
    const seen = sessionId ? room.seen[agent] || 0 : this.contextStart(msgs);
    const restoreOllamaContext = agent === 'ollama' && sessionId && !this.ollamaRestored.has(room.id);
    const fresh = (restoreOllamaContext ? msgs.filter((m) => m.from !== 'system').slice(-12) : msgs.slice(seen))
      .filter((m) => (m.from !== agent || restoreOllamaContext || !sessionId) && !isToolNote(m));
    if (!fresh.length) return;
    const present = [...new Set([...(room.workflow === 'free' ? room.participants || ['claude', 'codex'] : room.team.map((m) => m.agent)), agent])];
    const other = present.filter((a) => a !== agent).map((a) => NAMES[a]).join(' and ') || 'the others';
    const label = (m) => (m.from === 'you' ? 'User' : NAMES[m.from] || 'Hub');
    let prompt = fresh.map((m) => `[${label(m)}]: ${m.text}`).join('\n\n');
    if (room.allowBrowser) prompt += '\n\nAgent Watch browser permissions: You may use browser_search/browser_open/browser_read to search and read public HTTPS pages. You may click visible controls and type ordinary non-personal text. Before entering any email, account name, address, phone number, password, verification/security code, payment or other personal information, set sensitive=true on browser_type; Agent Watch will pause for user approval. Every browser download requires separate user approval. Never ask the user to paste secrets into chat; request the browser approval flow instead.';
    const rulesSent = (room.rulesSent ||= {});
    const notesSent = (room.notesSent ||= {});
    const notes = this.notesBlock(room, agent);
    if (!sessionId) {
      prompt =
        `You are ${NAMES[agent]} in the group room “${room.title || 'Room'}” in the Agent Watch hub, together with the user and ${other}. ` +
        `Messages are labelled [User], ${present.map((a) => `[${NAMES[a]}]`).join(', ')}. Reply as ${NAMES[agent]}, conversationally and concisely; ` +
        `you may agree, disagree with or build on what ${other} said. Do not prefix your reply with your name. ` +
        `Write only your own reply — never write lines for anyone else, and never invent what others said. ` +
        `The hub can relay replies between you and ${other} automatically, so address ${other} directly when you want its view.\n` +
        `${WORKING_RULES}\n` +
        `${this.teamIntro(room, agent, present)}\n\n` +
        (notes.text ? `${notes.text}\n\n` : '') + (notes.keep ? `${notes.keep}\n\n` : '') +
        prompt;
    } else {
      if (notes.sig && notesSent[agent] !== notes.sig) {
        // The notes changed since this session last saw them.
        prompt = `Room notes were updated. ${notes.text}\n\n${notes.keep}\n\n${prompt}`;
      }
      if (rulesSent[agent] !== sessionId && rulesSent[agent] !== 'new') {
        // Sessions started before these rules existed get them once, on their next turn.
        prompt = `Hub working rules: ${WORKING_RULES}\n\n${prompt}`;
      }
    }
    if (room.direction) prompt = `Current Room direction:\n${room.direction}\n\n${prompt}`;
    if (note) prompt += `\n\n${note}`;
    else {
      if (discuss && !onAuto) prompt += `\n\n(Respond to ${other}'s latest message.)`;
      if (room.auto) {
        const left = room.auto.infinite ? '∞' : room.auto.left;
        prompt +=
          `\n\n(Autopilot: the hub relays your reply straight to ${other}; ${left} relayed turn${left === 1 ? '' : 's'} left before the user steps in. ` +
          `Talk to ${other} directly and use your turn to move the current conversation or task forward. ` +
          `If you have nothing new to add, reply with only [PASS]. If the question is settled, start your reply with [DONE] and give the user a one-line summary. ` +
          `Don't send acknowledgements or "holding" messages: they end autopilot.)`;
      }
    }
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
    // `seen` and the Ollama restore only advance once the send succeeds, so a
    // failed send retries the same messages next turn.
    const sentUpTo = msgs.length;
    const delivered = () => {
      (room.sentFrom ||= {})[agent] = seen; // to resend this turn if sign-in lapsed
      room.seen[agent] = sentUpTo;
      if (restoreOllamaContext) this.ollamaRestored.add(room.id);
      rulesSent[agent] = sessionId || 'new';
      notesSent[agent] = notes.sig;
    };
    room.busy[agent] = true;
    this.emit('change');

    const access = this.accessOf(room, agent);
    try {
      if (sessionId) {
        if (agent === 'ollama' && this.bridge.setOllamaConversationConfig) {
          this.bridge.setOllamaConversationConfig(sessionId, 'room', { folders: room.folders || [], allowScripts: room.allowScripts, allowBrowser: room.allowBrowser, readOnly: access === 'read', model: room.ollamaModel || 'auto' });
        }
        this.routes.set(agent === 'ollama' ? `${sessionId}#room` : sessionId, { type: 'room', agent, roomId: room.id });
        this.continueSession(sessionId, prompt);
        if (room.waitBusy) delete room.waitBusy[agent];
        delivered();
      } else {
        const folders = room.folders || [];
        const key = this.bridge.start({ agent, kind: access, cwd: folders[0], addDirs: folders.slice(1), allowScripts: agent === 'ollama' && access === 'work' && room.allowScripts, allowBrowser: room.allowBrowser, model: agent === 'ollama' ? room.ollamaModel || 'auto' : 'auto', text: prompt, conv: 'room' });
        this.routes.set(key, { type: 'room', agent, roomId: room.id });
        delivered();
      }
    } catch (err) {
      room.busy[agent] = false;
      if (sessionId && /^(Session not found|Could not find this conversation)/.test(err.message)) {
        // Its log is gone (deleted or moved): start this AI fresh with the
        // recent conversation rather than leaving the Room stuck.
        delete room.sessions[agent];
        delete room.seen[agent];
        room.messages.push({ id: 'm' + Date.now().toString(36) + 'r', from: 'system', text: `${NAMES[agent]}’s earlier session is gone, so it starts a new one with the recent conversation.`, ts: Date.now() });
        return this.roomAsk(agent, discuss, onAuto, room, note);
      }
      if (sessionId && /session is busy right now/i.test(err.message)) {
        // The same session is working in another window (e.g. VS Code). Wait
        // and send when it's free, rather than failing the Room's turn.
        const waits = (room.waitBusy ||= {});
        const prior = waits[agent];
        const tries = prior ? prior.tries + 1 : 1;
        if (tries <= BUSY_RETRIES) {
          const token = { tries };
          waits[agent] = token;
          room.busy[agent] = true; // the Room shows it as working, and Stop cancels it
          if (!prior) room.messages.push({ id: 'm' + Date.now().toString(36) + 'w', from: 'system', text: `${NAMES[agent]} is busy in another window; the Room sends this turn as soon as it’s free.`, ts: Date.now() });
          setTimeout(() => {
            if (room.waitBusy && room.waitBusy[agent] === token) {
              room.busy[agent] = false;
              this.roomAsk(agent, discuss, onAuto, room, note);
            }
          }, BUSY_RETRY_MS);
          this.emit('change');
          return;
        }
        delete waits[agent];
        err = new Error(`still busy in another window after ${Math.round((BUSY_RETRIES * BUSY_RETRY_MS) / 60000)} minutes. Send again when it’s free.`);
      }
      if (room.waitBusy && room.waitBusy[agent]) delete room.waitBusy[agent];
      room.pipeline = null;
      room.buildLoop = null;
      room.messages.push({ id: 'm' + Date.now().toString(36), from: 'system', text: `${NAMES[agent]}: ${err.message}`, ts: Date.now() });
      this.save();
    }
  }

  // After the user signs in again: resend every turn that failed for sign-in
  // and put autopilot / the build loop back the way it was.
  resumeAfterSignIn() {
    for (const room of this.rooms) {
      const waiting = room.signInWait;
      if (!waiting) continue;
      delete room.signInWait;
      room.messages = room.messages.filter((m) => !m.signIn);
      for (const [agent, w] of Object.entries(waiting)) {
        room.seen[agent] = w.seen;
        if (w.auto) room.auto = w.auto;
        if (w.pipeline) room.pipeline = w.pipeline;
        if (w.buildLoop) room.buildLoop = w.buildLoop;
        this.roomAsk(agent, false, !!room.auto, room);
      }
    }
    this.save();
    this.emit('change');
  }

  roomClear() {
    const room = this.room;
    this.stopRoomRuns(room);
    if (this.browserControl) this.browserControl.reset();
    Object.assign(room, { messages: [], sessions: {}, seen: {}, busy: {}, auto: null, pipeline: null, scriptApprovals: [], browserApprovals: [] });
    this.ollamaRestored.delete(room.id);
    this.save();
  }

  // ---- bridge events ---------------------------------------------------------------

  // sessionId -> team key, for sessions the hub put together on purpose.
  teamMap() {
    const team = new Map();
    for (const task of this.tasks) for (const run of task.runs || []) if (run.sessionId) team.set(run.sessionId, 'task:' + task.id);
    for (const room of this.rooms) for (const id of Object.values(room.sessions || {})) if (id) team.set(id, 'room:' + room.id);
    return team;
  }

  onEvent(ev) {
    const route = this.routes.get(ev.sessionId);
    if (!route) return;
    if (route.type === 'room') return this.onRoomEvent(route.agent, ev, this.roomById(route.roomId));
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
        this.finishReview(task).catch((err) => {
          task.review = { available: false, reason: `Review unavailable: ${err.message}`, files: [] };
          task.reviewBase = null;
          this.save();
        });
      }
    } else return;
    task.updatedAt = Date.now();
    this.save();
  }

  onRoomEvent(agent, ev, room = this.room) {
    if (ev.kind === 'started' && ev.newSessionId) {
      room.sessions[agent] = ev.newSessionId;
    } else if (ev.kind === 'script-approval-required' && agent === 'ollama') {
      room.scriptApprovals.push({ id: ev.approvalId, script: ev.script, folder: ev.folder, ts: ev.ts });
    } else if (ev.kind === 'reply-delta') {
      const turnKey = ev.sessionId + ':' + (room.turn || 0);
      const last = room.messages[room.messages.length - 1];
      let message;
      if (last && last.from === agent && last.turnKey === turnKey) {
        last.text += ev.text;
        message = last;
      } else {
        message = { id: 'm' + Date.now().toString(36) + agent, from: agent, text: ev.text, ts: Date.now(), turnKey, missionId: room.missionId || null, streamed: true };
        room.messages.push(message);
      }
      // Stream only this message's text, and only for the Room on screen. A
      // full `change` would rebuild the entire chat DOM for each chunk.
      if (room === this.room) this.emit('room-delta', { id: message.id, agent, text: message.text });
      return;
    } else if (ev.kind === 'reply') {
      // Small local models sometimes script the others' lines too
      // ("[Claude]: ..."); keep only what this AI said itself.
      const cut = ev.text.search(/\n?\s*\[(User|Claude|GPT|Ollama)\]\s*:/);
      if (cut === 0) return;
      if (cut > 0) ev = { ...ev, text: ev.text.slice(0, cut).trim() };
      // Remember what this AI said this turn; autopilot judges it when the turn closes.
      if (room.auto) {
        const turn = (room.auto.turn ||= {});
        turn[agent] = turn[agent] ? `${turn[agent]}\n\n${ev.text}` : ev.text;
      }
      // Several text blocks in one turn become one message.
      const last = room.messages[room.messages.length - 1];
      const turnKey = ev.sessionId + ':' + (room.turn || 0);
      const mine = last && last.from === agent && last.turnKey === turnKey;
      // [PASS] isn't a message: show a quiet note (the AIs never see it).
      if (PASS.test(ev.text)) {
        if (mine && last.streamed) room.messages.pop();
        room.messages.push({ id: 'm' + Date.now().toString(36) + 'p', from: 'system', text: `${NAMES[agent]} has nothing to add`, ts: Date.now(), tool: true });
        if (room === this.room) this.emit('change');
        this.save();
        return;
      }
      if (/\[DONE\]/i.test(ev.text)) {
        ev = { ...ev, text: ev.text.replace(DONE, '').replace(/^\s*[-–—:]\s*/, '').trim() };
        if (!ev.text) return;
      }
      if (last && last.from === agent && last.turnKey === turnKey) {
        if (last.streamed) last.text = ev.text;
        else last.text += '\n\n' + ev.text;
        delete last.streamed;
      }
      else room.messages.push({ id: 'm' + Date.now().toString(36) + agent, from: agent, text: ev.text, ts: Date.now(), turnKey, missionId: room.missionId || null });
    } else if (ev.kind === 'tool') {
      room.messages.push({ id: 'm' + Date.now().toString(36) + 't', from: 'system', text: `${NAMES[agent]}: ${ev.text}`, ts: Date.now(), tool: true });
    } else if (ev.kind === 'sent') {
      room.turn = (room.turn || 0) + 1;
      return;
    } else if (ev.kind === 'closed') {
      room.busy[agent] = false;
      if (ev.code && ev.auth) {
        // Signed out: park the turn (and any autopilot) until the user signs in.
        (room.signInWait ||= {})[agent] = { seen: (room.sentFrom || {})[agent] ?? room.seen[agent] ?? 0, auto: room.auto, pipeline: room.pipeline, buildLoop: room.buildLoop };
        room.messages.push({ id: 'm' + Date.now().toString(36), from: 'system', text: `${NAMES[agent]} is waiting for you to sign in again — use the “Sign in to Claude” button. The conversation continues by itself afterwards.`, ts: Date.now(), signIn: true });
        room.auto = null;
        room.pipeline = null;
        room.buildLoop = null;
      } else if (ev.code) {
        room.messages.push({ id: 'm' + Date.now().toString(36), from: 'system', text: `${NAMES[agent]} stopped: ${ev.text || `exited with code ${ev.code}`}`, ts: Date.now() });
        room.auto = null; // don't keep relaying into a failure
        room.pipeline = null;
        room.buildLoop = null;
      } else if (room.auto) {
        // A short pause so replies can be read and the session settles.
        const auto = room.auto;
        setTimeout(() => { if (room.auto === auto) this.autoNext(agent, room); }, 1500);
      } else if (room.pipeline) {
        const pipeline = room.pipeline;
        setTimeout(() => { if (room.pipeline === pipeline) this.nextBuildStep(room); }, 800);
      } else if (room.buildLoop) {
        const loop = room.buildLoop;
        setTimeout(() => { if (room.buildLoop === loop && !room.pipeline) this.continueBuild(agent, room); }, 800);
      }
    } else if (ev.kind === 'error') {
      room.messages.push({ id: 'm' + Date.now().toString(36), from: 'system', text: `${NAMES[agent]}: ${ev.text}`, ts: Date.now() });
      if (room.auto) (room.auto.failed ||= {})[agent] = true;
    } else return;
    this.save();
  }
}

module.exports = { Cowork, ROLES, isStopRequest, classifyTurn };

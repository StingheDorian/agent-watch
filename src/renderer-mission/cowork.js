// Cowork panel: task board, group room with Claude + GPT, shared workspace.

const co = {
  state: { tasks: [], room: { messages: [], busy: {} } },
  agents: new Set(['claude']),
  kind: 'work',
  roomAgents: new Set(['claude', 'codex']),
  autoTurns: 12,
  space: null, // last workspace info
};

// ── tabs ─────────────────────────────────────────────────────────────────────

$('coTabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  for (const x of document.querySelectorAll('#coTabs [data-tab]')) x.classList.toggle('on', x === b);
  for (const id of ['board', 'room', 'space']) $('tab-' + id).hidden = id !== b.dataset.tab;
  if (b.dataset.tab === 'space') loadSpace();
  if (b.dataset.tab === 'room') scrollRoom();
});

// ── board ────────────────────────────────────────────────────────────────────

function renderTaskForm() {
  for (const b of document.querySelectorAll('[data-agent-pick]')) b.classList.toggle('on', co.agents.has(b.dataset.agentPick));
  for (const b of document.querySelectorAll('[data-kind-pick]')) {
    b.classList.toggle('on', b.dataset.kindPick === co.kind);
  }
  $('taskFolderRow').hidden = co.kind !== 'work';
  $('taskWebRow').hidden = co.kind !== 'work' || !co.agents.has('ollama');
}

$('taskForm').addEventListener('click', (e) => {
  const a = e.target.closest('[data-agent-pick]');
  const k = e.target.closest('[data-kind-pick]');
  if (a) {
    const v = a.dataset.agentPick;
    // At least one agent stays picked; picking both means "let both try".
    if (co.agents.has(v) && co.agents.size > 1) co.agents.delete(v);
    else co.agents.add(v);
  }
  if (k) co.kind = k.dataset.kindPick;
  renderTaskForm();
});
$('taskBrowse').addEventListener('click', () => browseInto($('taskFolder')));

async function addTask(run) {
  const prompt = $('taskPrompt').value.trim();
  if (!prompt) return $('taskPrompt').focus();
  try {
    const t = await window.watch.cowork.add({ prompt, cwd: $('taskFolder').value, kind: co.kind, agents: [...co.agents], allowWeb: $('taskWeb').checked });
    $('taskPrompt').value = '';
    $('taskNote').textContent = '';
    if (run) await window.watch.cowork.run(t.id);
  } catch (err) {
    $('taskNote').textContent = errText(err);
  }
}
$('taskForm').addEventListener('submit', (e) => {
  e.preventDefault();
  addTask(true);
});
$('taskAdd').addEventListener('click', () => addTask(false));
$('taskPrompt').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) addTask(true);
});

const COLUMNS = [
  ['working', 'working'],
  ['review', 'to review'],
  ['queued', 'queued'],
  ['failed', 'failed'],
  ['done', 'done'],
];

function renderBoard() {
  const now = Date.now();
  let html = '';
  for (const [status, label] of COLUMNS) {
    const tasks = co.state.tasks.filter((t) => t.status === status);
    if (!tasks.length && status !== 'queued') continue;
    html += `<div class="col-head"><span>${label}</span><b>${tasks.length}</b></div>`;
    if (!tasks.length) html += '<div class="note">nothing queued</div>';
    for (const t of tasks.slice(0, status === 'done' ? 8 : 50)) {
      const runs = t.runs.length
        ? t.runs
            .map((r) => {
              const a = agentOf(r.agent);
              const time = r.state === 'running' ? clockDur(now - r.startedAt) : r.endedAt ? dur(r.endedAt - r.startedAt) : '';
              return `<span class="run ${r.state}" style="--agent:${a.color}" ${r.sessionId ? `data-open="${esc(r.sessionId)}"` : ''} title="${r.sessionId ? 'open this agent' : ''}">${a.label} ${time}</span>`;
            })
            .join('')
        : t.agents.map((a) => `<span class="run" style="--agent:${agentOf(a).color}">${agentOf(a).label}</span>`).join('');
      const reply = [...t.runs].reverse().find((r) => r.lastReply);
      const actions = [];
      if (t.status === 'queued') actions.push(`<button class="txt" data-task-run="${t.id}">▶ run</button>`);
      if (t.status === 'review') actions.push(`<button class="txt" data-task-move="${t.id}:done">✓ done</button>`, `<button class="txt" data-task-rerun="${t.id}">↻ again</button>`);
      if (t.status === 'failed') actions.push(`<button class="txt" data-task-rerun="${t.id}">↻ retry</button>`);
      if (t.status === 'done') actions.push(`<button class="txt" data-task-move="${t.id}:review">reopen</button>`);
      actions.push(`<button class="txt" data-task-del="${t.id}">${t.status === 'working' ? 'stop & delete' : 'delete'}</button>`);
      html += `
        <div class="card ${t.status}">
          <div class="card-title">${esc(t.title)}</div>
          <div class="card-meta">${t.kind === 'chat' ? 'chat' : esc(basename(t.cwd) || 'no folder')} · ${ago(t.createdAt, now)} ago</div>
          <div class="runs">${runs}</div>
          ${reply ? `<div class="card-reply">${esc(reply.lastReply)}</div>` : ''}
          ${t.runs.some((r) => r.error) ? `<div class="card-reply" style="color:var(--error)">${esc(t.runs.find((r) => r.error).error)}</div>` : ''}
          <div class="card-actions">${actions.join('')}</div>
        </div>`;
    }
  }
  $('board').innerHTML = html;
}

$('board').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-task-run],[data-task-rerun],[data-task-move],[data-task-del]');
  if (!b) return;
  try {
    if (b.dataset.taskRun || b.dataset.taskRerun) await window.watch.cowork.run(b.dataset.taskRun || b.dataset.taskRerun);
    else if (b.dataset.taskMove) {
      const [id, status] = b.dataset.taskMove.split(':');
      await window.watch.cowork.move(id, status);
    } else if (b.dataset.taskDel) await window.watch.cowork.remove(b.dataset.taskDel);
  } catch (err) {
    $('taskNote').textContent = errText(err);
  }
});

// ── room ─────────────────────────────────────────────────────────────────────

function renderRoom() {
  const r = co.state.room;
  const now = Date.now();
  let html = r.messages
    .map((m) => {
      if (m.from === 'system') return `<div class="rm system">${esc(m.text)}</div>`;
      const who = m.from === 'you' ? 'you' : agentOf(m.from).label;
      const toTask = m.from !== 'you' ? `<button class="totask" data-totask="${esc(m.id)}" title="Turn this reply into a board task">→ task</button>` : '';
      return `<div class="rm ${m.from}"><div class="who"><span>${esc(who)} · ${ago(m.ts, now)}</span>${toTask}</div>${esc(m.text)}</div>`;
    })
    .join('');
  const typing = Object.entries(r.busy || {})
    .filter(([, v]) => v)
    .map(([a]) => `<div class="typing" style="--c:${agentOf(a).color}"><i>●</i> ${agentOf(a).label} is writing…</div>`)
    .join('');
  if (!html && !typing) html = '<div class="note">Ask Claude, GPT, or local Ollama. They can see one another’s replies.</div>';
  const log = $('roomLog');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.innerHTML = html + typing;
  if (atBottom) scrollRoom();
  for (const b of document.querySelectorAll('[data-room-agent]')) b.classList.toggle('on', co.roomAgents.has(b.dataset.roomAgent));
  for (const b of document.querySelectorAll('[data-auto]')) b.classList.toggle('on', Number(b.dataset.auto) === co.autoTurns);
  const auto = r.auto;
  $('roomAutoStatus').hidden = !auto;
  if (auto) $('roomAutoStatus').innerHTML = `autopilot on · ${auto.left} of ${auto.total} turns left &nbsp; <button type="button" class="txt" id="roomStop">■ stop</button>`;
}

function scrollRoom() {
  $('roomLog').scrollTop = $('roomLog').scrollHeight;
}

$('roomForm').addEventListener('click', (e) => {
  if (e.target.id === 'roomStop') return window.watch.cowork.stopAuto();
  const auto = e.target.closest('[data-auto]');
  if (auto) {
    co.autoTurns = Number(auto.dataset.auto);
    return renderRoom();
  }
  const b = e.target.closest('[data-room-agent]');
  if (!b) return;
  const v = b.dataset.roomAgent;
  if (co.roomAgents.has(v) && co.roomAgents.size > 1) co.roomAgents.delete(v);
  else co.roomAgents.add(v);
  renderRoom();
});
async function roomSend() {
  const text = $('roomInput').value.trim();
  if (!text) return;
  $('roomInput').value = '';
  try {
    await window.watch.cowork.say(text, [...co.roomAgents], co.autoTurns);
    scrollRoom();
  } catch (err) {
    $('roomInput').value = text;
    alertRoom(errText(err));
  }
}
function alertRoom(text) {
  $('roomLog').insertAdjacentHTML('beforeend', `<div class="rm system">${esc(text)}</div>`);
  scrollRoom();
}
$('roomForm').addEventListener('submit', (e) => {
  e.preventDefault();
  roomSend();
});
$('roomInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    roomSend();
  }
});
$('roomDiscuss').addEventListener('click', () => window.watch.cowork.discuss([...co.roomAgents], co.autoTurns).catch((err) => alertRoom(errText(err))));
$('roomClear').addEventListener('click', () => window.watch.cowork.clear());
$('roomLog').addEventListener('click', (e) => {
  const b = e.target.closest('[data-totask]');
  if (!b) return;
  const m = co.state.room.messages.find((x) => x.id === b.dataset.totask);
  if (!m) return;
  // Hand the idea to the board: switch tabs with the task pre-filled.
  $('taskPrompt').value = m.text;
  document.querySelector('#coTabs [data-tab="board"]').click();
  $('taskPrompt').focus();
});

// ── workspace ────────────────────────────────────────────────────────────────

async function loadSpace() {
  const sel = $('spaceFolder');
  if (!sel.options.length) fillFolderSelect(sel, state.detail && state.detail.cwd);
  if (!sel.value) return;
  try {
    co.space = await window.watch.workspace.info(sel.value);
    renderSpace();
  } catch (err) {
    $('spaceFiles').innerHTML = `<li class="note">${esc(errText(err))}</li>`;
  }
}

function renderSpace() {
  const s = co.space;
  if (!s) return;
  $('spaceAgents').innerHTML =
    s.sessions
      .sort((a, b) => b.lastActivity - a.lastActivity)
      .slice(0, 8)
      .map((x) => `<div class="sa" data-open="${esc(x.id)}" style="--agent:${agentOf(x.agent).color}"><span>${esc(x.title)}</span><span class="chip ${x.status.key}">${esc(x.status.key === 'attention' ? 'needs you' : x.status.label)}</span></div>`)
      .join('') || '<div class="note">No agents have worked in this folder yet.</div>';
  $('spaceFiles').innerHTML =
    s.files
      .map((f) => {
        const dots = f.by.map((b) => `<i style="--agent:${agentOf(b.agent).color}" title="${esc(agentOf(b.agent).label + ': ' + b.title)}"></i>`).join('') + (f.git && !f.by.length ? '<i class="you" title="changed outside the agents (you or another tool)"></i>' : '');
        return `<li data-diff="${esc(f.path)}"><span class="gs">${esc(f.git || '')}</span><span class="fp" title="${esc(f.path)}">${esc(f.path.slice(s.folder.length).replace(/^[\\/]/, '') || basename(f.path))}</span><span class="who-dots">${dots}</span></li>`;
      })
      .join('') || `<li class="note">${s.git ? 'Nothing changed since the last commit.' : 'No agent edits recorded here (and it’s not a git project, so other changes can’t be listed).'}</li>`;
}

$('spaceFolder').addEventListener('change', loadSpace);
$('spaceBrowse').addEventListener('click', async () => {
  if (await browseInto($('spaceFolder'))) loadSpace();
});
$('spaceFiles').addEventListener('click', async (e) => {
  const li = e.target.closest('[data-diff]');
  if (!li || !co.space) return;
  const r = await window.watch.workspace.diff(co.space.folder, li.dataset.diff).catch((err) => ({ kind: 'none', text: errText(err) }));
  $('diffTitle').textContent = basename(li.dataset.diff) + (r.kind === 'file' ? ' — new file' : r.kind === 'diff' ? ' — changes' : '');
  $('diffBody').innerHTML = (r.text || 'no changes to show')
    .split('\n')
    .map((l) => {
      const cls = r.kind === 'file' ? 'a' : l.startsWith('+') && !l.startsWith('+++') ? 'a' : l.startsWith('-') && !l.startsWith('---') ? 'r' : l.startsWith('@@') ? 'h' : '';
      return cls ? `<span class="${cls}">${esc(l) || ' '}</span>` : esc(l);
    })
    .join('\n');
  $('diff').hidden = false;
});
$('diffClose').addEventListener('click', () => ($('diff').hidden = true));
$('diff').addEventListener('click', (e) => {
  if (e.target.id === 'diff') $('diff').hidden = true;
});

// ── sync ─────────────────────────────────────────────────────────────────────

function onCowork(s) {
  co.state = s;
  renderBoard();
  renderRoom();
}

window.watch.cowork.onChange(onCowork);
window.watch.cowork.state().then(onCowork);
renderTaskForm();
// Folder pickers fill once sessions are known; running timers tick.
setInterval(() => {
  if (!$('taskFolder').options.length && state.snap.sessions.length) fillFolderSelect($('taskFolder'));
  if (co.state.tasks.some((t) => t.status === 'working')) renderBoard();
  if (!$('tab-space').hidden && co.space) loadSpace();
}, 3000);

// Side panel: the Room (Claude + GPT together, with autopilot) and the
// Workspace (who changed what in a folder). Also keeps the cowork state that
// the board's task cards read.

const co = {
  state: { tasks: [], spaces: [], room: { messages: [], busy: {} } },
  roomAgents: new Set(['claude', 'codex']),
  autoTurns: 12,
  space: null,
  selectedSpaceId: null,
};

// ── tabs ─────────────────────────────────────────────────────────────────────

$('sideTabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  for (const x of document.querySelectorAll('#sideTabs [data-tab]')) x.classList.toggle('on', x === b);
  for (const t of ['chat', 'room', 'space']) $('tab-' + t).hidden = b.dataset.tab !== t;
  if (b.dataset.tab === 'space') loadSpace();
  else if (b.dataset.tab === 'room') scrollRoom();
  else if (typeof renderDrawer === 'function') renderDrawer();
});

// ── room ─────────────────────────────────────────────────────────────────────

function renderRoom() {
  const r = co.state.room;
  const now = Date.now();
  let html = r.messages
    .map((m) => {
      if (m.from === 'system') return `<div class="rm system">${esc(m.text)}</div>`;
      if (m.from === 'you') return `<div class="rm you"><div class="bubble">${esc(m.text)}</div></div>`;
      return `<div class="rm">${avatar(m.from)}<div class="bubble" title="${ago(m.ts, now)} ago">${esc(m.text)}<button class="totask" data-totask="${esc(m.id)}" title="Put this on the board as a task">→ task</button></div></div>`;
    })
    .join('');
  html += Object.entries(r.busy || {})
    .filter(([, v]) => v)
    .map(([a]) => `<div class="typing">${avatar(a)} writing…</div>`)
    .join('');
  if (!html) html = '<div class="empty">Choose Claude, GPT, or local Ollama to start a room conversation.</div>';
  const log = $('roomLog');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.innerHTML = html;
  if (atBottom) scrollRoom();
  for (const b of document.querySelectorAll('[data-room-agent]')) b.classList.toggle('on', co.roomAgents.has(b.dataset.roomAgent));
  for (const b of document.querySelectorAll('[data-auto]')) b.classList.toggle('on', Number(b.dataset.auto) === co.autoTurns);
  $('roomAutoStatus').hidden = !r.auto;
  if (r.auto) $('roomAutoStatus').innerHTML = `↻ ${r.auto.left} of ${r.auto.total} turns left · <button type="button" class="link" id="roomStop">stop</button>`;
}

function scrollRoom() {
  $('roomLog').scrollTop = $('roomLog').scrollHeight;
}

async function roomSend() {
  const text = $('roomInput').value.trim();
  if (!text) return;
  $('roomInput').value = '';
  try {
    await window.watch.cowork.say(text, [...co.roomAgents], co.autoTurns);
    scrollRoom();
  } catch (err) {
    $('roomInput').value = text;
    $('roomLog').insertAdjacentHTML('beforeend', `<div class="rm system">${esc(errText(err))}</div>`);
  }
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
$('roomClear').addEventListener('click', () => window.watch.cowork.clear());
$('roomLog').addEventListener('click', (e) => {
  const b = e.target.closest('[data-totask]');
  if (!b) return;
  const m = co.state.room.messages.find((x) => x.id === b.dataset.totask);
  if (!m) return;
  // Straight into the board's queue (in the main window), for Claude in the
  // most recent project folder; it can be edited or deleted there.
  window.watch.cowork
    .add({ prompt: m.text, cwd: folders()[0] || '', kind: m.from === 'ollama' ? 'chat' : 'work', agents: [m.from] })
    .then(() => (b.textContent = '✓ queued'))
    .catch((err) => (b.textContent = errText(err)));
});

// ── workspace ────────────────────────────────────────────────────────────────

async function loadSpace() {
  renderSpaceControls();
  const space = co.state.spaces.find((item) => item.id === co.selectedSpaceId);
  if (!space) {
    co.space = null;
    $('spaceAgents').innerHTML = '<li class="empty">Create a workspace and choose which agents can work in it.</li>';
    $('spaceFiles').innerHTML = '';
    return;
  }
  try {
    co.space = await window.watch.workspace.info(space.cwd);
    renderSpace();
  } catch (err) {
    $('spaceFiles').innerHTML = `<li class="note">${esc(errText(err))}</li>`;
  }
}

function renderSpaceControls() {
  const spaces = co.state.spaces || [];
  if (!spaces.some((item) => item.id === co.selectedSpaceId)) co.selectedSpaceId = spaces[0] ? spaces[0].id : null;
  const select = $('spaceSelect');
  select.innerHTML = spaces.map((item) => `<option value="${esc(item.id)}" ${item.id === co.selectedSpaceId ? 'selected' : ''}>${esc(item.name)}</option>`).join('') || '<option value="">No workspaces yet</option>';
  const current = spaces.find((item) => item.id === co.selectedSpaceId);
  $('spaceDelete').disabled = !current;
  $('spaceFolder').disabled = !current;
  $('spaceBrowse').disabled = !current;
  $('spaceWebRow').hidden = !current || !current.agents.includes('ollama');
  $('spaceWeb').checked = !!(current && current.allowWeb);
  if (current) {
    $('spaceFolder').innerHTML = `<option value="${esc(current.cwd)}">${esc(current.cwd)}</option>`;
    for (const button of document.querySelectorAll('[data-space-agent]')) button.classList.toggle('on', current.agents.includes(button.dataset.spaceAgent));
  } else {
    $('spaceFolder').innerHTML = '<option value="">Create a workspace first</option>';
    for (const button of document.querySelectorAll('[data-space-agent]')) button.classList.remove('on');
  }
  $('spaceTaskStart').disabled = !current || !current.agents.length;
  $('spaceTaskPrompt').disabled = !current;
}

function renderSpace() {
  const s = co.space;
  if (!s) return;
  $('spaceAgents').innerHTML = s.sessions
    .sort((a, b) => b.lastActivity - a.lastActivity)
    .slice(0, 8)
    .map((x) => `<span class="sa" data-open="${esc(x.id)}" title="${esc(x.title)}">${avatar(x.agent)}<span>${esc(x.title)}</span></span>`)
    .join('');
  $('spaceFiles').innerHTML =
    s.files
      .map((f) => {
        const dots =
          f.by.map((b) => `<i style="--agent:${agentOf(b.agent).color}" title="${esc(agentOf(b.agent).label + ': ' + b.title)}"></i>`).join('') +
          (f.git && !f.by.length ? '<i class="you" title="Changed outside the agents"></i>' : '');
        return `<li data-diff="${esc(f.path)}" title="${esc(f.path)}"><span class="gs">${esc(f.git || '')}</span><span class="fp">${esc(f.path.slice(s.folder.length).replace(/^[\\/]/, '') || basename(f.path))}</span><span class="who-dots">${dots}</span></li>`;
      })
      .join('') || `<li class="empty">${s.git ? 'Nothing changed since the last commit.' : 'No changes recorded.'}</li>`;
}

$('spaceSelect').addEventListener('change', () => {
  co.selectedSpaceId = $('spaceSelect').value || null;
  loadSpace();
});
$('spaceNew').addEventListener('click', () => {
  fillFolderSelect($('spaceCreateFolder'));
  $('spaceCreateForm').hidden = false;
  $('spaceCreateNote').textContent = '';
  $('spaceName').focus();
});
$('spaceCreateCancel').addEventListener('click', () => ($('spaceCreateForm').hidden = true));
$('spaceCreateBrowse').addEventListener('click', () => browseInto($('spaceCreateFolder')));
$('spaceCreateForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const created = await window.watch.cowork.createSpace({ name: $('spaceName').value, cwd: $('spaceCreateFolder').value, agents: [] });
    co.selectedSpaceId = created.id;
    $('spaceName').value = '';
    $('spaceCreateForm').hidden = true;
    co.state = await window.watch.cowork.state();
    await loadSpace();
  } catch (err) {
    $('spaceCreateNote').textContent = errText(err);
  }
});
$('spaceDelete').addEventListener('click', async () => {
  if (!co.selectedSpaceId) return;
  await window.watch.cowork.deleteSpace(co.selectedSpaceId);
  co.space = null;
  await loadSpace();
});
$('spaceAgentsPick').addEventListener('click', async (e) => {
  const button = e.target.closest('[data-space-agent]');
  const space = co.state.spaces.find((item) => item.id === co.selectedSpaceId);
  if (!button || !space) return;
  const agents = new Set(space.agents);
  if (agents.has(button.dataset.spaceAgent)) agents.delete(button.dataset.spaceAgent);
  else agents.add(button.dataset.spaceAgent);
  try {
    await window.watch.cowork.updateSpace(space.id, { agents: [...agents] });
    await loadSpace();
  } catch (err) {
    $('spaceTaskNote').textContent = errText(err);
  }
});
$('spaceWeb').addEventListener('change', async () => {
  const space = co.state.spaces.find((item) => item.id === co.selectedSpaceId);
  if (!space) return;
  await window.watch.cowork.updateSpace(space.id, { allowWeb: $('spaceWeb').checked });
});
$('spaceTaskForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const space = co.state.spaces.find((item) => item.id === co.selectedSpaceId);
  const prompt = $('spaceTaskPrompt').value.trim();
  if (!space) return;
  if (!prompt) return $('spaceTaskPrompt').focus();
  if (!space.agents.length) return ($('spaceTaskNote').textContent = 'Add at least one agent to this workspace first.');
  try {
    const task = await window.watch.cowork.add({ prompt, cwd: space.cwd, kind: 'work', agents: space.agents, allowWeb: space.allowWeb });
    await window.watch.cowork.run(task.id);
    $('spaceTaskPrompt').value = '';
    $('spaceTaskNote').textContent = 'Task started for ' + space.agents.map((agent) => agentOf(agent).label).join(' and ') + '.';
  } catch (err) {
    $('spaceTaskNote').textContent = errText(err);
  }
});
$('spaceFolder').addEventListener('change', loadSpace);
$('spaceBrowse').addEventListener('click', async () => {
  const space = co.state.spaces.find((item) => item.id === co.selectedSpaceId);
  if (!space) return;
  const cwd = await window.watch.pickFolder();
  if (!cwd) return;
  try {
    await window.watch.cowork.updateSpace(space.id, { cwd });
    await loadSpace();
  } catch (err) {
    $('spaceTaskNote').textContent = errText(err);
  }
});
$('spaceFiles').addEventListener('click', async (e) => {
  const li = e.target.closest('[data-diff]');
  if (!li || !co.space) return;
  const r = await window.watch.workspace.diff(co.space.folder, li.dataset.diff).catch((err) => ({ kind: 'none', text: errText(err) }));
  $('diffTitle').textContent = basename(li.dataset.diff);
  $('diffBody').innerHTML = (r.text || 'No changes to show.')
    .split('\n')
    .map((l) => {
      const cls = r.kind === 'file' ? 'a' : l.startsWith('+') && !l.startsWith('+++') ? 'a' : l.startsWith('-') && !l.startsWith('---') ? 'r' : l.startsWith('@@') ? 'h' : '';
      return cls ? `<span class="${cls}">${esc(l) || ' '}</span>` : esc(l);
    })
    .join('\n');
  $('diff').hidden = false;
});
$('diffClose').addEventListener('click', () => ($('diff').hidden = true));
$('diff').addEventListener('mousedown', (e) => {
  if (e.target.id === 'diff') $('diff').hidden = true;
});

// ── sync ─────────────────────────────────────────────────────────────────────

function onCowork(s) {
  co.state = s;
  if (!co.selectedSpaceId && s.spaces && s.spaces.length) co.selectedSpaceId = s.spaces[0].id;
  Colony.setCollaboration(s.room);
  renderRoom();
  renderSpaceControls();
  renderBoard(); // task cards live on the board
}

window.watch.cowork.onChange(onCowork);
window.watch.cowork.state().then(onCowork);
setInterval(() => {
  if (!$('tab-space').hidden && co.space) loadSpace();
}, 4000);

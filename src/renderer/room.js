// Shared Room controls and cowork state used by the main board.

const co = {
  state: { tasks: [], spaces: [], rooms: [], room: { id: '', title: 'Room', direction: '', folders: [], team: [], workflow: 'free', messages: [], busy: {} } },
  roomAgents: new Set(['claude', 'codex']),
  autoTurns: 12,
  roomId: null, // the Room the composer defaults were taken from
  models: [], // installed Ollama models, for Room setup
  setup: null, // the Room setup dialog's draft while it is open
};

const ROOM_AGENTS = ['claude', 'codex', 'ollama'];
const ROOM_ROLES = { lead: 'Lead', researcher: 'Researcher', builder: 'Builder', reviewer: 'Reviewer', member: 'Member' };
const ROOM_WORKFLOWS = {
  free: { label: 'Free', text: 'You choose who answers each message. Autopilot can pass the conversation between the AIs.' },
  discuss: { label: 'Discuss', text: 'The whole team answers and plans together. Nobody changes files.' },
  build: { label: 'Build', text: 'One pass per message: the Lead plans, the Builder does the work, the Reviewer checks it.' },
};

// ── tabs ─────────────────────────────────────────────────────────────────────

$('sideTabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-tab]');
  if (!b) return;
  for (const x of document.querySelectorAll('#sideTabs [data-tab]')) x.classList.toggle('on', x === b);
  for (const t of ['chat', 'room']) $('tab-' + t).hidden = b.dataset.tab !== t;
  if (b.dataset.tab === 'room') scrollRoom();
  else if (typeof renderDrawer === 'function') renderDrawer();
});

// ── room ─────────────────────────────────────────────────────────────────────

// Who's on the team and how this Room works, under the header.
function renderRoomTeam(r) {
  const folders = (r.folders || []).length;
  const chips = (r.team || []).map((m) => {
    const access = !folders ? '' : r.workflow === 'discuss' || m.access === 'read' ? ' · read-only' : ' · edits';
    return `<span class="room-chip">${avatar(m.agent)} ${esc(agentOf(m.agent).label)}<small>${m.role === 'member' ? '' : esc(ROOM_ROLES[m.role])}${access}</small></span>`;
  });
  const flow = ROOM_WORKFLOWS[r.workflow] || ROOM_WORKFLOWS.free;
  const where = folders ? `${folders} folder${folders === 1 ? '' : 's'}: ${r.folders.map(basename).join(', ')}` : 'no folders, talk only';
  $('roomTeam').innerHTML = `${chips.join('')}<span class="room-flow-badge" title="${esc(flow.text)}">${esc(flow.label)}</span><span class="note" title="${esc((r.folders || []).join('\n'))}">${esc(where)}</span>`;
}

// Open Rooms as tabs (✕ closes one), + for a new Room, and closed Rooms in a
// small menu at the end where choosing one reopens it.
function renderRoomTabs() {
  const rooms = co.state.rooms || [];
  const open = rooms.filter((room) => !room.closed);
  const closed = rooms.filter((room) => room.closed);
  const tabs = open.map((room) => {
    const on = room.id === co.state.activeRoomId;
    return `<div class="room-tab ${on ? 'on' : ''}" role="tab" aria-selected="${on}" tabindex="${on ? 0 : -1}" data-room-tab="${esc(room.id)}" title="${esc(room.title || 'Room')}${on ? ' · double-click for setup' : ''}">
      ${room.busy ? '<span class="room-tab-busy" title="AIs are working"></span>' : ''}<span class="room-tab-name">${esc(room.title || 'Room')}</span>
      <button type="button" class="room-tab-close" data-room-close="${esc(room.id)}" aria-label="Close ${esc(room.title || 'Room')}" title="Close room (reopen it from Closed)">✕</button>
    </div>`;
  }).join('');
  const add = '<button type="button" class="room-tab-add" id="roomNew" title="New room with its own team, folders and conversation" aria-label="New room">＋</button>';
  const menu = closed.length
    ? `<details class="room-closed"><summary>Closed ${closed.length}</summary><div class="room-closed-list">${closed.map((room) => `<button type="button" data-room-reopen="${esc(room.id)}">${esc(room.title || 'Room')}<small>${room.messages} message${room.messages === 1 ? '' : 's'}</small></button>`).join('')}</div></details>`
    : '';
  const html = tabs + add + menu;
  const strip = $('roomTabs');
  if (strip._html === html) return;
  const keepOpen = strip.querySelector('.room-closed[open]');
  strip.innerHTML = strip._html = html;
  if (keepOpen && strip.querySelector('.room-closed')) strip.querySelector('.room-closed').open = true;
  strip.querySelector('.room-tab.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// Composer defaults follow the Room: its team answers, its autopilot setting.
function syncComposer(r) {
  if (co.roomId === r.id) return;
  co.roomId = r.id;
  co.roomAgents = new Set((r.team || []).map((m) => m.agent));
  if (!co.roomAgents.size) co.roomAgents.add('claude');
  co.autoTurns = r.autoTurns === -1 ? Infinity : r.autoTurns ?? 12;
}

function renderRoom() {
  const r = co.state.room;
  syncComposer(r);
  renderRoomTabs();
  renderRoomTeam(r);
  if (document.activeElement !== $('roomDirection')) $('roomDirection').value = r.direction || '';
  $('roomSaveStatus').textContent = r.savedAt ? `Autosaved on this PC · last save ${new Date(r.savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'Room conversation autosaves on this PC.';
  const free = r.workflow === 'free';
  const teamAgents = (r.team || []).map((m) => m.agent);
  const pickable = [...new Set([...teamAgents, ...co.roomAgents])];
  const pickHtml = pickable.map((a) => `<button type="button" data-room-agent="${a}" title="${esc(agentOf(a).label)}">${esc(agentOf(a).label[0])}</button>`).join('');
  if ($('roomAgents')._html !== pickHtml) $('roomAgents').innerHTML = $('roomAgents')._html = pickHtml;
  $('roomAgents').hidden = !free;
  $('roomAuto').hidden = r.workflow === 'build';
  $('roomFlow').hidden = free;
  if (!free) {
    const order = ['lead', 'researcher', 'builder', 'reviewer', 'member'];
    const sequence = order.flatMap((role) => (r.team || []).filter((m) => m.role === role).map((m) => agentOf(m.agent).label));
    $('roomFlow').textContent = r.workflow === 'build' ? sequence.join(' → ') : 'Whole team answers';
  }
  $('roomInput').placeholder = (r.folders || []).length ? `Message ${r.title || 'the room'}…` : `Message ${r.title || 'the room'} (talk only, no files)…`;
  const now = Date.now();
  let html = r.messages
    .map((m) => {
      if (m.from === 'system') return `<div class="rm system">${esc(m.text)}</div>`;
      if (m.from === 'you') return `<div class="rm you"><div class="bubble">${esc(m.text)}</div></div>`;
      return `<div class="rm" data-room-message="${esc(m.id)}">${avatar(m.from)}<div class="bubble" title="${ago(m.ts, now)} ago"><span class="room-message-text">${esc(m.text)}</span><button class="totask" data-totask="${esc(m.id)}" title="Put this on the board as a task">→ task</button></div></div>`;
    })
    .join('');
  html += (r.scriptApprovals || []).map((approval) => `
    <div class="script-approval" data-approval-card="${esc(approval.id)}">
      <b>Ollama requests permission to run</b>
      <code>npm run ${esc(approval.script)}</code>
      <span title="${esc(approval.folder)}">in ${esc(approval.folder)}</span>
      <small>This executes project code and may change files or have other side effects.</small>
      <div class="row"><button type="button" class="btn primary small" data-script-approval="${esc(approval.id)}" data-approve="yes">Approve once</button><button type="button" class="btn small" data-script-approval="${esc(approval.id)}" data-approve="no">Deny</button></div>
    </div>`).join('');
  html += (r.browserApprovals || []).map((approval) => `
    <div class="script-approval browser-approval" data-browser-approval-card="${esc(approval.id)}">
      <b>${approval.category === 'download' ? 'Browser download needs approval' : 'Browser wants to enter personal information'}</b>
      <span>${esc(approval.description)}</span>
      ${approval.value ? `<code class="browser-approval-value">${esc(approval.value)}</code>` : ''}
      <small>${approval.category === 'download' ? 'The file will only be saved after approval and choosing a save location.' : 'Review exactly what the agent will enter on this public page.'}</small>
      <div class="row"><button type="button" class="btn primary small" data-browser-approval="${esc(approval.id)}" data-approve="yes">Approve once</button><button type="button" class="btn small" data-browser-approval="${esc(approval.id)}" data-approve="no">Deny</button></div>
    </div>`).join('');
  html += Object.entries(r.busy || {})
    .filter(([, v]) => v)
    .map(([a]) => `<div class="typing">${avatar(a)} writing… <button type="button" class="link" data-room-stop-agent="${a}" title="Stop only ${esc(agentOf(a).label)}">stop</button></div>`)
    .join('');
  if (!html) {
    const hint = r.workflow === 'build' ? `Send a request: ${$('roomFlow').textContent} take it in turn.` : r.workflow === 'discuss' ? 'Send a message: the whole team talks it through.' : 'Pick who answers below and send a message.';
    html = `<div class="empty">${esc(hint)}</div>`;
  }
  const log = $('roomLog');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  if (log._roomHtml !== html) {
    log.innerHTML = log._roomHtml = html;
    if (atBottom) scrollRoom();
  }
  for (const b of document.querySelectorAll('[data-room-agent]')) b.classList.toggle('on', co.roomAgents.has(b.dataset.roomAgent));
  for (const b of document.querySelectorAll('[data-auto]')) b.classList.toggle('on', (b.dataset.auto === 'Infinity' ? Infinity : Number(b.dataset.auto)) === co.autoTurns);
  $('roomStopNow').hidden = !(r.auto || r.pipeline || Object.values(r.busy || {}).some(Boolean));
  $('roomAutoStatus').hidden = !r.auto && !r.pipeline;
  if (r.auto) $('roomAutoStatus').textContent = r.auto.infinite ? `∞ agents are discussing until they’re done or you press Stop (at most ${r.auto.left} more turns)` : `↻ ${r.auto.left} of ${r.auto.total} relay turns left`;
  else if (r.pipeline) $('roomAutoStatus').textContent = `Build: next ${r.pipeline.map((a) => agentOf(a).label).join(' → ')}`;
}

function scrollRoom() {
  $('roomLog').scrollTop = $('roomLog').scrollHeight;
}

async function roomSend() {
  const text = $('roomInput').value.trim();
  if (!text) return;
  $('roomInput').value = '';
  try {
    await window.watch.cowork.say(text, [...co.roomAgents], Number.isFinite(co.autoTurns) ? co.autoTurns : -1);
    scrollRoom();
  } catch (err) {
    $('roomInput').value = text;
    $('roomLog').insertAdjacentHTML('beforeend', `<div class="rm system">${esc(errText(err))}</div>`);
  }
}

$('roomForm').addEventListener('click', (e) => {
  if (e.target.id === 'roomStopNow') return window.watch.cowork.stopRoom(null).catch((err) => ($('roomContextNote').textContent = errText(err)));
  const auto = e.target.closest('[data-auto]');
  if (auto) {
    co.autoTurns = auto.dataset.auto === 'Infinity' ? Infinity : Number(auto.dataset.auto);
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
$('roomSave').addEventListener('click', async () => {
  const button = $('roomSave');
  button.disabled = true;
  try {
    const savedAt = await window.watch.cowork.saveRoom();
    $('roomSaveStatus').textContent = `Room and conversation saved on this PC · ${new Date(savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  } catch (err) {
    $('roomContextNote').textContent = errText(err);
  } finally {
    button.disabled = false;
  }
});
$('roomDirectionSave').addEventListener('click', () => saveRoomSettings({ direction: $('roomDirection').value }));
$('roomBrowserOpen').addEventListener('click', () => window.watch.cowork.openBrowser().catch((err) => {
  $('roomContextNote').textContent = errText(err);
}));
$('roomSetupBtn').addEventListener('click', () => openRoomSetup(false));

function roomAction(promise) {
  promise.catch((err) => ($('roomContextNote').textContent = errText(err)));
}
$('roomTabs').addEventListener('click', (e) => {
  if (e.target.closest('#roomNew')) return openRoomSetup(true);
  const close = e.target.closest('[data-room-close]');
  if (close) return roomAction(window.watch.cowork.closeRoom(close.dataset.roomClose));
  const reopen = e.target.closest('[data-room-reopen]');
  if (reopen) return roomAction(window.watch.cowork.switchRoom(reopen.dataset.roomReopen));
  const tab = e.target.closest('[data-room-tab]');
  if (tab && tab.dataset.roomTab !== co.state.activeRoomId) roomAction(window.watch.cowork.switchRoom(tab.dataset.roomTab));
});
$('roomTabs').addEventListener('dblclick', (e) => {
  if (e.target.closest('[data-room-tab]') && !e.target.closest('[data-room-close]')) openRoomSetup(false);
});
// Middle-click closes a tab, as in a browser.
$('roomTabs').addEventListener('auxclick', (e) => {
  const tab = e.button === 1 && e.target.closest('[data-room-tab]');
  if (tab) roomAction(window.watch.cowork.closeRoom(tab.dataset.roomTab));
});
// Arrow keys move between tabs; Enter or Space opens one.
$('roomTabs').addEventListener('keydown', (e) => {
  const tab = e.target.closest('[data-room-tab]');
  if (!tab) return;
  const tabs = [...$('roomTabs').querySelectorAll('[data-room-tab]')];
  const i = tabs.indexOf(tab);
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
    e.preventDefault();
    tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length].focus();
  } else if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    roomAction(window.watch.cowork.switchRoom(tab.dataset.roomTab));
  }
});

async function saveRoomSettings(patch) {
  $('roomContextNote').textContent = '';
  try {
    await window.watch.cowork.updateRoom(patch);
    return true;
  } catch (err) {
    $('roomContextNote').textContent = errText(err);
    return false;
  }
}

async function loadRoomOllamaModels() {
  try {
    co.models = await window.watch.cowork.ollamaModels();
  } catch {
    co.models = [];
  }
}

// ── room setup ───────────────────────────────────────────────────────────────
// One dialog creates a Room or changes the current one. Nothing is sent until
// Create/Save, so Cancel leaves everything as it was.

function openRoomSetup(isNew) {
  const r = co.state.room;
  const recommended = co.models.find((model) => model.name === 'qwen3-coder:30b');
  co.setup = isNew
    ? {
        isNew,
        title: '',
        team: [{ agent: 'claude', role: 'builder', access: 'edit' }, { agent: 'codex', role: 'reviewer', access: 'read' }],
        workflow: 'build',
        autoTurns: 12,
        folders: (r.folders || []).slice(0, 1),
        ollamaModel: recommended ? recommended.name : 'auto',
        allowScripts: false,
        allowBrowser: false,
      }
    : {
        isNew,
        title: r.title || 'Room',
        team: (r.team || []).map((m) => ({ ...m })),
        workflow: r.workflow || 'free',
        autoTurns: r.autoTurns ?? 12,
        folders: [...(r.folders || [])],
        ollamaModel: r.ollamaModel || 'auto',
        allowScripts: !!r.allowScripts,
        allowBrowser: !!r.allowBrowser,
      };
  $('rsTitle').textContent = isNew ? 'New room' : 'Room setup';
  $('rsSave').textContent = isNew ? 'Create room' : 'Save';
  $('rsDelete').hidden = isNew || (co.state.rooms || []).length < 2;
  $('rsClose').hidden = isNew;
  $('rsDelete').textContent = 'Delete room';
  $('rsName').value = co.setup.title;
  $('rsError').textContent = '';
  renderRoomSetup();
  $('roomSetup').hidden = false;
  $('rsName').focus();
}

function renderRoomSetup() {
  const s = co.setup;
  $('rsTeam').innerHTML = ROOM_AGENTS.map((agent) => {
    const m = s.team.find((x) => x.agent === agent);
    const roles = Object.entries(ROOM_ROLES).map(([k, v]) => `<option value="${k}" ${m && m.role === k ? 'selected' : ''}>${v}</option>`).join('');
    return `<div class="setup-row rs-member ${m ? '' : 'missing'}">
      <input type="checkbox" data-rs-agent="${agent}" ${m ? 'checked' : ''} aria-label="${esc(agentOf(agent).label)} in this room" />
      ${avatar(agent)}<span class="grow">${esc(agentOf(agent).label)}</span>
      <select data-rs-role="${agent}" ${m ? '' : 'disabled'} aria-label="Role">${roles}</select>
      <select data-rs-access="${agent}" ${m ? '' : 'disabled'} aria-label="Access">
        <option value="edit" ${!m || m.access === 'edit' ? 'selected' : ''}>may edit</option>
        <option value="read" ${m && m.access === 'read' ? 'selected' : ''}>read-only</option>
      </select>
    </div>`;
  }).join('');
  $('rsWorkflow').innerHTML = Object.entries(ROOM_WORKFLOWS).map(([k, w]) => `<label class="rs-flow ${s.workflow === k ? 'on' : ''}"><input type="radio" name="rsFlow" value="${k}" ${s.workflow === k ? 'checked' : ''} /><b>${w.label}</b><small>${esc(w.text)}</small></label>`).join('');
  $('rsAutoRow').hidden = s.workflow === 'build';
  $('rsAuto').value = String(s.autoTurns);
  $('rsFolders').innerHTML = s.folders.map((f, i) => `<div class="folder"><span title="${esc(f)}">${esc(f)}</span><button type="button" class="link" data-rs-remove="${i}">Remove</button></div>`).join('') || '<p class="note">No folders yet.</p>';
  $('rsAddFolder').hidden = s.folders.length >= 8;
  const models = co.models.map((model) => {
    const params = model.details && model.details.parameter_size ? ` · ${esc(model.details.parameter_size)}` : '';
    return `<option value="${esc(model.name)}">${esc(model.name)}${params}</option>`;
  });
  if (s.ollamaModel !== 'auto' && !co.models.some((model) => model.name === s.ollamaModel)) models.push(`<option value="${esc(s.ollamaModel)}">${esc(s.ollamaModel)} (not installed)</option>`);
  $('rsModel').innerHTML = '<option value="auto">Auto (currently loaded model)</option>' + models.join('');
  $('rsModel').value = s.ollamaModel;
  $('rsScripts').checked = s.allowScripts;
  $('rsScripts').disabled = !s.folders.length;
  $('rsBrowser').checked = s.allowBrowser;
}

$('roomSetup').addEventListener('change', (e) => {
  const s = co.setup;
  const t = e.target;
  if (t.dataset.rsAgent) {
    const agent = t.dataset.rsAgent;
    if (t.checked) s.team.push({ agent, role: s.team.length ? 'member' : 'lead', access: 'edit' });
    else s.team = s.team.filter((m) => m.agent !== agent);
    return renderRoomSetup();
  }
  if (t.dataset.rsRole) s.team.find((m) => m.agent === t.dataset.rsRole).role = t.value;
  else if (t.dataset.rsAccess) s.team.find((m) => m.agent === t.dataset.rsAccess).access = t.value;
  else if (t.name === 'rsFlow') {
    s.workflow = t.value;
    return renderRoomSetup();
  } else if (t.id === 'rsAuto') s.autoTurns = Number(t.value);
  else if (t.id === 'rsModel') s.ollamaModel = t.value;
  else if (t.id === 'rsScripts') s.allowScripts = t.checked;
  else if (t.id === 'rsBrowser') s.allowBrowser = t.checked;
});
$('roomSetup').addEventListener('click', (e) => {
  const remove = e.target.closest('[data-rs-remove]');
  if (!remove) return;
  co.setup.folders.splice(Number(remove.dataset.rsRemove), 1);
  if (!co.setup.folders.length) co.setup.allowScripts = false;
  renderRoomSetup();
});
$('rsAddFolder').addEventListener('click', async () => {
  const folder = await window.watch.pickFolder();
  if (!folder) return;
  const same = (a, b) => a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
  if (!co.setup.folders.some((f) => same(f, folder))) co.setup.folders.push(folder);
  renderRoomSetup();
});
$('rsCancel').addEventListener('click', () => ($('roomSetup').hidden = true));
$('rsDelete').addEventListener('click', async () => {
  // Two clicks: the conversation goes with the Room.
  if ($('rsDelete').textContent !== 'Click again to delete') return ($('rsDelete').textContent = 'Click again to delete');
  try {
    await window.watch.cowork.deleteRoom(co.state.room.id);
    $('roomSetup').hidden = true;
  } catch (err) {
    $('rsError').textContent = errText(err);
  }
});
$('rsClose').addEventListener('click', async () => {
  try {
    await window.watch.cowork.closeRoom(co.state.room.id);
    $('roomSetup').hidden = true;
  } catch (err) {
    $('rsError').textContent = errText(err);
  }
});
$('rsSave').addEventListener('click', async () => {
  const s = co.setup;
  const patch = {
    title: $('rsName').value.trim() || (s.isNew ? 'New room' : 'Room'),
    team: s.team,
    workflow: s.workflow,
    autoTurns: s.autoTurns,
    folders: s.folders,
    ollamaModel: s.ollamaModel,
    allowScripts: s.allowScripts,
    allowBrowser: s.allowBrowser,
  };
  if (!s.team.length) return ($('rsError').textContent = 'Pick at least one AI for the team.');
  $('rsSave').disabled = true;
  try {
    if (s.isNew) await window.watch.cowork.createRoom(patch);
    else await window.watch.cowork.updateRoom(patch);
    co.roomId = null; // take the composer defaults from the saved setup
    $('roomSetup').hidden = true;
  } catch (err) {
    $('rsError').textContent = errText(err);
  } finally {
    $('rsSave').disabled = false;
  }
});
$('roomDiscuss').addEventListener('click', () => window.watch.cowork.discuss([...co.roomAgents], Number.isFinite(co.autoTurns) ? co.autoTurns : -1).catch((err) => {
  $('roomContextNote').textContent = errText(err);
}));
$('roomLog').addEventListener('click', (e) => {
  const stopAgent = e.target.closest('[data-room-stop-agent]');
  if (stopAgent) {
    stopAgent.disabled = true;
    return window.watch.cowork.stopRoom(stopAgent.dataset.roomStopAgent).catch((err) => ($('roomContextNote').textContent = errText(err)));
  }
  const browserApproval = e.target.closest('[data-browser-approval]');
  if (browserApproval) {
    const id = browserApproval.dataset.browserApproval;
    const approved = browserApproval.dataset.approve === 'yes';
    document.querySelectorAll(`[data-browser-approval="${CSS.escape(id)}"]`).forEach((button) => { button.disabled = true; });
    window.watch.cowork.resolveBrowserApproval(id, approved).catch((err) => {
      $('roomContextNote').textContent = errText(err);
      renderRoom();
    });
    return;
  }
  const approvalButton = e.target.closest('[data-script-approval]');
  if (approvalButton) {
    const id = approvalButton.dataset.scriptApproval;
    const approved = approvalButton.dataset.approve === 'yes';
    document.querySelectorAll(`[data-script-approval="${CSS.escape(id)}"]`).forEach((button) => { button.disabled = true; });
    window.watch.cowork.resolveScriptApproval(id, approved).catch((err) => {
      $('roomContextNote').textContent = errText(err);
      renderRoom();
    });
    return;
  }
  const b = e.target.closest('[data-totask]');
  if (!b) return;
  const m = co.state.room.messages.find((x) => x.id === b.dataset.totask);
  if (!m) return;
  // Straight into the board's queue (in the main window), for Claude in the
  // most recent project folder; it can be edited or deleted there.
  window.watch.cowork
    .add({ prompt: m.text, cwd: (co.state.room.folders || [])[0] || folders()[0] || '', kind: m.from === 'ollama' && !(co.state.room.folders || []).length ? 'chat' : 'work', agents: [m.from] })
    .then(() => (b.textContent = '✓ queued'))
    .catch((err) => (b.textContent = errText(err)));
});

// ── sync ─────────────────────────────────────────────────────────────────────

function onCowork(s) {
  co.state = s;
  Colony.setCollaboration(s.room);
  renderRoom();
  renderBoard(); // task cards live on the board
}

function onRoomDelta(delta) {
  const log = $('roomLog');
  const messages = co.state.room.messages || (co.state.room.messages = []);
  let stateMessage = messages.find((message) => message.id === delta.id);
  if (stateMessage) stateMessage.text = delta.text;
  else {
    stateMessage = { id: delta.id, from: delta.agent, text: delta.text, ts: Date.now(), streamed: true };
    messages.push(stateMessage);
  }
  let row = [...log.querySelectorAll('[data-room-message]')].find((item) => item.dataset.roomMessage === delta.id);
  if (!row) {
    // The full Cowork snapshot intentionally isn't broadcast for every token,
    // so co.state may not contain this new message yet. Create its row here
    // instead of rendering the whole Room against that stale snapshot.
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
    row = document.createElement('div');
    row.className = 'rm';
    row.dataset.roomMessage = delta.id;
    const identity = agentOf(delta.agent);
    const badge = document.createElement('span');
    badge.className = 'avatar';
    badge.style.setProperty('--agent', identity.color);
    badge.title = identity.label;
    badge.textContent = identity.label[0];
    const bubble = document.createElement('div');
    bubble.className = 'bubble';
    const text = document.createElement('span');
    text.className = 'room-message-text';
    const task = document.createElement('button');
    task.className = 'totask';
    task.dataset.totask = delta.id;
    task.title = 'Put this on the board as a task';
    task.textContent = '→ task';
    bubble.append(text, task);
    row.append(badge, bubble);
    const typing = log.querySelector('.typing');
    if (typing) log.insertBefore(row, typing);
    else log.append(row);
    log._roomHtml = null;
    if (atBottom) scrollRoom();
  }
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  const text = row.querySelector('.room-message-text');
  if (text) text.textContent = delta.text;
  if (atBottom) scrollRoom();
}

window.watch.cowork.onChange(onCowork);
window.watch.cowork.onRoomDelta(onRoomDelta);
window.watch.cowork.state().then((state) => {
  onCowork(state);
  loadRoomOllamaModels();
});

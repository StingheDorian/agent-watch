// Shared Room controls and cowork state used by the main board.

const co = {
  state: { tasks: [], spaces: [], room: { title: 'Room', direction: '', folders: [], messages: [], busy: {} } },
  roomAgents: new Set(['claude', 'codex']),
  autoTurns: 12,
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

function renderRoom() {
  const r = co.state.room;
  if (document.activeElement !== $('roomTitle')) $('roomTitle').value = r.title || 'Room';
  if (document.activeElement !== $('roomDirection')) $('roomDirection').value = r.direction || '';
  $('roomSaveStatus').textContent = r.savedAt ? `Autosaved on this PC · last save ${new Date(r.savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'Room conversation autosaves on this PC.';
  $('roomAllowScripts').checked = !!r.allowScripts;
  $('roomAllowScripts').disabled = !(r.folders || []).length;
  $('roomAllowBrowser').checked = !!r.allowBrowser;
  const modelSelect = $('roomOllamaModel');
  const selectedModel = r.ollamaModel || 'auto';
  if (document.activeElement !== modelSelect && [...modelSelect.options].some((option) => option.value === selectedModel)) modelSelect.value = selectedModel;
  $('roomFolders').innerHTML = (r.folders || []).map((folder) => `<div class="room-folder"><span title="${esc(folder)}">${esc(folder)}</span><button type="button" class="link" data-room-folder-remove="${esc(folder)}">remove</button></div>`).join('') || '<span class="note">No work folders — agents are chat-only.</span>';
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
    .map(([a]) => `<div class="typing">${avatar(a)} writing…</div>`)
    .join('');
  if (!html) html = '<div class="empty">Choose Claude, GPT, or local Ollama to start a room conversation.</div>';
  const log = $('roomLog');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  if (log._roomHtml !== html) {
    log.innerHTML = log._roomHtml = html;
    if (atBottom) scrollRoom();
  }
  for (const b of document.querySelectorAll('[data-room-agent]')) b.classList.toggle('on', co.roomAgents.has(b.dataset.roomAgent));
  for (const b of document.querySelectorAll('[data-auto]')) b.classList.toggle('on', (b.dataset.auto === 'Infinity' ? Infinity : Number(b.dataset.auto)) === co.autoTurns);
  $('roomAutoStatus').hidden = !r.auto;
  if (r.auto) $('roomAutoStatus').innerHTML = `${r.auto.infinite ? '∞ agents are discussing' : `↻ ${r.auto.left} of ${r.auto.total} turns left`} · <button type="button" class="link" id="roomStop">stop</button>`;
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
  if (e.target.id === 'roomStop') return window.watch.cowork.stopAuto();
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
$('roomTitleSave').addEventListener('click', () => saveRoomSettings({ title: $('roomTitle').value }));
$('roomSave').addEventListener('click', async () => {
  const button = $('roomSave');
  button.disabled = true;
  try {
    if (!(await saveRoomSettings({ title: $('roomTitle').value }))) return;
    const savedAt = await window.watch.cowork.saveRoom();
    $('roomSaveStatus').textContent = `Room and conversation saved on this PC · ${new Date(savedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  } catch (err) {
    $('roomContextNote').textContent = errText(err);
  } finally {
    button.disabled = false;
  }
});
$('roomDirectionSave').addEventListener('click', () => saveRoomSettings({ direction: $('roomDirection').value }));
$('roomAllowScripts').addEventListener('change', () => saveRoomSettings({ allowScripts: $('roomAllowScripts').checked }));
$('roomAllowBrowser').addEventListener('change', () => saveRoomSettings({ allowBrowser: $('roomAllowBrowser').checked }));
$('roomOllamaModel').addEventListener('change', () => saveRoomSettings({ ollamaModel: $('roomOllamaModel').value }));
$('roomOllamaRefresh').addEventListener('click', loadRoomOllamaModels);
$('roomBrowserOpen').addEventListener('click', () => window.watch.cowork.openBrowser().catch((err) => {
  $('roomContextNote').textContent = errText(err);
}));
$('roomFolderAdd').addEventListener('click', async () => {
  const button = $('roomFolderAdd');
  const note = $('roomContextNote');
  note.textContent = '';
  button.disabled = true;
  try {
    const folder = await window.watch.pickFolder();
    if (!folder) return;
    const folders = co.state.room.folders || [];
    const normalize = (value) => String(value).replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
    if (folders.some((existing) => normalize(existing) === normalize(folder))) return (note.textContent = 'That folder is already added.');
    if (folders.length >= 8) return (note.textContent = 'Room supports up to 8 work folders.');
    await saveRoomSettings({ folders: [...folders, folder] });
  } catch (err) {
    note.textContent = errText(err);
  } finally {
    button.disabled = false;
  }
});
$('roomFolders').addEventListener('click', (e) => {
  const button = e.target.closest('[data-room-folder-remove]');
  if (button) saveRoomSettings({ folders: (co.state.room.folders || []).filter((folder) => folder !== button.dataset.roomFolderRemove) });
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
  const select = $('roomOllamaModel');
  select.disabled = false;
  select.title = '';
  try {
    const models = await window.watch.cowork.ollamaModels();
    const saved = co.state.room.ollamaModel;
    const recommended = models.find((model) => model.name === 'qwen3-coder:30b');
    select.innerHTML = '<option value="auto">Auto (currently loaded model)</option>' + models.map((model) => {
      const params = model.details && model.details.parameter_size ? ` · ${esc(model.details.parameter_size)}` : '';
      return `<option value="${esc(model.name)}">${esc(model.name)}${params}</option>`;
    }).join('');
    const selected = saved || (recommended ? recommended.name : 'auto');
    if (saved && !models.some((model) => model.name === saved)) select.insertAdjacentHTML('beforeend', `<option value="${esc(saved)}">${esc(saved)} (not installed)</option>`);
    select.value = selected;
    if (!saved && recommended) await saveRoomSettings({ ollamaModel: recommended.name });
  } catch (err) {
    select.disabled = true;
    select.title = errText(err);
    $('roomContextNote').textContent = `Could not load local Ollama models: ${errText(err)}`;
  }
}
$('roomDiscuss').addEventListener('click', () => window.watch.cowork.discuss([...co.roomAgents], Number.isFinite(co.autoTurns) ? co.autoTurns : -1).catch((err) => {
  $('roomContextNote').textContent = errText(err);
}));
$('roomLog').addEventListener('click', (e) => {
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

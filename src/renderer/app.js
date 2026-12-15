// Agent board: every agent session and every task is a card in one of four
// columns (Queue, Running, Needs you, Done). The Room and Workspace live in
// room.js; this file owns the board, the top numbers, the timeline, the
// agent detail sheet, New and Settings.

const state = {
  snap: { sessions: [], counts: {} },
  telem: null,
  zoomH: 3,
  selected: null, // session open in the detail sheet
  detail: null,
  detailVersion: -1,
  allSteps: false,
  sheet: null,
  talk: new Map(),
  alias: new Map(),
  pendingConv: null,
  conv: { agent: 'claude', kind: 'chat' },
  taskAgents: new Set(['claude']),
  taskKind: 'work',
  launch: null,
  settings: null,
  reviewTaskId: null,
};

const summaryOf = (id) => state.snap.sessions.find((s) => s.id === id);
const telOf = (id) => (state.telem && state.telem.sessions[id]) || null;
const LIVE = ['attention', 'working'];

function folders() {
  const seen = new Set();
  const out = [];
  for (const s of state.snap.sessions) {
    if (!s.cwd || s.agent === 'folders') continue;
    const k = s.cwd.toLowerCase();
    if (seen.has(k) || /\\(temp|tmp)\\|agent-watch\\chats/i.test(s.cwd)) continue;
    seen.add(k);
    out.push(s.cwd);
  }
  return out.slice(0, 15);
}

function fillFolderSelect(sel, keep) {
  const current = keep || sel.value;
  const list = folders();
  if (current && !list.includes(current)) list.unshift(current);
  sel.innerHTML = list.map((f) => `<option value="${esc(f)}" ${f === current ? 'selected' : ''} title="${esc(f)}">${esc(basename(f))}</option>`).join('') || '<option value="">no folder</option>';
}

async function browseInto(sel) {
  const f = await window.watch.pickFolder();
  if (!f) return null;
  if (![...sel.options].some((o) => o.value === f)) sel.insertAdjacentHTML('afterbegin', `<option value="${esc(f)}" title="${esc(f)}">${esc(basename(f))}</option>`);
  sel.value = f;
  return f;
}

function avatar(agent) {
  const a = agentOf(agent);
  return `<span class="avatar" style="--agent:${a.color}" title="${esc(a.label)}">${esc(a.label[0])}</span>`;
}

// A tiny icon for the kind of step, so the label can stay two or three words.
function stepIcon(label) {
  const w = String(label || '').split(' ')[0].toLowerCase();
  if (/^(edit|write|changed|apply|patch)/.test(w)) return '✎';
  if (/^(read|view|viewed|open)/.test(w)) return '◎';
  if (/^(search|find|grep|list)/.test(w)) return '⌕';
  if (/^(ask|approval)/.test(w)) return '?';
  return '›';
}

// ── estimate ─────────────────────────────────────────────────────────────────

// Of past turns at least as long as this one, when did they finish? Uses the
// session's own history first, then its agent's.
function estimateFor(sum, now = Date.now()) {
  if (!sum || !LIVE.includes(sum.status.key) || !sum.turnStartedAt) return null;
  const elapsed = now - sum.turnStartedAt;
  const pool = [];
  const add = (id, weight) => {
    const t = telOf(id);
    if (!t) return;
    for (const sp of t.spans) if (sp.end && sp.end - sp.start > 1000) for (let i = 0; i < weight; i++) pool.push(sp.end - sp.start);
  };
  add(sum.id, 3);
  for (const s of state.snap.sessions) if (s.agent === sum.agent && s.id !== sum.id) add(s.id, 1);
  pool.sort((a, b) => a - b);
  const longer = pool.filter((d) => d > elapsed);
  if (pool.length < 6 || longer.length < 3) return { elapsed, overdue: pool.length >= 6 };
  return { elapsed, low: quantile(longer, 0.25), mid: quantile(longer, 0.5), high: quantile(longer, 0.85) };
}

// ── top numbers ──────────────────────────────────────────────────────────────

function renderKpis() {
  const c = state.snap.counts || {};
  const t = state.telem;
  const k = (label, value, cls = '', attrs = '') => `<div class="kpi ${cls}" ${attrs}><b>${value}</b>${label}</div>`;
  $('kpis').innerHTML =
    k('running', c.working || 0) +
    k('need you', c.attention || 0, c.attention ? 'hot' : '') +
    k('tokens today', t ? num(t.tokensToday) : '—') +
    k('CPU', t ? t.system.cpu.toFixed(0) + '%' : '—', 'clickable', 'data-sheet="usage" title="What uses your PC"') +
    k('RAM', t ? `${(t.system.memUsed / 2 ** 30).toFixed(1)} GB` : '—', 'clickable', 'data-sheet="usage" title="What uses your PC"');
}

// ── board ────────────────────────────────────────────────────────────────────

function sessionCard(s, now) {
  const t = telOf(s.id);
  const k = s.status.key;
  const live = LIVE.includes(k);
  let ring = '';
  if (k === 'attention') ring = '<span class="ring needs"></span>';
  else if (k === 'finished') ring = '<span class="ring done"></span>';
  else if (live) {
    const est = estimateFor(s, now);
    ring = est && est.high ? `<span class="ring" style="--p:${Math.min(96, (est.elapsed / est.high) * 100).toFixed(0)}"></span>` : '<span class="ring spin"></span>';
  }
  // Live timers are filled in by tickTimes(), so the card's markup stays the
  // same from second to second and doesn't need redrawing.
  // Heartbeat: a moving green ECG line while working, a flat red line when stopped.
  const pulse =
    k === 'working'
      ? `<div class="pulse live" data-beat="${esc(s.id)}"><svg viewBox="0 0 360 20" preserveAspectRatio="none"><path d="M0,10 L16,10 L19,8 L22,10 L27,10 L29,13 L32,1 L35,18 L38,10 L45,10 L49,6.5 L53,10 L60,10 L76,10 L79,8 L82,10 L87,10 L89,13 L92,1 L95,18 L98,10 L105,10 L109,6.5 L113,10 L120,10 L136,10 L139,8 L142,10 L147,10 L149,13 L152,1 L155,18 L158,10 L165,10 L169,6.5 L173,10 L180,10 L196,10 L199,8 L202,10 L207,10 L209,13 L212,1 L215,18 L218,10 L225,10 L229,6.5 L233,10 L240,10 L256,10 L259,8 L262,10 L267,10 L269,13 L272,1 L275,18 L278,10 L285,10 L289,6.5 L293,10 L300,10 L316,10 L319,8 L322,10 L327,10 L329,13 L332,1 L335,18 L338,10 L345,10 L349,6.5 L353,10 L360,10" /></svg></div>`
      : `<div class="pulse flat"><i></i></div>`;
  const time = live ? `<span class="t" data-since="${s.turnStartedAt}"></span>` : `<span>${k === 'finished' ? 'done' : esc(s.status.label.toLowerCase())} · ${ago(s.lastActivity, now)}</span>`;
  return `
    <button class="card ${k === 'attention' ? 'needs' : ''} ${s.id === state.selected ? 'sel' : ''}" data-open="${esc(s.id)}" title="${esc(s.title)}${s.project ? '\n' + esc(s.project) : ''}">
      <div class="card-top">${avatar(s.agent)}<span class="card-title">${esc(s.title)}</span></div>
      ${live && s.step ? `<div class="card-step"><i>${stepIcon(s.step)}</i><span>${esc(s.step)}</span></div>` : ''}
      <div class="card-foot">${ring}${time}<span class="grow"></span><span data-usage="${esc(s.id)}"></span></div>
      ${pulse}
    </button>`;
}

function projectLabel(s) {
  return s.project || (s.cwd ? basename(s.cwd) : 'No project');
}

function todayStart(now = Date.now()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function isCurrentSession(s, now = Date.now()) {
  return LIVE.includes(s.status.key) || s.lastActivity >= todayStart(now);
}

function projectGroupedSessions(sessions, now) {
  const groups = new Map();
  for (const session of sessions) {
    const label = projectLabel(session);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(session);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .flatMap(([project, members]) => [
      `<div class="project-group-title"><span>${esc(project)}</span><b>${members.length}</b></div>`,
      ...members.sort((a, b) => b.lastActivity - a.lastActivity).map((session) => sessionCard(session, now)),
    ]);
}

function taskCard(task, now) {
  const run = [...task.runs].reverse().find((r) => r.sessionId) || null;
  const reply = [...task.runs].reverse().find((r) => r.lastReply);
  const err = task.runs.find((r) => r.error);
  const mission = typeof co !== 'undefined' && co.state.spaces ? co.state.spaces.find((space) => space.id === task.missionId) : null;
  const who = `<span class="avatars">${(task.agents.length ? task.agents : ['claude']).map(avatar).join('')}</span>`;
  const acts = [];
  if (task.status === 'queued') acts.push(`<span class="act go" data-task-run="${task.id}" title="Start now">▶ Run</span>`);
  if (task.status === 'review') {
    acts.push(`<span class="act go" data-task-review="${task.id}" title="Review task diffs and choose Keep or Undo">Review</span>`);
    acts.push(`<span class="act" data-task-run="${task.id}" title="Run it again">↻</span>`);
  }
  if (task.status === 'failed') acts.push(`<span class="act" data-task-run="${task.id}" title="Try again">↻ Retry</span>`);
  acts.push(`<span class="act" data-task-del="${task.id}" title="Delete task">✕</span>`);
  const where = mission ? `◆ ${mission.name}` : task.kind === 'chat' ? 'chat' : basename(task.cwd || '') || '';
  return `
    <div class="card ${task.status === 'review' || task.status === 'failed' ? 'needs' : ''}" ${run ? `data-open="${esc(run.sessionId)}"` : ''} title="${esc(task.prompt)}">
      <div class="card-top">${who}<span class="card-title">${esc(task.title)}</span></div>
      ${err ? `<div class="card-reply" style="color:var(--needs)">${esc(err.error)}</div>` : reply && task.status !== 'queued' ? `<div class="card-reply">${esc(reply.lastReply)}</div>` : ''}
      <div class="card-foot">${task.status === 'done' ? '<span class="ring done"></span>' : ''}<span>${esc(where)}${task.status === 'done' ? ' · ' + ago(task.updatedAt, now) : ''}</span><span class="grow"></span>${acts.join('')}</div>
    </div>`;
}

function renderBoard() {
  const now = Date.now();
  const tasks = typeof co !== 'undefined' ? co.state.tasks || [] : [];
  const sessions = state.snap.sessions.filter((s) => s.agent !== 'folders' && isCurrentSession(s, now));
  const byStart = (a, b) => a.turnStartedAt - b.turnStartedAt;
  const recent = (a, b) => b.lastActivity - a.lastActivity;

  const queue = tasks.filter((t) => t.status === 'queued').map((t) => taskCard(t, now));
  const runningSessions = sessions.filter((s) => s.status.key === 'working').sort(byStart);
  const running = projectGroupedSessions(runningSessions, now);
  if (!runningSessions.length) running.length = 0;
  const needsSessions = sessions.filter((s) => s.status.key === 'attention').sort(byStart);
  const needs = [
    ...projectGroupedSessions(needsSessions, now),
    ...tasks.filter((t) => t.status === 'review' || t.status === 'failed').map((t) => taskCard(t, now)),
  ];
  const doneSessions = sessions.filter((s) => !LIVE.includes(s.status.key)).sort(recent);
  const done = [
    ...projectGroupedSessions(doneSessions, now),
    ...tasks.filter((t) => t.status === 'done').slice(0, 6).map((t) => taskCard(t, now)),
  ];
  const fill = (id, cards, empty, count = cards.length) => {
    // Patch card by card: unchanged cards stay the very same elements, so
    // nothing flickers and spinning rings keep spinning.
    const col = $('col-' + id);
    const want = cards.length ? cards : [`<div class="empty">${empty}</div>`];
    const tmp = document.createElement('div');
    want.forEach((html, i) => {
      const cur = col.children[i];
      if (cur && cur._html === html) return;
      tmp.innerHTML = html.trim();
      const el = tmp.firstElementChild;
      el._html = html;
      cur ? col.replaceChild(el, cur) : col.appendChild(el);
    });
    while (col.children.length > want.length) col.lastElementChild.remove();
    $('n-' + id).textContent = count;
  };
  fill('queue', queue, 'nothing queued');
  fill('running', running, 'nothing running', runningSessions.length);
  fill('needs', needs, 'all clear', needsSessions.length + tasks.filter((t) => t.status === 'review' || t.status === 'failed').length);
  fill('done', done, 'nothing today', doneSessions.length + tasks.filter((t) => t.status === 'done').slice(0, 6).length);
  tickTimes();
}

// task composer at the top of Queue
function renderTaskPick() {
  for (const b of document.querySelectorAll('[data-agent-pick]')) b.classList.toggle('on', state.taskAgents.has(b.dataset.agentPick));
  for (const b of document.querySelectorAll('[data-kind-pick]')) {
    b.classList.toggle('on', state.taskKind === b.dataset.kindPick);
  }
  $('taskFolderRow').hidden = state.taskKind !== 'work';
  $('taskWebRow').hidden = state.taskKind !== 'work' || !state.taskAgents.has('ollama');
}
$('taskForm').addEventListener('click', (e) => {
  const b = e.target.closest('[data-agent-pick]');
  const k = e.target.closest('[data-kind-pick]');
  if (b) {
    const v = b.dataset.agentPick;
    if (state.taskAgents.has(v) && state.taskAgents.size > 1) state.taskAgents.delete(v);
    else state.taskAgents.add(v);
  }
  if (k) state.taskKind = k.dataset.kindPick;
  renderTaskPick();
});
$('taskBrowse').addEventListener('click', () => browseInto($('taskFolder')));
async function addTask(run) {
  const prompt = $('taskPrompt').value.trim();
  if (!prompt) return $('taskPrompt').focus();
  try {
    const t = await window.watch.cowork.add({ prompt, cwd: $('taskFolder').value, kind: state.taskKind, agents: [...state.taskAgents], allowWeb: $('taskWeb').checked });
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
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    addTask(true);
  }
});

// card actions (task buttons sit inside cards)
document.addEventListener('click', async (e) => {
  const reviewButton = e.target.closest('[data-task-review]');
  if (reviewButton) {
    e.stopPropagation();
    state.reviewTaskId = reviewButton.dataset.taskReview;
    openSheet('task-review');
    return;
  }
  const b = e.target.closest('[data-task-run],[data-task-move],[data-task-del]');
  if (!b) return;
  e.stopPropagation();
  try {
    if (b.dataset.taskRun) await window.watch.cowork.run(b.dataset.taskRun);
    else if (b.dataset.taskMove) {
      const [id, status] = b.dataset.taskMove.split(':');
      await window.watch.cowork.move(id, status);
    } else if (b.dataset.taskDel) await window.watch.cowork.remove(b.dataset.taskDel);
  } catch (err) {
    $('taskNote').textContent = errText(err);
  }
}, true);

// ── timeline ─────────────────────────────────────────────────────────────────

const TL = { rows: [], bars: [], labelW: 170, rowH: 16, axisH: 18 };

function drawTimeline() {
  if ($('panel-timeline').hidden) return;
  const canvas = $('tlCanvas');
  const { ctx, w, h } = fit(canvas);
  if (!w || !h) return;
  const now = Date.now();
  const span = state.zoomH * 3600_000;
  const from = now - span;
  const x0 = TL.labelW;
  const iw = w - x0 - 8;
  const xOf = (t) => x0 + ((t - from) / span) * iw;

  const rows = [];
  for (const s of state.snap.sessions) {
    const t = telOf(s.id);
    if (!t) continue;
    const spans = t.spans.filter((sp) => (sp.end || now) > from);
    if (spans.length) rows.push({ s, spans });
  }
  const rank = { attention: 0, working: 1, finished: 2 };
  rows.sort((a, b) => (rank[a.s.status.key] ?? 3) - (rank[b.s.status.key] ?? 3) || b.s.lastActivity - a.s.lastActivity);
  TL.rows = rows.slice(0, Math.max(1, Math.floor((h - TL.axisH) / TL.rowH)));
  TL.bars = [];
  const rowH = Math.min(24, (h - TL.axisH) / Math.max(TL.rows.length, 1));

  ctx.font = '10.5px "Segoe UI Variable Text", "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  const tick = state.zoomH <= 1 ? 10 : state.zoomH <= 3 ? 30 : state.zoomH <= 12 ? 120 : 180; // minutes
  for (let t = Math.ceil(from / (tick * 60_000)) * tick * 60_000; t <= now; t += tick * 60_000) {
    const x = Math.round(xOf(t)) + 0.5;
    ctx.strokeStyle = 'rgba(20,20,18,0.06)';
    ctx.beginPath();
    ctx.moveTo(x, TL.axisH - 4);
    ctx.lineTo(x, h);
    ctx.stroke();
    ctx.fillStyle = '#8b8984';
    ctx.fillText(hhmm(t), x, 10);
  }

  TL.rows.forEach((row, i) => {
    const y = TL.axisH + i * rowH;
    const a = agentOf(row.s.agent);
    ctx.textAlign = 'left';
    ctx.font = '11.5px "Segoe UI Variable Text", "Segoe UI", sans-serif';
    ctx.fillStyle = a.color;
    ctx.beginPath();
    ctx.arc(5, y + rowH / 2, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#45443f';
    let label = row.s.title;
    while (ctx.measureText(label).width > TL.labelW - 24 && label.length > 4) label = label.slice(0, -2);
    if (label !== row.s.title) label += '…';
    ctx.fillText(label, 14, y + rowH / 2 + 4);
    const bh = Math.max(6, Math.round(rowH * 0.55));
    for (const sp of row.spans) {
      const end = sp.end || now;
      const bx = Math.max(x0, xOf(sp.start));
      const bw = Math.max(3, xOf(end) - bx);
      const by = Math.round(y + (rowH - bh) / 2);
      ctx.fillStyle = rgba(a.color, sp.end ? 0.5 : 0.95);
      roundRect(ctx, bx, by, bw, bh, Math.min(3, bh / 2));
      TL.bars.push({ x: bx, y: by, w: bw, h: bh, s: row.s, sp });
    }
  });
  if (!TL.rows.length) {
    ctx.textAlign = 'center';
    ctx.fillStyle = '#8b8984';
    ctx.fillText(`No activity in the last ${state.zoomH}h`, x0 + iw / 2, h / 2);
  }
  const nx = Math.round(xOf(now)) + 0.5;
  ctx.strokeStyle = INK;
  ctx.beginPath();
  ctx.moveTo(nx, TL.axisH - 6);
  ctx.lineTo(nx, h);
  ctx.stroke();
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
  ctx.fill();
}

function timelineLoop() {
  try {
    drawTimeline();
  } catch (err) {
    console.error('timeline:', err); // keep the loop alive; next frame may succeed
  }
  setTimeout(() => requestAnimationFrame(timelineLoop), 1000);
}

function barAt(e) {
  const r = $('tlCanvas').getBoundingClientRect();
  const x = e.clientX - r.left;
  const y = e.clientY - r.top;
  return TL.bars.find((b) => x >= b.x - 2 && x <= b.x + b.w + 2 && y >= b.y - 4 && y <= b.y + b.h + 4);
}
$('tlCanvas').addEventListener('mousemove', (e) => {
  const b = barAt(e);
  const tip = $('tlTip');
  $('tlCanvas').style.cursor = b ? 'pointer' : 'default';
  if (!b) return (tip.hidden = true);
  const end = b.sp.end || Date.now();
  tip.innerHTML = `<b>${esc(b.sp.prompt || b.s.title)}</b><span>${agentOf(b.s.agent).label} · ${hhmm(b.sp.start)}–${b.sp.end ? hhmm(end) : 'now'} · ${dur(end - b.sp.start)}</span>`;
  const r = $('tlWrap').getBoundingClientRect();
  tip.style.left = Math.min(r.width - 330, e.clientX - r.left + 12) + 'px';
  tip.style.top = Math.max(0, e.clientY - r.top - 50) + 'px';
  tip.hidden = false;
});
$('tlCanvas').addEventListener('mouseleave', () => ($('tlTip').hidden = true));
$('tlCanvas').addEventListener('click', (e) => {
  const b = barAt(e);
  if (b) openDrawer(b.s.id);
});

// ── sheets ───────────────────────────────────────────────────────────────────

function openSheet(name) {
  state.sheet = name;
  $('scrim').hidden = false;
  for (const el of document.querySelectorAll('#scrim > .sheet')) el.hidden = el.id !== 'sheet-' + name;
  if (name === 'agents') renderAllSessions();
  if (name === 'usage') renderUsageSheet();
  if (name === 'recap') renderRecap();
  if (name === 'task-review') renderTaskReview();
}

async function renderTaskReview() {
  const task = (co.state.tasks || []).find((item) => item.id === state.reviewTaskId);
  $('taskReviewUndo').disabled = !task || !task.review || !task.review.available;
  $('taskReviewKeep').disabled = !task || task.status !== 'review';
  if (!task) {
    $('taskReviewTitle').textContent = 'Task review';
    $('taskReviewBody').innerHTML = '<p class="note">Task was removed.</p>';
    $('taskReviewSafety').textContent = '';
    return;
  }
  $('taskReviewTitle').textContent = task.title;
  $('taskReviewSafety').textContent = task.review && task.review.reason
    ? task.review.reason
    : task.review && task.review.available
      ? 'Undo is limited to files recorded for this task. It is disabled if a file or the Git branch changes after review.'
      : 'Review the task changes. Keep marks the task complete; Undo is available only when it is safe.';
  const review = task.review;
  const files = review && Array.isArray(review.files) ? review.files : [];
  if (!files.length) {
    $('taskReviewBody').innerHTML = `<p class="note">${esc(review && review.reason || 'No file-specific Git changes were captured for this task.')}</p>`;
    return;
  }
  $('taskReviewBody').innerHTML = '<p class="note">Loading task diffs…</p>';
  const results = await Promise.all(files.map(async (file) => ({
    file,
    diff: await window.watch.workspace.diff(review.root || task.cwd, file.path).catch((err) => ({ kind: 'none', text: errText(err) })),
  })));
  if (state.reviewTaskId !== task.id) return;
  $('taskReviewBody').innerHTML = results.map(({ file, diff }) => `<section class="review-file"><header><b>${esc(file.path)}</b><span>${file.tracked ? 'tracked file' : 'new file'}</span></header><pre>${esc(diff.text || 'No diff is available.')}</pre></section>`).join('');
}

$('taskReviewKeep').addEventListener('click', async () => {
  if (!state.reviewTaskId) return;
  await window.watch.cowork.move(state.reviewTaskId, 'done');
  closeSheets();
});
$('taskReviewUndo').addEventListener('click', async () => {
  if (!state.reviewTaskId) return;
  const button = $('taskReviewUndo');
  button.disabled = true;
  try {
    await window.watch.cowork.undo(state.reviewTaskId);
    closeSheets();
  } catch (err) {
    $('taskReviewSafety').textContent = errText(err);
    button.disabled = false;
  }
});

const STATUS_WORDS = { working: 'Working', attention: 'Needs you', finished: 'Finished', stalled: 'Stalled', idle: 'Idle' };

// Sessions grouped by project, busiest project first.
function recapProjects(recap) {
  const groups = new Map();
  for (const s of recap.sessions) {
    const key = s.project || 'No folder';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const worked = (list) => list.reduce((n, s) => n + s.workedMs, 0);
  return [...groups.entries()].sort((a, b) => worked(b[1]) - worked(a[1]));
}

function recapMeta(s) {
  return [STATUS_WORDS[s.status] || s.status, s.workedMs >= 60_000 && `worked ${dur(s.workedMs)}`, s.tokens && `${num(s.tokens)} tokens`, s.files.length && `${s.files.length} file${s.files.length === 1 ? '' : 's'}`]
    .filter(Boolean)
    .join(' · ');
}

async function renderRecap() {
  $('recapBody').innerHTML = '<p class="note">Loading today’s recap…</p>';
  try {
    const recap = await window.watch.todayRecap();
    state.recap = recap;
    $('recapTitle').textContent = `Today · ${recap.date}`;
    const agents = Object.entries(recap.tokensByAgent).sort((a, b) => b[1] - a[1]);
    const byPath = new Map(recap.files.map((file) => [file.path, file]));
    const filesFor = (sessionIds) => recap.files.filter((file) => file.sessions.some((id) => sessionIds.includes(id)));
    const fileRows = (files) => files.length
      ? `<ul class="recap-files">${files.map((file) => `<li><span title="${esc(file.path)}">${esc(basename(file.path))}</span><small>${esc(file.agents.map((agent) => agentOf(agent).label).join(', '))} · ${file.edits} edit${file.edits === 1 ? '' : 's'}</small><button class="link" data-recap-diff="${esc(file.path)}" data-recap-folder="${esc(file.cwd)}">diff</button></li>`).join('')}</ul>`
      : '';
    const sessionCard = (s) => {
      const more = s.requests.length > 1 ? `<details><summary class="link">${s.requests.length - 1} more request${s.requests.length === 2 ? '' : 's'} today</summary><ul class="recap-requests">${s.requests.slice(1).map((r) => `<li>${esc(r)}</li>`).join('')}</ul></details>` : '';
      return `<section class="recap-task">
        <header>${avatar(s.agent)}<b>${esc(s.requests[0] || s.title)}</b><span>${esc(recapMeta(s))}</span></header>
        ${more}
        ${s.reply ? `<p>${esc(s.reply)}</p>` : ''}
        ${fileRows(s.files.map((p) => byPath.get(p)).filter(Boolean))}
        <button class="link" data-open="${esc(s.id)}">Open session</button>
      </section>`;
    };
    const tasksHtml = recap.tasks.map((task) => {
      const sessionIds = task.runs.map((run) => run.sessionId).filter(Boolean);
      return `<section class="recap-task"><header><b>${esc(task.mission || task.title)}</b><span>${esc(task.status)}</span></header>${task.mission ? `<p class="note">${esc(task.title)} · ${esc(task.agents.map((agent) => agentOf(agent).label).join(', '))}</p>` : ''}${task.reply ? `<p>${esc(task.reply)}</p>` : ''}${fileRows(filesFor(sessionIds))}</section>`;
    }).join('');
    const listed = new Set([...recap.sessions.map((s) => s.id), ...recap.tasks.flatMap((task) => task.runs.map((run) => run.sessionId))]);
    const loose = recap.files.filter((file) => !file.sessions.some((id) => listed.has(id)));
    const workedMs = recap.sessions.reduce((n, s) => n + s.workedMs, 0);
    $('recapBody').innerHTML = `
      <div class="recap-stats">
        <div><b>${recap.sessions.length + recap.tasks.length}</b><span>tasks today</span></div>
        <div><b>${workedMs >= 60_000 ? dur(workedMs) : '—'}</b><span>agents working</span></div>
        <div><b>${recap.files.length}</b><span>files edited</span></div>
        <div><b>${num(recap.tokens)}</b><span>tokens</span></div>
      </div>
      ${agents.length ? `<div class="recap-agents">${agents.map(([agent, tokens]) => `<span>${avatar(agent)} ${esc(agentOf(agent).label)} <b>${num(tokens)}</b></span>`).join('')}</div>` : ''}
      ${recap.tasks.length ? `<h2>Board tasks</h2>${tasksHtml}` : ''}
      ${recapProjects(recap).map(([project, list]) => `<h2>${esc(project)}</h2>${list.map(sessionCard).join('')}`).join('')}
      ${!recap.sessions.length && !recap.tasks.length ? '<p class="note">Nothing yet today. Agent work shows up here as it happens.</p>' : ''}
      ${loose.length ? `<h2>Other changed files</h2>${fileRows(loose)}` : ''}`;
  } catch (err) {
    $('recapBody').innerHTML = `<p class="err">${esc(errText(err))}</p>`;
  }
}

// Plain text for a stand-up note or a chat message.
function recapText(recap) {
  const workedMs = recap.sessions.reduce((n, s) => n + s.workedMs, 0);
  const out = [`Today · ${recap.date}`, [`${recap.sessions.length + recap.tasks.length} tasks`, workedMs >= 60_000 && `agents worked ${dur(workedMs)}`, `${recap.files.length} files edited`, `${num(recap.tokens)} tokens`].filter(Boolean).join(' · ')];
  if (recap.tasks.length) {
    out.push('', 'Board tasks');
    for (const task of recap.tasks) out.push(`- ${task.mission ? task.mission + ': ' : ''}${task.title} (${task.status})`);
  }
  for (const [project, list] of recapProjects(recap)) {
    out.push('', project);
    for (const s of list) {
      out.push(`- ${agentOf(s.agent).label}: ${s.requests[0] || s.title} (${recapMeta(s)})`);
      for (const r of s.requests.slice(1)) out.push(`  - ${r}`);
      if (s.files.length) out.push(`  Files: ${s.files.map(basename).join(', ')}`);
    }
  }
  return out.join('\n');
}

$('recapBtn').addEventListener('click', () => openSheet('recap'));
$('recapCopy').addEventListener('click', async () => {
  if (!state.recap) return;
  try {
    await navigator.clipboard.writeText(recapText(state.recap));
    $('recapCopy').textContent = 'Copied';
  } catch {
    $('recapCopy').textContent = 'Copy failed';
  }
  setTimeout(() => ($('recapCopy').textContent = 'Copy'), 1600);
});
$('recapBody').addEventListener('click', async (e) => {
  const button = e.target.closest('[data-recap-diff]');
  if (!button) return;
  const result = await window.watch.workspace.diff(button.dataset.recapFolder, button.dataset.recapDiff).catch((err) => ({ kind: 'none', text: errText(err) }));
  $('diffTitle').textContent = basename(button.dataset.recapDiff);
  $('diffBody').textContent = result.text || 'No diff is available for this file.';
  $('diff').hidden = false;
});

function closeSheets() {
  $('scrim').hidden = true;
  state.sheet = null;
}

$('scrim').addEventListener('mousedown', (e) => {
  if (e.target.id === 'scrim') closeSheets();
});

function renderAllSessions() {
  const now = Date.now();
  const history = state.snap.sessions.filter((s) => s.agent !== 'folders' && !isCurrentSession(s, now));
  const groups = new Map();
  for (const session of history) {
    const project = projectLabel(session);
    if (!groups.has(project)) groups.set(project, []);
    groups.get(project).push(session);
  }
  $('laneList').innerHTML = [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([project, sessions]) => `<h2 class="history-project">${esc(project)}</h2>${sessions.sort((a, b) => b.lastActivity - a.lastActivity).map((s) => sessionCard(s, now)).join('')}`)
    .join('') || '<p class="note">No older sessions. Today’s and active sessions stay on the board.</p>';
}

function renderUsageSheet() {
  const t = state.telem;
  if (!t) return;
  const rows = state.snap.sessions
    .map((s) => ({ s, st: t.sessions[s.id] }))
    .filter((x) => x.st && (x.st.running || x.st.tokensToday))
    .sort((a, b) => b.st.running - a.st.running || b.st.mem - a.st.mem || b.st.tokensToday - a.st.tokensToday);
  $('usageBody').innerHTML = `
    <table class="usage-table">
      <thead><tr><th></th><th class="n">CPU</th><th></th><th class="n">Memory</th><th class="n">Processes</th><th class="n">Tokens today</th></tr></thead>
      <tbody>
        <tr><td><b>This PC</b></td><td class="n">${t.system.cpu.toFixed(0)}%</td><td><canvas data-uspark="system"></canvas></td><td class="n">${(t.system.memUsed / 2 ** 30).toFixed(1)} / ${(t.system.memTotal / 2 ** 30).toFixed(0)} GB</td><td></td><td class="n">${num(t.tokensToday)}</td></tr>
        ${rows
          .map(
            ({ s, st }) => `<tr data-open="${esc(s.id)}" style="cursor:pointer"><td>${avatar(s.agent)} ${esc(s.title)}</td>
              <td class="n">${st.running ? st.cpu.toFixed(1) + '%' : '—'}</td><td>${st.running ? `<canvas data-uspark="${esc(s.id)}"></canvas>` : ''}</td>
              <td class="n">${st.running ? mb(st.mem) : '—'}</td><td class="n">${st.running ? st.procs : ''}</td><td class="n">${num(st.tokensToday)}</td></tr>`
          )
          .join('')}
        ${t.apps.map((a) => `<tr><td>${esc(a.label)}</td><td class="n">${a.cpu.toFixed(1)}%</td><td></td><td class="n">${mb(a.mem)}</td><td class="n">${a.processes}</td><td></td></tr>`).join('')}
      </tbody>
    </table>`;
  for (const c of document.querySelectorAll('[data-uspark]')) {
    const id = c.dataset.uspark;
    spark(c, id === 'system' ? t.system.cpuHist : (t.sessions[id] || {}).cpuHist || [], id === 'system' ? INK : agentOf((summaryOf(id) || {}).agent).color);
  }
}

// ── agent detail ─────────────────────────────────────────────────────────────

async function openDrawer(id, focusTalk) {
  // Chats never open inside the main window: each gets its own pop-up.
  if (!POPOUT) {
    const s = summaryOf(id);
    return window.watch.popout({ view: 'chat', id, title: s ? s.title : 'Chat' });
  }
  if (state.selected !== id) {
    state.detail = null;
    state.detailVersion = -1;
    state.allSteps = false;
  }
  // Session chats open on the side monitor, next to the Room and Workspace.
  closeSheets();
  setPanel('side', true);
  state.selected = id;
  const s = summaryOf(id);
  $('chatTab').hidden = false;
  $('chatTab').innerHTML = s ? `${avatar(s.agent)}<span>${esc(s.title.slice(0, 22))}${s.title.length > 22 ? '…' : ''}</span>` : 'Chat';
  $('chatTab').click();
  renderBoard();
  await loadDetail(true);
  await setupTalk();
  if (focusTalk) $('talkInput').focus();
}

async function loadDetail(force) {
  if (!state.selected) return;
  const sum = summaryOf(state.selected);
  if (!force && sum && sum.version === state.detailVersion) return renderDrawer();
  const d = await window.watch.detail(state.selected);
  state.detail = d;
  state.detailVersion = d ? d.version : -1;
  renderDrawer();
}

function currentTask(d) {
  const turn = d.events.filter((e) => e.ts >= (d.turnStartedAt || 0) - 1000);
  const u = [...turn].reverse().find((e) => e.kind === 'user');
  return u ? u.text : '';
}

function renderDrawer() {
  const d = state.detail;
  if (!d || $('tab-chat').hidden) return;
  const now = Date.now();
  const sum = summaryOf(d.id) || d;
  const t = telOf(d.id);
  const a = agentOf(d.agent);
  const word = sum.status.key === 'attention' ? 'needs you' : sum.status.label.toLowerCase();
  $('dEyebrow').innerHTML = `${avatar(d.agent)}<span>${esc(a.label)}${d.project ? ' · ' + esc(d.project) : ''} · ${esc(word)}</span>${d.cwd ? `<a data-vscode="${esc(d.cwd)}">VS Code</a>` : ''}`;
  $('dTitle').textContent = currentTask(d) || sum.title;
  if (POPOUT === 'chat') document.title = `${sum.title} — Agent Watch`;

  const est = estimateFor(sum, now);
  const ro = (label, value, cls = '', sub = '') => `<div class="ro ${cls}"><span>${label}</span><b>${value}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
  let html = '';
  if (est) {
    html += ro('Elapsed', clockDur(est.elapsed));
    html +=
      sum.status.key === 'attention'
        ? ro('Remaining', 'Waiting', 'warn', 'on you')
        : est.mid
          ? ro('Remaining', '~' + clockDur(Math.max(0, est.mid - est.elapsed)), '', `${dur(est.low)}–${dur(est.high)} total`)
          : ro('Remaining', '—', '', est.overdue ? 'longer than usual' : '');
  } else html += ro('Last task', d.lastTurnMs ? clockDur(d.lastTurnMs) : '—');
  html += ro('Tokens today', num(t ? t.tokensToday : 0));
  html += ro('CPU', t && t.running ? t.cpu.toFixed(1) + '%' : '—');
  html += ro('Memory', t && t.running ? mb(t.mem) : '—');
  $('dReadouts').innerHTML = html;

  const items = d.events.filter((e) => e.ts >= (d.turnStartedAt || 0) - 1000 && (e.kind === 'tool' || e.kind === 'assistant'));
  const hidden = state.allSteps ? 0 : Math.max(0, items.length - 12);
  let steps = hidden ? `<li class="more"><button class="link" data-allsteps>${hidden} earlier</button></li>` : '';
  for (const e of items.slice(hidden)) {
    if (e.kind === 'assistant') {
      steps += `<li class="say">${esc(e.text)}</li>`;
      continue;
    }
    const st = e.status === 'running' ? 'running' : e.status === 'error' ? 'error' : 'done';
    const took = st === 'running' ? dur(now - e.ts) || 'now' : st === 'error' ? 'failed' : e.endedAt && e.endedAt - e.ts >= 2000 ? dur(e.endedAt - e.ts) : '';
    steps += `<li class="step ${st}" title="${esc(e.tool + ': ' + e.text)}"><span class="t">${hhmm(e.ts)}</span><span class="p"></span><span class="l">${esc(e.label || e.tool)}</span><span class="d">${took}</span></li>`;
  }
  $('dSteps').innerHTML = steps || '<li class="say">No steps yet.</li>';
  $('dFiles').innerHTML = d.files
    .filter((f) => f.edits)
    .slice(0, 12)
    .map((f) => `<li data-vscode="${esc(f.path)}" title="${esc(f.path)}"><span>✎ ${esc(basename(f.path))}</span><small>${f.edits}× · ${ago(f.last, now)}</small></li>`)
    .join('');
  if (document.activeElement !== $('talkInput')) renderTalk();
}

// ── talking to one agent ─────────────────────────────────────────────────────

function talkFor(id) {
  if (!state.talk.has(id)) state.talk.set(id, { entries: [], busy: false, can: false });
  return state.talk.get(id);
}

async function setupTalk() {
  const d = state.detail;
  if (!d) return;
  const t = talkFor(d.id);
  t.can = await window.watch.canTalk(d.agent);
  $('talkInput').disabled = !t.can;
  $('talkInput').placeholder = t.can ? `Message ${agentOf(d.agent).label}…` : `${agentOf(d.agent).label} can only be messaged in its own app`;
  renderTalk();
}

function renderTalk() {
  const d = state.detail;
  if (!d) return;
  const t = talkFor(d.id);
  const replies = t.bgSince ? d.events.filter((e) => e.kind === 'assistant' && e.ts >= t.bgSince - 1000).map((e) => ({ kind: 'agent', text: e.text })) : [];
  const entries = [...t.entries, ...replies, ...(t.streamText ? [{ kind: 'agent', text: t.streamText, streaming: true }] : [])];
  $('talkLog').innerHTML = entries
    .map((e) => {
      if (e.kind === 'you') return `<div class="msg you">${esc(e.text)}</div>`;
      if (e.kind === 'agent') return `<div class="msg${e.streaming ? ' talk-stream' : ''}">${esc(e.text)}</div>`;
      if (e.kind === 'tools') return `<div class="msg sys">${e.n} step${e.n > 1 ? 's' : ''}…</div>`;
      if (e.kind === 'note') return `<div class="msg sys">${esc(e.text)}</div>`;
      return `<div class="msg err">${esc(e.text)}</div>`;
    })
    .join('');
  $('talkLog').scrollTop = $('talkLog').scrollHeight;
  $('talkSend').textContent = t.busy ? 'Stop' : 'Send';
  $('talkSend').classList.toggle('busy', t.busy);
  const sum = summaryOf(d.id);
  const busyElsewhere = sum && LIVE.includes(sum.status.key) && !t.busy;
  $('talkSend').disabled = !t.can || (busyElsewhere && !t.busy);
  $('talkNote').textContent = !t.can ? '' : busyElsewhere ? 'Busy — send when it finishes.' : sum && sum.live && !t.busy ? 'Message will be added to this existing conversation.' : '';
}

async function sendTalk() {
  const d = state.detail;
  if (!d) return;
  const t = talkFor(d.id);
  if (t.busy) return window.watch.stopAgent(d.id);
  const text = $('talkInput').value.trim();
  if (!text) return;
  $('talkInput').value = '';
  try {
    await window.watch.sendToAgent({ sessionId: d.id, text });
  } catch (err) {
    t.entries.push({ kind: 'error', text: errText(err) });
    renderTalk();
  }
}
$('talkForm').addEventListener('submit', (e) => {
  e.preventDefault();
  sendTalk();
});
$('talkInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendTalk();
  }
});

function onAgentEvent(ev) {
  if ((ev.kind === 'started' || ev.kind === 'forked') && ev.newSessionId) {
    state.alias.set(ev.sessionId, ev.newSessionId);
    if (ev.kind === 'started') {
      const opening = talkFor(ev.sessionId);
      state.talk.set(ev.newSessionId, opening);
      if (state.pendingConv === ev.sessionId) {
        state.pendingConv = null;
        openDrawer(ev.newSessionId);
      }
      return;
    }
  }
  const sid = state.alias.get(ev.sessionId) || ev.sessionId;
  const t = talkFor(sid);
  if (ev.kind === 'reply-delta') {
    t.streamText = (t.streamText || '') + ev.text;
    if (state.detail && state.detail.id === sid) {
      const log = $('talkLog');
      let bubble = log.querySelector('.talk-stream');
      if (!bubble) {
        bubble = document.createElement('div');
        bubble.className = 'msg talk-stream';
        log.append(bubble);
      }
      bubble.textContent = t.streamText;
      log.scrollTop = log.scrollHeight;
    }
    return;
  }
  if (ev.kind === 'sent') {
    t.busy = true;
    if (ev.background) t.bgSince = ev.ts;
    t.entries.push({ kind: 'you', text: ev.text });
  } else if (ev.kind === 'reply') {
    t.streamText = '';
    t.entries.push({ kind: 'agent', text: ev.text });
  }
  else if (ev.kind === 'tool') {
    const last = t.entries[t.entries.length - 1];
    if (last && last.kind === 'tools') last.n++;
    else t.entries.push({ kind: 'tools', n: 1 });
  } else if (ev.kind === 'forked') t.entries.push({ kind: 'note', text: 'Runs as a separate copy.' });
  else if (ev.kind === 'note') t.entries.push({ kind: 'note', text: ev.text });
  else if (ev.kind === 'error') t.entries.push({ kind: 'error', text: ev.text });
  else if (ev.kind === 'closed') {
    t.busy = false;
    if (ev.code && ev.text) t.entries.push({ kind: 'error', text: ev.text });
    if (state.pendingConv === ev.sessionId) {
      state.pendingConv = null;
      $('convHint').textContent = ev.text || 'It stopped before replying.';
    }
  }
  if (t.entries.length > 60) t.entries.splice(0, t.entries.length - 60);
  if (state.detail && state.detail.id === sid) renderTalk();
}

// ── new ──────────────────────────────────────────────────────────────────────

async function openSummon() {
  $('summon').hidden = false;
  $('sumStatus').textContent = '';
  const info = await window.watch.launchInfo();
  state.launch = info;
  fillFolderSelect($('sumFolder'));
  fillFolderSelect($('convFolder'));
  $('sumStart').disabled = !info.claude;
  $('sumInteractive').disabled = !info.claude;
  renderConv();
  renderAutoTasksNote();
  $('appList').innerHTML =
    info.apps.map((a) => `<div class="app"><span>${esc(a.name)}</span><span><button class="link" data-app="${esc(a.appId)}">Open</button> &nbsp; <button class="link" data-app="${esc(a.appId)}" data-min="1">Background</button></span></div>`).join('') || '<p class="note">No desktop AI apps found.</p>';
  $('convText').focus();
}

function renderConv() {
  const { agent, kind } = state.conv;
  for (const b of document.querySelectorAll('[data-pick-agent]')) b.classList.toggle('on', b.dataset.pickAgent === agent);
  for (const b of document.querySelectorAll('[data-pick-kind]')) b.classList.toggle('on', b.dataset.pickKind === kind);
  $('convFolderRow').hidden = kind !== 'work';
  $('convWebRow').hidden = agent !== 'ollama' || kind !== 'work';
  const have = state.launch ? state.launch[agent] : true;
  $('convStart').disabled = !have || !!state.pendingConv;
  $('convHint').textContent = !have ? `${agentOf(agent).label} isn’t available here.` : agent === 'ollama' ? kind === 'work' ? 'Ollama can read and edit files only inside the selected folder. Shell commands are never available.' : 'Local Ollama chat. No files or web access.' : kind === 'chat' ? 'No access to files or tools.' : agent === 'codex' ? 'Can edit files in that folder only.' : 'Real agent in that folder, auto permissions.';
}

function renderAutoTasksNote() {
  const on = state.launch && state.launch.autoTasks;
  $('autoTasksNote').hidden = on;
  if (!on) $('autoTasksNote').innerHTML = 'VS Code must allow automatic tasks to start Claude by itself. <button class="link" id="allowAutoTasks">Allow</button>';
}

async function summonStatus(promise, okText) {
  $('sumStatus').textContent = 'Working…';
  try {
    const r = await promise;
    $('sumStatus').textContent = typeof okText === 'function' ? okText(r) : okText;
  } catch (err) {
    $('sumStatus').textContent = errText(err);
  }
}

$('summonBtn').addEventListener('click', openSummon);
$('summonClose').addEventListener('click', () => ($('summon').hidden = true));
$('summon').addEventListener('click', async (e) => {
  if (e.target.id === 'summon') $('summon').hidden = true;
  const pa = e.target.closest('[data-pick-agent]');
  const pk = e.target.closest('[data-pick-kind]');
  if (pa || pk) {
    if (pa) state.conv.agent = pa.dataset.pickAgent;
    if (pk) state.conv.kind = pk.dataset.pickKind;
    return renderConv();
  }
  const appBtn = e.target.closest('[data-app]');
  if (appBtn) summonStatus(window.watch.launchApp(appBtn.dataset.app, !!appBtn.dataset.min), 'Opening…');
  if (e.target.id === 'allowAutoTasks') {
    state.launch.autoTasks = await window.watch.setAutoTasks(true);
    renderAutoTasksNote();
  }
});
$('convStart').addEventListener('click', async () => {
  const text = $('convText').value.trim();
  if (!text) return $('convText').focus();
  $('convStart').disabled = true;
  try {
    state.pendingConv = await window.watch.startConversation({ ...state.conv, allowWeb: $('convWeb').checked, cwd: $('convFolder').value, text });
    $('convText').value = '';
    $('summon').hidden = true;
  } catch (err) {
    $('convHint').textContent = errText(err);
  }
  renderConv();
});
$('convText').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('convStart').click();
});
$('convBrowse').addEventListener('click', () => browseInto($('convFolder')));
$('sumBrowse').addEventListener('click', () => browseInto($('sumFolder')));
$('sumStart').addEventListener('click', () => {
  const opts = { cwd: $('sumFolder').value, prompt: $('sumTask').value, mode: $('sumMode').value, vscode: $('sumVSCode').checked, minimize: $('sumMin').checked };
  summonStatus(window.watch.launchAgent(opts), (r) => {
    $('sumTask').value = '';
    return `Started (${r.shortId}) — it appears under Running.`;
  });
});
$('sumInteractive').addEventListener('click', () => summonStatus(window.watch.launchVSCode({ cwd: $('sumFolder').value, minimize: $('sumMin').checked }), 'VS Code is opening.'));

// ── settings ─────────────────────────────────────────────────────────────────

async function openSettings() {
  state.settings = await window.watch.getSettings();
  renderSettings();
  $('settings').hidden = false;
}

function renderSettings() {
  const s = state.settings;
  $('agentToggles').innerHTML = Object.entries(AGENTS)
    .map(([k, a]) => `<label class="check"><input type="checkbox" data-agent-toggle="${k}" ${s.agents[k] !== false ? 'checked' : ''}/> ${avatar(k)} ${a.label}</label>`)
    .join('');
  $('folderList').innerHTML = s.folders.map((f, i) => `<div class="folder"><span>${esc(f)}</span><button class="link" data-remove-folder="${i}">Remove</button></div>`).join('');
  $('notifyAttention').checked = s.notify.attention;
  $('notifyFinished').checked = s.notify.finished;
  $('closeToTray').checked = s.closeToTray;
  $('startWithWindows').checked = s.startWithWindows;
  $('lookback').value = String(s.lookbackHours);
  $('themeMode').value = (() => {
    try { return localStorage.getItem('aw.theme') || 'light'; }
    catch { return 'light'; }
  })();
}

function applyTheme(mode, persist = true) {
  mode = ['light', 'dark', 'system'].includes(mode) ? mode : 'light';
  if (persist) {
    try { localStorage.setItem('aw.theme', mode); } catch {}
  }
  const root = document.documentElement;
  root.dataset.theme = mode === 'system' && matchMedia('(prefers-color-scheme: dark)').matches ? 'system-dark' : mode;
}

async function saveSettings(patch) {
  state.settings = await window.watch.setSettings(patch);
  renderSettings();
}

$('settingsBtn').addEventListener('click', openSettings);
$('settingsClose').addEventListener('click', () => ($('settings').hidden = true));
$('settings').addEventListener('click', (e) => {
  if (e.target.id === 'settings') $('settings').hidden = true;
  const rm = e.target.closest('[data-remove-folder]');
  if (rm) saveSettings({ folders: state.settings.folders.filter((_, i) => i !== Number(rm.dataset.removeFolder)) });
});
$('settings').addEventListener('change', (e) => {
  const t = e.target;
  if (t.id === 'themeMode') return applyTheme(t.value);
  if (t.dataset.agentToggle) return saveSettings({ agents: { [t.dataset.agentToggle]: t.checked } });
  if (t.id === 'notifyAttention') return saveSettings({ notify: { attention: t.checked } });
  if (t.id === 'notifyFinished') return saveSettings({ notify: { finished: t.checked } });
  if (t.id === 'closeToTray') return saveSettings({ closeToTray: t.checked });
  if (t.id === 'startWithWindows') return saveSettings({ startWithWindows: t.checked });
  if (t.id === 'lookback') return saveSettings({ lookbackHours: Number(t.value) });
});
$('addFolder').addEventListener('click', async () => {
  const f = await window.watch.pickFolder();
  if (f && !state.settings.folders.includes(f)) saveSettings({ folders: [...state.settings.folders, f] });
});
$('rerunSetup').addEventListener('click', () => {
  $('settings').hidden = true;
  openSetup();
});

// ── first-run setup ──────────────────────────────────────────────────────────
// Three steps: which AIs to follow, which folders to watch for other tools,
// and how much history and which notifications. Nothing is saved until the
// last step, so Skip leaves the defaults.

const SETUP_STEPS = [
  {
    title: 'Which AIs should Agent Watch follow?',
    lead: 'These are the AIs that have left logs on this PC. Untick any you don’t want to see.',
    render: (w) =>
      w.detect.agents
        .map((a) => {
          const used = ago(a.last) === 'now' ? 'in use now' : `last used ${ago(a.last)} ago`;
          const detail = a.recent
            ? `${a.recent} session${a.recent === 1 ? '' : 's'} in the last 30 days · ${used}`
            : a.found
              ? `Nothing in the last 30 days · ${used}`
              : a.installed
                ? 'Installed, no sessions yet'
                : 'Not found on this PC yet · appears once you use it';
          return `<label class="setup-row ${a.found || a.installed ? '' : 'missing'}"><input type="checkbox" data-setup-agent="${a.agent}" ${w.agents[a.agent] ? 'checked' : ''}/> ${avatar(a.agent)}
            <span class="grow">${esc(agentOf(a.agent).label)}<small>${esc(detail)}</small></span></label>`;
        })
        .join(''),
  },
  {
    title: 'Watch folders for other tools?',
    lead: 'The AIs above are followed automatically. To also catch edits by Cursor, Windsurf, Aider or anything else, pick project folders to watch. You can skip this.',
    render: (w) => {
      const rows = w.folderChoices
        .map((f, i) => `<label class="setup-row"><input type="checkbox" data-setup-folder="${i}" ${w.folders.has(f.path) ? 'checked' : ''}/>
          <span class="grow"><span class="path" title="${esc(f.path)}">${esc(f.path)}</span><small>${f.sessions ? `${f.sessions} recent session${f.sessions === 1 ? '' : 's'}` : 'added by you'}</small></span></label>`)
        .join('');
      return (rows || '<p class="note">No recent project folders found yet.</p>') + '<button class="link" id="setupAddFolder">+ Add folder</button>';
    },
  },
  {
    title: 'How much should it show?',
    lead: 'Older sessions stay out of the way. You can change all of this later in Settings.',
    render: (w) => `
      <label class="check">Show sessions from the last
        <select id="setupLookback">
          ${[[12, '12 hours'], [24, 'day'], [72, '3 days'], [168, 'week']].map(([h, t]) => `<option value="${h}" ${w.lookbackHours === h ? 'selected' : ''}>${t}</option>`).join('')}
        </select>
      </label>
      <label class="check"><input type="checkbox" id="setupNotifyAttention" ${w.notify.attention ? 'checked' : ''}/> Notify me when an agent needs me</label>
      <label class="check"><input type="checkbox" id="setupNotifyFinished" ${w.notify.finished ? 'checked' : ''}/> Notify me when an agent finishes</label>
      <label class="check"><input type="checkbox" id="setupStartWithWindows" ${w.startWithWindows ? 'checked' : ''}/> Start Agent Watch when I sign in</label>`,
  },
];

async function openSetup() {
  const [settings, detect] = await Promise.all([window.watch.getSettings(), window.watch.detectSetup()]);
  state.settings = settings;
  // Everything starts on: an AI that isn't installed yet costs nothing and
  // shows up by itself once it is.
  const agents = {};
  for (const a of detect.agents) agents[a.agent] = settings.agents[a.agent] !== false;
  state.setup = {
    step: 0,
    detect,
    agents,
    folderChoices: [...detect.folders],
    folders: new Set(settings.folders),
    lookbackHours: settings.lookbackHours,
    notify: { ...settings.notify },
    startWithWindows: settings.startWithWindows,
  };
  for (const f of settings.folders) {
    if (!state.setup.folderChoices.some((c) => c.path.toLowerCase() === f.toLowerCase())) state.setup.folderChoices.push({ path: f, sessions: 0 });
  }
  renderSetup();
  $('setup').hidden = false;
  $('setupNext').focus();
}

function renderSetup() {
  const w = state.setup;
  const step = SETUP_STEPS[w.step];
  const last = w.step === SETUP_STEPS.length - 1;
  $('setupStep').textContent = `Step ${w.step + 1} of ${SETUP_STEPS.length}`;
  $('setupTitle').textContent = step.title;
  $('setupLead').textContent = step.lead;
  $('setupBody').innerHTML = step.render(w);
  $('setupBack').hidden = w.step === 0;
  $('setupNext').textContent = last ? 'Start watching' : 'Next';
}

async function finishSetup(skip) {
  const w = state.setup;
  const patch = skip
    ? { setupDone: true }
    : {
        setupDone: true,
        agents: w.agents,
        folders: w.folderChoices.map((f) => f.path).filter((p) => w.folders.has(p)),
        lookbackHours: w.lookbackHours,
        notify: w.notify,
        startWithWindows: w.startWithWindows,
      };
  state.settings = await window.watch.setSettings(patch);
  state.setup = null;
  $('setup').hidden = true;
}

$('setupNext').addEventListener('click', () => {
  if (state.setup.step === SETUP_STEPS.length - 1) return finishSetup(false);
  state.setup.step++;
  renderSetup();
});
$('setupBack').addEventListener('click', () => {
  state.setup.step--;
  renderSetup();
});
$('setupSkip').addEventListener('click', () => finishSetup(true));
$('setup').addEventListener('change', (e) => {
  const w = state.setup;
  const t = e.target;
  if (t.dataset.setupAgent) w.agents[t.dataset.setupAgent] = t.checked;
  else if (t.dataset.setupFolder) {
    const p = w.folderChoices[Number(t.dataset.setupFolder)].path;
    if (t.checked) w.folders.add(p);
    else w.folders.delete(p);
  } else if (t.id === 'setupLookback') w.lookbackHours = Number(t.value);
  else if (t.id === 'setupNotifyAttention') w.notify.attention = t.checked;
  else if (t.id === 'setupNotifyFinished') w.notify.finished = t.checked;
  else if (t.id === 'setupStartWithWindows') w.startWithWindows = t.checked;
});
$('setup').addEventListener('click', async (e) => {
  if (e.target.id !== 'setupAddFolder') return;
  const f = await window.watch.pickFolder();
  if (!f) return;
  const w = state.setup;
  if (!w.folderChoices.some((c) => c.path.toLowerCase() === f.toLowerCase())) w.folderChoices.push({ path: f, sessions: 0 });
  w.folders.add(w.folderChoices.find((c) => c.path.toLowerCase() === f.toLowerCase()).path);
  renderSetup();
});

// ── global wiring ────────────────────────────────────────────────────────────

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-open],[data-vscode],[data-zoom],[data-allsteps],[data-sheet],[data-close]');
  if (!t) return;
  if (t.dataset.vscode) return window.watch.openInVSCode(t.dataset.vscode);
  if (t.dataset.open) return openDrawer(t.dataset.open);
  if (t.hasAttribute('data-close')) return closeSheets();
  if (t.dataset.sheet) return openSheet(t.dataset.sheet);
  if (t.dataset.zoom) {
    state.zoomH = Number(t.dataset.zoom);
    for (const b of document.querySelectorAll('[data-zoom]')) b.classList.toggle('on', b === t);
    return drawTimeline();
  }
  if (t.hasAttribute('data-allsteps')) {
    state.allSteps = true;
    return renderDrawer();
  }
});
$('allAgentsBtn').addEventListener('click', () => openSheet('agents'));
$('chatClose').addEventListener('click', () => {
  if (POPOUT) return window.watch.windowControl('close');
  state.selected = null;
  $('chatTab').hidden = true;
  document.querySelector('#sideTabs [data-tab="room"]').click();
  renderBoard();
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  for (const id of ['roomSetup', 'settings', 'summon', 'diff']) if (!$(id).hidden) return ($(id).hidden = true);
  if (!$('scrim').hidden) closeSheets();
});

$('winPin').addEventListener('click', async () => $('winPin').classList.toggle('on', await window.watch.windowControl('pin')));
$('winMin').addEventListener('click', () => window.watch.windowControl('minimize'));
$('winMax').addEventListener('click', () => window.watch.windowControl('maximize'));
$('winClose').addEventListener('click', () => window.watch.windowControl('close'));

// A red bar on the stage while two agents edit the same file.
function renderCollisions(list) {
  const bar = $('collisionBar');
  bar.hidden = !list.length;
  const html = list
    .slice(0, 3)
    .map((c) => {
      const who = [...new Set(c.sessions.map((x) => agentOf(x.agent).label))];
      const names = who.length > 1 ? who.join(' + ') : `${c.sessions.length} ${who[0]} sessions`;
      return `<button data-open="${esc(c.sessions[0].id)}" title="${esc(c.file)}\n${c.sessions.map((x) => esc(x.title)).join('\n')}"><b>⚠ ${esc(names)}</b> both editing <code>${esc(c.name)}</code></button>`;
    })
    .join('');
  if (bar._html !== html) bar.innerHTML = bar._html = html;
}
$('collisionBar').addEventListener('click', (e) => {
  const b = e.target.closest('[data-open]');
  if (b) openDrawer(b.dataset.open);
});

function onSnapshot(snap) {
  state.snap = snap;
  Colony.sync(snap.sessions.filter((s) => s.agent === 'folders' || isCurrentSession(s, snap.now)));
  Colony.setCollisions(snap.collisions);
  renderCollisions(snap.collisions || []);
  renderKpis();
  renderBoard();
  if (!$('taskFolder').options.length || $('taskFolder').value === '') fillFolderSelect($('taskFolder'));
  if (state.sheet === 'agents') renderAllSessions();
  if (state.selected) loadDetail();
}

// Panels float over the stage; each can be shown or hidden (remembered).
// In a pop-out window (?popout=chat|room|space) only the chat is shown.
const POPOUT = new URLSearchParams(location.search).get('popout');
const POPOUT_ID = new URLSearchParams(location.search).get('id');

function setPanel(name, on) {
  $('panel-' + name).hidden = !on;
  const b = document.querySelector(`[data-panel="${name}"]`);
  if (b) b.classList.toggle('on', on);
  if (POPOUT) return;
  try {
    localStorage.setItem('aw.panel2.' + name, on ? '1' : '0');
  } catch {}
  if (name === 'timeline' && on) drawTimeline();
}
$('panelToggles').addEventListener('click', (e) => {
  const b = e.target.closest('[data-panel]');
  if (b) setPanel(b.dataset.panel, $('panel-' + b.dataset.panel).hidden);
});
// The side monitor starts hidden to keep the stage free; it appears when you
// toggle it or open a chat.
for (const [name, def] of [['board', '1'], ['side', '0'], ['timeline', '0']]) {
  let v = def;
  try {
    v = localStorage.getItem('aw.panel2.' + name) ?? def;
  } catch {}
  setPanel(name, POPOUT ? name === 'side' : name !== 'side' && v === '1');
}
if (POPOUT) {
  document.body.classList.add('popout');
  document.title = `${POPOUT === 'room' ? co.state.room.title || 'Room' : 'Chat'} — Agent Watch`;
  // After every script has loaded (room.js wires the tabs).
  window.addEventListener('load', () => {
    if (POPOUT === 'chat' && POPOUT_ID) openDrawer(POPOUT_ID);
    else document.querySelector(`#sideTabs [data-tab="${POPOUT}"]`)?.click();
  });
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-pop]');
  if (b) window.watch.popout({ view: b.dataset.pop, title: co.state.room.title || 'Room' });
});

$('popoutBtn').addEventListener('click', () => {
  const active = document.querySelector('#sideTabs [data-tab].on');
  const view = active ? active.dataset.tab : 'room';
  const s = view === 'chat' ? summaryOf(state.selected) : null;
  window.watch.popout({ view, id: view === 'chat' ? state.selected : '', title: s ? s.title : co.state.room.title || 'Room' });
});
Colony.onPick((id) => openDrawer(id));

window.watch.onUpdate(onSnapshot);
window.watch.onTelemetry((t) => {
  const first = !state.telem;
  state.telem = t;
  if (first) {
    // Zoom the timeline to fit today's actual activity.
    let earliest = t.now;
    for (const st of Object.values(t.sessions)) for (const sp of st.spans) if ((sp.end || t.now) > t.now - 24 * 3600_000) earliest = Math.min(earliest, sp.start);
    state.zoomH = [1, 3, 12, 24].find((z) => z >= ((t.now - earliest) / 3600_000) * 1.1) || 24;
    for (const b of document.querySelectorAll('[data-zoom]')) b.classList.toggle('on', Number(b.dataset.zoom) === state.zoomH);
  }
  renderKpis();
  if (state.sheet === 'usage') renderUsageSheet();
});
// ── meters above the board ───────────────────────────────────────────────────

function bar(label, valueText, frac, color, hot) {
  const pct = Math.max(0, Math.min(100, frac * 100));
  return `<div class="meter ${hot ? 'hot' : ''}" style="--c:${color || 'var(--ink)'}"><div class="meter-top"><span>${label}</span><b>${valueText}</b></div><div class="meter-track"><i style="width:${pct}%"></i></div></div>`;
}

function renderMeters() {
  const t = state.telem;
  if (!t) return;
  const sys = t.system;
  const gb = (mbv) => (mbv / 1024).toFixed(1);
  const ram = sys.memUsed / sys.memTotal;
  const vram = sys.vramTotal ? sys.vramUsed / sys.vramTotal : 0;
  $('meters').innerHTML =
    bar('CPU', `${sys.cpu.toFixed(0)}%`, sys.cpu / 100, null, sys.cpu > 85) +
    bar('RAM', `${(sys.memUsed / 2 ** 30).toFixed(1)} / ${(sys.memTotal / 2 ** 30).toFixed(0)} GB`, ram, null, ram > 0.9) +
    (sys.vramTotal ? bar('VRAM', `${gb(sys.vramUsed)} / ${gb(sys.vramTotal)} GB`, vram, null, vram > 0.9) : bar('VRAM', '—', 0));

  // One bar per AI, sized against the busiest; "+n" = last 10 minutes.
  const recent = {};
  for (const s of state.snap.sessions) {
    const st = t.sessions[s.id];
    if (st) recent[s.agent] = (recent[s.agent] || 0) + st.tpm.slice(-10).reduce((a, b) => a + b, 0);
  }
  const rows = Object.entries(t.tokensByAgent).filter(([, n]) => n).sort((a, b) => b[1] - a[1]);
  const max = rows.length ? rows[0][1] : 1;
  $('tokenBars').innerHTML =
    rows
      .map(([agent, n]) => {
        const a = agentOf(agent);
        const r = recent[agent] ? ` <small>+${num(recent[agent])}</small>` : '';
        return bar(`${avatar(agent)} ${esc(a.label)}`, `${num(n)}${r}`, n / max, a.color);
      })
      .join('') || '<div class="empty">no tokens yet today</div>';
  renderLimits(t);
}

// How full each plan window is, and when it resets.
function renderLimits(t) {
  const lim = t.limits || {};
  const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const when = (ms) => (!ms ? '' : ms - Date.now() < 86400000 ? hhmm(ms) : new Date(ms).toLocaleDateString([], { weekday: 'short' }) + ' ' + hhmm(ms));
  let html = '';
  for (const agent of ['claude', 'codex', ...Object.keys(lim).filter((a) => a !== 'claude' && a !== 'codex')]) {
    const a = agentOf(agent);
    for (const w of lim[agent] || []) {
      const resets = w.reset ? 'reset' : w.resetsAt ? `resets ${when(w.resetsAt)}` : '';
      html += bar(`${avatar(agent)} ${esc(a.label)} · ${esc(w.label)}`, `${Math.round(w.used)}%${resets ? ` <small>${resets}</small>` : ''}`, w.used / 100, a.color, w.used >= 80);
    }
  }
  // Claude only reports its usage through a status line, which is opt-in.
  const claudeLive = (lim.claude || []).some((w) => w.used < 100 || w.reset);
  if (t.claudeStatusLine === 'none' && !claudeLive) {
    html += `<div class="limit-connect">${avatar('claude')} Claude usage isn’t connected <button id="claudeConnect" title="Adds a small status line to Claude Code that shows your plan usage there and shares it with Agent Watch. Undo any time from this panel.">Connect</button></div>`;
  }
  if (t.claudeStatusLine === 'ours') html += `<div class="limit-connect">Claude usage via its status line <button id="claudeDisconnect" title="Remove the Agent Watch status line from Claude Code">disconnect</button></div>`;
  const el = $('limitBars');
  html = html || '<div class="empty">no limit data yet</div>';
  if (el._html !== html) el.innerHTML = el._html = html;
}
$('limitBars').addEventListener('click', async (e) => {
  if (e.target.id === 'claudeDisconnect') {
    e.target.disabled = true;
    await window.watch.claudeStatusLine(false);
    return;
  }
  if (e.target.id !== 'claudeConnect') return;
  e.target.disabled = true;
  try {
    await window.watch.claudeStatusLine(true);
    e.target.closest('.limit-connect').innerHTML = `${avatar('claude')} Connected — numbers appear after Claude’s next reply`;
  } catch (err) {
    e.target.closest('.limit-connect').textContent = err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }
});

window.watch.onTelemetry(() => renderMeters());
window.watch.onAgentEvent(onAgentEvent);

// Claude sign-in: a single button whenever Claude's login has run out.
function renderClaudeAuth(s) {
  const box = $('claudeSignIn');
  box.hidden = !s.needed;
  box.classList.toggle('busy', !!s.busy);
  $('claudeSignInTitle').textContent = s.busy ? 'Waiting for you in the browser…' : s.error ? 'Sign-in didn’t finish' : 'Claude needs you to sign in again';
  $('claudeSignInHint').textContent = s.busy
    ? 'Approve the sign-in on the page that opened, then come back here.'
    : s.error ? 'Nothing was lost. Press the button to try once more.' : 'Your browser will open Claude’s sign-in page. Afterwards, everything continues by itself.';
  $('claudeSignInBtn').textContent = s.busy ? 'Cancel' : s.error ? 'Try again' : 'Sign in to Claude';
  $('claudeSignInBtn').dataset.busy = s.busy ? '1' : '';
  $('claudeSignInCode').hidden = !(s.busy && s.url);
  if (!s.busy) $('claudeSignInCodeInput').value = '';
}
$('claudeSignInCode').addEventListener('submit', (e) => {
  e.preventDefault();
  const code = $('claudeSignInCodeInput').value.trim();
  if (code) window.watch.claudeAuth.sendCode(code);
  $('claudeSignInCodeInput').value = '';
});
$('claudeSignInOpen').addEventListener('click', (e) => {
  e.preventDefault();
  window.watch.claudeAuth.openPage();
});
$('claudeSignInBtn').addEventListener('click', () => {
  if ($('claudeSignInBtn').dataset.busy) window.watch.claudeAuth.cancel();
  else window.watch.claudeAuth.signIn();
});
window.watch.claudeAuth.onChange(renderClaudeAuth);
window.watch.claudeAuth.state().then(renderClaudeAuth);
window.watch.onSelect((id) => openDrawer(id));

// Just the running timers tick every second; cards redraw only on changes.
function tickTimes() {
  const now = Date.now();
  for (const el of document.querySelectorAll('[data-since]')) el.textContent = clockDur(now - Number(el.dataset.since));
  // Beat faster when the agent's processes work harder (three tempos, so the
  // animation isn't retimed every second).
  for (const el of document.querySelectorAll('[data-beat]')) {
    const t = telOf(el.dataset.beat);
    const cpu = t && t.running ? t.cpu : 0;
    const d = cpu > 15 ? '1.4s' : cpu > 3 ? '2.1s' : '3s';
    if (el.style.getPropertyValue('--d') !== d) el.style.setProperty('--d', d);
  }
  for (const el of document.querySelectorAll('[data-usage]')) {
    const t = telOf(el.dataset.usage);
    el.textContent = t && t.running ? `${t.cpu.toFixed(0)}% · ${mb(t.mem)}` : '';
  }
}
setInterval(() => {
  tickTimes();
  if (state.selected && !window.getSelection().toString()) renderDrawer();
}, 1000);

renderTaskPick();
window.watch.state().then(onSnapshot);
if (!POPOUT) window.watch.getSettings().then((s) => !s.setupDone && openSetup());
timelineLoop();
window.addEventListener('resize', drawTimeline);

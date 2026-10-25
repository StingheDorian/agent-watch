// Bento dashboard: Now, Today, Usage, other live agents, Room, Board and the
// timeline as tiles; any tile opens a full sheet. Cowork logic is in cowork.js.

const state = {
  snap: { sessions: [], counts: {} },
  telem: null,
  zoomH: 3,
  lanes: 'all',
  nowIndex: 0,
  nowDetail: null, // detail of the session in the Now tile (for its task text)
  selected: null, // session open in the agent sheet
  detail: null,
  detailVersion: -1,
  allSteps: false,
  sheet: null,
  talk: new Map(),
  alias: new Map(),
  pendingConv: null,
  conv: { agent: 'claude', kind: 'chat' },
  launch: null,
  settings: null,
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
  sel.innerHTML = list.map((f) => `<option value="${esc(f)}" ${f === current ? 'selected' : ''}>${esc(f)}</option>`).join('') || '<option value="">— browse for a folder —</option>';
}

async function browseInto(sel) {
  const f = await window.watch.pickFolder();
  if (!f) return null;
  if (![...sel.options].some((o) => o.value === f)) sel.insertAdjacentHTML('afterbegin', `<option value="${esc(f)}">${esc(f)}</option>`);
  sel.value = f;
  return f;
}

function statusWord(s) {
  return s.status.key === 'attention' ? 'Needs you' : s.status.label;
}

function agentLine(s) {
  const a = agentOf(s.agent);
  return `<span class="agent-name" style="--agent:${a.color}">${esc(a.label)}</span>${s.project ? ` · ${esc(s.project)}` : ''}`;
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

function progressOf(s, now) {
  if (s.status.key === 'finished') return { pct: 100, label: 'done' };
  const est = estimateFor(s, now);
  if (!est) return { pct: 0, label: '' };
  if (s.status.key === 'attention') return { pct: est.high ? (est.elapsed / est.high) * 100 : 50, label: 'waiting for you', est };
  if (est.mid) return { pct: Math.min(96, (est.elapsed / est.high) * 100), label: `~${dur(Math.max(0, est.mid - est.elapsed)) || 'under 1m'} left`, est };
  return { pct: est.overdue ? 96 : 50, label: est.overdue ? 'longer than usual' : 'estimating…', est };
}

// ── top bar ──────────────────────────────────────────────────────────────────

function renderPulse() {
  const c = state.snap.counts || {};
  const parts = [];
  if (c.attention) parts.push(`<b class="hot">${c.attention} need${c.attention === 1 ? 's' : ''} you</b>`);
  parts.push(c.working ? `<b>${c.working}</b> working` : 'nothing running');
  if (c.finished) parts.push(`<b>${c.finished}</b> just finished`);
  $('pulse').innerHTML = parts.join(' · ');
}

// ── tiles ────────────────────────────────────────────────────────────────────

function liveSessions() {
  return state.snap.sessions
    .filter((s) => LIVE.includes(s.status.key))
    .sort((a, b) => (a.status.key === 'attention' ? -1 : 0) - (b.status.key === 'attention' ? -1 : 0) || a.turnStartedAt - b.turnStartedAt);
}

function nowSession() {
  const live = liveSessions();
  if (live.length) return live[state.nowIndex % live.length];
  // Nothing live: show what just finished, if anything.
  return state.snap.sessions.filter((s) => s.status.key === 'finished').sort((a, b) => b.lastActivity - a.lastActivity)[0] || null;
}

async function refreshNowDetail(s) {
  if (!s) return (state.nowDetail = null);
  if (state.nowDetail && state.nowDetail.id === s.id && state.nowDetail.version === s.version) return;
  if (state.nowLoading === s.id + ':' + s.version) return;
  state.nowLoading = s.id + ':' + s.version;
  state.nowDetail = await window.watch.detail(s.id);
  renderNow();
}

function currentTask(d) {
  if (!d) return '';
  const turn = d.events.filter((e) => e.ts >= (d.turnStartedAt || 0) - 1000);
  const u = [...turn].reverse().find((e) => e.kind === 'user');
  return u ? u.text : '';
}

function renderNow() {
  const el = $('tileNow');
  const now = Date.now();
  const s = nowSession();
  const live = liveSessions();
  if (!s) {
    el.className = 'tile now';
    el.innerHTML = `<div class="tile-head"><h2>Now</h2></div>
      <div class="now-empty"><p>All quiet.</p><button class="btn primary" data-new>+ Start something</button></div>`;
    return;
  }
  refreshNowDetail(s);
  const d = state.nowDetail && state.nowDetail.id === s.id ? state.nowDetail : null;
  const task = currentTask(d) || s.title;
  const p = progressOf(s, now);
  const running = LIVE.includes(s.status.key);
  const elapsed = running ? clockDur(now - s.turnStartedAt) : ago(s.lastActivity, now) + ' ago';
  el.className = `tile now ${s.status.key}`;
  el.style.setProperty('--agent', agentOf(s.agent).color);
  el.innerHTML = `
    <div class="tile-head">
      <h2>${running ? 'Now' : 'Just finished'}</h2>
      ${live.length > 1 ? `<div class="pager"><button data-now="-1">‹</button>${(state.nowIndex % live.length) + 1} of ${live.length}<button data-now="1">›</button></div>` : ''}
    </div>
    <div class="now-agent"><span class="dot ${s.status.key}"></span>${agentLine(s)} · ${esc(statusWord(s))}</div>
    <div class="now-title" title="${esc(task)}">${esc(task)}</div>
    ${s.action ? `<div class="now-step">${running ? '›' : '✓'} <span>${esc(s.action.replace(/^Said: /, ''))}</span></div>` : ''}
    <div class="progress ${s.status.key === 'working' ? 'running' : ''}"><i style="width:${p.pct}%"></i></div>
    <div class="progress-labels"><span><b>${elapsed}</b> ${running ? 'elapsed' : ''}</span><span>${esc(p.label)}</span></div>
    <div class="tile-foot">
      <span class="muted">${s.model ? esc(s.model) : ''}</span>
      <div class="row tight">
        <button class="btn" data-message="${esc(s.id)}">Message</button>
        <button class="btn primary" data-open="${esc(s.id)}">Open</button>
      </div>
    </div>`;
}

function renderToday() {
  const t = state.telem;
  const el = $('tileToday');
  if (!t) {
    el.innerHTML = '<div class="tile-head"><h2>Today</h2></div><p class="muted">Measuring…</p>';
    return;
  }
  const dayStart = new Date().setHours(0, 0, 0, 0);
  let done = 0;
  for (const st of Object.values(t.sessions)) for (const sp of st.spans) if (sp.end && sp.end >= dayStart) done++;
  const byAgent = Object.entries(t.tokensByAgent)
    .filter(([, n]) => n)
    .sort((a, b) => b[1] - a[1])
    .map(([a, n]) => `<div><span class="agent-name" style="--agent:${agentOf(a).color}">${agentOf(a).label}</span><b>${num(n)}</b></div>`)
    .join('');
  el.innerHTML = `
    <div class="tile-head"><h2>Today</h2><span class="muted">${new Date().toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}</span></div>
    <div class="big">${num(t.tokensToday)} <small>tokens</small></div>
    <div class="stat-rows">
      ${byAgent}
      <div><span>Tasks finished</span><b>${done}</b></div>
      <div><span>PC</span><b>${t.system.cpu.toFixed(0)}% CPU · ${(t.system.memUsed / 2 ** 30).toFixed(1)} GB</b></div>
    </div>
    <canvas id="todaySpark" title="Tokens per minute, last hour"></canvas>`;
  spark($('todaySpark'), t.tpm, INK);
}

function usageRows(limit) {
  const t = state.telem;
  const rows = state.snap.sessions
    .filter((s) => (t.sessions[s.id] || {}).running)
    .map((s) => ({ label: s.title, color: agentOf(s.agent).color, cpu: t.sessions[s.id].cpu, mem: t.sessions[s.id].mem }))
    .sort((a, b) => b.mem - a.mem);
  const apps = t.apps.map((a) => ({ label: a.label, color: '#c9c6bf', cpu: a.cpu, mem: a.mem }));
  return [...rows, ...apps].slice(0, limit);
}

function renderUsage() {
  const t = state.telem;
  const el = $('tileUsage');
  if (!t) return (el.innerHTML = '<div class="tile-head"><h2>Usage on this PC</h2></div>');
  const rows = usageRows(4);
  const max = Math.max(1024, ...rows.map((r) => r.mem));
  const agentsCpu = Object.values(t.sessions).reduce((n, s) => n + (s.running ? s.cpu : 0), 0);
  el.innerHTML = `
    <div class="tile-head"><h2>Usage on this PC</h2><span class="muted">agents ${agentsCpu.toFixed(1)}% CPU</span></div>
    ${
      rows
        .map(
          (r) =>
            `<div class="ubar"><div class="ubar-top"><span>${esc(r.label)}</span><b>${mb(r.mem)}</b></div><div class="ubar-track"><i style="width:${Math.min(100, (r.mem / max) * 100)}%;--c:${r.color}"></i></div></div>`
        )
        .join('') || '<p class="muted">No agent processes running.</p>'
    }
    <div class="tile-foot"><span></span><span class="link">Details →</span></div>`;
}

function renderOthers() {
  const el = $('tileOthers');
  const now = Date.now();
  const main = nowSession();
  const others = liveSessions()
    .filter((s) => !main || s.id !== main.id)
    .slice(0, 2);
  if (!others.length) {
    const idle = state.snap.sessions.filter((s) => !LIVE.includes(s.status.key)).length;
    el.innerHTML = `<section class="tile placeholder clickable" data-sheet="agents">
      <h2>Other agents</h2>
      <p class="muted">${idle ? `${idle} resting — nothing else running.` : 'No other agents.'}</p>
      <span class="link">All agents →</span></section>`;
    return;
  }
  el.innerHTML = others
    .map((s) => {
      const p = progressOf(s, now);
      return `<section class="tile mini clickable ${s.status.key}" data-open="${esc(s.id)}" style="--agent:${agentOf(s.agent).color}">
        <div class="mini-top"><span class="dot ${s.status.key}"></span>${agentLine(s)}<span style="margin-left:auto">${clockDur(now - s.turnStartedAt)}</span></div>
        <div class="mini-title">${esc(s.title)}</div>
        ${s.action ? `<div class="mini-step">› ${esc(s.action.replace(/^Said: /, ''))}</div>` : ''}
        <div class="progress ${s.status.key === 'working' ? 'running' : ''}"><i style="width:${p.pct}%"></i></div>
      </section>`;
    })
    .join('');
}

// Room and Board tiles read the cowork state; cowork.js calls this on change.
function renderCoworkTiles() {
  if (typeof co === 'undefined') return;
  const r = co.state.room || { messages: [], busy: {} };
  const msgs = r.messages.filter((m) => m.from !== 'system').slice(-3);
  const typing = Object.entries(r.busy || {})
    .filter(([, v]) => v)
    .map(([a]) => agentOf(a).label);
  // Keep whatever the user is typing in the quick box across re-renders.
  const roomDraft = $('roomQuickInput') ? $('roomQuickInput').value : '';
  const roomFocus = document.activeElement && document.activeElement.id === 'roomQuickInput';
  $('tileRoom').innerHTML = `
    <div class="tile-head"><h2>Room</h2>${r.auto ? `<span class="muted">autopilot · ${r.auto.left} left</span>` : typing.length ? `<span class="muted">${typing.join(' & ')} writing…</span>` : ''}</div>
    <div class="preview">
      ${msgs.map((m) => `<div class="pv" style="--agent:${m.from === 'you' ? INK : agentOf(m.from).color}"><b>${m.from === 'you' ? 'You' : agentOf(m.from).label}</b>${esc(m.text)}</div>`).join('') || '<p class="muted">Ask Claude and GPT something together.</p>'}
    </div>
    <form class="quick" id="roomQuick" autocomplete="off"><input id="roomQuickInput" placeholder="Ask the room…" /><button class="btn" type="button" data-sheet="room">Open</button></form>`;
  $('roomQuickInput').value = roomDraft;
  if (roomFocus) $('roomQuickInput').focus();

  const tasks = co.state.tasks || [];
  const n = (st) => tasks.filter((x) => x.status === st).length;
  const recent = tasks.filter((x) => x.status !== 'done').slice(0, 2);
  const boardDraft = $('boardQuickInput') ? $('boardQuickInput').value : '';
  const boardFocus = document.activeElement && document.activeElement.id === 'boardQuickInput';
  $('tileBoard').innerHTML = `
    <div class="tile-head"><h2>Board</h2><span class="muted">${tasks.length ? `${tasks.length} task${tasks.length === 1 ? '' : 's'}` : ''}</span></div>
    <div class="counts"><div><b>${n('working')}</b>working</div><div class="${n('review') ? 'hot' : ''}"><b>${n('review')}</b>to review</div><div><b>${n('queued')}</b>queued</div></div>
    <div class="preview">${recent.map((x) => `<div class="pv"><b>${esc(x.status)}</b>${esc(x.title)}</div>`).join('')}</div>
    <form class="quick" id="boardQuick" autocomplete="off"><input id="boardQuickInput" placeholder="New task…" /><button class="btn" type="button" data-sheet="board">Open</button></form>`;
  $('boardQuickInput').value = boardDraft;
  if (boardFocus) $('boardQuickInput').focus();
}

// ── timeline ─────────────────────────────────────────────────────────────────

const TL = { rows: [], bars: [], labelW: 190, rowH: 22, axisH: 22 };

function drawTimeline() {
  const canvas = $('tlCanvas');
  const { ctx, w, h } = fit(canvas);
  if (!w || !h) return;
  const now = Date.now();
  const span = state.zoomH * 3600_000;
  const from = now - span;
  const x0 = TL.labelW;
  const iw = w - x0 - 10;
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
  const maxRows = Math.max(1, Math.floor((h - TL.axisH) / TL.rowH));
  TL.rows = rows.slice(0, maxRows);
  TL.bars = [];
  const rowH = Math.min(36, (h - TL.axisH) / Math.max(TL.rows.length, 1));

  ctx.font = '11px "Segoe UI Variable Text", "Segoe UI", sans-serif';
  ctx.textAlign = 'center';
  const tick = state.zoomH <= 1 ? 10 : state.zoomH <= 3 ? 30 : state.zoomH <= 12 ? 120 : 180; // minutes
  const first = Math.ceil(from / (tick * 60_000)) * tick * 60_000;
  for (let t = first; t <= now; t += tick * 60_000) {
    const x = Math.round(xOf(t)) + 0.5;
    ctx.strokeStyle = 'rgba(17,17,16,0.06)';
    ctx.beginPath();
    ctx.moveTo(x, TL.axisH - 4);
    ctx.lineTo(x, h);
    ctx.stroke();
    ctx.fillStyle = '#84817b';
    ctx.fillText(hhmm(t), x, 12);
  }

  TL.rows.forEach((row, i) => {
    const y = TL.axisH + i * rowH;
    const a = agentOf(row.s.agent);
    ctx.fillStyle = a.color;
    ctx.beginPath();
    ctx.arc(8, y + rowH / 2, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.textAlign = 'left';
    ctx.font = '12.5px "Segoe UI Variable Text", "Segoe UI", sans-serif';
    ctx.fillStyle = row.s.id === state.selected ? INK : '#3d3c39';
    let label = row.s.title;
    while (ctx.measureText(label).width > TL.labelW - 30 && label.length > 4) label = label.slice(0, -2);
    if (label !== row.s.title) label += '…';
    ctx.fillText(label, 20, y + rowH / 2 + 4);

    const bh = Math.max(8, Math.round(rowH * 0.5));
    for (const sp of row.spans) {
      const end = sp.end || now;
      const bx = Math.max(x0, xOf(sp.start));
      const bw = Math.max(4, xOf(end) - bx);
      const by = Math.round(y + (rowH - bh) / 2);
      const live = !sp.end;
      ctx.fillStyle = rgba(a.color, live ? 0.95 : 0.55);
      roundRect(ctx, bx, by, bw, bh, Math.min(4, bh / 2));
      if (live) {
        // moving stripes on running bars
        ctx.save();
        roundRect(ctx, bx, by, bw, bh, Math.min(4, bh / 2), true);
        ctx.clip();
        ctx.strokeStyle = 'rgba(255,255,255,0.35)';
        ctx.lineWidth = 2;
        const off = (now / 50) % 10;
        for (let sx = bx - bh - 10 + off; sx < bx + bw; sx += 10) {
          ctx.beginPath();
          ctx.moveTo(sx, by + bh);
          ctx.lineTo(sx + bh, by);
          ctx.stroke();
        }
        ctx.restore();
      }
      TL.bars.push({ x: bx, y: by, w: bw, h: bh, s: row.s, sp });
    }
  });

  if (!TL.rows.length) {
    ctx.textAlign = 'center';
    ctx.fillStyle = '#84817b';
    ctx.font = '13px "Segoe UI Variable Text", "Segoe UI", sans-serif';
    ctx.fillText(`No agent activity in the last ${state.zoomH}h`, x0 + iw / 2, h / 2);
  }

  const nx = Math.round(xOf(now)) + 0.5;
  ctx.strokeStyle = INK;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(nx, TL.axisH - 6);
  ctx.lineTo(nx, h);
  ctx.stroke();
}

function roundRect(ctx, x, y, w, h, r, pathOnly) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
  if (!pathOnly) ctx.fill();
}

function timelineLoop() {
  // Redraw often only while something is running, so idle costs nothing.
  const live = state.snap.sessions.some((s) => LIVE.includes(s.status.key));
  try {
    drawTimeline();
  } catch (err) {
    console.error('timeline:', err); // keep the loop alive; next frame may succeed
  }
  setTimeout(() => requestAnimationFrame(timelineLoop), live ? 80 : 1000);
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
  tip.style.top = Math.max(0, e.clientY - r.top - 54) + 'px';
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
  if (name === 'agents') renderLanes();
  if (name === 'usage') renderUsageSheet();
}

function closeSheets() {
  $('scrim').hidden = true;
  state.sheet = null;
  state.selected = null;
}

function openCowork(tab) {
  openSheet('cowork');
  const b = document.querySelector(`#coTabs [data-tab="${tab}"]`);
  if (b) b.click();
}

$('scrim').addEventListener('mousedown', (e) => {
  if (e.target.id === 'scrim') closeSheets();
});

// All agents
function renderLanes() {
  const now = Date.now();
  const rank = { attention: 0, working: 1, finished: 2, stalled: 3, idle: 4 };
  const list = state.snap.sessions
    .filter((s) => state.lanes === 'all' || LIVE.includes(s.status.key) || s.status.key === 'finished')
    .sort((a, b) => (rank[a.status.key] ?? 5) - (rank[b.status.key] ?? 5) || b.lastActivity - a.lastActivity);
  let html = '';
  let group = null;
  for (const s of list) {
    const g = LIVE.includes(s.status.key) ? 'Running' : s.status.key === 'finished' ? 'Just finished' : 'Earlier';
    if (g !== group) html += `<div class="lane-group">${(group = g)}</div>`;
    const t = telOf(s.id);
    html += `<button class="lane" data-open="${esc(s.id)}" style="--agent:${agentOf(s.agent).color}">
      <div class="lane-top"><span class="dot ${s.status.key}"></span><span class="lane-title">${esc(s.title)}</span></div>
      <div class="lane-meta">${agentLine(s)} · ${LIVE.includes(s.status.key) ? clockDur(now - s.turnStartedAt) : ago(s.lastActivity, now) + ' ago'} · ${num(t ? t.tokensToday : 0)} tokens today</div>
      ${s.action ? `<div class="lane-step">› ${esc(s.action.replace(/^Said: /, ''))}</div>` : ''}
    </button>`;
  }
  $('laneList').innerHTML = html || '<p class="muted">No sessions yet.</p>';
}

// Usage
function renderUsageSheet() {
  const t = state.telem;
  if (!t) return;
  const sessions = state.snap.sessions
    .map((s) => ({ s, st: t.sessions[s.id] }))
    .filter((x) => x.st && (x.st.running || x.st.tokensToday))
    .sort((a, b) => b.st.running - a.st.running || b.st.mem - a.st.mem || b.st.tokensToday - a.st.tokensToday);
  $('usageBody').innerHTML = `
    <table class="usage-table">
      <thead><tr><th>What</th><th class="n">CPU</th><th></th><th class="n">Memory</th><th class="n">Processes</th><th class="n">Tokens today</th></tr></thead>
      <tbody>
        <tr><td><b>This PC</b></td><td class="n">${t.system.cpu.toFixed(0)}%</td><td><canvas data-uspark="system"></canvas></td><td class="n">${(t.system.memUsed / 2 ** 30).toFixed(1)} / ${(t.system.memTotal / 2 ** 30).toFixed(0)} GB</td><td class="n"></td><td class="n">${num(t.tokensToday)}</td></tr>
        ${sessions
          .map(
            ({ s, st }) => `<tr data-open="${esc(s.id)}" style="cursor:pointer"><td><span class="dot ${s.status.key}" style="margin-right:8px"></span>${esc(s.title)} <span class="muted">· ${esc(agentOf(s.agent).label)}</span></td>
            <td class="n">${st.running ? st.cpu.toFixed(1) + '%' : '—'}</td><td>${st.running ? `<canvas data-uspark="${esc(s.id)}"></canvas>` : ''}</td>
            <td class="n">${st.running ? mb(st.mem) : '—'}</td><td class="n">${st.running ? st.procs : ''}</td><td class="n">${num(st.tokensToday)}</td></tr>`
          )
          .join('')}
        ${t.apps.map((a) => `<tr><td>${esc(a.label)} <span class="muted">· app</span></td><td class="n">${a.cpu.toFixed(1)}%</td><td></td><td class="n">${mb(a.mem)}</td><td class="n">${a.processes}</td><td class="n"></td></tr>`).join('')}
      </tbody>
    </table>
    <p class="note">Agent CPU and memory include everything an agent started (shells, builds, renders). Tokens are new tokens only — cached context re-reads aren’t counted.</p>`;
  for (const c of document.querySelectorAll('[data-uspark]')) {
    const id = c.dataset.uspark;
    spark(c, id === 'system' ? t.system.cpuHist : (t.sessions[id] || {}).cpuHist || [], id === 'system' ? INK : agentOf((summaryOf(id) || {}).agent).color);
  }
}

// ── agent sheet ──────────────────────────────────────────────────────────────

async function openDrawer(id, focusTalk) {
  if (state.selected !== id) {
    state.detail = null;
    state.detailVersion = -1;
    state.allSteps = false;
  }
  openSheet('agent');
  state.selected = id;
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

function renderDrawer() {
  const d = state.detail;
  if (!d || state.sheet !== 'agent') return;
  const now = Date.now();
  const sum = summaryOf(d.id) || d;
  const t = telOf(d.id);
  $('sheet-agent').style.setProperty('--agent', agentOf(d.agent).color);
  $('dEyebrow').innerHTML = `<span class="dot ${sum.status.key}"></span>${agentLine(d)}${d.cwd ? ` · <a data-vscode="${esc(d.cwd)}">open in VS Code</a>` : ''}${d.model ? ' · ' + esc(d.model) : ''} · ${esc(statusWord(sum))}`;
  const turnEvents = d.events.filter((e) => e.ts >= (d.turnStartedAt || 0) - 1000);
  $('dTitle').textContent = currentTask(d) || sum.title;

  const est = estimateFor(sum, now);
  const ro = (label, value, cls = '', sub = '') => `<div class="ro ${cls}"><span>${label}</span><b>${value}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
  let html = '';
  if (est) {
    html += ro('Elapsed', clockDur(est.elapsed));
    html +=
      sum.status.key === 'attention'
        ? ro('Remaining', 'Waiting', 'warn', 'on you')
        : est.mid
          ? ro('Remaining', '~' + clockDur(Math.max(0, est.mid - est.elapsed)), '', `likely ${dur(est.low)}–${dur(est.high)} in total`)
          : ro('Remaining', '—', '', est.overdue ? 'longer than usual' : 'estimating');
  } else {
    html += ro('Last task', d.lastTurnMs ? clockDur(d.lastTurnMs) : '—') + ro('Tasks', d.turns);
  }
  html += ro('Tokens today', num(t ? t.tokensToday : 0), '', `${num(d.tokens.input + d.tokens.output)} in this session`);
  html += ro('CPU', t && t.running ? t.cpu.toFixed(1) + '%' : '—', '', t && t.running ? `${t.procs} processes` : 'not running');
  html += ro('Memory', t && t.running ? mb(t.mem) : '—');
  $('dReadouts').innerHTML = html;

  const items = turnEvents.filter((e) => e.kind === 'tool' || e.kind === 'assistant');
  const VISIBLE = 24;
  const hidden = state.allSteps ? 0 : Math.max(0, items.length - VISIBLE);
  let steps = hidden ? `<li class="more"><button class="link" data-allsteps>${hidden} earlier steps</button></li>` : '';
  for (const e of items.slice(hidden)) {
    if (e.kind === 'assistant') {
      steps += `<li class="say">${esc(e.text)}</li>`;
      continue;
    }
    const st = e.status === 'running' ? 'running' : e.status === 'error' ? 'error' : 'done';
    const took = st === 'running' ? dur(now - e.ts) || 'now' : st === 'error' ? 'failed' : e.endedAt && e.endedAt - e.ts >= 2000 ? dur(e.endedAt - e.ts) : '';
    steps += `<li class="step ${st}" title="${esc(e.tool + ': ' + e.text)}"><span class="t">${hhmm(e.ts)}</span><span class="p"></span><span class="l">${esc(e.label || e.tool + ' ' + e.text)}</span><span class="d">${took}</span></li>`;
  }
  $('dSteps').innerHTML = steps || '<li class="say">No steps yet.</li>';
  $('dFiles').innerHTML =
    d.files
      .filter((f) => f.edits)
      .slice(0, 14)
      .map((f) => `<li data-vscode="${esc(f.path)}"><span>${esc(basename(f.path))}</span><small>${f.edits} edit${f.edits > 1 ? 's' : ''} · ${ago(f.last, now)}</small></li>`)
      .join('') || '<li><small>No files changed.</small></li>';
  if (document.activeElement !== $('talkInput')) renderTalk();
}

// ── talking ──────────────────────────────────────────────────────────────────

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
  $('talkInput').placeholder = t.can ? `Message ${agentOf(d.agent).label}…  (Enter to send)` : `${agentOf(d.agent).label} can only be messaged from its own app`;
  renderTalk();
}

function renderTalk() {
  const d = state.detail;
  if (!d) return;
  const t = talkFor(d.id);
  const replies = t.bgSince ? d.events.filter((e) => e.kind === 'assistant' && e.ts >= t.bgSince - 1000).map((e) => ({ kind: 'agent', text: e.text })) : [];
  $('talkLog').innerHTML = [...t.entries, ...replies]
    .map((e) => {
      if (e.kind === 'you') return `<div class="msg you"><span>You</span>${esc(e.text)}</div>`;
      if (e.kind === 'agent') return `<div class="msg"><span>${esc(agentOf(d.agent).label)}</span>${esc(e.text)}</div>`;
      if (e.kind === 'tools') return `<div class="msg sys">${e.n} action${e.n > 1 ? 's' : ''}…</div>`;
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
  $('talkNote').textContent = !t.can ? '' : t.busy ? 'Receiving…' : busyElsewhere ? 'Busy right now — send once it finishes.' : sum && sum.live ? 'Open in another window — your message runs as a separate copy.' : '';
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
  if (ev.kind === 'sent') {
    t.busy = true;
    if (ev.background) t.bgSince = ev.ts;
    t.entries.push({ kind: 'you', text: ev.text });
  } else if (ev.kind === 'reply') t.entries.push({ kind: 'agent', text: ev.text });
  else if (ev.kind === 'tool') {
    const last = t.entries[t.entries.length - 1];
    if (last && last.kind === 'tools') last.n++;
    else t.entries.push({ kind: 'tools', n: 1 });
  } else if (ev.kind === 'forked') t.entries.push({ kind: 'note', text: 'Open elsewhere, so this runs as a separate copy.' });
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

// ── new (summon) ─────────────────────────────────────────────────────────────

async function openSummon() {
  $('summon').hidden = false;
  $('sumStatus').textContent = '';
  const info = await window.watch.launchInfo();
  state.launch = info;
  fillFolderSelect($('sumFolder'), state.detail && state.detail.cwd);
  fillFolderSelect($('convFolder'), state.detail && state.detail.cwd);
  $('sumStart').disabled = !info.claude;
  $('sumInteractive').disabled = !info.claude;
  renderConv();
  renderAutoTasksNote();
  $('appList').innerHTML =
    info.apps
      .map((a) => `<div class="app"><span>${esc(a.name)}</span><span class="row tight"><button class="link" data-app="${esc(a.appId)}">Open</button><button class="link" data-app="${esc(a.appId)}" data-min="1">In background</button></span></div>`)
      .join('') || '<p class="note">No ChatGPT, Codex or Claude desktop apps found.</p>';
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
  const who = agent === 'codex' ? 'GPT via the ChatGPT app’s Codex, on your ChatGPT plan' : 'Claude, on your Claude plan';
  $('convHint').textContent = agent === 'ollama'
    ? kind === 'work' ? 'Ollama may read and edit only the selected folder; no shell commands are available.' : 'Local Ollama chat. No files or web access.'
    : !have
    ? `${agentOf(agent).label} isn’t available on this PC.`
    : kind === 'chat'
      ? `${who}. No access to files or tools — just conversation.`
      : agent === 'codex'
        ? `${who}. Can edit files inside that folder only (sandboxed).`
        : `${who}. A real agent in that folder, auto permission mode.`;
}

function renderAutoTasksNote() {
  const on = state.launch && state.launch.autoTasks;
  $('autoTasksNote').hidden = on;
  if (!on) $('autoTasksNote').innerHTML = 'New VS Code windows can only start Claude by themselves if VS Code allows automatic tasks (<code>task.allowAutomaticTasks</code>). <button class="link" id="allowAutoTasks">Allow it</button>';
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
    $('sumStatus').textContent = state.launch.autoTasks ? 'VS Code will now run Claude in new windows (settings backup saved next to them).' : 'Could not change the VS Code setting.';
  }
});
$('convStart').addEventListener('click', async () => {
  const text = $('convText').value.trim();
  if (!text) return $('convText').focus();
  $('convStart').disabled = true;
  $('convHint').textContent = 'Starting…';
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
    return `Agent ${r.shortId} is running in the background — it shows up on the dashboard in a moment.`;
  });
});
$('sumInteractive').addEventListener('click', () => summonStatus(window.watch.launchVSCode({ cwd: $('sumFolder').value, minimize: $('sumMin').checked }), 'VS Code is opening with Claude in its terminal.'));

// ── settings ─────────────────────────────────────────────────────────────────

async function openSettings() {
  state.settings = await window.watch.getSettings();
  renderSettings();
  $('settings').hidden = false;
}

function renderSettings() {
  const s = state.settings;
  $('agentToggles').innerHTML = Object.entries(AGENTS)
    .map(([k, a]) => `<label class="check"><input type="checkbox" data-agent-toggle="${k}" ${s.agents[k] !== false ? 'checked' : ''}/> <span class="agent-name" style="--agent:${a.color}">${a.label}</span></label>`)
    .join('');
  $('folderList').innerHTML = s.folders.map((f, i) => `<div class="folder"><span>${esc(f)}</span><button class="link" data-remove-folder="${i}">Remove</button></div>`).join('');
  $('notifyAttention').checked = s.notify.attention;
  $('notifyFinished').checked = s.notify.finished;
  $('closeToTray').checked = s.closeToTray;
  $('lookback').value = String(s.lookbackHours);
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
  if (t.dataset.agentToggle) return saveSettings({ agents: { [t.dataset.agentToggle]: t.checked } });
  if (t.id === 'notifyAttention') return saveSettings({ notify: { attention: t.checked } });
  if (t.id === 'notifyFinished') return saveSettings({ notify: { finished: t.checked } });
  if (t.id === 'closeToTray') return saveSettings({ closeToTray: t.checked });
  if (t.id === 'lookback') return saveSettings({ lookbackHours: Number(t.value) });
});
$('addFolder').addEventListener('click', async () => {
  const f = await window.watch.pickFolder();
  if (f && !state.settings.folders.includes(f)) saveSettings({ folders: [...state.settings.folders, f] });
});

// ── global wiring ────────────────────────────────────────────────────────────

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-open],[data-message],[data-vscode],[data-lanes],[data-zoom],[data-allsteps],[data-sheet],[data-close],[data-now],[data-new]');
  if (!t) return;
  if (t.dataset.vscode) return window.watch.openInVSCode(t.dataset.vscode);
  if (t.dataset.message) return openDrawer(t.dataset.message, true);
  if (t.dataset.open) return openDrawer(t.dataset.open);
  if (t.hasAttribute('data-close')) return closeSheets();
  if (t.hasAttribute('data-new')) return openSummon();
  if (t.dataset.now) {
    state.nowIndex = Math.max(0, state.nowIndex + Number(t.dataset.now) + liveSessions().length);
    renderNow();
    return renderOthers();
  }
  if (t.dataset.sheet) {
    const s = t.dataset.sheet;
    return s === 'room' || s === 'board' ? openCowork(s) : openSheet(s);
  }
  if (t.dataset.lanes) {
    state.lanes = t.dataset.lanes;
    for (const b of document.querySelectorAll('[data-lanes]')) b.classList.toggle('on', b === t);
    return renderLanes();
  }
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

// Quick inputs on the Room and Board tiles.
document.addEventListener('submit', async (e) => {
  if (e.target.id === 'roomQuick') {
    e.preventDefault();
    const input = $('roomQuickInput');
    const text = input.value.trim();
    if (!text) return openCowork('room');
    input.value = '';
    try {
      await window.watch.cowork.say(text, [...co.roomAgents], co.autoTurns);
    } catch (err) {
      input.value = text;
      input.placeholder = errText(err);
    }
  } else if (e.target.id === 'boardQuick') {
    e.preventDefault();
    const text = $('boardQuickInput').value.trim();
    $('boardQuickInput').value = '';
    openCowork('board');
    if (text) {
      $('taskPrompt').value = text;
      $('taskPrompt').focus();
    }
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  for (const id of ['settings', 'summon', 'diff']) if (!$(id).hidden) return ($(id).hidden = true);
  if (!$('scrim').hidden) closeSheets();
});

$('winPin').addEventListener('click', async () => $('winPin').classList.toggle('on', await window.watch.windowControl('pin')));
$('winMin').addEventListener('click', () => window.watch.windowControl('minimize'));
$('winMax').addEventListener('click', () => window.watch.windowControl('maximize'));
$('winClose').addEventListener('click', () => window.watch.windowControl('close'));

function onSnapshot(snap) {
  state.snap = snap;
  renderPulse();
  renderNow();
  renderOthers();
  if (state.sheet === 'agents') renderLanes();
  if (state.selected) loadDetail();
}

window.watch.onUpdate(onSnapshot);
window.watch.onTelemetry((t) => {
  const first = !state.telem;
  state.telem = t;
  // On the first data, zoom the timeline to fit today's actual activity.
  if (first) {
    let earliest = t.now;
    for (const st of Object.values(t.sessions)) for (const sp of st.spans) if ((sp.end || t.now) > t.now - 24 * 3600_000) earliest = Math.min(earliest, sp.start);
    const hours = (t.now - earliest) / 3600_000;
    state.zoomH = [1, 3, 12, 24].find((z) => z >= hours * 1.1) || 24;
    for (const b of document.querySelectorAll('[data-zoom]')) b.classList.toggle('on', Number(b.dataset.zoom) === state.zoomH);
  }
  renderToday();
  renderUsage();
  if (state.sheet === 'usage') renderUsageSheet();
});
window.watch.onAgentEvent(onAgentEvent);
window.watch.onSelect((id) => openDrawer(id));

// Clocks tick every second.
setInterval(() => {
  if (window.getSelection().toString()) return;
  renderNow();
  renderOthers();
  if (state.selected) renderDrawer();
}, 1000);

renderToday();
renderUsage();
window.watch.state().then(onSnapshot);
timelineLoop();
window.addEventListener('resize', drawTimeline);

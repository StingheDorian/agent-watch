// Mission control: command bar, agent lanes, timeline, telemetry, agent drawer,
// summon and settings. The cowork panel lives in cowork.js.

const state = {
  snap: { sessions: [], counts: {} },
  telem: null,
  lanes: 'active',
  zoomH: 3,
  selected: null, // session shown in the drawer
  detail: null,
  detailVersion: -1,
  allSteps: false,
  talk: new Map(),
  alias: new Map(),
  pendingConv: null,
  conv: { agent: 'claude', kind: 'chat' },
  launch: null,
  settings: null,
};

const summaryOf = (id) => state.snap.sessions.find((s) => s.id === id);
const telOf = (id) => (state.telem && state.telem.sessions[id]) || null;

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

// ── estimate ─────────────────────────────────────────────────────────────────

// Of past turns at least as long as this one, when did they finish? Uses the
// session's own history first, then its agent's.
function estimateFor(sum, now = Date.now()) {
  if (!sum || !['working', 'attention'].includes(sum.status.key) || !sum.turnStartedAt) return null;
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

// ── command bar ──────────────────────────────────────────────────────────────

function renderBar() {
  const c = state.snap.counts || {};
  const t = state.telem;
  const sys = t ? t.system : null;
  const tpmNow = t ? t.tpm[t.tpm.length - 1] + t.tpm[t.tpm.length - 2] : 0;
  const k = (label, value, cls = '') => `<div class="kpi ${cls}"><span>${label}</span><b>${value}</b></div>`;
  $('kpis').innerHTML =
    k('active', (c.working || 0) + (c.attention || 0), c.working ? 'live' : '') +
    k('need you', c.attention || 0, c.attention ? 'hot' : '') +
    k('done', c.finished || 0) +
    k('cpu', sys ? sys.cpu.toFixed(0) + '%' : '—') +
    k('ram', sys ? `${(sys.memUsed / 2 ** 30).toFixed(1)}/${(sys.memTotal / 2 ** 30).toFixed(0)} GB` : '—') +
    k('tokens today', t ? num(t.tokensToday) : '—') +
    k('tok / 2 min', t ? num(tpmNow) : '—', tpmNow ? 'live' : '');
}

setInterval(() => ($('clock').textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })), 1000);

// ── lanes ────────────────────────────────────────────────────────────────────

function laneSessions() {
  const list = state.snap.sessions.filter((s) => state.lanes === 'all' || ACTIVE.includes(s.status.key) || (telOf(s.id) || {}).running);
  const rank = { attention: 0, working: 1, finished: 2, stalled: 3, idle: 4 };
  return list.sort((a, b) => (rank[a.status.key] ?? 5) - (rank[b.status.key] ?? 5) || b.lastActivity - a.lastActivity);
}

function renderLanes() {
  const now = Date.now();
  const list = laneSessions();
  if (!list.length) {
    $('laneList').innerHTML = `<div class="lane-group">${state.lanes === 'active' ? 'no active agents — summon one, or show all' : 'no sessions yet'}</div>`;
    return;
  }
  let html = '';
  let group = null;
  for (const s of list) {
    const g = ACTIVE.includes(s.status.key) ? 'live' : 'earlier';
    if (g !== group) {
      group = g;
      html += `<div class="lane-group">${g === 'live' ? 'live' : 'earlier'}</div>`;
    }
    const a = agentOf(s.agent);
    const t = telOf(s.id);
    const est = estimateFor(s, now);
    const pct = s.status.key === 'finished' ? 100 : est && est.high ? Math.min(100, (est.elapsed / est.high) * 100) : est ? 100 : 0;
    const time = ['working', 'attention'].includes(s.status.key) ? clockDur(now - s.turnStartedAt) : ago(s.lastActivity, now);
    const live = ['working', 'attention'].includes(s.status.key); // finished agents need no progress bar
    const word = s.status.key === 'attention' ? 'needs you' : s.status.label.toLowerCase();
    // Live agents: title, current step, progress + usage. Earlier ones: one line.
    html += `
      <button class="lane ${s.status.key} ${live ? '' : 'compact'} ${s.id === state.selected ? 'sel' : ''}" data-open="${esc(s.id)}" style="--agent:${a.color}" title="${esc(`${s.title}
${a.label}${s.project ? ' · ' + s.project : ''} · ${word}`)}">
        <div class="lane-top"><span class="sdot ${s.status.key}"></span><span class="lane-title">${esc(s.title)}</span><span class="lane-time">${time}</span></div>
        ${live && s.step ? `<div class="lane-step">${esc(s.step)}</div>` : ''}
        ${live ? `<div class="lane-prog"><i style="width:${pct}%"></i></div>` : ''}
        ${t && t.running ? `<div class="lane-stats"><canvas data-spark="${esc(s.id)}"></canvas><span>${t.cpu.toFixed(1)}% · ${mb(t.mem)}</span><span>${num(t.tokensToday)} tok</span></div>` : ''}
      </button>`;
  }
  $('laneList').innerHTML = html;
  for (const c of document.querySelectorAll('[data-spark]')) {
    const t = telOf(c.dataset.spark);
    const s = summaryOf(c.dataset.spark);
    spark(c, t ? (t.cpuHist.length > 1 ? t.cpuHist : t.tpm.slice(-30)) : [], agentOf(s && s.agent).color);
  }
}

// ── timeline ─────────────────────────────────────────────────────────────────

const TL = { rows: [], bars: [], labelW: 170, rowH: 26, axisH: 22 };

function drawTimeline() {
  const canvas = $('tlCanvas');
  const { ctx, w, h } = fit(canvas);
  const now = Date.now();
  const span = state.zoomH * 3600_000;
  const from = now - span;
  const x0 = TL.labelW;
  const iw = w - x0 - 14;
  const xOf = (t) => x0 + ((t - from) / span) * iw;

  // Rows: sessions with any activity in the window, live ones first.
  const rows = [];
  for (const s of state.snap.sessions) {
    const t = telOf(s.id);
    if (!t) continue;
    const spans = t.spans.filter((sp) => (sp.end || now) > from);
    if (spans.length) rows.push({ s, spans });
  }
  const rank = { attention: 0, working: 1, finished: 2 };
  rows.sort((a, b) => (rank[a.s.status.key] ?? 3) - (rank[b.s.status.key] ?? 3) || b.s.lastActivity - a.s.lastActivity);
  const maxRows = Math.max(1, Math.floor((h - TL.axisH - 6) / TL.rowH));
  TL.rows = rows.slice(0, maxRows);
  TL.bars = [];
  // Few rows stretch to fill the panel instead of hugging the top.
  const rowH = Math.max(TL.rowH, Math.min(64, (h - TL.axisH - 6) / Math.max(TL.rows.length, 1)));

  // Time axis.
  ctx.font = '10px "Cascadia Mono", Consolas, monospace';
  ctx.textAlign = 'center';
  const tick = state.zoomH <= 1 ? 10 : state.zoomH <= 3 ? 30 : state.zoomH <= 12 ? 120 : 180; // minutes
  const first = Math.ceil(from / (tick * 60_000)) * tick * 60_000;
  for (let t = first; t <= now; t += tick * 60_000) {
    const x = Math.round(xOf(t)) + 0.5;
    ctx.strokeStyle = 'rgba(11,11,11,0.07)';
    ctx.beginPath();
    ctx.moveTo(x, TL.axisH);
    ctx.lineTo(x, h);
    ctx.stroke();
    ctx.fillStyle = 'rgba(11,11,11,0.5)';
    ctx.fillText(hhmm(t), x, 14);
  }

  TL.rows.forEach((row, i) => {
    const y = TL.axisH + 4 + i * rowH;
    const a = agentOf(row.s.agent);
    if (i % 2 === 0) {
      ctx.fillStyle = 'rgba(11,11,11,0.025)';
      ctx.fillRect(0, y, w, rowH);
    }
    // label
    ctx.fillStyle = a.color;
    ctx.beginPath();
    ctx.arc(12, y + rowH / 2, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.textAlign = 'left';
    ctx.font = '11.5px "Segoe UI Variable Text", "Segoe UI", sans-serif';
    ctx.fillStyle = row.s.id === state.selected ? INK : 'rgba(11,11,11,0.7)';
    let label = row.s.title;
    while (ctx.measureText(label).width > TL.labelW - 30 && label.length > 4) label = label.slice(0, -2);
    if (label !== row.s.title) label += '…';
    ctx.fillText(label, 22, y + rowH / 2 + 4);

    const bh = Math.max(12, Math.round(rowH * 0.42));
    for (const sp of row.spans) {
      const end = sp.end || now;
      const bx = Math.max(x0, xOf(sp.start));
      const bw = Math.max(3, xOf(end) - bx);
      const by = Math.round(y + rowH - bh - 5);
      const live = !sp.end;
      ctx.fillStyle = rgba(a.color, live ? 0.85 : 0.5);
      ctx.shadowColor = a.color;
      ctx.shadowBlur = 0;
      ctx.fillRect(bx, by, bw, bh);
      ctx.shadowBlur = 0;
      if (live) {
        // moving stripes on running bars
        ctx.save();
        ctx.beginPath();
        ctx.rect(bx, by, bw, bh);
        ctx.clip();
        ctx.strokeStyle = 'rgba(255,255,255,0.18)';
        ctx.lineWidth = 3;
        const off = (now / 40) % 12;
        for (let sx = bx - bh - 12 + off; sx < bx + bw; sx += 12) {
          ctx.beginPath();
          ctx.moveTo(sx, by + bh);
          ctx.lineTo(sx + bh, by);
          ctx.stroke();
        }
        ctx.restore();
      }
      // The task's own words on the bar, when there is room.
      if (bw > 70 && sp.prompt) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(bx + 6, by, bw - 12, bh);
        ctx.clip();
        ctx.font = '11px "Segoe UI Variable Text", "Segoe UI", sans-serif';
        ctx.textAlign = 'left';
        ctx.fillStyle = 'rgba(255,255,255,0.95)';
        ctx.fillText(sp.prompt, bx + 6, by + bh / 2 + 4);
        ctx.restore();
      }
      TL.bars.push({ x: bx, y: by, w: bw, h: bh, s: row.s, sp });
    }

    // One tick per step the agent took, above its bars: bursts of activity
    // read at a glance. Failed steps are red.
    const t = telOf(row.s.id);
    for (const raw of (t && t.ticks) || []) {
      const ts = Math.abs(raw);
      if (ts < from) continue;
      const tx = Math.round(xOf(ts)) + 0.5;
      ctx.strokeStyle = raw < 0 ? '#ff5470' : rgba(a.color, 0.9);
      ctx.beginPath();
      ctx.moveTo(tx, y + rowH - bh - 13);
      ctx.lineTo(tx, y + rowH - bh - 8);
      ctx.stroke();
    }
  });

  if (!TL.rows.length) {
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(11,11,11,0.4)';
    ctx.font = '11px Bahnschrift, sans-serif';
    ctx.fillText(`NO AGENT ACTIVITY IN THE LAST ${state.zoomH}H`, x0 + iw / 2, h / 2);
  }

  // now line
  const nx = Math.round(xOf(now)) + 0.5;
  ctx.strokeStyle = ACCENT;
  ctx.shadowColor = ACCENT;
  ctx.shadowBlur = 0;
  ctx.beginPath();
  ctx.moveTo(nx, TL.axisH - 4);
  ctx.lineTo(nx, h);
  ctx.stroke();
  ctx.shadowBlur = 0;
}

function timelineLoop() {
  // Redraw often only while something is running, so idle costs nothing.
  const live = state.snap.sessions.some((s) => ['working', 'attention'].includes(s.status.key));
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
  return TL.bars.find((b) => x >= b.x - 2 && x <= b.x + b.w + 2 && y >= b.y - 3 && y <= b.y + b.h + 3);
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
  tip.style.top = e.clientY - r.top + 12 + 'px';
  tip.hidden = false;
});
$('tlCanvas').addEventListener('mouseleave', () => ($('tlTip').hidden = true));
$('tlCanvas').addEventListener('click', (e) => {
  const b = barAt(e);
  if (b) openDrawer(b.s.id);
});

// ── drawer (one agent up close) ──────────────────────────────────────────────

async function openDrawer(id) {
  if (state.selected !== id) {
    state.selected = id;
    state.detail = null;
    state.detailVersion = -1;
    state.allSteps = false;
  }
  $('drawer').hidden = false;
  renderLanes();
  await loadDetail(true);
  setupTalk();
}

function closeDrawer() {
  $('drawer').hidden = true;
  state.selected = null;
  renderLanes();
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
  if (!d || $('drawer').hidden) return;
  const now = Date.now();
  const sum = summaryOf(d.id) || d;
  const a = agentOf(d.agent);
  const t = telOf(d.id);
  $('drawer').style.setProperty('--agent', a.color);
  $('dEyebrow').innerHTML = `<span class="agent">${esc(a.label)}</span>${d.cwd ? ` · <a data-vscode="${esc(d.cwd)}">${esc(basename(d.cwd))}</a>` : ''}${d.model ? ' · ' + esc(d.model) : ''} · <span class="chip ${sum.status.key}">${esc(sum.status.key === 'attention' ? 'needs you' : sum.status.label)}</span>`;
  const turnEvents = d.events.filter((e) => e.ts >= (d.turnStartedAt || 0) - 1000);
  const task = [...turnEvents].reverse().find((e) => e.kind === 'user');
  $('dTitle').textContent = task ? task.text : sum.title;

  const est = estimateFor(sum, now);
  const ro = (label, value, cls = '', sub = '') => `<div class="ro ${cls}"><span>${label}</span><b>${value}</b>${sub ? `<small>${sub}</small>` : ''}</div>`;
  let html = '';
  if (est) {
    html += ro('elapsed', clockDur(est.elapsed), 'hot');
    html +=
      sum.status.key === 'attention'
        ? ro('remaining', 'HOLD', 'warn', 'waiting on you')
        : est.mid
          ? ro('remaining', '~' + clockDur(Math.max(0, est.mid - est.elapsed)), '', `likely ${dur(est.low)}–${dur(est.high)} total`)
          : ro('remaining', '--:--', '', est.overdue ? 'longer than usual' : 'calibrating');
  } else {
    html += ro('last task', clockDur(d.lastTurnMs)) + ro('turns', d.turns);
  }
  html += ro('tokens today', num(t ? t.tokensToday : 0), '', `${num(d.tokens.input + d.tokens.output)} fresh · ${num(d.tokens.cached)} cached total`);
  html += ro('cpu', t && t.running ? t.cpu.toFixed(1) + '%' : '—', '', t && t.running ? `${t.procs} processes` : 'not running');
  html += ro('memory', t && t.running ? mb(t.mem) : '—');
  $('dReadouts').innerHTML = html;

  // Steps of the current task.
  const items = turnEvents.filter((e) => e.kind === 'tool' || e.kind === 'assistant');
  const VISIBLE = 18;
  const hidden = state.allSteps ? 0 : Math.max(0, items.length - VISIBLE);
  let steps = hidden ? `<li class="more"><button class="txt" data-allsteps>${hidden} earlier steps</button></li>` : '';
  for (const e of items.slice(hidden)) {
    if (e.kind === 'assistant') {
      steps += `<li class="say">${esc(e.text)}</li>`;
      continue;
    }
    const st = e.status === 'running' ? 'running' : e.status === 'error' ? 'error' : 'done';
    const took = st === 'running' ? dur(now - e.ts) || 'now' : st === 'error' ? 'failed' : e.endedAt && e.endedAt - e.ts >= 2000 ? dur(e.endedAt - e.ts) : '';
    steps += `<li class="step ${st}" title="${esc(e.tool + ': ' + e.text)}"><span class="t">${hhmm(e.ts)}</span><span class="p"></span><span class="l">${esc(e.label || e.tool + ' ' + e.text)}</span><span class="d">${took}</span></li>`;
  }
  $('dSteps').innerHTML = steps || '<li class="say">no steps yet</li>';

  $('dFiles').innerHTML =
    d.files
      .filter((f) => f.edits)
      .slice(0, 14)
      .map((f) => `<li data-vscode="${esc(f.path)}"><span>${esc(basename(f.path))}</span><small>${f.edits} edit${f.edits > 1 ? 's' : ''} · ${ago(f.last, now)}</small></li>`)
      .join('') || '<li><small>no files changed</small></li>';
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
  $('talkInput').placeholder = t.can ? `message ${agentOf(d.agent).label}… (enter to send)` : `${agentOf(d.agent).label} can only be messaged from its own app`;
  renderTalk();
}

function renderTalk() {
  const d = state.detail;
  if (!d) return;
  const t = talkFor(d.id);
  const replies = t.bgSince ? d.events.filter((e) => e.kind === 'assistant' && e.ts >= t.bgSince - 1000).map((e) => ({ kind: 'agent', text: e.text })) : [];
  $('talkLog').innerHTML = [...t.entries, ...replies]
    .map((e) => {
      if (e.kind === 'you') return `<div class="msg you"><span>you</span>${esc(e.text)}</div>`;
      if (e.kind === 'agent') return `<div class="msg agent"><span>${esc(agentOf(d.agent).label)}</span>${esc(e.text)}</div>`;
      if (e.kind === 'tools') return `<div class="msg sys">· ${e.n} action${e.n > 1 ? 's' : ''}</div>`;
      if (e.kind === 'note') return `<div class="msg sys">${esc(e.text)}</div>`;
      return `<div class="msg err">${esc(e.text)}</div>`;
    })
    .join('');
  $('talkLog').scrollTop = $('talkLog').scrollHeight;
  $('talkSend').textContent = t.busy ? 'stop' : 'send';
  $('talkSend').classList.toggle('busy', t.busy);
  const sum = summaryOf(d.id);
  const busyElsewhere = sum && ['working', 'attention'].includes(sum.status.key) && !t.busy;
  $('talkSend').disabled = !t.can || (busyElsewhere && !t.busy);
  $('talkNote').textContent = !t.can ? '' : t.busy ? 'receiving…' : busyElsewhere ? 'busy right now — send once it finishes' : sum && sum.live ? 'open in another window — your message runs as a separate copy' : '';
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
  } else if (ev.kind === 'forked') t.entries.push({ kind: 'note', text: 'open elsewhere, so this runs as a separate copy' });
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

// ── summon ───────────────────────────────────────────────────────────────────

async function openSummon() {
  $('summon').hidden = false;
  $('sumStatus').textContent = 'looking for apps…';
  const info = await window.watch.launchInfo();
  state.launch = info;
  fillFolderSelect($('sumFolder'), state.detail && state.detail.cwd);
  fillFolderSelect($('convFolder'), state.detail && state.detail.cwd);
  $('sumStart').disabled = !info.claude;
  $('sumInteractive').disabled = !info.claude;
  renderConv();
  renderAutoTasksNote();
  $('appList').innerHTML =
    info.apps.map((a) => `<div class="app"><span>${esc(a.name)}</span><span><button class="txt" data-app="${esc(a.appId)}">open</button> &nbsp; <button class="txt" data-app="${esc(a.appId)}" data-min="1">background</button></span></div>`).join('') ||
    '<p class="note">No ChatGPT, Codex or Claude desktop apps found.</p>';
  $('sumStatus').textContent = info.claude ? '' : 'Claude Code CLI not found.';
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
  if (!on) {
    $('autoTasksNote').innerHTML = 'New VS Code windows can only start Claude by themselves if VS Code allows automatic tasks (<code>task.allowAutomaticTasks</code>). <button class="txt" id="allowAutoTasks">allow it</button>';
  }
}

async function summonStatus(promise, okText) {
  $('sumStatus').textContent = 'working…';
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
  if (appBtn) summonStatus(window.watch.launchApp(appBtn.dataset.app, !!appBtn.dataset.min), 'opening…');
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
  $('convHint').textContent = 'starting…';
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
    return `agent ${r.shortId} is running in the background — it appears in the lanes in a moment.`;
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
    .map(([k, a]) => `<label class="check"><input type="checkbox" data-agent-toggle="${k}" ${s.agents[k] !== false ? 'checked' : ''}/> <span style="color:${a.color}">●</span> ${a.label}</label>`)
    .join('');
  $('folderList').innerHTML = s.folders.map((f, i) => `<div class="folder"><span>${esc(f)}</span><button class="txt" data-remove-folder="${i}">remove</button></div>`).join('');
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
  const t = e.target.closest('[data-open],[data-vscode],[data-lanes],[data-zoom],[data-allsteps]');
  if (!t) return;
  if (t.dataset.open) return openDrawer(t.dataset.open);
  if (t.dataset.vscode) return window.watch.openInVSCode(t.dataset.vscode);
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
$('drawerClose').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  for (const id of ['settings', 'summon', 'diff']) if (!$(id).hidden) return ($(id).hidden = true);
  if (!$('drawer').hidden) closeDrawer();
});

$('winPin').addEventListener('click', async () => $('winPin').classList.toggle('on', await window.watch.windowControl('pin')));
$('winMin').addEventListener('click', () => window.watch.windowControl('minimize'));
$('winMax').addEventListener('click', () => window.watch.windowControl('maximize'));
$('winClose').addEventListener('click', () => window.watch.windowControl('close'));

function onSnapshot(snap) {
  state.snap = snap;
  renderBar();
  renderLanes();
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
  renderBar();
  renderLanes();
});
window.watch.onAgentEvent(onAgentEvent);
window.watch.onSelect((id) => openDrawer(id));

// Timers in the drawer and lanes tick every second.
setInterval(() => {
  if (window.getSelection().toString()) return;
  if (state.selected) renderDrawer();
}, 1000);

window.watch.state().then(onSnapshot);
timelineLoop();
window.addEventListener('resize', drawTimeline);

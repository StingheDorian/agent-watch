const AGENTS = {
  claude: { label: 'Claude Code', color: 'var(--claude)' },
  codex: { label: 'Codex', color: 'var(--codex)' },
  ollama: { label: 'Ollama', color: 'var(--ollama)' },
  copilot: { label: 'Copilot', color: 'var(--copilot)' },
  folders: { label: 'Folders', color: 'var(--folders)' },
};
const ACTIVE = ['attention', 'working', 'finished'];
const GROUP_MIN = 3; // consecutive actions folded into one line

const state = {
  snap: { sessions: [], counts: {} },
  selected: null,
  detail: null,
  detailVersion: -1,
  shellFor: null,
  tab: 'timeline',
  search: '',
  activeOnly: false,
  hiddenAgents: new Set(),
  open: new Set(),
  showHistory: false,
  allSteps: false,
  settings: null,
};

const $ = (id) => document.getElementById(id);

// ---- helpers ----------------------------------------------------------------

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function ago(ts, now = Date.now()) {
  if (!ts) return '';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 10) return 'now';
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function dur(ms) {
  if (!ms || ms < 0) return '';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function num(n) {
  if (!n) return '0';
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'k';
  return String(n);
}

function clock(ts) {
  const d = new Date(ts);
  if (new Date().toDateString() === d.toDateString()) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function agentColor(a) {
  return (AGENTS[a] || {}).color || 'var(--folders)';
}

function basename(p) {
  return String(p).split(/[\\/]/).filter(Boolean).pop() || p;
}

function dirname(p) {
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  return i < 0 ? '' : p.slice(0, i);
}

function summaryOf(id) {
  return state.snap.sessions.find((s) => s.id === id);
}

// Rough measure of how busy a session is right now, for the orb's motion.
function energy(d, now = Date.now()) {
  if (!d) return 0;
  let n = 0;
  for (let i = d.events.length - 1; i >= 0 && now - d.events[i].ts < 90_000; i--) n++;
  return Math.min(1, n / 14);
}

// ---- top --------------------------------------------------------------------

function renderTop() {
  const c = state.snap.counts || {};
  const parts = [];
  if (c.attention) parts.push(`<b>${c.attention}</b> waiting on you`);
  if (c.working) parts.push(`<b>${c.working}</b> working`);
  if (c.finished) parts.push(`<b>${c.finished}</b> finished`);
  $('summary').innerHTML = parts.length ? parts.join('<span class="sep">·</span>') : 'all systems idle';
  Backdrop.setMood(overallMode());

  const present = new Set(state.snap.sessions.map((s) => s.agent));
  const agents = Object.entries(AGENTS).filter(([k]) => present.has(k));
  $('filters').innerHTML =
    `<button class="filter ${state.activeOnly ? '' : 'on'}" data-scope="all">all</button>` +
    `<button class="filter ${state.activeOnly ? 'on' : ''}" data-scope="active">active</button>` +
    (agents.length > 1
      ? agents
          .map(
            ([k, a]) =>
              `<button class="filter ${state.hiddenAgents.has(k) ? '' : 'on'}" data-agent="${k}"><span class="sw" style="background:${a.color}"></span>${a.label.toLowerCase()}</button>`
          )
          .join('')
      : '');
}

function overallMode() {
  const c = state.snap.counts || {};
  return c.attention ? 'attention' : c.working ? 'working' : c.finished ? 'finished' : 'idle';
}

// ---- session list -----------------------------------------------------------

function visibleSessions() {
  const q = state.search.toLowerCase();
  return state.snap.sessions.filter((s) => {
    if (state.hiddenAgents.has(s.agent)) return false;
    if (state.activeOnly && !ACTIVE.includes(s.status.key)) return false;
    if (q && !`${s.title} ${s.project} ${s.cwd} ${s.model} ${s.agent}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderList() {
  const now = Date.now();
  const list = visibleSessions();
  const groups = [
    ['now', list.filter((s) => ACTIVE.includes(s.status.key))],
    ['earlier', list.filter((s) => !ACTIVE.includes(s.status.key))],
  ];
  let html = '';
  for (const [label, items] of groups) {
    if (!items.length) continue;
    html += `<div class="group">${label}</div>`;
    for (const s of items) {
      const a = AGENTS[s.agent] || { label: s.agent };
      const active = ACTIVE.includes(s.status.key);
      const stateWord = s.status.key === 'attention' ? 'needs you' : s.status.key === 'working' ? 'working' : '';
      html += `
        <button class="row ${s.status.key} ${active ? 'active' : ''} ${s.id === state.selected ? 'sel' : ''}" data-id="${esc(s.id)}" style="--agent:${agentColor(s.agent)}">
          <span class="dot ${s.status.key}"></span>
          <span>
            <span class="row-title" title="${esc(s.title)}">${esc(s.title)}</span>
            <span class="row-meta"><span class="agent">${esc(a.label.toLowerCase())}</span>${s.project ? ' · ' + esc(s.project) : ''} · ${stateWord ? `<span class="state">${stateWord}</span>` : ago(s.lastActivity, now)}</span>
          </span>
        </button>`;
    }
  }
  $('sessionList').innerHTML = html || `<div class="group">nothing here</div>`;
}

// ---- detail -----------------------------------------------------------------

let detachOrb = null;

async function loadDetail(force = false) {
  if (!state.selected) return renderDetail();
  const sum = summaryOf(state.selected);
  if (!force && sum && sum.version === state.detailVersion) return renderDetail();
  const d = await window.watch.detail(state.selected);
  state.detail = d;
  state.detailVersion = d ? d.version : -1;
  renderDetail();
}

// The shell (including the orb canvas) is built once per selection; the 1s
// refresh only rewrites the text inside it so the animation never restarts.
function buildShell() {
  const el = $('detail');
  if (detachOrb) detachOrb.detach();
  detachOrb = null;
  const d = state.detail;
  state.shellFor = d ? d.id : null;
  state.fed = null;

  if (!d) {
    el.innerHTML = `<div class="blank"><div><canvas id="blankOrb"></canvas><p>${state.snap.sessions.length ? 'choose a session' : 'listening for agents…'}</p></div></div>`;
    detachOrb = Orb.attach($('blankOrb'), () => ({ mode: overallMode(), energy: 0.2 }));
    return;
  }
  el.style.setProperty('--agent', agentColor(d.agent));
  el.innerHTML = `
    <div class="inner">
      <section class="hero frame">
        <span class="frame-label">current task</span>
        <canvas class="orb" id="orb"></canvas>
        <div id="heroText"></div>
      </section>
      <section class="talk frame">
        <span class="frame-label">transmit</span>
        <div id="talkLog" class="talk-log"></div>
        <form id="talkForm" class="talk-form" autocomplete="off">
          <textarea id="talkInput" rows="1" spellcheck="false"></textarea>
          <button type="submit" id="talkSend" class="send">send</button>
        </form>
        <p id="talkNote" class="talk-note"></p>
      </section>
      <section class="steps frame">
        <span class="frame-label">steps</span>
        <div id="steps"></div>
      </section>
      <button class="ghost history-toggle" data-history>full history</button>
      <div id="history" hidden>
        <nav class="tabs" id="tabs"></nav>
        <div id="tabBody"></div>
      </div>
    </div>`;
  detachOrb = Orb.attach($('orb'), () => {
    const sum = summaryOf(state.shellFor);
    const mode = sum ? sum.status.key : 'idle';
    const det = state.detail;
    const mass = det ? det.events.filter((e) => e.kind === 'tool' && e.ts >= det.turnStartedAt - 1000).length : 0;
    return { mode, energy: energy(det), mass, progress: det ? ringFor(det, mode, Date.now()) : null };
  });
  setupTalk(d);
}

// ---- feeding ----------------------------------------------------------------

// Each new step the agent takes sends an ink droplet from that step into the
// orb. The first render only records the count, so history isn't replayed.
function feedOrb(d) {
  const count = d.events.filter((e) => e.kind === 'tool').length;
  if (state.fed == null || state.fed.id !== d.id) {
    state.fed = { id: d.id, count };
    return;
  }
  const fresh = Math.min(5, count - state.fed.count);
  state.fed.count = count;
  if (fresh <= 0 || !detachOrb || !detachOrb.center) return;
  const rows = document.querySelectorAll('#steps .step');
  const from = rows.length ? rows[rows.length - 1].getBoundingClientRect() : $('steps').getBoundingClientRect();
  const orb = detachOrb;
  for (let i = 0; i < fresh; i++) {
    setTimeout(() => {
      Backdrop.feed(from.left + 70 + Math.random() * 120, from.top + from.height / 2, orb.center, () => orb.feed(0.07));
    }, i * 220);
  }
}

// ---- talking to the agent -----------------------------------------------------

async function setupTalk(d) {
  const t = talkFor(d.id);
  const can = await window.watch.canTalk(d.agent);
  if (state.shellFor !== d.id) return;
  const a = AGENTS[d.agent] || { label: d.agent };
  t.can = can;
  $('talkInput').disabled = !can;
  $('talkSend').disabled = !can;
  $('talkInput').placeholder = can ? `message ${a.label}…   (enter to send, shift+enter for a new line)` : `${a.label} can only be messaged from its own app`;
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
  $('talkInput').addEventListener('input', (e) => {
    e.target.style.height = 'auto';
    e.target.style.height = Math.min(160, e.target.scrollHeight) + 'px';
  });
  renderTalk();
}

function alertTalk(err) {
  const d = state.detail;
  if (!d) return;
  talkFor(d.id).entries.push({ kind: 'error', text: String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') });
  renderTalk();
}

function talkFor(id) {
  state.talk = state.talk || new Map();
  if (!state.talk.has(id)) state.talk.set(id, { entries: [], busy: false, can: false });
  return state.talk.get(id);
}

async function sendTalk() {
  const d = state.detail;
  if (!d) return;
  const input = $('talkInput');
  const t = talkFor(d.id);
  if (t.busy) return window.watch.stopAgent(d.id);
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  input.style.height = 'auto';
  try {
    await window.watch.sendToAgent({ sessionId: d.id, text });
  } catch (err) {
    t.entries.push({ kind: 'error', text: String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') });
    renderTalk();
  }
}

function onAgentEvent(ev) {
  state.alias = state.alias || new Map();
  if ((ev.kind === 'started' || ev.kind === 'forked') && ev.newSessionId) {
    state.alias.set(ev.sessionId, ev.newSessionId);
    if (ev.kind === 'started') {
      // Carry the opening exchange over to the real session and jump to it.
      const opening = talkFor(ev.sessionId);
      state.talk.set(ev.newSessionId, opening);
      if (state.pendingConv === ev.sessionId) {
        state.pendingConv = null;
        setView('focus');
        select(ev.newSessionId);
      }
      return;
    }
  }
  const sid = state.alias.get(ev.sessionId) || ev.sessionId;
  const t = talkFor(sid);
  if (ev.kind === 'sent') {
    t.busy = true;
    if (ev.background) t.bgSince = ev.ts;
    t.entries.push({ kind: 'you', text: ev.text, ts: ev.ts });
  } else if (ev.kind === 'reply') {
    t.entries.push({ kind: 'agent', text: ev.text });
  } else if (ev.kind === 'tool') {
    const lastE = t.entries[t.entries.length - 1];
    if (lastE && lastE.kind === 'tools') lastE.n++;
    else t.entries.push({ kind: 'tools', n: 1 });
  } else if (ev.kind === 'forked') {
    t.forked = ev.newSessionId;
    t.entries.push({ kind: 'note', text: 'session is open elsewhere, so this runs as a copy — it will appear in the list' });
  } else if (ev.kind === 'error') {
    t.entries.push({ kind: 'error', text: ev.text });
  } else if (ev.kind === 'closed') {
    t.busy = false;
    if (ev.code && ev.text) t.entries.push({ kind: 'error', text: ev.text });
  }
  if (t.entries.length > 40) t.entries.splice(0, t.entries.length - 40);
  if (state.detail && state.detail.id === sid) renderTalk();
  if (ev.kind === 'closed' && state.pendingConv === ev.sessionId) {
    // Ended before a conversation id ever arrived: report it in the panel.
    state.pendingConv = null;
    $('convHint').textContent = ev.text || 'It stopped before replying.';
  }
}

function renderTalk() {
  const d = state.detail;
  if (!d || !$('talkLog')) return;
  const t = talkFor(d.id);
  // Background agents reply through their log, not a stream: show what they
  // said since the last message sent from here.
  const replies = t.bgSince ? d.events.filter((e) => e.kind === 'assistant' && e.ts >= t.bgSince - 1000).map((e) => ({ kind: 'agent', text: e.text })) : [];
  $('talkLog').innerHTML = [...t.entries, ...replies]
    .map((e) => {
      if (e.kind === 'you') return `<div class="msg you"><span>you</span>${esc(e.text)}</div>`;
      if (e.kind === 'agent') return `<div class="msg agent"><span>agent</span>${esc(e.text)}</div>`;
      if (e.kind === 'tools') return `<div class="msg sys">· ${e.n} ${e.n === 1 ? 'action' : 'actions'}</div>`;
      if (e.kind === 'note') return `<div class="msg sys">${esc(e.text)}</div>`;
      return `<div class="msg err">${esc(e.text)}</div>`;
    })
    .join('');
  $('talkLog').hidden = !t.entries.length && !replies.length;
  $('talkSend').textContent = t.busy ? 'stop' : 'send';
  $('talkSend').classList.toggle('busy', t.busy);
  const sum = summaryOf(d.id);
  const busyElsewhere = sum && (sum.status.key === 'working' || sum.status.key === 'attention') && !t.busy;
  $('talkNote').textContent = !t.can
    ? ''
    : t.busy
      ? 'receiving…'
      : sum && sum.live && sum.live.kind === 'background'
        ? sum.live.status === 'busy'
          ? 'background agent is working — send when it goes idle'
          : 'background agent · your message resumes it in the background'
        : busyElsewhere
        ? 'busy in another window — send once it finishes'
        : sum && sum.live
          ? `open in another window · message goes into this existing conversation · mode: ${d.permissionMode || 'auto'}`
          : `mode: ${d.permissionMode || 'auto'} · same permissions as the session`;
  $('talkSend').disabled = !t.can || (busyElsewhere && !t.busy);
  $('talkLog').scrollTop = $('talkLog').scrollHeight;
}

// ---- time estimate ----------------------------------------------------------

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  return sorted[lo] + (sorted[Math.min(lo + 1, sorted.length - 1)] - sorted[lo]) * (i - lo);
}

// Estimates the current task's total length. Prefers the agent's own plan
// (steps done so far); otherwise asks history: of past tasks that ran at least
// this long, when did they finish?
function estimate(d, now = Date.now()) {
  if (!d.turnActive) return { done: true, total: d.lastTurnMs };
  const elapsed = Math.max(0, now - d.turnStartedAt);
  const plan = currentPlan(d);
  if (plan && plan.steps.length >= 2) {
    const done = plan.steps.filter((s) => s.status === 'completed').length;
    if (done >= 1 && done < plan.steps.length) {
      const total = (elapsed * plan.steps.length) / done;
      return { elapsed, low: Math.max(elapsed, total * 0.75), mid: total, high: total * 1.4, source: 'plan', done, of: plan.steps.length };
    }
  }
  const pool = d.durationPool || [];
  const longer = pool.filter((x) => x > elapsed);
  if (pool.length >= 8 && longer.length >= 4) {
    return { elapsed, low: quantile(longer, 0.25), mid: quantile(longer, 0.5), high: quantile(longer, 0.85), source: 'history' };
  }
  return { elapsed, overdue: pool.length >= 8, source: 'none' };
}

function currentPlan(d) {
  return d.plan && d.plan.at >= d.turnStartedAt - 1000 ? d.plan : null;
}

// What the ring around the orb shows: the full circle is the upper estimate.
function ringFor(d, mode, now) {
  const e = estimate(d, now);
  if (e.done) return { done: mode === 'finished' };
  if (!e.high) return { spin: true };
  return { frac: e.elapsed / e.high, mid: e.mid / e.high, low: e.low / e.high };
}

// 04:52 or 1:04:52
function digital(ms) {
  if (!ms || ms < 0) return '00:00';
  const s = Math.round(ms / 1000);
  const p = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return h ? `${h}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`;
}

// "8–12m" or "40–90s"
function span(a, b) {
  if (b < 60000) return `${Math.max(1, Math.round(a / 1000))}–${Math.round(b / 1000)}s`;
  const lo = Math.max(1, Math.round(a / 60000));
  const hi = Math.max(lo, Math.round(b / 60000));
  return lo === hi ? `~${lo}m` : `${lo}–${hi}m`;
}

// ---- focus view -------------------------------------------------------------

function renderDetail() {
  const d = state.detail;
  if ((d ? d.id : null) !== state.shellFor || !$('detail').firstElementChild) buildShell();
  if (!d) return;

  const now = Date.now();
  const sum = summaryOf(d.id) || d;
  const a = AGENTS[d.agent] || { label: d.agent };
  const st = sum.status;
  const turnEvents = d.events.filter((e) => e.ts >= d.turnStartedAt - 1000);
  const task = [...turnEvents].reverse().find((e) => e.kind === 'user');
  const est = estimate(d, now);

  const tagText = { working: 'working', attention: 'needs you', finished: 'complete', stalled: 'no signal', idle: 'standby' }[st.key];
  const ro = (label, value, hot) => `<div class="ro ${hot ? 'hot' : ''}"><span>${label}</span><b>${value}</b></div>`;
  let readouts;
  let sub = '';
  if (est.done) {
    readouts = ro('duration', digital(est.total)) + ro('steps', String(turnEvents.filter((e) => e.kind === 'tool').length).padStart(2, '0'));
  } else {
    readouts = ro('elapsed', digital(est.elapsed), true);
    if (st.key === 'attention') {
      readouts += ro('remaining', 'HOLD');
      sub = d.cwd ? `check for a prompt in ${esc(a.label)} — <a data-vscode="${esc(d.cwd)}">open vs code</a>` : `check for a prompt in ${esc(a.label)}`;
    } else if (est.overdue) {
      readouts += ro('remaining', '--:--');
      sub = 'running longer than usual';
    } else if (est.mid) {
      readouts += ro('remaining', '~' + digital(Math.max(0, est.mid - est.elapsed))) + ro('expected total', span(est.low, est.high));
      sub = est.source === 'plan' ? `basis: plan · ${est.done}/${est.of} steps done` : 'basis: history of similar-length tasks';
    } else {
      readouts += ro('remaining', '--:--');
      sub = 'calibrating — not enough history yet';
    }
  }

  const heading = task ? task.text : sum.title;
  $('heroText').innerHTML = `
    <div class="eyebrow"><span class="agent">${esc(a.label)}</span>${d.cwd ? ` · <a data-vscode="${esc(d.cwd)}" title="Open in VS Code">${esc(basename(d.cwd))}</a>` : ''}</div>
    <h1 class="title" title="${esc(heading)}">${esc(heading)}</h1>
    <span class="tag ${st.key}">${tagText}</span>
    <div class="readouts">${readouts}</div>
    ${sub ? `<p class="estimate ${st.key === 'attention' ? 'nudge' : ''}">${sub}</p>` : ''}
    ${
      sum.live && sum.live.kind === 'background'
        ? `<p class="bg-actions"><span>background agent ${esc(sum.live.shortId || '')}</span><button class="ghost" data-attach>attach in vs code</button><button class="ghost" data-stopbg>stop agent</button></p>`
        : ''
    }`;

  $('steps').innerHTML = renderSteps(d, turnEvents, now, st.key);
  feedOrb(d);
  if (document.activeElement !== $('talkInput')) renderTalk();

  $('history').hidden = !state.showHistory;
  $('detail').querySelector('[data-history]').textContent = state.showHistory ? 'hide history' : 'full history';
  if (state.showHistory) {
    $('tabs').innerHTML = [
      ['timeline', 'Timeline', d.events.length],
      ['files', 'Files', d.files.length],
      ['tools', 'Tools', Object.keys(d.toolCounts).length],
    ]
      .map(([k, label, n]) => `<button class="tab ${state.tab === k ? 'on' : ''}" data-tab="${k}">${label}<sup>${n}</sup></button>`)
      .join('');
    $('tabBody').innerHTML = state.tab === 'files' ? renderFiles(d) : state.tab === 'tools' ? renderTools(d) : renderTimeline(d, now);
  }
}

const VISIBLE_STEPS = 10;

// Only the current task: the agent's plan (if it made one), then its steps,
// with what it said along the way as quiet narration.
function renderSteps(d, events, now, mode) {
  const plan = currentPlan(d);
  let html = '';
  if (plan && plan.steps.length) {
    html += `<div class="plan">${plan.steps.map((s) => `<div class="pstep ${esc(s.status)}"><span class="pip"></span>${esc(s.text)}</div>`).join('')}</div>`;
  }

  const items = events.filter((e) => e.kind === 'tool' || e.kind === 'assistant' || e.kind === 'system');
  if (!items.length) return html + `<p class="quiet">${mode === 'working' ? 'thinking…' : 'no steps yet'}</p>`;

  const hidden = state.allSteps ? 0 : Math.max(0, items.length - VISIBLE_STEPS);
  html += '<ol class="slist">';
  if (hidden) html += `<li class="more"><button class="ghost" data-allsteps>${hidden} earlier ${hidden === 1 ? 'step' : 'steps'}</button></li>`;
  let n = items.slice(0, hidden).filter((e) => e.kind === 'tool').length;
  for (const e of items.slice(hidden)) {
    if (e.kind !== 'tool') {
      html += `<li class="say">${esc(e.text)}</li>`;
      continue;
    }
    const status = e.status === 'running' ? 'running' : e.status === 'error' ? 'error' : 'done';
    const took =
      status === 'running' ? dur(now - e.ts) || 'now' : status === 'error' ? 'failed' : e.endedAt && e.endedAt - e.ts >= 2000 ? dur(e.endedAt - e.ts) : '';
    n++;
    html += `<li class="step ${status}" title="${esc(e.tool + ': ' + e.text)}">
      <span class="idx">${String(n).padStart(2, '0')}</span>
      <span class="pip"></span>
      <span class="label">${esc(e.label || `${e.tool} ${e.text}`)}</span>
      <span class="took">${took}</span>
    </li>`;
  }
  return html + '</ol>';
}

// ---- timeline ---------------------------------------------------------------

function renderTimeline(d, now) {
  if (!d.events.length) return `<p class="quiet">nothing yet</p>`;

  // Fold runs of finished actions into one line; keep conversation visible.
  const blocks = [];
  let run = [];
  const flush = () => {
    if (run.length >= GROUP_MIN) blocks.push({ group: run });
    else for (const e of run) blocks.push(e);
    run = [];
  };
  d.events.forEach((e, i) => {
    const item = { ...e, key: `${d.id}:${i}:${e.ts}` };
    if (e.kind === 'tool' && e.status !== 'running') run.push(item);
    else {
      flush();
      blocks.push(item);
    }
  });
  flush();

  return `<ol class="tl">${blocks
    .reverse()
    .map((b) => (b.group ? groupItem(b.group, now) : item(b, now)))
    .join('')}</ol>`;
}

function item(e, now, nested = false) {
  if (e.kind === 'tool') {
    const cls = `act ${e.status === 'running' ? 'running' : ''} ${e.status === 'error' ? 'error' : ''}`;
    const note =
      e.status === 'running' ? dur(now - e.ts) || 'now' : e.status === 'error' ? 'failed' : e.endedAt && e.endedAt - e.ts > 3000 ? dur(e.endedAt - e.ts) : '';
    return `
      <li class="it ${cls} ${state.open.has(e.key) ? 'open' : ''}" data-ev="${esc(e.key)}">
        ${nested ? '' : `<time>${clock(e.ts)}</time><span class="pt"></span>`}
        <div class="body">
          <div class="txt"><span class="name">${esc(e.tool.toLowerCase())}</span>${linkFiles(e.text, e.files)}</div>
          ${e.output ? `<div class="out">${esc(e.output)}</div>` : ''}
        </div>
        <span class="side-note">${note}</span>
      </li>`;
  }
  return `
    <li class="it ${e.kind} ${state.open.has(e.key) ? 'open' : ''}" data-ev="${esc(e.key)}">
      <time>${clock(e.ts)}</time><span class="pt"></span>
      <div class="body"><div class="txt">${esc(e.text)}</div></div>
      <span></span>
    </li>`;
}

function groupItem(events, now) {
  const key = 'g:' + events[0].key;
  const counts = {};
  for (const e of events) counts[e.tool.toLowerCase()] = (counts[e.tool.toLowerCase()] || 0) + 1;
  const mix = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([t, n]) => `${t}${n > 1 ? ' ×' + n : ''}`)
    .join(', ');
  const failed = events.filter((e) => e.status === 'error').length;
  const last = events[events.length - 1];
  return `
    <li class="it group ${failed ? 'error' : ''} ${state.open.has(key) ? 'open' : ''}" data-ev="${esc(key)}">
      <time>${clock(last.ts)}</time><span class="pt"></span>
      <div class="body"><div class="txt"><em>${events.length} actions</em> — ${esc(mix)}${failed ? ` · ${failed} failed` : ''}<span class="chev">›</span></div></div>
      <span class="side-note">${dur(last.ts - events[0].ts)}</span>
      <ol class="nest">${events
        .slice()
        .reverse()
        .map((e) => item(e, now, true))
        .join('')}</ol>
    </li>`;
}

function linkFiles(text, files) {
  let html = esc(text);
  for (const f of files || []) {
    const p = esc(f);
    if (p && html.includes(p)) html = html.split(p).join(`<span class="file" data-vscode="${p}">${p}</span>`);
  }
  return html;
}

// ---- files & tools ----------------------------------------------------------

function renderFiles(d) {
  if (!d.files.length) return `<p class="quiet">no files touched yet</p>`;
  return `<ul class="flist">${d.files
    .map((f) => {
      const marks =
        '<i></i>'.repeat(Math.min(f.edits, 8)) + (f.edits > 8 ? `+${f.edits - 8}` : '') + '<i class="r"></i>'.repeat(f.edits ? 0 : Math.min(f.reads, 3));
      return `<li class="fi" data-vscode="${esc(f.path)}" title="Open in VS Code">
        <span><span class="fname">${esc(basename(f.path))}</span><span class="fdir">${esc(dirname(f.path))}</span></span>
        <span class="fmarks">${marks}<span style="margin-left:8px">${ago(f.last)}</span><button class="ghost reveal" data-reveal="${esc(f.path)}">show</button></span>
      </li>`;
    })
    .join('')}</ul>`;
}

function renderTools(d) {
  const entries = Object.entries(d.toolCounts).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return `<p class="quiet">no actions yet</p>`;
  const max = entries[0][1];
  return `<div class="bars">${entries
    .map(
      ([name, n]) => `<div class="bar">
        <span class="n" title="${esc(name)}">${esc(name.toLowerCase())}</span>
        <span class="track"><span class="fill" style="display:block;width:${(n / max) * 100}%"></span></span>
        <span class="v">${n}</span>
      </div>`
    )
    .join('')}</div>`;
}

// ---- summon -----------------------------------------------------------------

async function openSummon() {
  $('summon').hidden = false;
  $('sumStatus').textContent = 'looking for apps…';
  const info = await window.watch.launchInfo();
  state.launch = info;
  const folders = info.folders.length ? info.folders : [];
  const current = state.detail && state.detail.cwd;
  $('sumFolder').innerHTML = folders.map((f) => `<option value="${esc(f)}" ${f === current ? 'selected' : ''}>${esc(f)}</option>`).join('') || '<option value="">— browse for a folder —</option>';
  $('convFolder').innerHTML = $('sumFolder').innerHTML;
  renderConv();
  $('sumStart').disabled = !info.claude;
  $('sumInteractive').disabled = !info.claude;
  renderAutoTasksNote();
  $('appList').innerHTML = info.apps.length
    ? info.apps
        .map(
          (a) => `<div class="app">
            <span>${esc(a.name)}</span>
            <button class="ghost" data-app="${esc(a.appId)}">open</button>
            <button class="ghost" data-app="${esc(a.appId)}" data-min="1">background</button>
          </div>`
        )
        .join('')
    : '<p class="hint">No ChatGPT, Codex or Claude desktop apps found.</p>';
  $('sumStatus').textContent = info.claude ? '' : 'Claude Code CLI not found — agents can’t be started from here.';
}

function renderAutoTasksNote() {
  const on = state.launch && state.launch.autoTasks;
  const note = $('autoTasksNote');
  note.hidden = on;
  if (!on) {
    note.innerHTML =
      'New VS Code windows can only start Claude by themselves if VS Code allows automatic tasks ' +
      '(<code>task.allowAutomaticTasks</code> in your VS Code user settings — it only ever runs in folders you trust). ' +
      '<button class="ghost" id="allowAutoTasks">allow it</button>';
  }
}

async function summonStatus(promise, okText) {
  $('sumStatus').textContent = 'working…';
  try {
    const r = await promise;
    $('sumStatus').textContent = typeof okText === 'function' ? okText(r) : okText;
  } catch (err) {
    $('sumStatus').textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }
}

$('summonBtn').addEventListener('click', openSummon);
$('summonClose').addEventListener('click', () => ($('summon').hidden = true));
$('summon').addEventListener('click', async (e) => {
  if (e.target.id === 'summon') $('summon').hidden = true;
  const pickAgent = e.target.closest('[data-pick-agent]');
  const pickKind = e.target.closest('[data-pick-kind]');
  if (pickAgent || pickKind) {
    if (pickAgent) state.conv.agent = pickAgent.dataset.pickAgent;
    if (pickKind) state.conv.kind = pickKind.dataset.pickKind;
    return renderConv();
  }
  const appBtn = e.target.closest('[data-app]');
  if (appBtn) {
    const name = appBtn.closest('.app').firstElementChild.textContent;
    summonStatus(window.watch.launchApp(appBtn.dataset.app, !!appBtn.dataset.min), `${name} ${appBtn.dataset.min ? 'opening in the background' : 'opening'}…`);
  }
  if (e.target.id === 'allowAutoTasks') {
    state.launch.autoTasks = await window.watch.setAutoTasks(true);
    renderAutoTasksNote();
    $('sumStatus').textContent = state.launch.autoTasks ? 'VS Code will now start Claude in new windows (a backup of your settings was saved next to them).' : 'Could not change the VS Code setting.';
  }
});
// ---- new conversation (Claude or GPT, chat or work) ----------------------------

state.conv = { agent: 'claude', kind: 'chat' };

function renderConv() {
  const { agent, kind } = state.conv;
  for (const b of document.querySelectorAll('[data-pick-agent]')) b.classList.toggle('on', b.dataset.pickAgent === agent);
  for (const b of document.querySelectorAll('[data-pick-kind]')) b.classList.toggle('on', b.dataset.pickKind === kind);
  $('convKind').hidden = false;
  $('convFolderField').hidden = kind !== 'work';
  $('convWebRow').hidden = agent !== 'ollama' || kind !== 'work';
  const have = state.launch ? state.launch[agent] : true;
  $('convStart').disabled = !have || !!state.pendingConv;
  const who = agent === 'codex' ? 'GPT (through the ChatGPT app’s Codex, on your ChatGPT plan)' : 'Claude (on your Claude plan)';
  $('convHint').textContent = agent === 'ollama'
    ? kind === 'work' ? 'Ollama can read and edit only the selected folder. No shell commands are available.' : 'Local Ollama chat. No files or web access.'
    : !have
    ? agent === 'codex'
      ? 'The ChatGPT/Codex app’s codex tool wasn’t found.'
      : 'Claude Code CLI not found.'
    : kind === 'chat'
      ? `${who}. No access to your files or tools — just conversation. Replies stream into the hub.`
      : agent === 'codex'
        ? `${who}. Can read the folder and edit files inside it (sandboxed), nothing outside.`
        : `${who}. A real agent in that folder, auto permission mode — risky actions are blocked.`;
}

$('convStart').addEventListener('click', async () => {
  const text = $('convText').value.trim();
  if (!text) return $('convText').focus();
  const opts = { ...state.conv, allowWeb: $('convWeb').checked, cwd: $('convFolder').value, text };
  $('convStart').disabled = true;
  $('convHint').textContent = 'starting…';
  try {
    state.pendingConv = await window.watch.startConversation(opts);
    $('convText').value = '';
    $('summon').hidden = true;
  } catch (err) {
    $('convHint').textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  }
  renderConv();
});
$('convText').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('convStart').click();
});
$('convBrowse').addEventListener('click', async () => {
  const f = await window.watch.pickFolder();
  if (!f) return;
  const sel = $('convFolder');
  if (![...sel.options].some((o) => o.value === f)) sel.insertAdjacentHTML('afterbegin', `<option value="${esc(f)}">${esc(f)}</option>`);
  sel.value = f;
});

$('sumBrowse').addEventListener('click', async () => {
  const f = await window.watch.pickFolder();
  if (!f) return;
  const sel = $('sumFolder');
  if (![...sel.options].some((o) => o.value === f)) sel.insertAdjacentHTML('afterbegin', `<option value="${esc(f)}">${esc(f)}</option>`);
  sel.value = f;
});
$('sumStart').addEventListener('click', () => {
  const opts = { cwd: $('sumFolder').value, prompt: $('sumTask').value, mode: $('sumMode').value, vscode: $('sumVSCode').checked, minimize: $('sumMin').checked };
  summonStatus(window.watch.launchAgent(opts), (r) => {
    $('sumTask').value = '';
    return `agent ${r.shortId} is running in the background — it will appear in the list in a moment${opts.vscode ? ', with a VS Code window attached' : ''}.`;
  });
});
$('sumInteractive').addEventListener('click', () => {
  summonStatus(window.watch.launchVSCode({ cwd: $('sumFolder').value, minimize: $('sumMin').checked }), 'VS Code is opening with Claude in its terminal.');
});

// ---- settings ---------------------------------------------------------------

async function openSettings() {
  state.settings = await window.watch.getSettings();
  renderSettings();
  $('settings').hidden = false;
}

function renderSettings() {
  const s = state.settings;
  $('agentToggles').innerHTML = Object.entries(AGENTS)
    .map(
      ([k, a]) =>
        `<label><input type="checkbox" data-agent-toggle="${k}" ${s.agents[k] !== false ? 'checked' : ''}/> <span><span class="sw" style="display:inline-block;width:6px;height:6px;border-radius:50%;margin-right:8px;background:${a.color}"></span>${a.label}</span></label>`
    )
    .join('');
  $('folderList').innerHTML = s.folders.length
    ? s.folders.map((f, i) => `<div class="folder"><span>${esc(f)}</span><button class="ghost" data-remove-folder="${i}">remove</button></div>`).join('')
    : '';
  $('notifyAttention').checked = s.notify.attention;
  $('notifyFinished').checked = s.notify.finished;
  $('closeToTray').checked = s.closeToTray;
  $('lookback').value = String(s.lookbackHours);
}

async function saveSettings(patch) {
  state.settings = await window.watch.setSettings(patch);
  renderSettings();
}

// ---- events -----------------------------------------------------------------

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-vscode],[data-reveal],[data-id],[data-tab],[data-agent],[data-scope],[data-ev],[data-remove-folder],[data-history],[data-allsteps],[data-attach],[data-stopbg]');
  if (!t) return;
  if (t.hasAttribute('data-attach') || t.hasAttribute('data-stopbg')) {
    const id = state.detail && state.detail.id;
    const call = t.hasAttribute('data-attach') ? window.watch.attachAgent(id) : window.watch.stopBackground(id);
    t.disabled = true;
    call.catch((err) => alertTalk(err)).finally(() => (t.disabled = false));
    return;
  }
  if (t.hasAttribute('data-history')) {
    state.showHistory = !state.showHistory;
    return renderDetail();
  }
  if (t.hasAttribute('data-allsteps')) {
    state.allSteps = true;
    return renderDetail();
  }
  if (t.dataset.reveal) {
    e.stopPropagation();
    return window.watch.reveal(t.dataset.reveal);
  }
  if (t.dataset.vscode) return window.watch.openInVSCode(t.dataset.vscode);
  if (t.dataset.id) return select(t.dataset.id);
  if (t.dataset.tab) {
    state.tab = t.dataset.tab;
    return renderDetail();
  }
  if (t.dataset.scope) {
    state.activeOnly = t.dataset.scope === 'active';
    remember();
    renderTop();
    return renderList();
  }
  if (t.dataset.agent) {
    const a = t.dataset.agent;
    state.hiddenAgents.has(a) ? state.hiddenAgents.delete(a) : state.hiddenAgents.add(a);
    renderTop();
    return renderList();
  }
  if (t.dataset.ev) {
    if (window.getSelection().toString()) return; // let people copy text
    const k = t.dataset.ev;
    state.open.has(k) ? state.open.delete(k) : state.open.add(k);
    e.stopPropagation();
    return renderDetail();
  }
  if (t.dataset.removeFolder) {
    return saveSettings({ folders: state.settings.folders.filter((_, i) => i !== Number(t.dataset.removeFolder)) });
  }
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.agentToggle) return saveSettings({ agents: { [t.dataset.agentToggle]: t.checked } });
  if (t.id === 'notifyAttention') return saveSettings({ notify: { attention: t.checked } });
  if (t.id === 'notifyFinished') return saveSettings({ notify: { finished: t.checked } });
  if (t.id === 'closeToTray') return saveSettings({ closeToTray: t.checked });
  if (t.id === 'lookback') return saveSettings({ lookbackHours: Number(t.value) });
});

$('search').addEventListener('input', (e) => {
  state.search = e.target.value;
  renderList();
});
$('settingsBtn').addEventListener('click', openSettings);
$('winPin').addEventListener('click', async () => {
  const on = await window.watch.windowControl('pin');
  $('winPin').classList.toggle('on', on);
  $('winPin').title = on ? 'Unpin (stop staying on top)' : 'Keep on top of other windows';
});
$('winMin').addEventListener('click', () => window.watch.windowControl('minimize'));
$('winMax').addEventListener('click', () => window.watch.windowControl('maximize'));
$('winClose').addEventListener('click', () => window.watch.windowControl('close'));$('settingsClose').addEventListener('click', () => ($('settings').hidden = true));
$('settings').addEventListener('click', (e) => {
  if (e.target.id === 'settings') $('settings').hidden = true;
});
$('addFolder').addEventListener('click', async () => {
  const f = await window.watch.pickFolder();
  if (f && !state.settings.folders.includes(f)) saveSettings({ folders: [...state.settings.folders, f] });
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const overlay = !$('settings').hidden || !$('summon').hidden;
    $('settings').hidden = $('summon').hidden = true;
    if (!overlay && state.view === 'focus' && document.activeElement.tagName !== 'TEXTAREA') setView('colony');
  }
  if (e.key === '/' && document.activeElement.tagName !== 'INPUT') {
    e.preventDefault();
    $('search').focus();
  }
});

function select(id) {
  if (state.selected !== id) {
    state.selected = id;
    state.detail = null;
    state.detailVersion = -1;
    state.open.clear();
    state.allSteps = false;
    $('detail').scrollTop = 0;
    remember();
  }
  renderList();
  loadDetail(true);
}

function remember() {
  try {
    localStorage.setItem('agentwatch.ui', JSON.stringify({ selected: state.selected, activeOnly: state.activeOnly, view: state.view }));
  } catch {}
}

function restore() {
  try {
    const ui = JSON.parse(localStorage.getItem('agentwatch.ui') || '{}');
    state.selected = ui.selected || null;
    state.activeOnly = !!ui.activeOnly;
    state.view = ui.view === 'focus' ? 'focus' : 'colony';
  } catch {}
}

const prevStatus = new Map();

function onSnapshot(snap) {
  state.snap = snap;
  // Ripple out from the reactor whenever a task completes.
  for (const s of snap.sessions) {
    const before = prevStatus.get(s.id);
    if (state.view === 'focus' && before && before !== s.status.key && s.status.key === 'finished') {
      const orb = s.id === state.selected && $('orb');
      const r = orb ? orb.getBoundingClientRect() : null;
      Backdrop.pulse(r ? r.left + r.width / 2 : undefined, r ? r.top + r.height / 2 : undefined, 'finished');
    }
    prevStatus.set(s.id, s.status.key);
  }
  if (!state.selected || !snap.sessions.some((s) => s.id === state.selected)) {
    state.selected = snap.sessions[0] ? snap.sessions[0].id : null;
  }
  renderTop();
  Colony.sync(snap.sessions.filter((s) => !state.hiddenAgents.has(s.agent)));
  if (state.view === 'colony') return;
  renderList();
  loadDetail();
}

// Two views: the colony (every agent as a creature) and focus (one agent's
// current task, steps and transmit box).
function setView(v) {
  state.view = v;
  Colony.show(v === 'colony');
  document.querySelector('.layout').hidden = v === 'colony';
  $('viewBtn').textContent = v === 'colony' ? 'list' : 'colony';
  remember();
  if (v === 'focus') {
    renderList();
    loadDetail(true);
  }
}

$('viewBtn').addEventListener('click', () => setView(state.view === 'colony' ? 'focus' : 'colony'));
Colony.onPick((id) => {
  setView('focus');
  select(id);
});

window.watch.onUpdate(onSnapshot);
window.watch.onSelect((id) => {
  setView('focus');
  select(id);
});
window.watch.onAgentEvent(onAgentEvent);

// Relative times and running timers tick every second.
setInterval(() => {
  if (window.getSelection().toString()) return; // don't wipe a selection mid-copy
  if (state.view === 'colony') return;
  renderList();
  renderDetail();
}, 1000);

Orb.attach($('markOrb'), () => ({ mode: overallMode(), energy: 0.3 }), { small: true });
restore();
setView(state.view || 'colony');
renderDetail();
window.watch.state().then(onSnapshot);

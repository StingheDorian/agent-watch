// Terminal panel: a bottom panel with real shells you type in (xterm.js on
// the page, PowerShell in the main process) and an "AI commands" tab that
// shows every shell command the hub's AIs run, with its output, live.
// In the Room window both follow the current Room: new shells open in its
// first work folder and the feed shows only its AIs. In the hub they cover
// everything. Toggle with the >_ button or Ctrl+`.

const term = {
  open: false,
  height: 280,
  active: 'feed', // 'feed' or a shell id
  shells: new Map(), // id -> { xterm, fit, el, title, cwd, exited }
  feed: [], // command entries, oldest first
  feedScope: POPOUT === 'room' ? 'room' : 'all',
};

try {
  term.height = Number(localStorage.getItem('aw.termHeight')) || term.height;
} catch {}

const TERM_THEME = {
  light: { background: '#fbfbf9', foreground: '#1d1d1b', cursor: '#1d1d1b', selectionBackground: 'rgba(0,0,0,0.15)' },
  dark: { background: '#15191f', foreground: '#dfe5ec', cursor: '#dfe5ec', selectionBackground: 'rgba(255,255,255,0.18)' },
};

function termDark() {
  const t = document.documentElement.dataset.theme;
  return t === 'dark' || t === 'system-dark' || (t === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
}

// Where a new shell starts: the Room's first folder in the Room window,
// otherwise the most recent project the agents worked in.
function termCwd() {
  if (POPOUT === 'room') return (co.state.room.folders || [])[0] || '';
  return (typeof folders === 'function' && folders()[0]) || '';
}

// ── panel ────────────────────────────────────────────────────────────────────

function toggleTerminal(show = !term.open) {
  term.open = show;
  $('termPanel').hidden = !show;
  $('termBtn').classList.toggle('on', show);
  document.body.style.setProperty('--term-h', show ? `${term.height}px` : '0px');
  if (show) {
    renderTermTabs();
    showTermTab(term.active);
  }
}

function renderTermTabs() {
  const tabs = [`<button type="button" class="term-tab ${term.active === 'feed' ? 'on' : ''}" data-term-tab="feed" title="Every shell command the AIs run, with its output">AI commands</button>`];
  for (const [id, s] of term.shells) {
    tabs.push(`<span class="term-tab ${term.active === id ? 'on' : ''} ${s.exited ? 'exited' : ''}" data-term-tab="${id}" title="${esc(s.cwd)}">${esc(s.title)}<button type="button" class="term-tab-close" data-term-kill="${id}" aria-label="Close terminal">✕</button></span>`);
  }
  $('termTabs').innerHTML = tabs.join('');
  $('termScope').hidden = term.active !== 'feed';
  $('termScope').value = term.feedScope;
}

function showTermTab(id) {
  if (id !== 'feed' && !term.shells.has(id)) id = 'feed';
  term.active = id;
  $('termFeed').hidden = id !== 'feed';
  for (const [sid, s] of term.shells) s.el.hidden = sid !== id;
  renderTermTabs();
  if (id === 'feed') renderFeed();
  else {
    const s = term.shells.get(id);
    requestAnimationFrame(() => {
      fitShell(s, id);
      s.xterm.focus();
    });
  }
}

function fitShell(s, id) {
  if (!s || s.el.hidden) return;
  try {
    s.fit.fit();
    window.watch.terminal.resize(id, s.xterm.cols, s.xterm.rows);
  } catch {}
}

async function newShell() {
  if (typeof Terminal === 'undefined') return feedNote('The terminal component did not load.');
  const xterm = new Terminal({
    fontFamily: "'Cascadia Mono', Consolas, 'Courier New', monospace",
    fontSize: 13,
    cursorBlink: true,
    scrollback: 5000,
    theme: TERM_THEME[termDark() ? 'dark' : 'light'],
  });
  const fit = new FitAddon.FitAddon();
  xterm.loadAddon(fit);
  const el = document.createElement('div');
  el.className = 'term-shell';
  $('termBody').append(el);
  xterm.open(el);
  try { fit.fit(); } catch {}
  let info;
  try {
    info = await window.watch.terminal.create({ cwd: termCwd(), cols: xterm.cols, rows: xterm.rows });
  } catch (err) {
    xterm.dispose();
    el.remove();
    return feedNote(`Could not start a terminal: ${errText(err)}`);
  }
  attachShell(info.id, { xterm, fit, el, title: info.title, cwd: info.cwd });
  showTermTab(info.id);
}

function attachShell(id, s) {
  term.shells.set(id, s);
  s.xterm.onData((data) => window.watch.terminal.write(id, data));
  // Ctrl+C copies when text is selected; Ctrl+V pastes (otherwise the keys go to the shell).
  s.xterm.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || !e.ctrlKey) return true;
    if (e.key === 'c' && s.xterm.hasSelection()) {
      navigator.clipboard.writeText(s.xterm.getSelection()).catch(() => {});
      s.xterm.clearSelection();
      return false;
    }
    if (e.key === 'v') {
      navigator.clipboard.readText().then((text) => text && window.watch.terminal.write(id, text)).catch(() => {});
      return false;
    }
    return e.key !== '`';
  });
}

function closeShell(id) {
  const s = term.shells.get(id);
  if (!s) return;
  window.watch.terminal.kill(id);
  s.xterm.dispose();
  s.el.remove();
  term.shells.delete(id);
  showTermTab(term.active === id ? [...term.shells.keys()].pop() || 'feed' : term.active);
}

window.watch.terminal.onData(({ id, data }) => {
  const s = term.shells.get(id);
  if (s) s.xterm.write(data);
});
window.watch.terminal.onExit(({ id, exitCode }) => {
  const s = term.shells.get(id);
  if (!s) return;
  s.exited = true;
  s.xterm.write(`\r\n\x1b[2m[shell exited with code ${exitCode}; close this tab or open a new one]\x1b[0m\r\n`);
  renderTermTabs();
});

// ── AI command feed ──────────────────────────────────────────────────────────

function feedNote(text) {
  term.feed.push({ note: text, ts: Date.now() });
  if (term.open && term.active === 'feed') renderFeed();
}

function addFeed(item) {
  if (item.kind === 'command-output') {
    const entry = term.feed.find((e) => e.callId === item.callId && e.sessionId === item.sessionId);
    if (entry) {
      Object.assign(entry, { output: item.output, exitCode: item.exitCode, done: true });
      return;
    }
  }
  term.feed.push({ ...item, done: item.kind === 'command-output' });
  if (term.feed.length > 300) term.feed.splice(0, term.feed.length - 300);
}

function feedVisible(e) {
  if (e.note) return true;
  return term.feedScope === 'all' || e.roomId === co.state.activeRoomId;
}

function renderFeed() {
  const box = $('termFeed');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  const rooms = new Map((co.state.rooms || []).map((r) => [r.id, r.title]));
  const list = term.feed.filter(feedVisible).slice(-150);
  box.innerHTML = list.length
    ? list.map((e) => {
        if (e.note) return `<div class="feed-note">${esc(e.note)}</div>`;
        const where = e.roomId ? rooms.get(e.roomId) || 'Room' : e.taskId ? 'Board task' : 'Chat';
        const status = !e.done ? '<span class="feed-run">running…</span>' : e.exitCode === 0 ? '<span class="feed-ok">exit 0</span>' : e.exitCode == null ? '' : `<span class="feed-fail">exit ${esc(e.exitCode)}</span>`;
        const lines = String(e.output || '').replace(/\s+$/, '').split('\n');
        const long = lines.length > 14;
        const output = e.output ? `<pre class="feed-out">${esc((long ? lines.slice(-14) : lines).join('\n'))}</pre>${long ? `<details><summary class="link">all ${lines.length} lines</summary><pre class="feed-out">${esc(lines.join('\n'))}</pre></details>` : ''}` : '';
        return `<div class="feed-item">
          <div class="feed-head">${avatar(e.agent)}<span>${esc(agentOf(e.agent).label)} · ${esc(where)} · ${hhmm(e.ts)}</span>${status}</div>
          <code class="feed-cmd">$ ${esc(e.command)}</code>${output}
        </div>`;
      }).join('')
    : `<div class="feed-empty">${term.feedScope === 'room' ? 'No commands from this Room’s AIs yet.' : 'No AI has run a shell command yet.'} Commands the AIs run, and their output, appear here live.</div>`;
  if (atBottom) box.scrollTop = box.scrollHeight;
}

window.watch.terminal.onFeed((item) => {
  addFeed(item);
  if (term.open && term.active === 'feed') renderFeed();
  else if (!term.open || term.active !== 'feed') $('termBtn').classList.add('news');
});

// Switching Rooms changes which commands "This Room’s AIs" shows.
window.watch.cowork.onChange(() => {
  if (term.open && term.active === 'feed' && term.feedScope === 'room') renderFeed();
});

// ── wiring ───────────────────────────────────────────────────────────────────

$('termBtn').addEventListener('click', () => {
  $('termBtn').classList.remove('news');
  toggleTerminal();
});
$('termHide').addEventListener('click', () => toggleTerminal(false));
$('termNew').addEventListener('click', newShell);
$('termScope').addEventListener('change', () => {
  term.feedScope = $('termScope').value;
  renderFeed();
});
$('termTabs').addEventListener('click', (e) => {
  const kill = e.target.closest('[data-term-kill]');
  if (kill) return closeShell(kill.dataset.termKill);
  const tab = e.target.closest('[data-term-tab]');
  if (tab) showTermTab(tab.dataset.termTab);
});
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key === '`') {
    e.preventDefault();
    toggleTerminal();
  }
});

// Drag the top edge to resize.
$('termGrip').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  const startY = e.clientY;
  const startH = term.height;
  const move = (ev) => {
    term.height = Math.max(140, Math.min(window.innerHeight - 160, startH + startY - ev.clientY));
    document.body.style.setProperty('--term-h', `${term.height}px`);
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    try { localStorage.setItem('aw.termHeight', String(term.height)); } catch {}
    fitShell(term.shells.get(term.active), term.active);
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
});
new ResizeObserver(() => fitShell(term.shells.get(term.active), term.active)).observe($('termBody'));

// Shell colours follow the app theme.
new MutationObserver(() => {
  for (const s of term.shells.values()) s.xterm.options.theme = TERM_THEME[termDark() ? 'dark' : 'light'];
}).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

// After a reload, pick up the shells this window still has, and recent commands.
(async () => {
  try {
    for (const item of await window.watch.terminal.feed()) addFeed(item);
    const open = await window.watch.terminal.list();
    if (!open.length || typeof Terminal === 'undefined') return;
    for (const info of open) {
      const xterm = new Terminal({ fontFamily: "'Cascadia Mono', Consolas, 'Courier New', monospace", fontSize: 13, cursorBlink: true, scrollback: 5000, theme: TERM_THEME[termDark() ? 'dark' : 'light'] });
      const fit = new FitAddon.FitAddon();
      xterm.loadAddon(fit);
      const el = document.createElement('div');
      el.className = 'term-shell';
      el.hidden = true;
      $('termBody').append(el);
      xterm.open(el);
      xterm.write(info.buffer);
      attachShell(info.id, { xterm, fit, el, title: info.title, cwd: info.cwd });
    }
  } catch {}
})();

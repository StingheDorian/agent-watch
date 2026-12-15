const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, nativeImage, dialog, shell, webContents } = require('electron');
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { Monitor, ADAPTERS } = require('./core/monitor');
const setup = require('./core/setup');
const { buildRecap } = require('./core/recap');
const { Terminals } = require('./core/terminals');
const { Bridge } = require('./core/bridge');
const { Live } = require('./core/live');
const { Launcher } = require('./core/launcher');
const { Resources } = require('./core/resources');
const { Cowork } = require('./core/cowork');
const { BrowserControl } = require('./core/browser-control');
const limits = require('./core/limits');

const AGENT_LABELS = { claude: 'Claude', codex: 'GPT (Codex)', copilot: 'Copilot', folders: 'Folder watch' };
const limitWarnings = new Set(); // agent|window|reset|level already notified

const DEFAULT_SETTINGS = {
  lookbackHours: 72,
  folders: [],
  agents: { claude: true, codex: true, copilot: true, folders: true },
  notify: { finished: true, attention: true, collision: true, limits: true },
  closeToTray: true,
  startWithWindows: false,
  setupDone: false,
};

let win = null;
let tray = null;
let monitor = null;
const bridge = new Bridge();
const live = new Live(bridge.exe);
let launcher = null;
let cowork = null;
const resources = new Resources();
const browserControl = new BrowserControl();
const terminals = new Terminals();
// Shell commands the hub's AIs ran, newest last, for the terminal panel's feed.
const commandFeed = [];
const COMMAND_FEED_MAX = 300;
// Hub run key (a pending id or a session id) -> the session it became.
const forks = new Map();
let settings = null;
let quitting = false;
let lastCounts = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.whenReady().then(async () => {
    try {
      await browserControl.start();
      start();
    } catch (error) {
      console.error('Could not start isolated browser control:', error);
      start();
    }
  });
}

function settingsFile() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function loadSettings() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    return {
      ...DEFAULT_SETTINGS,
      ...saved,
      agents: { ...DEFAULT_SETTINGS.agents, ...saved.agents },
      notify: { ...DEFAULT_SETTINGS.notify, ...saved.notify },
      // Settings saved before the setup wizard existed were made by hand;
      // only a brand-new install starts in the wizard.
      setupDone: saved.setupDone !== false,
    };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

function saveSettings() {
  fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
  fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2));
}

// "Start when I sign in" (the setting keeps its original name, startWithWindows).
// Windows uses the login items API; Linux desktops read ~/.config/autostart.
function applyStartAtLogin() {
  if (process.platform === 'win32') {
    app.setLoginItemSettings({ openAtLogin: settings.startWithWindows, path: app.getPath('exe') });
    return;
  }
  if (process.platform !== 'linux') return;
  const file = path.join(process.env.XDG_CONFIG_HOME || path.join(app.getPath('home'), '.config'), 'autostart', 'agent-watch.desktop');
  try {
    if (!settings.startWithWindows) return fs.rmSync(file, { force: true });
    // An AppImage runs from a temporary mount, so start the AppImage file itself.
    const exe = process.env.APPIMAGE || app.getPath('exe');
    const quote = (a) => `"${String(a).replace(/["`$\\]/g, '\\$&')}"`;
    const exec = app.isPackaged ? quote(exe) : `${quote(exe)} ${quote(app.getAppPath())}`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=Agent Watch\nExec=${exec}\nX-GNOME-Autostart-enabled=true\n`);
  } catch (err) {
    console.error('Could not update autostart entry:', err.message);
  }
}

function start() {
  app.setAppUserModelId('AgentWatch'); // required for Windows toast notifications
  settings = loadSettings();
  applyStartAtLogin();
  bridge.setDataDir(app.getPath('userData'));
  bridge.setBrowserIntegration({
    configForAgent: (agent) => browserControl.config(agent),
    request: ({ agent, action, args }) => browserControl.execute(agent, action, args),
  });

  createWindow();
  createTray();

  monitor = new Monitor(settings);
  monitor.on('update', (snap) => {
    send('update', snap);
    updateTray(snap.counts);
  });
  monitor.on('transition', notifyTransition);
  monitor.on('collision', notifyCollision);
  monitor.on('needs', notifyNeeds);
  monitor.start();
  live.on('update', () => monitor.applyLive(live));
  live.start();
  launcher = new Launcher({ claudeExe: bridge.exe, dataDir: app.getPath('userData') });
  monitor.teamOf = () => (cowork ? cowork.teamMap() : new Map());
  cowork = new Cowork({
    bridge,
    browserControl,
    dataDir: app.getPath('userData'),
    continueSession: (id, text) => sendToSession(id, text, undefined, { hubOwned: true }),
    getSessionFiles: (id) => (monitor.detail(id)?.files || []).filter((file) => file.edits).map((file) => file.path),
  });
  browserControl.setApprovalHandler((request) => cowork.requestBrowserApproval(request));
  browserControl.setEnabled(() => !!(cowork && cowork.room.allowBrowser));
  cowork.on('change', () => {
    send('cowork', cowork.state());
    const roomWindow = popouts.get('room:');
    if (roomWindow && !roomWindow.isDestroyed()) roomWindow.setTitle(cowork.room.title || 'Room');
  });
  cowork.on('room-delta', (delta) => send('room:delta', delta));
  resources.on('sample', () => send('telemetry', telemetry()));
  resources.start();

  registerIpc();
  registerCoworkIpc();
  registerClaudeAuth();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 760,
    minHeight: 480,
    title: 'Agent Watch',
    backgroundColor: '#f7f6f3',
    frame: false, // borderless; the renderer draws its own controls
    icon: statusIcon('working', 64),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Dev aid: AGENT_WATCH_SCREENSHOT=out.png saves a capture a few seconds after start.
  if (process.env.AGENT_WATCH_SCREENSHOT) {
    if (process.env.AGENT_WATCH_SELECT) win.webContents.once('did-finish-load', () => setTimeout(() => send('select', process.env.AGENT_WATCH_SELECT), 1500));
    // Dev aid: AGENT_WATCH_EVAL runs a snippet in the page after load and prints the result.
    if (process.env.AGENT_WATCH_EVAL) {
      win.webContents.once('did-finish-load', () =>
        setTimeout(
          () =>
            win.webContents
              .executeJavaScript(process.env.AGENT_WATCH_EVAL)
              .then((r) => console.log('EVAL', JSON.stringify(r)))
              .catch((e) => console.log('EVALERR', e.message)),
          4000
        )
      );
    }
    if (/^[\w-]+$/.test(process.env.AGENT_WATCH_CLICK || '')) {
      win.webContents.once('did-finish-load', () =>
        setTimeout(() => win.webContents.executeJavaScript(`document.getElementById('${process.env.AGENT_WATCH_CLICK}').click()`), 2500)
      );
    }
    setTimeout(async () => {
      const img = await win.webContents.capturePage();
      fs.writeFileSync(process.env.AGENT_WATCH_SCREENSHOT, img.toPNG());
    }, Number(process.env.AGENT_WATCH_SCREENSHOT_DELAY) || 4000);
  }
  win.on('close', (e) => {
    if (!quitting && settings.closeToTray) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('closed', () => (win = null));
}

function showWindow(sessionId) {
  if (!win) createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (typeof sessionId === 'string') send('select', sessionId);
}

// Live data goes to every window (the main one and any pop-outs); 'select'
// (open a session, e.g. from a notification) only to the main window.
function send(channel, payload) {
  const targets = channel === 'select' ? [win] : BrowserWindow.getAllWindows();
  for (const w of targets) if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
}

// A small extra window showing just one chat: a session, the Room or the
// Workspace. Handy on a second screen; it can stay on top.
const popouts = new Map(); // "view:id" -> window, so each chat opens once

function popout({ view, id, title }) {
  if (!['chat', 'room', 'space'].includes(view)) return false;
  const key = `${view}:${id || ''}`;
  const open = popouts.get(key);
  if (open && !open.isDestroyed()) {
    if (open.isMinimized()) open.restore();
    open.show();
    open.focus();
    return true;
  }
  const pw = new BrowserWindow({
    width: 440,
    height: 760,
    minWidth: 340,
    minHeight: 420,
    title: title || 'Agent Watch',
    backgroundColor: '#f6f5f1',
    frame: false,
    icon: statusIcon('working', 64),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  pw.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { popout: view, id: id || '' } });
  popouts.set(key, pw);
  // Dev aid: AGENT_WATCH_POPSHOT=dir saves each pop-up's own capture there.
  if (process.env.AGENT_WATCH_POPSHOT) {
    setTimeout(async () => {
      if (pw.isDestroyed()) return;
      const img = await pw.webContents.capturePage();
      fs.writeFileSync(path.join(process.env.AGENT_WATCH_POPSHOT, `pop-${view}.png`), img.toPNG());
    }, 7000);
  }
  pw.on('closed', () => popouts.delete(key));
  return true;
}

// ---- Tray -----------------------------------------------------------------

const STATUS_COLORS = {
  attention: [196, 58, 38],
  working: [20, 20, 20],
  finished: [47, 94, 69],
  idle: [150, 147, 140],
};

// Draws a filled circle; avoids shipping icon files.
function statusIcon(key, size = 32) {
  const [r, g, b] = STATUS_COLORS[key] || STATUS_COLORS.idle;
  const buf = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  const rad = size * 0.42;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      const a = Math.max(0, Math.min(1, rad - d + 0.5));
      const i = (y * size + x) * 4;
      buf[i] = b; // BGRA
      buf[i + 1] = g;
      buf[i + 2] = r;
      buf[i + 3] = Math.round(a * 255);
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function overallStatus(counts) {
  if (counts.attention) return 'attention';
  if (counts.working) return 'working';
  if (counts.finished) return 'finished';
  return 'idle';
}

function createTray() {
  tray = new Tray(statusIcon('idle'));
  tray.setToolTip('Agent Watch');
  tray.on('click', () => showWindow());
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Show Agent Watch', click: () => showWindow() },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ])
  );
}

function updateTray(counts) {
  if (!tray) return;
  const key = overallStatus(counts);
  const sig = JSON.stringify(counts);
  if (sig === lastCounts) return;
  lastCounts = sig;
  tray.setImage(statusIcon(key));
  const parts = [];
  if (counts.attention) parts.push(`${counts.attention} need you`);
  if (counts.working) parts.push(`${counts.working} working`);
  if (counts.finished) parts.push(`${counts.finished} finished`);
  tray.setToolTip('Agent Watch — ' + (parts.join(', ') || 'all idle'));
  if (win) {
    win.setTitle(`Agent Watch${parts.length ? ' — ' + parts.join(', ') : ''}`);
    if (process.platform === 'win32') win.setOverlayIcon(key === 'idle' ? null : statusIcon(key, 16), key);
    if (counts.attention && !win.isFocused()) win.flashFrame(true);
  }
}

function notifyTransition({ session, from, to }) {
  if (!Notification.isSupported()) return;
  const who = `${AGENT_LABELS[session.agent] || session.agent}${session.project ? ' · ' + session.project : ''}`;
  let title;
  let body;
  if (to === 'finished' && (from === 'working' || from === 'attention') && settings.notify.finished && session.agent !== 'folders') {
    title = `${who} finished`;
    body = session.action.replace(/^Said: /, '') || session.title;
  } else {
    return;
  }
  const n = new Notification({ title, body: body.slice(0, 220), icon: statusIcon(to, 64), silent: to !== 'attention' });
  n.on('click', () => showWindow(session.id));
  n.show();
}

// From the monitor's per-request check, so each request pings exactly once.
function notifyNeeds({ session }) {
  if (!Notification.isSupported() || !settings.notify.attention) return;
  const who = `${AGENT_LABELS[session.agent] || session.agent}${session.project ? ' · ' + session.project : ''}`;
  const title = `${who} — ${session.status.label.replace(/\?$/, '')}`;
  const body = [session.status.hint, session.title].filter(Boolean).join('\n');
  const n = new Notification({ title, body: body.slice(0, 220), icon: statusIcon('attention', 64) });
  n.on('click', () => showWindow(session.id));
  n.show();
}

function notifyCollision(c) {
  if (!Notification.isSupported() || settings.notify.collision === false) return;
  const who = [...new Set(c.sessions.map((x) => AGENT_LABELS[x.agent] || x.agent))];
  const title = who.length > 1 ? `${who.join(' and ')} are both editing ${c.name}` : `Two ${who[0]} sessions are both editing ${c.name}`;
  const body = c.sessions.map((x) => `${AGENT_LABELS[x.agent] || x.agent}: ${x.title}`).join('\n');
  const n = new Notification({ title, body: body.slice(0, 220), icon: statusIcon('attention', 64) });
  n.on('click', () => showWindow(c.sessions[0].id));
  n.show();
}

// ---- IPC ------------------------------------------------------------------

function registerIpc() {
  ipcMain.handle('state', () => monitor.snapshot());
  ipcMain.handle('detail', (_e, id) => monitor.detail(id));
  ipcMain.handle('recap:today', () => todayRecap());
  ipcMain.handle('settings:get', () => settings);
  ipcMain.handle('limits:claude', (_e, on) => (on ? limits.connectClaude() : limits.disconnectClaude()));
  ipcMain.handle('settings:set', (_e, next) => {
    settings = {
      ...settings,
      ...next,
      agents: { ...settings.agents, ...(next.agents || {}) },
      notify: { ...settings.notify, ...(next.notify || {}) },
    };
    if (Object.prototype.hasOwnProperty.call(next, 'startWithWindows')) applyStartAtLogin();
    saveSettings();
    monitor.applySettings(settings);
    monitor.discover();
    monitor.poll();
    return settings;
  });
  ipcMain.handle('setup:detect', () => {
    const installed = { claude: !!bridge.exe, codex: !!bridge.codexExe, copilot: launcher.hasVSCode() };
    return {
      agents: setup.detectAgents(ADAPTERS).map((a) => ({ ...a, installed: installed[a.agent] ?? a.found })),
      folders: setup.suggestFolders(monitor.snapshot().sessions),
    };
  });
  ipcMain.handle('folder:pick', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('open:vscode', (_e, target, line) => launcher.openInVSCode(target, line));
  ipcMain.handle('open:reveal', (_e, target) => target && shell.showItemInFolder(target));
  ipcMain.handle('agent:can', (_e, agent) => bridge.canTalk(agent));
  ipcMain.handle('agent:send', (_e, msg) => sendToSession(msg.sessionId, msg.text, msg.mode));
  ipcMain.handle('agent:start', (_e, opts) =>
    bridge.start({ agent: opts.agent, kind: opts.kind, cwd: opts.cwd, allowWeb: !!opts.allowWeb, text: String(opts.text || '').slice(0, 20000) })
  );

  // ---- launching ----
  ipcMain.handle('launch:info', async () => ({
    apps: await launcher.listApps(),
    claude: !!bridge.exe,
    codex: !!bridge.codexExe,
    ollama: true,
    vscode: launcher.hasVSCode(),
    autoTasks: launcher.autoTasksEnabled(),
    folders: [...new Set(monitor.snapshot().sessions.map((s) => s.cwd).filter((c) => c && fs.existsSync(c)))].slice(0, 12),
  }));
  ipcMain.handle('launch:app', (_e, appId, minimize) => launcher.launchApp(appId, !!minimize));
  ipcMain.handle('launch:agent', async (_e, opts) => {
    const r = await launcher.startAgent(opts);
    setTimeout(() => live.poll(), 1500);
    if (opts.vscode) await launcher.openVSCode({ cwd: opts.cwd, attachId: r.shortId, minimize: opts.minimize });
    return r;
  });
  ipcMain.handle('launch:vscode', (_e, opts) => launcher.openVSCode(opts));
  ipcMain.handle('launch:autotasks', (_e, on) => launcher.setAutoTasks(!!on));
  ipcMain.handle('agent:attach', (_e, id) => {
    const d = monitor.detail(id);
    const l = d && live.get(d.id.slice('claude:'.length));
    if (!l || !l.shortId) throw new Error('This session is not a background agent.');
    return launcher.openVSCode({ cwd: d.cwd, attachId: l.shortId, minimize: false });
  });
  ipcMain.handle('agent:stopbg', async (_e, id) => {
    const d = monitor.detail(id);
    const l = d && live.get(d.id.slice('claude:'.length));
    if (!l || !l.shortId) throw new Error('This session is not a background agent.');
    const ok = await launcher.stopAgent(l.shortId);
    live.poll();
    return ok;
  });
  ipcMain.handle('agent:stop', (_e, id) => bridge.stop(id));
  // New conversations (and forks) report the CLI's own id; map it to the
  // session the watcher will find, so the UI can switch to it.
  const findSession = (agent, raw) => {
    monitor.discover();
    monitor.poll();
    return monitor.allSessions().find((s) => (agent === 'codex' ? s.threadId === raw : agent === 'ollama' ? s.id === raw : s.id === 'claude:' + raw));
  };
  bridge.on('event', async (ev) => {
    if (ev.kind === 'command' || ev.kind === 'command-output') return feedCommand(ev);
    monitor.ollamaEvent(ev);
    if (ev.kind === 'started' || ev.kind === 'forked') {
      let s = null;
      for (let i = 0; i < 20 && !s; i++) {
        s = findSession(ev.agent, ev.raw);
        if (!s) await new Promise((r) => setTimeout(r, 500));
      }
      const newSessionId = s ? s.id : ev.agent === 'claude' ? 'claude:' + ev.raw : ev.agent === 'ollama' ? ev.raw : null;
      if (newSessionId) forks.set(ev.sessionId, newSessionId);
      send('agent:event', { ...ev, newSessionId });
      cowork.onEvent({ ...ev, newSessionId });
      return;
    }
    send('agent:event', ev);
    cowork.onEvent(ev);
    claudeAuthEvent(ev);
    if (ev.kind === 'sent') setTimeout(() => (monitor.discover(), monitor.poll()), 300);
    if (ev.kind === 'closed') {
      // Let the watcher read the final records first, then close the turn.
      setTimeout(() => {
        monitor.discover();
        monitor.poll();
        monitor.endTurn(forks.get(ev.sessionId) || ev.sessionId);
        forks.delete(ev.sessionId);
        monitor.poll();
      }, 1500);
    }
  });

  // Window buttons act on the window they were pressed in.
  ipcMain.handle('window', (e, action) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w) return;
    if (action === 'pin') {
      w.setAlwaysOnTop(!w.isAlwaysOnTop(), 'floating');
      return w.isAlwaysOnTop();
    }
    if (action === 'minimize') w.minimize();
    else if (action === 'maximize') w.isMaximized() ? w.unmaximize() : w.maximize();
    else if (action === 'close') w.close();
  });
  ipcMain.handle('popout', (_e, opts) => {
    opts = opts || {};
    if (opts.view === 'room') opts.title = cowork.room.title || 'Room';
    return popout(opts);
  });
  ipcMain.handle('open:file', (_e, target) => target && shell.openPath(target));
}

// ---- terminal panel ----
// Real shells live here (the window is sandboxed); output goes back only to
// the window that opened the shell, and its shells close with it.
function registerTerminalIpc() {
  const toOwner = (owner, channel, payload) => {
    const wc = webContents.fromId(owner);
    if (wc && !wc.isDestroyed()) wc.send(channel, payload);
  };
  terminals.on('data', ({ id, owner, data }) => toOwner(owner, 'term:data', { id, data }));
  terminals.on('exit', ({ id, owner, exitCode }) => toOwner(owner, 'term:exit', { id, exitCode }));
  const watched = new Set();
  ipcMain.handle('term:create', (e, opts = {}) => {
    const owner = e.sender.id;
    if (!watched.has(owner)) {
      watched.add(owner);
      e.sender.once('destroyed', () => {
        watched.delete(owner);
        terminals.killOwner(owner);
      });
    }
    return terminals.create({ owner, cwd: opts.cwd, cols: opts.cols, rows: opts.rows });
  });
  ipcMain.on('term:write', (_e, id, data) => terminals.write(id, data));
  ipcMain.on('term:resize', (_e, id, cols, rows) => terminals.resize(id, cols, rows));
  ipcMain.handle('term:kill', (_e, id) => terminals.kill(id));
  ipcMain.handle('term:list', (e) => terminals.list(e.sender.id));
  ipcMain.handle('term:feed', () => commandFeed);
}

// A command an AI ran, tagged with the Room or board task it belongs to.
function feedCommand(ev) {
  const route = cowork && cowork.routes.get(ev.sessionId);
  const item = {
    sessionId: ev.sessionId,
    agent: ev.agent,
    kind: ev.kind,
    callId: ev.callId,
    command: ev.command || '',
    output: ev.output || '',
    exitCode: ev.exitCode ?? null,
    cwd: ev.cwd || '',
    roomId: route && route.type === 'room' ? route.roomId || cowork.room.id : null,
    taskId: route && route.type === 'task' ? route.taskId : null,
    ts: Date.now(),
  };
  commandFeed.push(item);
  if (commandFeed.length > COMMAND_FEED_MAX) commandFeed.splice(0, commandFeed.length - COMMAND_FEED_MAX);
  send('term:feed', item);
}

function todayRecap(now = Date.now()) {
  return buildRecap({ sessions: monitor.allSessions(), tasks: cowork.state().tasks, spaces: cowork.spaces, now });
}

function openInVSCode(target, line) {
  if (!target || !fs.existsSync(target)) return false;
  const args = line ? ['-g', `${target}:${line}`] : fs.statSync(target).isDirectory() ? [target] : ['-g', target];
  try {
    // `code` is a .cmd shim on Windows, so it has to go through the shell there.
    // Elsewhere it's a real executable and folder names never reach a shell.
    if (process.platform === 'win32') {
      const quoted = args.map((a) => `"${a.replace(/"/g, '')}"`);
      spawn('code', quoted, { shell: true, detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else {
      const child = spawn('code', args, { detached: true, stdio: 'ignore' });
      child.on('error', () => shell.openPath(target));
      child.unref();
    }
    return true;
  } catch {
    shell.openPath(target);
    return false;
  }
}

// ---- talking, telemetry, cowork ------------------------------------------------

// Sends a follow-up into an existing session. Never into one that is mid-task
// in another window: two processes would write the same conversation at once.
function sendToSession(sessionId, text, mode, { hubOwned = false } = {}) {
  // Room transcripts survive restart; local model histories are restored by
  // Cowork in the follow-up prompt, so recreate their in-memory focus view.
  if (hubOwned && /^ollama:/.test(sessionId) && !monitor.detail(sessionId)) {
    monitor.ollamaEvent({ agent: 'ollama', kind: 'started', sessionId, raw: sessionId });
  }
  // A Room's session may have aged out of the watched list; bring it back.
  if (hubOwned && !monitor.detail(sessionId)) monitor.ensure(sessionId);
  const d = monitor.detail(sessionId);
  if (!d) throw new Error('Session not found.');
  const l = d.agent === 'claude' ? live.get(d.id.slice('claude:'.length)) : null;
  // Hub-owned sessions (the room) only respect a real running process; the
  // watcher's status can lag a second behind a reply that just finished.
  const busy = (l && l.status === 'busy') || (!hubOwned && !(l && live.fresh()) && ['working', 'attention'].includes(d.status.key));
  if (busy) throw new Error('This session is busy right now. Wait until it finishes, then send.');
  return bridge.send({
    sessionId: d.id,
    agent: d.agent,
    cwd: d.cwd,
    text: String(text || '').slice(0, 20000),
    mode: mode || d.permissionMode,
    live: l,
    threadId: d.threadId,
    conv: hubOwned ? 'room' : 'direct', // Ollama keeps room and direct chats apart
  });
}

const MINUTE = 60_000;

// Everything the mission-control view graphs, sent every resource sample.
function telemetry() {
  const now = Date.now();
  const dayStart = new Date().setHours(0, 0, 0, 0);
  const sessions = {};
  const tpm = new Array(60).fill(0); // tokens per minute, all agents, last hour
  let tokensToday = 0;
  const byAgent = {};
  for (const s of monitor.allSessions()) {
    const roots = [];
    if (s.agent === 'claude') {
      const l = live.get(s.id.slice('claude:'.length));
      if (l && l.pids) roots.push(...l.pids);
    }
    if (s.agent === 'ollama') roots.push(...resources.rootsByName(/^ollama/i));
    roots.push(...bridge.pidsFor(s.id, forks));
    const u = roots.length ? resources.tree(roots) : null;
    const hist = u && u.alive ? resources.track(s.id, u) : resources.history.get(s.id) || [];
    const mine = new Array(60).fill(0);
    let today = 0;
    for (const [ts, n] of s.tokenLog) {
      if (ts >= dayStart) today += n;
      const age = Math.floor((now - ts) / MINUTE);
      if (age >= 0 && age < 60) {
        mine[59 - age] += n;
        tpm[59 - age] += n;
      }
    }
    tokensToday += today;
    byAgent[s.agent] = (byAgent[s.agent] || 0) + today;
    const spans = s.spans.filter((x) => !x.end || x.end > now - 24 * 3600_000).map((x) => ({ start: x.start, end: x.end, prompt: x.prompt }));
    // Step times (tool calls) for activity ticks on the timeline.
    const ticks = [];
    for (let i = s.events.length - 1; i >= 0 && ticks.length < 400; i--) {
      const e = s.events[i];
      if (e.ts < now - 24 * 3600_000) break;
      if (e.kind === 'tool') ticks.push(e.status === 'error' ? -e.ts : e.ts);
    }
    sessions[s.id] = {
      ticks,
      cpu: u && u.alive ? u.cpu : 0,
      mem: u && u.alive ? u.mem : 0,
      procs: u ? u.count : 0,
      running: !!(u && u.alive),
      cpuHist: hist.map((h) => +h.cpu.toFixed(1)),
      tpm: mine,
      tokensToday: today,
      spans,
    };
  }
  return {
    now,
    system: { ...resources.system, cpuHist: resources.systemHistory.map((h) => +h.cpu.toFixed(1)), memHist: resources.systemHistory.map((h) => h.mem) },
    apps: resources.apps(),
    tpm,
    tokensToday,
    tokensByAgent: byAgent,
    sessions,
    limits: planLimits(),
    claudeStatusLine: limits.claudeStatus(),
  };
}

// Plan usage per AI, with one notification when a window passes 80% / 100%.
function planLimits() {
  const out = limits.collect(monitor.allSessions(), app.getPath('userData'));
  const fresh = limits.crossings(out, limitWarnings);
  if (!limitsPrimed) {
    limitsPrimed = true; // don't announce what was already true at startup
    return out;
  }
  for (const { agent, window: w, level } of fresh) {
    if (!Notification.isSupported() || settings.notify.limits === false) continue;
    const resets = w.resetsAt ? ` · resets ${new Date(w.resetsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
    const title = level >= 100 ? `${AGENT_LABELS[agent] || agent} hit its ${w.label} limit` : `${AGENT_LABELS[agent] || agent} is at ${Math.round(w.used)}% of its ${w.label} limit`;
    new Notification({ title, body: `Plan usage${resets}`, icon: statusIcon('attention', 64), silent: level < 100 }).show();
  }
  return out;
}
let limitsPrimed = false;

// ---- Claude sign-in ------------------------------------------------------------
// When Claude's login runs out, the user gets one button. It runs the CLI's own
// browser sign-in; afterwards everything that failed for it is sent again.
const claudeAuth = { needed: false, busy: false, error: '', url: null };
const lastSent = new Map(); // run key -> text, to resend a direct chat
const awaitingSignIn = new Map(); // session id -> text
let signInNotified = false;

function setClaudeAuth(patch) {
  Object.assign(claudeAuth, patch);
  send('claude-auth', { ...claudeAuth });
  if (claudeAuth.needed && !claudeAuth.busy && !signInNotified && Notification.isSupported()) {
    signInNotified = true;
    const n = new Notification({ title: 'Claude needs you to sign in again', body: 'Click here, then press “Sign in to Claude”.', icon: statusIcon('attention', 64) });
    n.on('click', () => showWindow());
    n.show();
  }
}

function claudeAuthEvent(ev) {
  if (ev.agent !== 'claude') return;
  if (ev.kind === 'sent') lastSent.set(ev.sessionId, ev.text);
  if (ev.kind !== 'closed') return;
  const text = lastSent.get(ev.sessionId);
  lastSent.delete(ev.sessionId);
  if (!ev.auth) return;
  // Room turns are resumed by the Room itself; direct chats are resent here.
  if (text && !cowork.routes.has(ev.sessionId)) awaitingSignIn.set(ev.sessionId, text);
  setClaudeAuth({ needed: true, error: '' });
}

async function claudeSignIn() {
  if (claudeAuth.busy) return { ...claudeAuth };
  setClaudeAuth({ busy: true, error: '', url: null });
  const r = await bridge.claudeSignIn();
  const status = r.ok ? await bridge.claudeAuthStatus() : null;
  if (!r.ok || (status && !status.loggedIn)) {
    setClaudeAuth({ busy: false, error: r.error || 'Sign-in did not complete. Try again.', url: null });
    return { ...claudeAuth };
  }
  signInNotified = false;
  setClaudeAuth({ needed: false, busy: false, error: '', url: null });
  cowork.resumeAfterSignIn();
  for (const [id, text] of awaitingSignIn) {
    awaitingSignIn.delete(id);
    try { sendToSession(id, text); } catch (err) { send('agent:event', { sessionId: id, agent: 'claude', kind: 'error', text: `Could not resend: ${err.message}` }); }
  }
  return { ...claudeAuth };
}

// Catch an expired login before a message fails: at start, then twice an hour.
async function checkClaudeAuth() {
  if (claudeAuth.busy) return;
  const s = await bridge.claudeAuthStatus();
  if (s && !s.loggedIn) setClaudeAuth({ needed: true });
}

function registerClaudeAuth() {
  ipcMain.handle('claude-auth:state', () => ({ ...claudeAuth }));
  ipcMain.handle('claude-auth:signin', () => claudeSignIn());
  ipcMain.handle('claude-auth:cancel', () => bridge.cancelClaudeSignIn());
  ipcMain.handle('claude-auth:code', (_e, code) => bridge.claudeSignInCode(code));
  ipcMain.handle('claude-auth:open', () => claudeAuth.url && /^https:\/\//.test(claudeAuth.url) && shell.openExternal(claudeAuth.url));
  bridge.on('signin-url', (url) => setClaudeAuth({ url }));
  checkClaudeAuth();
  setInterval(checkClaudeAuth, 30 * MINUTE);
}

function registerCoworkIpc() {
  ipcMain.handle('cowork:state', () => cowork.state());
  ipcMain.handle('cowork:space-create', (_e, space) => cowork.createSpace(space));
  ipcMain.handle('cowork:space-update', (_e, id, patch) => cowork.updateSpace(id, patch));
  ipcMain.handle('cowork:space-delete', (_e, id) => cowork.deleteSpace(id));
  ipcMain.handle('cowork:add', (_e, t) => cowork.addTask(t));
  ipcMain.handle('cowork:run', (_e, id, agents) => cowork.runTask(id, agents));
  ipcMain.handle('cowork:move', (_e, id, status) => cowork.moveTask(id, status));
  ipcMain.handle('cowork:undo', (_e, id) => cowork.undoTask(id));
  ipcMain.handle('cowork:delete', (_e, id) => cowork.deleteTask(id));
  ipcMain.handle('room:update', (_e, patch) => cowork.updateRoom(patch));
  registerTerminalIpc();
  ipcMain.handle('room:create', (_e, setup) => cowork.createRoom(setup));
  ipcMain.handle('room:switch', (_e, id) => cowork.switchRoom(id));
  ipcMain.handle('room:delete', (_e, id) => cowork.deleteRoom(id));
  ipcMain.handle('room:close', (_e, id) => cowork.closeRoom(id));
  ipcMain.handle('room:stop', (_e, agent) => cowork.roomStop(agent || null));
  ipcMain.handle('room:models', () => bridge.ollamaModels());
  ipcMain.handle('room:save', () => cowork.saveRoom());
  ipcMain.handle('room:browser-open', () => cowork.openRoomBrowser());
  ipcMain.handle('room:browser-approval', (_e, id, approved) => cowork.resolveBrowserApproval(id, approved === true));
  ipcMain.handle('room:script-approval', (_e, id, approved) => cowork.resolveScriptApproval(id, approved === true));
  ipcMain.handle('room:say', (_e, text, agents, turns, missionId) => cowork.roomSay(text, agents, Number(turns) || 0, missionId));
  ipcMain.handle('room:discuss', (_e, agents, turns, missionId) => cowork.roomDiscuss(agents, Number(turns) || 0, missionId));
  ipcMain.handle('room:stopauto', () => cowork.roomStopAuto());
  ipcMain.handle('room:clear', () => cowork.roomClear());
  ipcMain.handle('workspace:info', (_e, folder) => workspaceInfo(folder));
  ipcMain.handle('workspace:diff', (_e, folder, file) => workspaceDiff(folder, file));
}

// ---- shared workspace ---------------------------------------------------------

const norm = (p) => path.resolve(String(p || '')).toLowerCase();

function insideFolder(folder, file) {
  const f = norm(folder);
  const p = norm(path.isAbsolute(file) ? file : path.join(folder, file));
  return p === f || p.startsWith(f + path.sep);
}

function git(folder, args) {
  return new Promise((resolve) => {
    execFile('git', ['-C', folder, ...args], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, out) => resolve(err ? null : out));
  });
}

// Everyone working in a folder: agent sessions, the files each changed, and
// (for git projects) everything that differs from the last commit, so your
// own edits show up next to theirs.
async function workspaceInfo(folder) {
  if (!folder || !fs.existsSync(folder)) throw new Error('Pick an existing folder.');
  const root = norm(folder);
  const sessions = monitor.allSessions().filter((s) => s.cwd && (norm(s.cwd) === root || norm(s.cwd).startsWith(root + path.sep)));
  const files = new Map();
  for (const s of sessions) {
    for (const [p, rec] of s.files) {
      if (!rec.edits || !insideFolder(folder, p)) continue;
      const key = norm(p);
      const f = files.get(key) || { path: p, edits: 0, last: 0, by: [] };
      f.edits += rec.edits;
      f.last = Math.max(f.last, rec.last);
      if (!f.by.some((b) => b.id === s.id)) f.by.push({ id: s.id, agent: s.agent, title: s.title || s.firstPrompt });
      files.set(key, f);
    }
  }
  const isGit = (await git(folder, ['rev-parse', '--is-inside-work-tree'])) !== null;
  if (isGit) {
    const status = (await git(folder, ['status', '--porcelain', '-uall'])) || '';
    const top = ((await git(folder, ['rev-parse', '--show-toplevel'])) || folder).trim();
    for (const line of status.split('\n')) {
      if (!line.trim()) continue;
      const rel = line.slice(3).replace(/^"|"$/g, '').split(' -> ').pop();
      const abs = path.join(top, rel);
      if (!insideFolder(folder, abs)) continue;
      const key = norm(abs);
      const f = files.get(key) || { path: abs, edits: 0, last: 0, by: [] };
      f.git = line.slice(0, 2).trim() || 'M';
      files.set(key, f);
    }
  }
  return {
    folder,
    git: isGit,
    sessions: sessions.map((s) => s.summary()),
    files: [...files.values()].sort((a, b) => b.last - a.last || a.path.localeCompare(b.path)).slice(0, 300),
  };
}

async function workspaceDiff(folder, file) {
  if (!insideFolder(folder, file)) throw new Error('That file is outside the folder.');
  const diff = await git(folder, ['diff', '--no-color', '--', file]);
  if (diff) return { kind: 'diff', text: diff.slice(0, 200_000) };
  // Untracked or not a git project: show the file as all-new content.
  try {
    const absolute = path.isAbsolute(file) ? file : path.resolve(folder, file);
    if (!insideFolder(folder, absolute)) throw new Error('That file is outside the folder.');
    return { kind: 'file', text: fs.readFileSync(absolute, 'utf8').slice(0, 200_000) };
  } catch {
    return { kind: 'none', text: '' };
  }
}

app.on('before-quit', () => {
  quitting = true;
  terminals.killAll();
  browserControl.close();
  if (cowork) {
    try { cowork.flushSave(); } catch {}
  }
  if (monitor) monitor.stop();
  bridge.stopAll();
  live.stop();
  resources.stop();
});

app.on('window-all-closed', () => {
  if (!settings || !settings.closeToTray) app.quit();
});

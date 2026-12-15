// Talks to agents from the hub, using the official CLIs and your existing
// subscriptions:
//   Claude: `claude -p` (start) / `claude -p --resume <id>` (continue)
//   GPT:    `codex exec` (start) / `codex exec resume <thread> -` (continue)
// Prompts always go in through stdin, never through a shell or as an argument
// the CLI could mistake for a flag.
//
// Conversations started here come in two kinds:
//   chat — no access to anything: Claude gets no tools and no MCP servers,
//          Codex runs in a read-only sandbox in an empty folder.
//   work — a real agent scoped to the folder or folders you explicitly pick.
//   read — like work, but it may only read: Claude in plan mode, Codex in a
//          read-only sandbox, Ollama without its write tool.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const { IS_WIN, configDir, findExecutable } = require('./platform');
const net = require('net');
const { randomUUID } = require('crypto');

const OLLAMA = { host: '127.0.0.1', port: 11434 };
const OLLAMA_MAX_VRAM_GB = 13;
const OLLAMA_VRAM_RESERVE_GB = 1.5; // KV cache and compute buffers
const PROJECT_SCRIPT = /^(test|check|lint|typecheck|build)(:[A-Za-z0-9:_-]+)?$/i;

const SAFE_MODES = new Set(['auto', 'acceptEdits', 'manual', 'plan', 'dontAsk']);

const CLAUDE_READ_ONLY = [
  '--permission-mode', 'plan',
  '--append-system-prompt',
  'You are read-only here: you may read and search the granted folders, but never edit or create files or run commands that change anything. Describe changes for others to make.',
];

// Claude "just chat": no built-in tools, no MCP servers, and a note so it
// answers plainly instead of trying to call tools it doesn't have.
const CLAUDE_CHAT_LOCKDOWN = [
  '--tools', '',
  '--strict-mcp-config',
  '--permission-mode', 'plan',
  '--append-system-prompt',
  'This is a plain conversation started from the Agent Watch hub. You have no tools and no access to files, commands or the web. Never write tool calls; just answer in text.',
];

// GPT "just chat": a read-only sandbox alone still lets Codex read any file
// on disk, so every tool family is switched off as well (verified: it then
// answers that it cannot read files). The MCP override drops servers from
// ~/.codex/config.toml, such as the app's Node REPL.
const CODEX_CHAT_LOCKDOWN = [
  '-s', 'read-only',
  ...['shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'browser_use_external', 'in_app_browser', 'computer_use', 'multi_agent', 'view_image', 'code_mode_host', 'code_mode'].flatMap((f) => ['--disable', f]),
  '-c', 'mcp_servers={}',
];

function findClaude() {
  if (!IS_WIN) {
    return findExecutable([path.join(os.homedir(), '.local', 'bin', 'claude'), path.join(os.homedir(), '.claude', 'local', 'claude')], 'claude');
  }
  const appdata = configDir();
  const candidates = [
    path.join(appdata, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    path.join(os.homedir(), '.local', 'bin', 'claude.exe'),
    path.join(os.homedir(), '.claude', 'local', 'claude.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

// The ChatGPT/Codex desktop app ships its own codex.exe in a versioned folder;
// pick the most recently updated one.
function findCodex() {
  if (!IS_WIN) return findExecutable([path.join(os.homedir(), '.local', 'bin', 'codex')], 'codex');
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const binRoot = path.join(local, 'OpenAI', 'Codex', 'bin');
  let best = null;
  try {
    for (const dir of fs.readdirSync(binRoot)) {
      const exe = path.join(binRoot, dir, 'codex.exe');
      if (!fs.existsSync(exe)) continue;
      const t = fs.statSync(exe).mtimeMs;
      if (!best || t > best.t) best = { exe, t };
    }
  } catch {}
  if (best) return best.exe;
  const npm = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.exe');
  return fs.existsSync(npm) ? npm : null;
}

class Bridge extends EventEmitter {
  // The desktop app moves codex.exe into a new versioned folder on update; re-resolve when the cached path vanishes.
  get codexExe() {
    if (this._codexExe && !path.isAbsolute(this._codexExe)) return this._codexExe;
    if (!this._codexExe || !fs.existsSync(this._codexExe)) this._codexExe = findCodex();
    return this._codexExe;
  }

  set codexExe(value) {
    this._codexExe = value;
  }

  constructor() {
    super();
    this.exe = findClaude(); // also used by the launcher and live status
    this.codexExe = findCodex();
    this.running = new Map(); // sessionId (or pending id) -> child process
    this.hub = {}; // conversations started here: key -> { kind: 'chat' | 'work' }
    this.ollamaConfigs = new Map(); // conversation key -> explicitly granted workspace capabilities
    this.ollamaBusy = new Set(); // conversation keys with a request in flight
    this.pendingScriptApprovals = new Map(); // one-time, user-confirmed project script requests
    this.browserConfig = null;
    this.browserRequest = null;
    this.dataDir = null;
    this.seq = 0;
  }

  setDataDir(dir) {
    this.dataDir = dir;
    try {
      this.hub = JSON.parse(fs.readFileSync(this.hubFile(), 'utf8'));
    } catch {
      this.hub = {};
    }
  }

  setBrowserIntegration({ configForAgent, request }) {
    this.browserConfig = configForAgent || null;
    this.browserRequest = request || null;
  }

  setOllamaConversationConfig(sessionId, conv, config) {
    const folders = (config.folders || []).map((folder, index) => ({ name: `${index + 1}. ${path.basename(folder)}`, path: fs.realpathSync(folder) }));
    const key = `${sessionId}:${conv || 'direct'}`;
    this.ollamaConfigs.set(key, { cwd: folders[0]?.path || null, folders, allowWeb: !!config.allowWeb, allowScripts: !!config.allowScripts && !config.readOnly, allowBrowser: !!config.allowBrowser, readOnly: !!config.readOnly, model: config.model || 'auto' });
  }

  hubFile() {
    return path.join(this.dataDir || os.tmpdir(), 'hub-conversations.json');
  }

  remember(key, kind, workFolders = [], browserEnabled = false) {
    this.hub[key] = { kind, workFolders, browserEnabled: !!browserEnabled, at: Date.now() };
    try {
      fs.writeFileSync(this.hubFile(), JSON.stringify(this.hub, null, 2));
    } catch {}
  }

  // An empty folder for tool-less chats, so they never see a project.
  chatDir() {
    const dir = path.join(this.dataDir || os.tmpdir(), 'chats');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  canTalk(agent) {
    if (agent === 'claude') return !!this.exe;
    if (agent === 'codex') return !!this.codexExe;
    if (agent === 'ollama') return true; // local server; errors show if it isn't running
    return false;
  }

  available() {
    return { claude: !!this.exe, codex: !!this.codexExe, ollama: true };
  }

  // ---- start a new conversation ------------------------------------------------

  start({ agent, kind, cwd, addDirs = [], text, conv, allowWeb = false, allowScripts = false, allowBrowser = false, model = 'auto' }) {
    if (agent === 'ollama') {
      // Workspace folders are explicit grants; plain Room/chat sessions stay
      // tool-free unless the user has added folders to Room.
      const key = `pending:${Date.now()}:${++this.seq}`;
      const work = kind === 'work' || kind === 'read';
      const readOnly = kind === 'read';
      if (work && (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory())) throw new Error('Choose an existing folder to grant Ollama workspace access.');
      const workFolders = work ? [...new Set([cwd, ...addDirs].map((folder) => {
        if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error('A selected work folder is no longer available.');
        return fs.realpathSync(folder);
      }))] : [];
      const sessionId = `ollama:${Date.now()}:${this.seq}`;
      const convKey = `${sessionId}:${conv || 'direct'}`;
      const config = { cwd: workFolders[0] || null, folders: workFolders.map((folder, index) => ({ name: `${index + 1}. ${path.basename(folder)}`, path: folder })), allowWeb: work && !!allowWeb, allowScripts: work && !readOnly && !!allowScripts, allowBrowser: !!allowBrowser, readOnly, model: model || 'auto' };
      this.ollamaConfigs.set(convKey, config);
      this.ollamaBusy.add(convKey); // reserved now, so a follow-up can't slip in first
      const pending = { cancelled: false };
      this.running.set(key, pending);
      // Let callers register their event route before even synchronous Ollama
      // events fire. Cowork needs the started event to retain the room session.
      queueMicrotask(() => {
        if (pending.cancelled) return this.ollamaBusy.delete(convKey);
        this.emit('event', { sessionId: key, agent, kind: 'started', raw: sessionId, cwd: config.cwd || '' });
        this.ollamaChat({ key, conv: convKey, config, text: String(text || '').trim(), reserved: true });
      });
      return key;
    }
    if (!this.canTalk(agent)) throw new Error(agent === 'codex' ? 'The ChatGPT/Codex app’s codex tool was not found.' : 'Claude Code CLI not found.');
    text = String(text || '').trim();
    if (!text) throw new Error('Type something to start with.');
    const chat = kind !== 'work' && kind !== 'read';
    const readOnly = kind === 'read';
    if (!chat && (!cwd || !fs.existsSync(cwd))) throw new Error('Pick an existing folder for the agent to work in.');
    const workFolders = chat ? [] : [...new Set([cwd, ...addDirs].map((folder) => {
      if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error('A selected work folder is no longer available.');
      return fs.realpathSync(folder);
    }))];
    const dir = chat ? this.chatDir() : workFolders[0];
    const pendingId = `pending:${Date.now()}:${++this.seq}`;
    let exe;
    let args;
    if (agent === 'claude') {
      exe = this.exe;
      args = ['-p', '--output-format', 'stream-json', '--verbose'];
      if (chat && allowBrowser) {
        const locked = [...CLAUDE_CHAT_LOCKDOWN];
        const promptAt = locked.indexOf('--append-system-prompt') + 1;
        locked[promptAt] = 'This is a plain conversation started from the Agent Watch Room. You have no file or shell tools. You may search/read public webpages and interact in the isolated Agent Watch browser. Ask the user before entering any email, password, verification code, or personal data; downloads always require approval.';
        args.push(...locked);
      } else args.push(...(chat ? CLAUDE_CHAT_LOCKDOWN : readOnly ? CLAUDE_READ_ONLY : ['--permission-mode', 'auto']));
      for (const folder of workFolders.slice(1)) args.push('--add-dir', folder);
    } else {
      exe = this.codexExe;
      const lockdown = chat && allowBrowser ? CODEX_CHAT_LOCKDOWN.filter((value, index, values) => !(value === '-c' && values[index + 1] === 'mcp_servers={}') && !(value === 'mcp_servers={}' && values[index - 1] === '-c')) : chat ? CODEX_CHAT_LOCKDOWN : ['-s', readOnly ? 'read-only' : 'workspace-write', ...workFolders.slice(1).flatMap((folder) => ['--add-dir', folder])];
      args = ['exec', '--json', '--skip-git-repo-check', ...lockdown, '-C', dir, '-'];
    }
    if (allowBrowser) this.addBrowserMcp(agent, args);
    const remembered = chat ? 'chat' : readOnly ? 'read' : 'work';
    this.spawnRun({ key: pendingId, agent, exe, args, cwd: dir, text, onId: (raw) => this.remember(`${agent}:${raw}`, remembered, workFolders, allowBrowser), starting: true, kind: remembered });
    return pendingId;
  }

  // ---- continue an existing conversation -----------------------------------------

  send({ sessionId, agent, cwd, text, mode, live, threadId, conv }) {
    if (!this.canTalk(agent)) throw new Error('This agent cannot receive messages from outside its own app.');
    if (agent === 'ollama') {
      // Each hub conversation has its own history and workspace grant.
      const key = conv === 'room' ? `${sessionId}#room` : sessionId;
      const convKey = `${sessionId}:${conv || 'direct'}`;
      if (this.running.has(key) || this.ollamaBusy.has(convKey)) throw new Error('A message to this session is still running.');
      return this.ollamaChat({ key, conv: convKey, config: this.ollamaConfigs.get(convKey) || { cwd: null, allowWeb: false }, text });
    }
    if (this.running.has(sessionId)) throw new Error('A message to this session is still running.');

    if (agent === 'codex') {
      if (!threadId || !/^[0-9a-f-]{36}$/i.test(threadId)) throw new Error('Could not find this conversation’s id.');
      const session = this.hub[`codex:${threadId}`] || {};
      const kind = session.kind;
      const chat = kind === 'chat';
      const sandbox = kind === 'read' ? 'read-only' : 'workspace-write';
      const allowBrowser = !!session.browserEnabled;
      const workFolders = chat ? [] : session.workFolders || (cwd && fs.existsSync(cwd) ? [cwd] : []);
      const dir = chat ? this.chatDir() : workFolders[0] && fs.existsSync(workFolders[0]) ? workFolders[0] : cwd && fs.existsSync(cwd) ? cwd : os.homedir();
      const codexLockdown = chat && allowBrowser ? CODEX_CHAT_LOCKDOWN.filter((value, index, values) => !(value === '-c' && values[index + 1] === 'mcp_servers={}') && !(value === 'mcp_servers={}' && values[index - 1] === '-c')) : chat ? CODEX_CHAT_LOCKDOWN : ['-s', sandbox, ...workFolders.slice(1).flatMap((folder) => ['--add-dir', folder])];
      const args = ['exec', '--json', '--skip-git-repo-check', ...codexLockdown, '-C', dir, 'resume', threadId, '-'];
      if (allowBrowser) this.addBrowserMcp('codex', args);
      return this.spawnRun({ key: sessionId, agent, exe: this.codexExe, args, cwd: dir, text, mode: chat ? 'chat' : sandbox });
    }

    const id = String(sessionId).replace(/^claude:/, '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Unknown session id.');
    const session = this.hub[`claude:${id}`] || {};
    const chat = session.kind === 'chat';
    const readOnly = session.kind === 'read';
    const allowBrowser = !!session.browserEnabled;
    // Never escalate to bypassPermissions from a side channel, and never let a
    // read-only Room member start writing.
    const permissionMode = chat || readOnly ? 'plan' : SAFE_MODES.has(mode) ? mode : 'auto';
    if (live && live.kind === 'background') return this.sendBackground({ sessionId, id, cwd, text, permissionMode, live });

    const args = ['-p', '--resume', id, '--output-format', 'stream-json', '--verbose'];
    args.push(...(chat ? CLAUDE_CHAT_LOCKDOWN : readOnly ? CLAUDE_READ_ONLY : ['--permission-mode', permissionMode]));
    const workFolders = chat ? [] : session.workFolders || [];
    for (const folder of workFolders.slice(1)) args.push('--add-dir', folder);
    if (allowBrowser) this.addBrowserMcp('claude', args);
    // Resume the original transcript so messages from the hub appear in the
    // same VS Code conversation. The caller blocks sends while it is busy.
    const dir = chat ? this.chatDir() : workFolders[0] && fs.existsSync(workFolders[0]) ? workFolders[0] : cwd && fs.existsSync(cwd) ? cwd : os.homedir();
    this.spawnRun({ key: sessionId, agent, exe: this.exe, args, cwd: dir, text, mode: permissionMode, requestedId: id });
  }

  addBrowserMcp(agent, args) {
    if (!this.browserConfig) throw new Error('The isolated browser service is unavailable.');
    const config = this.browserConfig(agent);
    if (agent === 'claude') {
      args.push('--mcp-config', JSON.stringify({ mcpServers: { agent_watch_browser: config } }));
      return;
    }
    const toml = (value) => JSON.stringify(String(value));
    const server = `mcp_servers.agent_watch_browser={command=${toml(config.command)},args=[${config.args.map(toml).join(',')}],env={${Object.entries(config.env || {}).map(([key, value]) => `${key}=${toml(value)}`).join(',')}}}`;
    const commandIndex = args.indexOf('-C');
    args.splice(commandIndex < 0 ? args.length : commandIndex, 0, '-c', server);
  }

  // ---- Claude sign-in ----------------------------------------------------------

  // { loggedIn } from the CLI, or null when it can't tell (not installed, offline).
  claudeAuthStatus() {
    if (!this.exe) return Promise.resolve(null);
    return new Promise((resolve) => {
      execFile(this.exe, [...(this.cliPrefix || []), 'auth', 'status', '--json'], { windowsHide: true, timeout: 20000 }, (err, stdout) => {
        try { resolve({ loggedIn: !!JSON.parse(stdout).loggedIn }); } catch { resolve(err && err.code === 1 ? { loggedIn: false } : null); }
      });
    });
  }

  // Runs the CLI's own sign-in: it opens the browser, the user approves there,
  // and the CLI stores the new login where every Claude run reads it.
  claudeSignIn() {
    if (this.signingIn) return this.signingIn;
    this.signingIn = new Promise((resolve) => {
      const child = spawn(this.exe, [...(this.cliPrefix || []), 'auth', 'login'], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let out = '';
      let announced = false;
      const keep = (c) => {
        out = (out + c.toString('utf8')).slice(-4000);
        // The sign-in page address, in case the browser didn't open by itself.
        const url = !announced && /https:\/\/\S+/.exec(out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''));
        if (url) {
          announced = true;
          this.emit('signin-url', url[0]);
        }
      };
      child.stdout.on('data', keep);
      child.stderr.on('data', keep);
      // Give up after 10 minutes so a forgotten browser tab doesn't hang it.
      const timer = setTimeout(() => this.stopProcess(child), 10 * 60_000);
      const done = (ok, error) => {
        clearTimeout(timer);
        this.signingIn = null;
        this.signInChild = null;
        const url = /https:\/\/\S+/.exec(out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ''));
        resolve({ ok, error, url: url ? url[0] : null });
      };
      this.signInChild = child;
      child.on('error', (e) => done(false, e.message));
      child.on('close', (code) => done(code === 0, code === 0 ? '' : 'Sign-in was not finished.'));
    });
    return this.signingIn;
  }

  // Fallback when the browser shows a code instead of returning by itself.
  claudeSignInCode(code) {
    const child = this.signInChild;
    if (!child || !child.stdin.writable) return false;
    child.stdin.write(String(code).trim() + '\n');
    return true;
  }

  cancelClaudeSignIn() {
    if (this.signInChild) this.stopProcess(this.signInChild);
  }

  stopProcess(child) {
    if (!child || !child.pid || child.exitCode !== null) return;
    if (IS_WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else child.kill();
  }

  // ---- shared runner -----------------------------------------------------------

  spawnRun({ key, agent, exe, args, cwd, text, mode, requestedId, onId, starting, kind }) {
    const child = spawn(exe, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.running.set(key, child);
    // A run that reported a fatal error (e.g. an expired login) counts as
    // failed even if the CLI exits 0, so autopilot never relays into it.
    // It is reported once, with the 'closed' event.
    let fatal = '';
    let authFailed = false;
    const emit = (ev) => {
      if (ev.kind === 'error' && ev.fatal) {
        if (!fatal) fatal = ev.text;
        if (ev.auth) authFailed = true;
        return;
      }
      this.emit('event', { sessionId: key, agent, ...ev });
    };
    emit({ kind: 'sent', text, mode: mode || kind, ts: Date.now(), starting: !!starting });
    child.stdin.end(text);

    let announced = false;
    const gotId = (raw) => {
      if (announced || !raw) return;
      announced = true;
      if (onId) onId(raw);
      if (starting) emit({ kind: 'started', raw, threadKind: kind });
      else if (agent === 'claude' && requestedId && raw !== requestedId) emit({ kind: 'forked', raw });
    };
    const commands = new Set(); // Claude shell calls still waiting for their output
    const handle = agent === 'codex' ? (l) => this.codexLine(l, emit, gotId) : (l) => this.claudeLine(l, emit, gotId, commands);

    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) handle(line);
    });
    let err = '';
    child.stderr.on('data', (c) => (err += c.toString('utf8')));
    child.on('error', (e) => emit({ kind: 'error', text: e.message }));
    child.on('close', (code) => {
      if (buf.trim()) handle(buf);
      this.running.delete(key);
      if (fatal) emit({ kind: 'closed', code: code || 1, text: fatal, auth: authFailed });
      else emit({ kind: 'closed', code, text: code ? err.trim().split('\n').slice(-3).join(' ') : '' });
    });
  }

  // Shell commands an AI runs, and their output, for the terminal feed:
  // { kind: 'command', callId, command } then { kind: 'command-output', callId, output, exitCode }.
  claudeLine(line, emit, gotId, commands = new Set()) {
    const d = parse(line);
    if (!d) return;
    if (d.type === 'system' && d.subtype === 'init') gotId(d.session_id);
    else if (d.type === 'assistant' && (d.error || syntheticError(d))) {
      // The CLI reports API failures as a synthetic assistant message; that
      // text is an error, not something the AI said.
      const text = ((d.message && d.message.content) || []).map((p) => p.text || '').join(' ').trim() || d.error;
      // Older CLIs leave out `error`; the text still says it's a sign-in problem.
      const auth = d.error === 'authentication_failed' || /^Failed to authenticate\b|claude auth login|please run \/login/i.test(text);
      emit({ kind: 'error', fatal: true, auth, text: auth ? 'Claude needs you to sign in again. Click “Sign in to Claude” — this message is sent again once you are signed in.' : text });
    } else if (d.type === 'assistant') {
      for (const part of (d.message && d.message.content) || []) {
        if (part.type === 'text' && part.text.trim()) emit({ kind: 'reply', text: part.text });
        else if (part.type === 'tool_use') {
          emit({ kind: 'tool', text: part.name });
          if (/^(Bash|PowerShell)$/.test(part.name) && part.input && part.input.command) {
            commands.add(part.id);
            emit({ kind: 'command', callId: part.id, command: String(part.input.command) });
          }
        }
      }
    } else if (d.type === 'user') {
      for (const part of (d.message && Array.isArray(d.message.content) && d.message.content) || []) {
        if (part.type !== 'tool_result' || !commands.delete(part.tool_use_id)) continue;
        const output = typeof part.content === 'string' ? part.content : (part.content || []).map((c) => c.text || '').join('');
        emit({ kind: 'command-output', callId: part.tool_use_id, output: output.slice(-20000), exitCode: part.is_error ? 1 : 0 });
      }
    } else if (d.type === 'result') {
      emit({ kind: 'done', ok: d.subtype === 'success', ms: d.duration_ms });
    }
  }

  codexLine(line, emit, gotId) {
    const d = parse(line);
    if (!d) return;
    if (d.type === 'thread.started') gotId(d.thread_id);
    else if (d.type === 'item.started' && d.item && d.item.type === 'command_execution') emit({ kind: 'command', callId: d.item.id, command: String(d.item.command || '') });
    else if (d.type === 'item.completed' && d.item && d.item.type === 'command_execution') {
      emit({ kind: 'tool', text: d.item.type });
      emit({ kind: 'command-output', callId: d.item.id, command: String(d.item.command || ''), output: String(d.item.aggregated_output || '').slice(-20000), exitCode: d.item.exit_code ?? null });
    } else if (d.type === 'item.completed' && d.item) {
      if (d.item.type === 'agent_message' && d.item.text) emit({ kind: 'reply', text: d.item.text });
      // "error" items are startup notices (e.g. a disabled feature), not actions.
      else if (d.item.type !== 'reasoning' && d.item.type !== 'error') emit({ kind: 'tool', text: d.item.type });
    } else if (d.type === 'turn.completed') emit({ kind: 'done', ok: true });
    else if (d.type === 'turn.failed' || d.type === 'error') emit({ kind: 'error', text: (d.error && d.error.message) || d.message || 'Codex reported an error.' });
  }

  // A background agent can't take input from outside while it runs, so: stop
  // it (the conversation is kept) and resume it in the background under the
  // same id with the new message. Replies then show up through its log.
  async sendBackground({ sessionId, id, cwd, text, permissionMode, live }) {
    if (live.status === 'busy') throw new Error('The agent is still working. Send when it is idle, or stop it first.');
    const emit = (ev) => this.emit('event', { sessionId, agent: 'claude', ...ev });
    this.running.set(sessionId, null);
    emit({ kind: 'sent', text, mode: permissionMode, ts: Date.now(), background: true });
    const call = (args) =>
      new Promise((resolve) => {
        const c = spawn(this.exe, args, { cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(), windowsHide: true });
        let out = '';
        c.stdout.on('data', (d) => (out += d));
        c.stderr.on('data', (d) => (out += d));
        c.on('error', (e) => resolve({ code: -1, out: e.message }));
        c.on('close', (code) => resolve({ code, out: out.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '') }));
      });
    try {
      if (live.shortId) await call(['stop', live.shortId]);
      // "--" so a message starting with dashes is never read as a flag.
      const r = await call(['--bg', '--resume', id, '--permission-mode', permissionMode, '--', text]);
      const copy = /started a copy as ([0-9a-f]{6,})/i.exec(r.out);
      if (copy) emit({ kind: 'note', text: `running as a copy (${copy[1]})` });
      emit(r.code === 0 ? { kind: 'note', text: 'running in the background — replies appear below as it works' } : { kind: 'error', text: r.out.trim().split('\n').pop() });
    } finally {
      this.running.delete(sessionId);
      emit({ kind: 'closed', code: 0, background: true });
    }
  }

  // Processes the hub itself is running for a session (to measure them).
  pidsFor(sessionId, forks) {
    const out = [];
    for (const [key, child] of this.running) {
      if (child && child.pid && (key === sessionId || (forks && forks.get(key) === sessionId))) out.push(child.pid);
    }
    return out;
  }

  // ---- Ollama: local models over its HTTP API ---------------------------------

  async ollamaModels() {
    const get = (p) =>
      new Promise((resolve) => {
        http.get({ ...OLLAMA, path: p, timeout: 2000 }, (res) => {
          let b = '';
          res.on('data', (d) => (b += d));
          res.on('end', () => {
            try {
              resolve(JSON.parse(b));
            } catch {
              resolve(null);
            }
          });
        }).on('error', () => resolve(null));
      });
    const tags = await get('/api/tags');
    if (!tags) throw new Error('Ollama isn’t running (nothing answers on port 11434).');
    return Array.isArray(tags.models) ? tags.models.map((model) => ({ name: model.name, size: model.size, details: model.details || {} })) : [];
  }

  async ollamaModel(preferred = 'auto') {
    const get = (p) =>
      new Promise((resolve) => {
        http.get({ ...OLLAMA, path: p, timeout: 2000 }, (res) => {
          let b = '';
          res.on('data', (d) => (b += d));
          res.on('end', () => {
            try {
              resolve(JSON.parse(b));
            } catch {
              resolve(null);
            }
          });
        }).on('error', () => resolve(null));
      });
    if (preferred && preferred !== 'auto') {
      const models = await this.ollamaModels();
      if (!models.some((model) => model.name === preferred)) throw new Error(`Selected Ollama model “${preferred}” is not installed.`);
      return preferred;
    }
    const ps = await get('/api/ps');
    if (ps && ps.models && ps.models[0]) return ps.models[0].name;
    const tags = await get('/api/tags');
    if (tags && tags.models && tags.models[0]) return tags.models[0].name;
    if (!tags) throw new Error('Ollama isn’t running (nothing answers on port 11434).');
    throw new Error('Ollama has no models installed — run “ollama pull <model>”.');
  }

  ollamaToolDefinitions(config) {
    if (!config) return [];
    const folders = config.cwd ? config.folders && config.folders.length ? config.folders : [{ name: path.basename(config.cwd), path: config.cwd }] : [];
    const folderProperty = folders.length > 1 ? { folder: { type: 'string', enum: folders.map((folder) => folder.name), description: 'Choose one of the explicitly granted workspace folders.' } } : {};
    const folderRequired = folders.length > 1 ? ['folder'] : [];
    const schema = (properties, required) => ({ type: 'object', properties: { ...properties, ...folderProperty }, required: [...required, ...folderRequired] });
    const tools = [];
    if (config.cwd) tools.push(
      { type: 'function', function: { name: 'list_files', description: 'List files and folders inside one of the explicitly granted workspace folders.', parameters: schema({ path: { type: 'string', description: 'Workspace-relative folder path; use . for the root.' } }, ['path']) } },
      { type: 'function', function: { name: 'read_file', description: 'Read a UTF-8 text file inside one of the explicitly granted workspace folders.', parameters: schema({ path: { type: 'string', description: 'Workspace-relative file path.' } }, ['path']) } },
      ...(config.readOnly ? [] : [{ type: 'function', function: { name: 'write_file', description: 'Create or replace a UTF-8 text file only inside an explicitly granted workspace folder.', parameters: schema({ path: { type: 'string', description: 'Workspace-relative file path. Parent folder must already exist.' }, content: { type: 'string', description: 'Complete new file contents.' } }, ['path', 'content']) } }]),
      { type: 'function', function: { name: 'search_files', description: 'Search files only inside an explicitly granted workspace folder for a literal text query.', parameters: schema({ query: { type: 'string', description: 'Text to search for.' }, path: { type: 'string', description: 'Workspace-relative folder to search; use . for the root.' } }, ['query', 'path']) } }
    );
    if (config.allowScripts && config.cwd) {
      tools.push(
        { type: 'function', function: { name: 'list_project_scripts', description: 'List conventional test/build scripts from package.json in one of the granted folders. This does not run code.', parameters: schema({}, []) } },
        { type: 'function', function: { name: 'run_project_script', description: 'Request one-time user approval to run a conventional package.json script in one of the granted folders. The script does not run until the user clicks Approve once in Agent Watch.', parameters: schema({ script: { type: 'string', pattern: '^(test|check|lint|typecheck|build)(:[A-Za-z0-9:_-]+)?$', description: 'Exact allowed script name from package.json.' } }, ['script']) } }
      );
    }
    if (config.allowBrowser) {
      const browserTool = (name, description, properties = {}, required = []) => ({
        type: 'function',
        function: { name, description, parameters: { type: 'object', properties, ...(required.length ? { required } : {}) } },
      });
      tools.push(
        browserTool('browser_search', 'Search public web pages in the isolated Agent Watch browser.', { query: { type: 'string' } }, ['query']),
        browserTool('browser_open', 'Open a public HTTPS page in the isolated Agent Watch browser.', { url: { type: 'string' } }, ['url']),
        browserTool('browser_read', 'Read the current public page title, URL and visible text.'),
        browserTool('browser_click', 'Click a page element using a CSS selector in the isolated browser.', { selector: { type: 'string' } }, ['selector']),
        browserTool('browser_type', 'Type into a browser field. Set sensitive=true for any email, login, credential, verification code or personal information; Agent Watch will require approval before entering it.', {
          selector: { type: 'string' },
          text: { type: 'string' },
          sensitive: { type: 'boolean', description: 'Set true when text contains an email, credential, verification code or personal data.' },
        }, ['selector', 'text']),
        browserTool('browser_press', 'Press Enter, Tab, Escape, Space or an arrow key in the isolated browser.', { key: { type: 'string', enum: ['Enter', 'Tab', 'Escape', 'Space', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'] } }, ['key']),
        browserTool('browser_back', 'Navigate back in the isolated browser.')
      );
    }
    if (config.allowWeb) {
      tools.push({ type: 'function', function: { name: 'fetch_webpage', description: 'Fetch a public HTTPS webpage when the user enabled web access. Private/local network addresses and redirects are blocked.', parameters: { type: 'object', properties: { url: { type: 'string', description: 'Public HTTPS URL to read.' } }, required: ['url'] } } });
    }
    return tools;
  }

  ollamaWorkspaceRoot(config, selected) {
    const folders = config && config.folders && config.folders.length ? config.folders : config && config.cwd ? [{ name: path.basename(config.cwd), path: config.cwd }] : [];
    if (!folders.length) throw new Error('No workspace access was granted for this conversation.');
    if (!selected && folders.length === 1) return folders[0].path;
    const folder = folders.find((item) => item.name === selected);
    if (!folder) throw new Error('Choose one of the granted workspace folders.');
    return folder.path;
  }

  workspacePath(root, input, { directory = false } = {}) {
    if (typeof input !== 'string' || !input.trim() || path.isAbsolute(input) || path.win32.isAbsolute(input)) throw new Error('Use a workspace-relative path.');
    const base = fs.realpathSync(root);
    const target = path.resolve(base, input);
    const relative = path.relative(base, target);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error('That path is outside the granted workspace.');
    if (!fs.existsSync(target)) throw new Error('That path does not exist.');
    const real = fs.realpathSync(target);
    const realRelative = path.relative(base, real);
    if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) throw new Error('That path resolves outside the granted workspace.');
    const stat = fs.statSync(real);
    if (directory ? !stat.isDirectory() : !stat.isFile()) throw new Error(directory ? 'That path is not a folder.' : 'That path is not a regular file.');
    return real;
  }

  workspaceWritePath(root, input) {
    if (typeof input !== 'string' || !input.trim() || path.isAbsolute(input) || path.win32.isAbsolute(input)) throw new Error('Use a workspace-relative path.');
    const base = fs.realpathSync(root);
    const target = path.resolve(base, input);
    const relative = path.relative(base, target);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !relative) throw new Error('That path is outside the granted workspace.');
    const parent = fs.realpathSync(path.dirname(target));
    const parentRelative = path.relative(base, parent);
    if (parentRelative === '..' || parentRelative.startsWith(`..${path.sep}`) || path.isAbsolute(parentRelative)) throw new Error('That path resolves outside the granted workspace.');
    if (fs.existsSync(target)) {
      const real = fs.realpathSync(target);
      const realRelative = path.relative(base, real);
      if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) throw new Error('That path resolves outside the granted workspace.');
      if (!fs.statSync(real).isFile()) throw new Error('Only regular files can be written.');
      return real;
    }
    return path.join(parent, path.basename(target));
  }

  async ollamaTool(name, args, config) {
    if (String(name).startsWith('browser_')) {
      if (!config.allowBrowser || !this.browserRequest) throw new Error('Browser permission is disabled for this Room.');
      const result = await this.browserRequest({ agent: 'ollama', action: name.slice('browser_'.length), args });
      return typeof result === 'string' ? result : JSON.stringify(result);
    }
    if (name === 'fetch_webpage') return this.fetchPublicPage(args.url, !!(config && config.allowWeb));
    const root = this.ollamaWorkspaceRoot(config, args.folder);
    if (name === 'list_project_scripts' || name === 'run_project_script') {
      if (!config.allowScripts) throw new Error('Project script execution is disabled. Ask the user to enable it in Room settings.');
      const scripts = this.projectScripts(root);
      if (name === 'list_project_scripts') return scripts.length ? `Allowed package scripts in ${path.basename(root)}: ${scripts.join(', ')}` : 'No conventional test/build scripts found (allowed names start with test, check, lint, typecheck, or build).';
      throw new Error('Project scripts must be approved by the user in the Room before they can run.');
    }
    if (name === 'list_files') {
      const dir = this.workspacePath(root, args.path || '.', { directory: true });
      return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.name !== '.' && entry.name !== '..').slice(0, 200).map((entry) => `${entry.isDirectory() ? '[dir] ' : ''}${entry.name}`).join('\n') || '(empty folder)';
    }
    if (name === 'read_file') {
      const file = this.workspacePath(root, args.path);
      const stat = fs.statSync(file);
      if (stat.size > 1024 * 1024) throw new Error('File is larger than the 1 MB read limit.');
      const text = fs.readFileSync(file, 'utf8');
      if (text.includes('\0')) throw new Error('Binary files cannot be read as text.');
      return text.slice(0, 24000) || '(empty file)';
    }
    if (name === 'write_file') {
      if (config.readOnly) throw new Error('You are read-only in this Room; describe the change instead.');
      const content = String(args.content ?? '');
      if (Buffer.byteLength(content, 'utf8') > 1024 * 1024) throw new Error('Writes are limited to 1 MB per file.');
      const file = this.workspaceWritePath(root, args.path);
      fs.writeFileSync(file, content, 'utf8');
      return `Wrote ${path.relative(root, file)} (${Buffer.byteLength(content, 'utf8')} bytes).`;
    }
    if (name === 'search_files') {
      const query = String(args.query || '');
      if (!query || query.length > 200) throw new Error('Search query must be 1–200 characters.');
      const start = this.workspacePath(root, args.path || '.', { directory: true });
      const found = [];
      const skip = new Set(['.git', 'node_modules', '.venv', 'venv', 'dist', 'build']);
      const visit = (dir, depth) => {
        if (depth > 8 || found.length >= 40) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (found.length >= 40) break;
          if (entry.name.startsWith('.') || skip.has(entry.name) || entry.isSymbolicLink()) continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) visit(full, depth + 1);
          else if (entry.isFile()) {
            let text;
            try {
              if (fs.statSync(full).size > 256 * 1024) continue;
              text = fs.readFileSync(full, 'utf8');
            } catch {
              continue;
            }
            if (text.includes('\0')) continue;
            const lines = text.split(/\r?\n/);
            lines.forEach((line, i) => {
              if (found.length < 40 && line.toLowerCase().includes(query.toLowerCase())) found.push(`${path.relative(root, full)}:${i + 1}: ${line.slice(0, 240)}`);
            });
          }
        }
      };
      visit(start, 0);
      return found.join('\n') || 'No matches found.';
    }
    throw new Error(`Unknown tool: ${name}`);
  }

  projectScripts(root) {
    const manifest = this.workspacePath(root, 'package.json');
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(manifest, 'utf8')); }
    catch { throw new Error('Could not read a valid package.json in that folder.'); }
    return Object.keys(pkg.scripts || {}).filter((script) => PROJECT_SCRIPT.test(script)).sort();
  }

  requestProjectScriptApproval({ sessionId, handle, root, script }) {
    if (!handle || handle.cancelled) return Promise.resolve(false);
    if (!this.ollamaConfigs.get(handle.conv)?.allowScripts) return Promise.resolve(false);
    if (!PROJECT_SCRIPT.test(script) || !this.projectScripts(root).includes(script)) return Promise.reject(new Error('Choose an existing conventional script from list_project_scripts.'));
    const approvalId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.resolveProjectScriptApproval(approvalId, false), 120_000);
      this.pendingScriptApprovals.set(approvalId, { resolve, timer, handle, sessionId, script, root });
      handle.pendingApprovals.add(approvalId);
      this.emit('event', { sessionId, agent: 'ollama', kind: 'script-approval-required', approvalId, script, folder: root, ts: Date.now() });
    });
  }

  resolveProjectScriptApproval(approvalId, approved) {
    const pending = this.pendingScriptApprovals.get(approvalId);
    if (!pending) return false;
    this.pendingScriptApprovals.delete(approvalId);
    clearTimeout(pending.timer);
    pending.handle.pendingApprovals.delete(approvalId);
    pending.resolve(!!approved && !pending.handle.cancelled);
    return true;
  }

  async runApprovedProjectScript({ sessionId, handle, root, script }) {
    const approved = await this.requestProjectScriptApproval({ sessionId, handle, root, script });
    if (handle.cancelled) throw new Error('Ollama request stopped.');
    if (!approved) return `User declined to run npm run ${script}. Do not ask again unless they explicitly request it.`;
    this.emit('event', { sessionId, agent: 'ollama', kind: 'tool', text: `Running npm run ${script}` });
    const callId = `npm:${Date.now()}`;
    this.emit('event', { sessionId, agent: 'ollama', kind: 'command', callId, command: `npm run ${script}`, cwd: root });
    try {
      const result = await this.runProjectScript(root, script);
      const exit = /\nExit code: (\S+)\n/.exec(result);
      this.emit('event', { sessionId, agent: 'ollama', kind: 'command-output', callId, output: result.split('\n').slice(2).join('\n'), exitCode: exit ? Number(exit[1]) : null });
      return result;
    } catch (err) {
      this.emit('event', { sessionId, agent: 'ollama', kind: 'command-output', callId, output: err.message, exitCode: 1 });
      throw err;
    }
  }

  runProjectScript(root, script) {
    return new Promise((resolve, reject) => {
      const command = process.platform === 'win32' ? 'cmd.exe' : 'npm';
      const commandArgs = process.platform === 'win32' ? ['/d', '/s', '/c', `npm.cmd run ${script}`] : ['run', script];
      let output = '';
      let settled = false;
      let child;
      let timer;
      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        err ? reject(err) : resolve(result);
      };
      const collect = (chunk) => {
        output += chunk.toString('utf8');
        if (output.length > 64_000) output = output.slice(-64_000);
      };
      try {
        // Own process group off Windows, so a timeout can stop npm and everything it started.
        child = spawn(command, commandArgs, { cwd: root, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        return finish(new Error(`Could not start npm: ${err.message}`));
      }
      child.stdout.on('data', collect);
      child.stderr.on('data', collect);
      child.on('error', (err) => finish(new Error(`Could not start npm: ${err.message}`)));
      child.on('close', (code, signal) => finish(null, `npm run ${script}\nExit code: ${code == null ? signal || 'unknown' : code}\n${output || '(no output)'}`));
      timer = setTimeout(() => {
        if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        else if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            child.kill('SIGKILL');
          }
        }
        finish(new Error(`npm run ${script} exceeded the 120 second limit.`));
      }, 120_000);
    });
  }

  async fetchPublicPage(value, allowed) {
    if (!allowed) throw new Error('Web access was not enabled for this workspace conversation.');
    let url;
    try {
      url = new URL(String(value));
    } catch {
      throw new Error('Provide a valid public HTTPS URL.');
    }
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Only public HTTPS pages are allowed.');
    const hostname = url.hostname.toLowerCase();
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || net.isIP(hostname) && !this.isPublicIp(hostname)) throw new Error('Private and local network addresses are blocked.');
    const addresses = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some((entry) => !this.isPublicIp(entry.address))) throw new Error('The page resolves to a private or reserved network address.');
    const address = addresses[0];
    return new Promise((resolve, reject) => {
      const req = https.get(url, { timeout: 10000, lookup: (_host, _options, callback) => callback(null, address.address, address.family) }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          return reject(new Error('Webpage redirects are blocked; fetch the destination URL directly.'));
        }
        let size = 0;
        const chunks = [];
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 1024 * 1024) req.destroy(new Error('Webpage response exceeded the 1 MB limit.'));
          else chunks.push(chunk);
        });
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error(`Webpage returned HTTP ${res.statusCode}.`));
          let text = Buffer.concat(chunks).toString('utf8');
          if (/text\/html/i.test(res.headers['content-type'] || '')) {
            text = text.replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'");
          }
          resolve(text.replace(/[ \t\r]+/g, ' ').replace(/\n\s+/g, '\n').slice(0, 16000) || '(no readable page text)');
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('Webpage request timed out.')));
      req.on('error', reject);
    });
  }

  isPublicIp(value) {
    if (net.isIPv4(value)) {
      const octets = value.split('.').map(Number);
      const [a, b, c] = octets;
      return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168 || a === 100 && b >= 64 && b <= 127 || a === 192 && b === 0 && c === 0 || a === 192 && b === 0 && c === 2 || a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) || a === 203 && b === 0 && c === 113);
    }
    if (net.isIPv6(value)) {
      const address = value.toLowerCase();
      return address.startsWith('2') || address.startsWith('3') ? !address.startsWith('2001:db8:') : false;
    }
    return false;
  }

  // Ollama has no VRAM cap option; limit GPU layers (num_gpu) so weights fit the budget and the rest spills to RAM.
  async ollamaGpuLayers(model) {
    this._gpuLayers = this._gpuLayers || new Map();
    if (this._gpuLayers.has(model)) return this._gpuLayers.get(model);
    const post = (p, payload) =>
      new Promise((resolve) => {
        const r = http.request({ ...OLLAMA, path: p, method: 'POST', timeout: 5000, headers: { 'content-type': 'application/json' } }, (res) => {
          let b = '';
          res.on('data', (d) => (b += d));
          res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
        });
        r.on('error', () => resolve(null));
        r.end(JSON.stringify(payload));
      });
    let layers;
    const info = await post('/api/show', { model });
    const mi = info && info.model_info;
    const key = mi && Object.keys(mi).find((k) => k.endsWith('.block_count'));
    if (key) {
      const total = Number(mi[key]) + 1;
      const models = await this.ollamaModels().catch(() => []);
      const size = (models.find((m) => m.name === model) || {}).size;
      const budget = (OLLAMA_MAX_VRAM_GB - OLLAMA_VRAM_RESERVE_GB) * 1024 ** 3;
      if (size && size > budget) layers = Math.max(0, Math.floor((total * budget) / size));
    }
    this._gpuLayers.set(model, layers);
    return layers;
  }

  async requestOllama(model, history, tools, handle) {
    const numGpu = await this.ollamaGpuLayers(model);
    return new Promise((resolve, reject) => {
      let settled = false;
      let buffer = '';
      let content = '';
      let streamedContent = 0;
      const toolCalls = [];
      const allowedTools = new Set(tools.map((tool) => tool.function.name));
      const finish = (err, message) => {
        if (settled) return;
        settled = true;
        err ? reject(err) : resolve({ role: 'assistant', content, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) });
      };
      const body = JSON.stringify({ model, messages: history.slice(-40), ...(tools.length ? { tools } : {}), ...(numGpu !== undefined ? { options: { num_gpu: numGpu } } : {}), stream: true });
      const req = http.request({ ...OLLAMA, path: '/api/chat', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
        const line = (raw) => {
          if (!raw.trim() || settled) return;
          let item;
          try { item = JSON.parse(raw); } catch { return; }
          if (item.error) return finish(new Error(item.error));
          if (item.message) {
            const delta = item.message.content || '';
            content += delta;
            if (delta && handle.onText) {
              const candidate = content.trimStart();
              // Buffer possible plain-JSON/fenced tool calls until Ollama's
              // done marker tells us whether they should be executed.
              if (allowedTools.size && (candidate.startsWith('{') || candidate.startsWith('```'))) handle.deferredToolText = true;
              if (!handle.deferredToolText) {
                handle.onText(delta);
                streamedContent = content.length;
              }
            }
            if (Array.isArray(item.message.tool_calls)) toolCalls.push(...item.message.tool_calls);
          }
          if (item.done) {
            // Some smaller Ollama templates serialize a tool call as JSON
            // assistant text instead of using the native tool_calls field.
            // Convert only exact known tool names; never execute arbitrary text.
            if (!toolCalls.length && content.trim()) {
              const candidate = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
              try {
                const parsed = JSON.parse(candidate);
                const name = parsed.name || parsed.function || parsed.tool;
                const args = parsed.arguments || parsed.parameters || parsed.input || {};
                if (typeof name === 'string' && allowedTools.has(name) && args && typeof args === 'object' && !Array.isArray(args)) {
                  toolCalls.push({ function: { name, arguments: args } });
                  content = '';
                  streamedContent = 0;
                }
              } catch {}
            }
            if (handle.onText && content.length > streamedContent) handle.onText(content.slice(streamedContent));
            finish(null);
          }
        };
        res.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          const lines = buffer.split('\n');
          buffer = lines.pop();
          lines.forEach(line);
        });
        res.on('end', () => { line(buffer); if (!settled) finish(new Error('Ollama ended the response unexpectedly.')); });
        res.on('error', (err) => finish(err));
      });
      handle.req = req;
      req.on('error', (err) => finish(err));
      req.end(body);
    });
  }

  ollamaChat({ key, conv, config = { cwd: null, allowWeb: false }, text, reserved = false }) {
    if (!reserved && this.ollamaBusy.has(conv)) throw new Error('A message to this session is still running.');
    this.ollamaBusy.add(conv);
    const emit = (ev) => this.emit('event', { sessionId: key, agent: 'ollama', ...ev });
    this.ollamaHistory = this.ollamaHistory || new Map();
    let history = this.ollamaHistory.get(conv);
    if (!history) {
      history = [];
      if (config.cwd) {
        const folders = config.folders && config.folders.length ? config.folders.map((folder) => `${folder.name}: ${folder.path}`).join('\n') : config.cwd;
        history.push({ role: 'system', content: `You are Ollama, a local coding assistant. You may use the tools only inside these user-approved workspace folders:\n${folders}\nAll file paths are relative to the selected folder. Never attempt to escape them, access other files, or execute shell commands; no shell tool exists. Ask before risky or destructive edits. ${config.allowWeb ? 'Web access is enabled only through fetch_webpage, which can read public HTTPS pages.' : 'Web access is disabled.'} ${config.allowBrowser ? 'You may also use the isolated Agent Watch browser for public HTTPS search, reading and ordinary interaction. Set sensitive=true when browser_type would enter an email, code, login or personal data so the user can approve. Every download needs user approval.' : 'Browser tools are disabled.'}` });
      }
    }
    history.push({ role: 'user', content: String(text || '').trim() });
    this.ollamaHistory.set(conv, history);
    const tools = this.ollamaToolDefinitions(config);
    const handle = { pid: null, req: null, cancelled: false, conv, agent: 'ollama', pendingApprovals: new Set(), onText: null, deltaBuffer: '', deltaTimer: null };
    this.running.set(key, handle);
    emit({ kind: 'sent', text, mode: config.cwd ? 'workspace' : 'local', ts: Date.now() });
    let finished = false;
    const finish = (code, err) => {
      if (finished) return;
      finished = true;
      if (handle.deltaTimer) clearTimeout(handle.deltaTimer);
      if (handle.deltaBuffer) emit({ kind: 'reply-delta', text: handle.deltaBuffer });
      handle.deltaBuffer = '';
      this.running.delete(key);
      this.ollamaBusy.delete(conv);
      if (err) emit({ kind: 'error', text: err });
      emit({ kind: 'closed', code, text: err || '' });
    };
    (async () => {
      try {
        const model = await this.ollamaModel(config.model || 'auto');
        let lastDeltaAt = 0;
        const flushDelta = () => {
          handle.deltaTimer = null;
          if (!handle.deltaBuffer || handle.cancelled) return;
          const text = handle.deltaBuffer;
          handle.deltaBuffer = '';
          lastDeltaAt = Date.now();
          emit({ kind: 'reply-delta', text });
        };
        handle.onText = (delta) => {
          if (handle.cancelled) return;
          handle.deltaBuffer += delta;
          if (Date.now() - lastDeltaAt >= 50) flushDelta();
          else if (!handle.deltaTimer) handle.deltaTimer = setTimeout(flushDelta, 50 - (Date.now() - lastDeltaAt));
        };
        for (let round = 0; round <= 8; round++) {
          if (handle.cancelled) throw new Error('Ollama request stopped.');
          const message = await this.requestOllama(model, history, tools, handle);
          if (handle.cancelled) throw new Error('Ollama request stopped.');
          if (message.tool_calls && tools.length && round < 8) {
            history.push(message);
            for (const call of message.tool_calls.slice(0, 6)) {
              if (handle.cancelled) throw new Error('Ollama request stopped.');
              const fn = call.function || {};
              let args = fn.arguments || {};
              if (typeof args === 'string') {
                try { args = JSON.parse(args); } catch { args = {}; }
              }
              const toolName = String(fn.name || 'workspace tool');
              const toolText = toolName === 'run_project_script' ? `Waiting for approval: npm run ${String(args.script || '')}` : toolName;
              emit({ kind: 'tool', text: toolText });
              let output;
              try {
                if (String(fn.name || '').startsWith('browser_')) {
                  output = await this.ollamaTool(fn.name, args, config);
                } else if (fn.name === 'run_project_script') {
                  if (!config.allowScripts) throw new Error('Project script execution is disabled.');
                  const root = this.ollamaWorkspaceRoot(config, args.folder);
                  const script = String(args.script || '');
                  output = await this.runApprovedProjectScript({ sessionId: key, handle, root, script });
                } else output = await this.ollamaTool(fn.name, args, config);
              }
              catch (err) { output = `Tool error: ${err.message}`; }
              history.push({ role: 'tool', content: String(output).slice(0, 16000), ...(fn.name ? { name: fn.name } : {}) });
            }
            continue;
          }
          history.push({ role: 'assistant', content: message.content || '' });
          flushDelta();
          if (message.content && message.content.trim()) emit({ kind: 'reply', text: message.content.trim() });
          emit({ kind: 'done', ok: true });
          if (history.length > 41) this.ollamaHistory.set(conv, [history[0], ...history.slice(-40)]);
          return finish(0);
        }
        throw new Error('Ollama reached the workspace tool-call limit for one message.');
      } catch (err) {
        finish(1, err.message || String(err));
      }
    })();
    return key;
  }

  stop(sessionId) {
    const child = this.running.get(sessionId);
    if (child && Object.hasOwn(child, 'cancelled')) {
      child.cancelled = true;
      for (const approvalId of [...(child.pendingApprovals || [])]) this.resolveProjectScriptApproval(approvalId, false);
      if (child.req) child.req.destroy(new Error('Ollama request stopped.'));
      this.running.delete(sessionId);
      return true;
    }
    if (!child || !child.pid) return false; // unknown, or a background hand-off in progress
    // Kill the whole tree: the CLI may have spawned shells of its own.
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    return true;
  }

  stopAll() {
    for (const [id, child] of this.running) if (child) this.stop(id);
  }
}

// A CLI-made ("<synthetic>") assistant message that reports a failure. Other
// synthetic messages (e.g. "No response requested.") are left alone.
function syntheticError(d) {
  const m = d.message;
  if (!m || m.model !== '<synthetic>') return false;
  const text = (m.content || []).map((p) => p.text || '').join(' ').trim();
  return /^(Failed to authenticate|API Error|Invalid API key|Credit balance|You'?ve hit your|Prompt is too long|Request (failed|timed out))\b/i.test(text);
}

function parse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

module.exports = { Bridge };

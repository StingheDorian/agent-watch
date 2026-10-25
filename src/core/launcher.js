// Starts things: background Claude agents, VS Code windows with Claude in the
// terminal, and the desktop AI apps. Nothing here goes through a shell with
// user text; prompts are passed as a single argv entry to claude.exe.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PS_DIR = path.join(__dirname, 'ps');
const SAFE_MODES = new Set(['auto', 'acceptEdits', 'manual', 'plan']);

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, ...opts });
    } catch (e) {
      return resolve({ code: -1, out: '', err: e.message });
    }
    child.stdout && child.stdout.on('data', (c) => (out += c));
    child.stderr && child.stderr.on('data', (c) => (err += c));
    child.on('error', (e) => resolve({ code: -1, out, err: e.message }));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

function powershell(script, args = [], wait = true) {
  const argv = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(PS_DIR, script), ...args];
  if (wait) return run('powershell.exe', argv);
  spawn('powershell.exe', argv, { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  return null;
}

function stripAnsi(s) {
  return String(s).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function findCode() {
  const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(local, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft VS Code', 'bin', 'code.cmd'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || 'code';
}

class Launcher {
  constructor({ claudeExe, dataDir }) {
    this.claude = claudeExe;
    this.dataDir = dataDir;
    this.code = findCode();
    this.apps = null;
  }

  // ---- desktop apps --------------------------------------------------------

  async listApps(refresh = false) {
    if (this.apps && !refresh) return this.apps;
    const r = await powershell('list-apps.ps1');
    try {
      this.apps = JSON.parse(r.out.trim() || '[]');
    } catch {
      this.apps = [];
    }
    return this.apps;
  }

  async launchApp(appId, minimize) {
    const app = (await this.listApps()).find((a) => a.appId === appId);
    if (!app) throw new Error('Unknown app.');
    spawn('explorer.exe', [`shell:AppsFolder\\${app.appId}`], { detached: true, stdio: 'ignore' }).unref();
    if (minimize && app.process) powershell('minimize.ps1', ['-Process', app.process], false);
    return true;
  }

  // ---- background Claude agents ---------------------------------------------

  async startAgent({ cwd, prompt, mode }) {
    if (!this.claude) throw new Error('Claude Code CLI not found.');
    if (!cwd || !fs.existsSync(cwd)) throw new Error('Pick an existing folder.');
    prompt = String(prompt || '').trim();
    if (!prompt) throw new Error('Give the agent a task to start with.');
    // "--" ends option parsing, so a task like "--dangerously-skip-permissions"
    // stays a prompt instead of becoming a flag.
    const args = ['--bg', '--permission-mode', SAFE_MODES.has(mode) ? mode : 'auto', '--', prompt];
    const r = await run(this.claude, args, { cwd });
    const text = stripAnsi(r.out + '\n' + r.err);
    const m = /backgrounded\s*·\s*([0-9a-f]{6,})/i.exec(text);
    if (m) return { shortId: m[1] };
    if (/not trusted/i.test(text)) {
      throw new Error('Claude has not been trusted in this folder yet. Open it once with "VS Code + Claude" (no task) and accept the trust prompt, then try again.');
    }
    throw new Error(text.trim().split('\n').slice(-2).join(' ') || 'Claude did not start.');
  }

  async stopAgent(shortId) {
    if (!/^[0-9a-f]{6,}$/i.test(shortId)) throw new Error('Bad agent id.');
    const r = await run(this.claude, ['stop', shortId]);
    return r.code === 0;
  }

  // ---- VS Code windows ------------------------------------------------------

  // Opens a new VS Code window on `cwd` whose terminal starts Claude by itself:
  // attached to a background agent when attachId is given, otherwise a fresh
  // interactive session. Uses a generated .code-workspace so the project folder
  // itself is never modified.
  async openVSCode({ cwd, attachId, minimize }) {
    if (!cwd || !fs.existsSync(cwd)) throw new Error('Pick an existing folder.');
    if (attachId && !/^[0-9a-f]{6,}$/i.test(attachId)) throw new Error('Bad agent id.');
    const dir = path.join(this.dataDir, 'workspaces');
    fs.mkdirSync(dir, { recursive: true });
    const tag = `${path.basename(cwd).replace(/[^\w.-]+/g, '-')}-${attachId || 'claude'}`;
    const file = path.join(dir, `${tag}.code-workspace`);
    const workspace = {
      folders: [{ path: cwd }],
      tasks: {
        version: '2.0.0',
        tasks: [
          {
            label: attachId ? `Claude agent ${attachId}` : 'Claude',
            type: 'process',
            command: this.claude || 'claude',
            args: attachId ? ['attach', attachId] : [],
            options: { cwd },
            isBackground: true,
            problemMatcher: [],
            presentation: { reveal: 'always', panel: 'dedicated', focus: true, clear: false },
            runOptions: { runOn: 'folderOpen' },
          },
        ],
      },
    };
    fs.writeFileSync(file, JSON.stringify(workspace, null, 2));
    // code.cmd needs the shell; every argument here is a path we generated.
    spawn(`"${this.code}"`, ['-n', `"${file}"`], { shell: true, detached: true, stdio: 'ignore', windowsHide: true }).unref();
    if (minimize) powershell('minimize.ps1', ['-Title', tag, '-TimeoutSec', '40'], false);
    return { workspace: file };
  }

  // VS Code only honours this as a user setting, so we read/write it there.
  vscodeSettingsFile() {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Code', 'User', 'settings.json');
  }

  autoTasksEnabled() {
    try {
      return /"task\.allowAutomaticTasks"\s*:\s*"on"/.test(fs.readFileSync(this.vscodeSettingsFile(), 'utf8'));
    } catch {
      return false;
    }
  }

  setAutoTasks(on) {
    const file = this.vscodeSettingsFile();
    let text = '{\n}\n';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {}
    const value = on ? 'on' : 'off';
    if (/"task\.allowAutomaticTasks"\s*:/.test(text)) {
      text = text.replace(/("task\.allowAutomaticTasks"\s*:\s*)"[^"]*"/, `$1"${value}"`);
    } else {
      // Insert as the last property, keeping the rest of the file (and any comments) intact.
      const end = text.lastIndexOf('}');
      if (end < 0) throw new Error('Could not read VS Code settings.json');
      const before = text.slice(0, end).replace(/\s*$/, '');
      const needsComma = !/[{,]$/.test(before);
      text = `${before}${needsComma ? ',' : ''}\n    "task.allowAutomaticTasks": "${value}"\n${text.slice(end)}`;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.agentwatch-backup', fs.existsSync(file) ? fs.readFileSync(file) : '');
    fs.writeFileSync(file, text);
    return this.autoTasksEnabled();
  }
}

module.exports = { Launcher, run, stripAnsi };

// Interactive shells for the terminal panel. Each terminal is a real
// PowerShell (or $SHELL elsewhere) in a pseudo-console, owned by the window
// that opened it; it closes with that window. node-pty is loaded on first
// use so the rest of the app (and the tests) never need it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const MAX_TERMINALS = 12;
const SCROLLBACK = 200_000; // characters kept to repaint a terminal after a reload

function defaultShell() {
  if (process.platform !== 'win32') return { file: process.env.SHELL || '/bin/bash', args: [] };
  // PowerShell 7 if installed, else Windows PowerShell, which always exists.
  const pwsh = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');
  return fs.existsSync(pwsh) ? { file: pwsh, args: ['-NoLogo'] } : { file: 'powershell.exe', args: ['-NoLogo'] };
}

class Terminals extends EventEmitter {
  constructor({ loadPty = () => require('node-pty') } = {}) {
    super();
    this.loadPty = loadPty;
    this.items = new Map(); // id -> { pty, owner, cwd, title, buffer }
    this.seq = 0;
  }

  create({ owner, cwd, cols = 100, rows = 24 }) {
    if (this.items.size >= MAX_TERMINALS) throw new Error(`Up to ${MAX_TERMINALS} terminals can be open at once.`);
    const dir = cwd && fs.existsSync(cwd) && fs.statSync(cwd).isDirectory() ? cwd : os.homedir();
    const shell = defaultShell();
    const pty = this.loadPty().spawn(shell.file, shell.args, {
      name: 'xterm-256color',
      cols: Math.max(20, cols | 0),
      rows: Math.max(5, rows | 0),
      cwd: dir,
      env: { ...process.env, TERM_PROGRAM: 'AgentWatch' },
    });
    const id = `t${++this.seq}`;
    const item = { pty, owner, cwd: dir, title: path.basename(dir) || dir, buffer: '' };
    this.items.set(id, item);
    pty.onData((data) => {
      item.buffer = (item.buffer + data).slice(-SCROLLBACK);
      this.emit('data', { id, owner, data });
    });
    pty.onExit(({ exitCode }) => {
      this.items.delete(id);
      this.emit('exit', { id, owner, exitCode });
    });
    return { id, cwd: dir, title: item.title, shell: path.basename(shell.file) };
  }

  write(id, data) {
    const item = this.items.get(id);
    if (item) item.pty.write(String(data));
  }

  resize(id, cols, rows) {
    const item = this.items.get(id);
    if (item && cols > 0 && rows > 0) {
      try { item.pty.resize(cols | 0, rows | 0); } catch {}
    }
  }

  kill(id) {
    const item = this.items.get(id);
    if (!item) return;
    this.items.delete(id);
    try { item.pty.kill(); } catch {}
  }

  // The terminals a window had, with their output so far, after a reload.
  list(owner) {
    return [...this.items.entries()].filter(([, item]) => item.owner === owner).map(([id, item]) => ({ id, cwd: item.cwd, title: item.title, buffer: item.buffer }));
  }

  killOwner(owner) {
    for (const [id, item] of this.items) if (item.owner === owner) this.kill(id);
  }

  killAll() {
    for (const id of [...this.items.keys()]) this.kill(id);
  }
}

module.exports = { Terminals };

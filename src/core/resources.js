// PC resources: whole-system CPU/RAM plus CPU/RAM per agent, where an agent
// is a root process and everything it spawned (shells, builds, test runners).
// Process data comes from one long-lived PowerShell sampler (ps/procs.ps1).

const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const INTERVAL_MS = 2000;
const HISTORY = 90; // samples kept for sparklines (~3 minutes)

// Desktop apps worth showing on their own line, by root process name.
const APPS = [
  { key: 'vscode', label: 'VS Code', match: /^code\.exe$/i },
  { key: 'chatgpt', label: 'ChatGPT / Codex app', match: /^chatgpt( classic)?\.exe$/i },
  { key: 'claudeapp', label: 'Claude app', match: /^claude\.exe$/i, desktopOnly: true },
];

class Resources extends EventEmitter {
  constructor() {
    super();
    this.procs = new Map(); // pid -> { pid, ppid, name, cpuMs, mem, cpu }
    this.children = new Map(); // ppid -> [pid]
    this.prevCpu = new Map(); // pid -> cpuMs at last sample
    this.lastAt = 0;
    this.system = { cpu: 0, memUsed: 0, memTotal: os.totalmem(), cores: os.cpus().length, vramUsed: 0, vramTotal: 0 };
    this.systemHistory = [];
    this.history = new Map(); // key -> [{ cpu, mem }]
    this.prevTimes = cpuTimes();
  }

  start() {
    this.startGpu();
    const bundledScript = path.join(process.resourcesPath, 'ps', 'procs.ps1');
    const script = fs.existsSync(bundledScript) ? bundledScript : path.join(__dirname, 'ps', 'procs.ps1');
    this.child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-IntervalMs', String(INTERVAL_MS)], {
      windowsHide: true,
    });
    let buf = '';
    this.child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('--end--')) >= 0) {
        const snap = buf.slice(0, i);
        buf = buf.slice(buf.indexOf('\n', i) + 1);
        this.ingest(snap);
      }
    });
    this.child.on('exit', () => {
      // Restart if it dies unexpectedly (e.g. killed by another tool).
      if (!this.stopped) setTimeout(() => this.start(), 5000);
    });
  }

  // Graphics memory comes from its own slower sampler (ps/gpu.ps1).
  startGpu() {
    const bundledScript = path.join(process.resourcesPath, 'ps', 'gpu.ps1');
    const script = fs.existsSync(bundledScript) ? bundledScript : path.join(__dirname, 'ps', 'gpu.ps1');
    this.gpu = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true });
    let buf = '';
    this.gpu.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) {
        const [k, v] = line.split(',');
        if (k === 'total') this.system.vramTotal = Number(v) / 2 ** 20;
        else if (k === 'used') this.system.vramUsed = Number(v) / 2 ** 20;
      }
    });
    this.gpu.on('exit', () => {
      if (!this.stopped) setTimeout(() => this.startGpu(), 10000);
    });
  }

  stop() {
    this.stopped = true;
    if (this.child) this.child.kill();
    if (this.gpu) this.gpu.kill();
  }

  ingest(text) {
    const now = Date.now();
    const dt = this.lastAt ? now - this.lastAt : 0;
    this.lastAt = now;
    const cores = this.system.cores;
    const procs = new Map();
    const children = new Map();
    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      const [pid, ppid, cpuMs, mem, ...rest] = line.split(',');
      const p = { pid: +pid, ppid: +ppid, cpuMs: +cpuMs, mem: +mem, name: rest.join(','), cpu: 0 };
      const before = this.prevCpu.get(p.pid);
      if (dt && before != null && p.cpuMs >= before) p.cpu = Math.min(100, ((p.cpuMs - before) / (dt * cores)) * 100);
      procs.set(p.pid, p);
      if (!children.has(p.ppid)) children.set(p.ppid, []);
      children.get(p.ppid).push(p.pid);
    }
    this.procs = procs;
    this.children = children;
    this.prevCpu = new Map([...procs.values()].map((p) => [p.pid, p.cpuMs]));

    const times = cpuTimes();
    const idle = times.idle - this.prevTimes.idle;
    const total = times.total - this.prevTimes.total;
    this.prevTimes = times;
    this.system.cpu = total > 0 ? Math.max(0, Math.min(100, (1 - idle / total) * 100)) : 0;
    this.system.memTotal = os.totalmem();
    this.system.memUsed = os.totalmem() - os.freemem();
    push(this.systemHistory, { cpu: this.system.cpu, mem: this.system.memUsed });
    this.emit('sample');
  }

  // Sum of a process and all its descendants. A pid can only appear once even
  // if roots overlap.
  tree(rootPids) {
    const seen = new Set();
    const stack = rootPids.filter((p) => this.procs.has(p));
    let cpu = 0;
    let mem = 0;
    let count = 0;
    while (stack.length) {
      const pid = stack.pop();
      if (seen.has(pid)) continue;
      seen.add(pid);
      const p = this.procs.get(pid);
      if (!p) continue;
      cpu += p.cpu;
      mem += p.mem;
      count++;
      for (const c of this.children.get(pid) || []) stack.push(c);
    }
    return { cpu, mem, count, alive: count > 0 };
  }

  // Desktop apps: every process with a matching name whose parent is not the
  // same app (so each app's tree is counted once).
  apps() {
    const out = [];
    for (const app of APPS) {
      const roots = [];
      for (const p of this.procs.values()) {
        if (!app.match.test(p.name)) continue;
        const parent = this.procs.get(p.ppid);
        if (parent && app.match.test(parent.name)) continue;
        // claude.exe is also the CLI's name. The desktop app is Electron, so its
        // root has claude.exe helper children (GPU, renderers); the CLI doesn't.
        if (app.desktopOnly && !(this.children.get(p.pid) || []).some((c) => /^claude\.exe$/i.test((this.procs.get(c) || {}).name))) continue;
        roots.push(p.pid);
      }
      if (!roots.length) continue;
      const u = this.tree(roots);
      out.push({ key: app.key, label: app.label, cpu: u.cpu, mem: u.mem, processes: u.count });
    }
    return out;
  }

  // Top-level processes whose name matches (their children are counted by tree()).
  rootsByName(re) {
    const out = [];
    for (const p of this.procs.values()) {
      const parent = this.procs.get(p.ppid);
      if (re.test(p.name) && !(parent && re.test(parent.name))) out.push(p.pid);
    }
    return out;
  }

  // Record a sample for a named series (an agent) and return its history.
  track(key, usage) {
    if (!this.history.has(key)) this.history.set(key, []);
    const h = this.history.get(key);
    if (h.lastAt !== this.lastAt) {
      push(h, { cpu: usage.cpu, mem: usage.mem });
      h.lastAt = this.lastAt;
    }
    return h;
  }
}

function push(arr, v) {
  arr.push(v);
  if (arr.length > HISTORY) arr.shift();
}

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    for (const k in c.times) total += c.times[k];
    idle += c.times.idle;
  }
  return { idle, total };
}

module.exports = { Resources };

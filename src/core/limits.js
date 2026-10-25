// Plan usage limits per AI: how full each window is and when it resets.
//   Codex/GPT: every token_count record in its logs carries rate_limits.
//   Claude:    a status line we can install writes claude-limits.json; without
//              it we only learn about a limit when one is hit (rate_limit error).

const fs = require('fs');
const os = require('os');
const path = require('path');

const WARN_AT = [80, 100];

// Newest reading per agent and window, from the sessions' logs plus the
// Claude status-line file. A window past its reset time reads 0%.
function collect(sessions, dataDir, now = Date.now()) {
  const byAgent = {};
  const add = (agent, at, windows) => {
    const a = (byAgent[agent] = byAgent[agent] || {});
    for (const w of windows) if (!a[w.key] || a[w.key].at < at) a[w.key] = { ...w, at };
  };
  for (const s of sessions) if (s.limits) add(s.agent, s.limits.at, s.limits.windows);
  try {
    const f = JSON.parse(fs.readFileSync(path.join(dataDir, 'claude-limits.json'), 'utf8'));
    add('claude', f.at, f.windows);
  } catch {}
  const out = {};
  for (const [agent, windows] of Object.entries(byAgent)) {
    out[agent] = Object.values(windows)
      // A limit-hit record says nothing about usage once its window resets.
      .filter((w) => !(w.hit && w.resetsAt && now > w.resetsAt))
      .map((w) => (w.resetsAt && now > w.resetsAt ? { ...w, used: 0, reset: true } : w))
      .sort((a, b) => order(a.key) - order(b.key));
  }
  return out;
}

const order = (key) => ({ five_hour: 0, seven_day: 1 }[key] ?? 2);

// Window label from its length in minutes (Codex reports minutes).
function windowFromMinutes(minutes) {
  if (minutes <= 300) return { key: 'five_hour', label: '5h' };
  if (minutes >= 10080) return { key: 'seven_day', label: 'week' };
  return { key: `w${minutes}`, label: `${Math.round(minutes / 60)}h` };
}

// Returns readings that just crossed 80% or 100%, once per window period.
function crossings(limits, seen) {
  const out = [];
  for (const [agent, windows] of Object.entries(limits)) {
    for (const w of windows) {
      const level = [...WARN_AT].reverse().find((p) => w.used >= p);
      if (!level) continue;
      const key = `${agent}|${w.key}|${w.resetsAt}|${level}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ agent, window: w, level });
    }
  }
  return out;
}

// ---- Claude status line (opt-in) ------------------------------------------------

const claudeSettings = () => path.join(os.homedir(), '.claude', 'settings.json');

function statusLineCommand() {
  const script = path.join(__dirname, '..', 'statusline.js').replace(/\\/g, '/');
  return `node "${script}"`;
}

function claudeStatus() {
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(claudeSettings(), 'utf8'));
  } catch {}
  const line = settings.statusLine;
  if (!line) return 'none';
  return line.command === statusLineCommand() ? 'ours' : 'other';
}

// Adds our status line to Claude Code's user settings, keeping a backup.
// Never replaces a status line someone else configured.
function connectClaude() {
  const CLAUDE_SETTINGS = claudeSettings();
  let raw = '{}';
  try {
    raw = fs.readFileSync(CLAUDE_SETTINGS, 'utf8');
  } catch {}
  const settings = JSON.parse(raw || '{}');
  if (settings.statusLine && settings.statusLine.command !== statusLineCommand()) {
    throw new Error('Claude Code already has its own status line; leaving it as it is.');
  }
  fs.mkdirSync(path.dirname(CLAUDE_SETTINGS), { recursive: true });
  fs.writeFileSync(CLAUDE_SETTINGS + '.agent-watch-backup', raw);
  settings.statusLine = { type: 'command', command: statusLineCommand() };
  fs.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(settings, null, 2));
  return 'ours';
}

function disconnectClaude() {
  const CLAUDE_SETTINGS = claudeSettings();
  const settings = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS, 'utf8'));
  if (settings.statusLine && settings.statusLine.command === statusLineCommand()) {
    delete settings.statusLine;
    fs.writeFileSync(CLAUDE_SETTINGS, JSON.stringify(settings, null, 2));
  }
  return claudeStatus();
}

module.exports = { collect, crossings, windowFromMinutes, claudeStatus, connectClaude, disconnectClaude };

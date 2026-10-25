// Claude Code status line (opt-in, installed from Agent Watch's settings).
// Claude Code pipes its status as JSON on stdin, including the plan's usage
// windows. We save those for Agent Watch and print a short line for the
// terminal. Must stay fast and never fail loudly: it runs on every refresh.

const fs = require('fs');
const path = require('path');
const os = require('os');

const OUT = path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'agent-watch', 'claude-limits.json');

let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  let status = {};
  try {
    status = JSON.parse(input);
  } catch {}
  const rl = status.rate_limits || {};
  const windows = [];
  for (const [key, label] of [['five_hour', '5h'], ['seven_day', 'week']]) {
    const w = rl[key];
    if (w && typeof w.used_percentage === 'number') windows.push({ key, label, used: w.used_percentage, resetsAt: toMs(w.resets_at) });
  }
  if (windows.length) {
    try {
      fs.mkdirSync(path.dirname(OUT), { recursive: true });
      fs.writeFileSync(OUT, JSON.stringify({ at: Date.now(), windows }));
    } catch {}
  }
  const model = status.model && (status.model.display_name || status.model.id);
  const parts = [model || 'Claude', ...windows.map((w) => `${w.label} ${Math.round(w.used)}%`)];
  process.stdout.write(parts.join(' · '));
});

// resets_at may be epoch seconds, epoch ms or an ISO string.
function toMs(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
  const t = Date.parse(v);
  return Number.isNaN(t) ? 0 : t;
}

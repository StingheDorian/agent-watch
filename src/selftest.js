// Runs the monitor headless against the real logs on this machine and prints
// what it found. Usage: npm run check  (add --hours=N to look further back)

const { Monitor } = require('./core/monitor');

const hours = Number((process.argv.find((a) => a.startsWith('--hours=')) || '').split('=')[1]) || 24 * 60;
const m = new Monitor({ lookbackHours: hours, folders: [], agents: {} });
m.discover();
m.poll(true);

const snap = m.snapshot();
console.log('counts', snap.counts);
for (const s of snap.sessions) {
  const d = m.detail(s.id);
  const kinds = {};
  for (const e of d.events) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
  console.log(
    `\n[${s.agent}] ${s.status.label.padEnd(10)} ${s.title.slice(0, 60)}\n` +
      `   project=${s.project} model=${s.model} turns=${s.turns} files=${s.fileCount} edits=${s.editCount} ` +
      `tokens in/out=${s.tokens.input}/${s.tokens.output} last=${new Date(s.lastActivity).toISOString()}\n` +
      `   events=${JSON.stringify(kinds)} tools=${JSON.stringify(d.toolCounts).slice(0, 160)}\n` +
      `   now: ${s.action.slice(0, 120)}`
  );
}
m.stop();

// Today's recap: tokens per agent, files edited, board tasks, and one line
// per agent session that did something today (what you asked, how long it
// worked, what it said last, which files it changed).

const path = require('path');

const norm = (p) => path.resolve(String(p || '')).toLowerCase();

function insideFolder(folder, file) {
  const f = norm(folder);
  const p = norm(path.isAbsolute(file) ? file : path.join(folder, file));
  return p === f || p.startsWith(f + path.sep);
}

function clip(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function startOfDay(now) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start.getTime();
}

// sessions: live Session objects; tasks/spaces: cowork board state.
function buildRecap({ sessions, tasks = [], spaces = [], now = Date.now() }) {
  const from = startOfDay(now);
  const today = (ts) => ts >= from && ts <= now;
  const touched = new Map();
  const byAgent = {};
  const active = [];
  const lines = [];
  const taskSessions = new Set(tasks.flatMap((task) => task.runs.map((run) => run.sessionId)).filter(Boolean));

  for (const session of sessions) {
    if (session.agent === 'folders') continue;
    const tokenCount = session.tokenLog.reduce((sum, [ts, n]) => sum + (today(ts) ? n : 0), 0);
    const files = new Map();
    const requests = [];
    let reply = '';
    let first = 0;
    for (const event of session.events) {
      if (!today(event.ts)) continue;
      first = first || event.ts;
      if (event.kind === 'user') {
        const text = clip(event.text, 160);
        if (text && !requests.includes(text)) requests.push(text);
      } else if (event.kind === 'assistant') reply = event.text;
      if (event.kind !== 'tool' || !event.edit) continue;
      for (const file of event.files || []) {
        if (!insideFolder(session.cwd || path.dirname(file), file)) continue;
        const key = norm(file);
        const entry = files.get(key) || { path: file, edits: 0, last: 0, cwd: session.cwd || path.dirname(file) };
        entry.edits++;
        entry.last = Math.max(entry.last, event.ts);
        files.set(key, entry);
      }
    }
    const edits = [...files.values()];
    if (!(tokenCount > 0 || edits.length > 0 || session.lastActivity >= from)) continue;
    if (tokenCount) byAgent[session.agent] = (byAgent[session.agent] || 0) + tokenCount;
    for (const file of edits) {
      const key = norm(file.path);
      const entry = touched.get(key) || { ...file, edits: 0, agents: [], sessions: [] };
      entry.edits += file.edits;
      entry.last = Math.max(entry.last, file.last);
      if (!entry.agents.includes(session.agent)) entry.agents.push(session.agent);
      if (!entry.sessions.includes(session.id)) entry.sessions.push(session.id);
      touched.set(key, entry);
    }
    const summary = session.summary(now);
    if (['working', 'attention'].includes(summary.status.key)) active.push({ id: session.id, title: summary.title, agent: session.agent, status: summary.status.key });
    if (taskSessions.has(session.id) || !(requests.length || edits.length || tokenCount)) continue;
    // Time spent working today: the parts of each turn that fall inside today.
    const workedMs = (session.spans || []).reduce((sum, span) => {
      const end = Math.min(span.end || (session.turnActive ? now : span.start), now);
      return sum + Math.max(0, end - Math.max(span.start, from));
    }, 0);
    lines.push({
      id: session.id,
      agent: session.agent,
      title: summary.title,
      project: summary.project,
      cwd: session.cwd || '',
      status: summary.status.key,
      requests,
      reply: clip(reply.replace(/\*\*|__|`/g, ''), 280), // shown as plain text
      workedMs,
      tokens: tokenCount,
      first,
      last: Math.min(session.lastActivity, now),
      files: edits.sort((a, b) => b.last - a.last).map((file) => file.path),
    });
  }

  const todayTasks = tasks
    .filter((task) => task.createdAt >= from || task.updatedAt >= from || task.runs.some((run) => run.startedAt >= from || run.endedAt >= from))
    .map((task) => ({
      id: task.id,
      missionId: task.missionId || null,
      mission: spaces.find((space) => space.id === task.missionId)?.name || '',
      title: task.title,
      status: task.status,
      cwd: task.cwd,
      agents: task.agents,
      reply: [...task.runs].reverse().find((run) => run.lastReply)?.lastReply || '',
      runs: task.runs.map((run) => ({ agent: run.agent, sessionId: run.sessionId, state: run.state, error: run.error || '' })),
    }));
  return {
    date: new Date(from).toLocaleDateString(),
    from,
    to: now,
    tokens: Object.values(byAgent).reduce((sum, count) => sum + count, 0),
    tokensByAgent: byAgent,
    files: [...touched.values()].sort((a, b) => b.last - a.last).slice(0, 100),
    tasks: todayTasks,
    sessions: lines.sort((a, b) => b.last - a.last),
    active,
  };
}

module.exports = { buildRecap };

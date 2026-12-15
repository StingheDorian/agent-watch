// OpenAI Codex (CLI and desktop): ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl[.zst]

const { windowFromMinutes } = require('../core/limits');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(os.homedir(), '.codex', 'sessions');

module.exports = {
  agent: 'codex',
  label: 'Codex',

  discover() {
    const byId = new Map();
    walk(ROOT, 4, (file) => {
      const m = /rollout-.*?([0-9a-f]{8}-[0-9a-f-]{27,})(?:_[0-9a-f-]+)?\.jsonl(\.zst)?$/.exec(file);
      if (!m) return;
      const id = 'codex:' + path.basename(file).replace(/\.jsonl(\.zst)?$/, '');
      // The file name carries the thread id too. Logs over the tail limit are
      // read from the end, past session_meta, and resuming needs this id.
      const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(m[1]);
      // A live session is plain .jsonl; it is compressed once finished.
      if (!byId.has(id) || !m[2]) byId.set(id, { id, file, threadId: uuid ? uuid[1] : undefined });
    });
    return [...byId.values()];
  },

  createState() {
    return {};
  },

  handle(s, rec) {
    const p = rec.payload || {};
    const ts = rec.timestamp;

    switch (rec.type) {
      case 'session_meta':
        s.cwd = p.cwd || s.cwd;
        if (p.id) s.threadId = p.id;
        s.touch(p.timestamp || ts);
        return;
      case 'turn_context':
        if (p.cwd) s.cwd = p.cwd;
        if (p.model) s.model = p.model;
        return;
      case 'world_state': {
        const model = p.state && p.state.collaboration_mode && p.state.collaboration_mode.model;
        if (model) s.model = model;
        return;
      }
      case 'event_msg':
        return handleEvent(s, p, ts);
      case 'response_item':
        if (p.type === 'function_call' && p.name === 'update_plan') {
          const args = JSON.parse(p.arguments || '{}');
          s.setPlan(ts, (args.plan || []).map((x) => ({ text: x.step, status: x.status })));
        }
        return;
    }
  },
};

function handleEvent(s, p, ts) {
  switch (p.type) {
    case 'task_started':
      return s.startTurn(ts);
    case 'task_complete':
      if (p.last_agent_message && p.last_agent_message !== s.lastReply) s.reply(ts, p.last_agent_message);
      return s.endTurn(ts, p.duration_ms);
    case 'turn_aborted':
      s.push({ ts, kind: 'system', text: 'Interrupted' });
      return s.endTurn(ts);
    case 'thread_settings_applied':
      if (p.thread_settings && p.thread_settings.model) s.model = p.thread_settings.model;
      return;
    case 'token_count': {
      const u = p.info && p.info.total_token_usage;
      if (u) {
        // Totals are cumulative; log only what this call added.
        const before = s.tokens.input + s.tokens.output;
        s.tokens.input = (u.input_tokens || 0) - (u.cached_input_tokens || 0);
        s.tokens.cached = u.cached_input_tokens || 0;
        s.tokens.output = u.output_tokens || 0;
        s.addTokens(ts, s.tokens.input + s.tokens.output - before);
      }
      // Plan usage: primary is the 5-hour window, secondary the weekly one.
      const rl = p.rate_limits;
      if (rl) {
        const windows = [rl.primary, rl.secondary]
          .filter((w) => w && typeof w.used_percent === 'number')
          .map((w) => ({ ...windowFromMinutes(w.window_minutes), used: w.used_percent, resetsAt: w.resets_at ? w.resets_at * 1000 : 0 }));
        if (windows.length) s.limits = { at: Date.parse(ts) || Date.now(), windows };
      }
      return;
    }
    case 'item_started': {
      const d = describe(p.item);
      if (d) s.toolStart(ts, { ...d, id: p.item.id });
      return;
    }
    case 'item_completed':
      return itemCompleted(s, p.item || {}, ts);
    default:
      if (/approval_request|request_user_input|elicitation/.test(p.type || '')) {
        s.toolStart(ts, { id: 'approval:' + (p.call_id || p.id || ts), tool: 'Approval', text: p.reason || p.command || p.type });
      } else {
        s.touch(ts);
      }
  }
}

function itemCompleted(s, item, ts) {
  if (item.type === 'UserMessage') return s.userPrompt(ts, stripContext(texts(item.content)));
  if (item.type === 'AgentMessage') return s.reply(ts, texts(item.content));
  // Any finished item means a pending approval was answered.
  for (const id of [...s.pending.keys()]) if (id.startsWith('approval:')) s.toolEnd(ts, id);

  const d = describe(item);
  if (!d) return s.touch(ts);
  const error = item.status === 'failed' || (item.exit_code != null && item.exit_code !== 0);
  if (s.pending.has(item.id)) {
    s.toolEnd(ts, item.id, { error });
  } else {
    const ev = s.toolStart(ts, d);
    if (error) {
      ev.status = 'error';
      s.errors++;
    }
  }
}

function describe(item) {
  if (!item) return null;
  switch (item.type) {
    case 'CommandExecution': {
      const parsed = item.parsed_cmd || [];
      const cmd = parsed.length ? parsed.map((c) => c.cmd).join(' && ') : (item.command || []).slice(-1)[0];
      const files = parsed.filter((c) => c.path).map((c) => c.path);
      const first = parsed[0] || {};
      const label =
        first.type === 'read' ? `Read ${first.name || ''}` : first.type === 'search' ? 'Search the code' : first.type === 'list_files' ? 'List files' : `Run ${String(cmd || '').slice(0, 60)}`;
      return { tool: 'Shell', text: cmd, label, files };
    }
    case 'FileChange': {
      const files = Object.keys(item.changes || {});
      const names = files.map((f) => path.basename(f)).join(', ');
      return { tool: 'Edit', text: names, label: `Edit ${names}`, files, edit: true };
    }
    case 'McpToolCall':
      return { tool: `${item.server}.${item.tool}`, text: JSON.stringify(item.arguments || {}) };
    case 'ImageView':
      return { tool: 'ViewImage', text: item.path, files: item.path ? [item.path] : [] };
    case 'WebSearch':
      return { tool: 'WebSearch', text: item.query };
    case 'Extension':
      return { tool: item.kind || 'Extension', text: item.revisedPrompt || '' };
    default:
      return null;
  }
}

// The desktop app prepends attached-file context before the actual request.
function stripContext(text) {
  const m = /## My request(?: for Codex)?:\s*([\s\S]*)$/.exec(text);
  return m ? m[1] : text;
}

function texts(content) {
  return (content || [])
    .map((c) => c.text || '')
    .join(' ');
}

function walk(dir, depth, fn) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (depth > 0) walk(full, depth - 1, fn);
    } else {
      fn(full);
    }
  }
}

// Claude Code: ~/.claude/projects/<project>/<session>.jsonl

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(os.homedir(), '.claude', 'projects');
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

module.exports = {
  agent: 'claude',
  label: 'Claude Code',

  discover() {
    const out = [];
    for (const dir of safeReaddir(ROOT)) {
      const full = path.join(ROOT, dir);
      for (const f of safeReaddir(full)) {
        if (f.endsWith('.jsonl')) out.push({ id: 'claude:' + f.slice(0, -6), file: path.join(full, f) });
      }
    }
    return out;
  },

  createState() {
    return { seenMessages: new Set() };
  },

  handle(s, rec, st) {
    if (rec.cwd && !s.cwd) s.cwd = rec.cwd;

    switch (rec.type) {
      case 'ai-title':
        s.title = rec.aiTitle || s.title;
        break;

      case 'permission-mode':
        s.permissionMode = rec.permissionMode;
        break;

      case 'user':
        return handleUser(s, rec);

      case 'assistant': {
        const msg = rec.message || {};
        // A hit limit: Claude Code records which window and when it resets.
        const q = rec.error === 'rate_limit' && (rec.quotaLimits || (rec.apiErrorParams || {}).rate_limit_info);
        if (q && q.rateLimitType) {
          const label = { five_hour: '5h', seven_day: 'week', seven_day_opus: 'week (Opus)' }[q.rateLimitType] || q.rateLimitType;
          s.limits = { at: Date.parse(rec.timestamp) || Date.now(), windows: [{ key: q.rateLimitType, label, used: 100, hit: true, resetsAt: q.resetsAt ? q.resetsAt * 1000 : 0 }] };
        }
        if (msg.model && msg.model !== '<synthetic>') s.model = msg.model;
        // Streaming splits one message across several records; count usage once.
        if (msg.usage && msg.id && !st.seenMessages.has(msg.id)) {
          st.seenMessages.add(msg.id);
          s.tokens.input += (msg.usage.input_tokens || 0) + (msg.usage.cache_creation_input_tokens || 0);
          s.tokens.cached += msg.usage.cache_read_input_tokens || 0;
          s.tokens.output += msg.usage.output_tokens || 0;
          s.addTokens(rec.timestamp, (msg.usage.input_tokens || 0) + (msg.usage.cache_creation_input_tokens || 0) + (msg.usage.output_tokens || 0));
        }
        for (const part of asArray(msg.content)) {
          if (part.type === 'text') s.reply(rec.timestamp, part.text);
          else if (part.type === 'tool_use') {
            s.toolStart(rec.timestamp, describeTool(part));
            if (part.name === 'TodoWrite' && part.input && Array.isArray(part.input.todos)) {
              s.setPlan(
                rec.timestamp,
                part.input.todos.map((t) => ({ text: t.status === 'in_progress' ? t.activeForm || t.content : t.content, status: t.status }))
              );
            }
          }
        }
        s.startTurn(rec.timestamp);
        // Headless runs (claude -p) never write a turn_duration record; their
        // final reply carries the end-of-turn stop reason instead.
        if (rec.entrypoint === 'sdk-cli' && (msg.stop_reason === 'end_turn' || msg.stop_reason === 'stop_sequence')) {
          s.endTurn(rec.timestamp);
        }
        break;
      }

      case 'system':
        if (rec.subtype === 'turn_duration') s.endTurn(rec.timestamp, rec.durationMs);
        else s.touch(rec.timestamp);
        break;
    }
  },
};

function handleUser(s, rec) {
  if (rec.isMeta) return;
  const content = rec.message && rec.message.content;
  if (typeof content === 'string') return userText(s, rec.timestamp, content);
  for (const part of asArray(content)) {
    if (part.type === 'tool_result') {
      s.toolEnd(rec.timestamp, part.tool_use_id, { error: !!part.is_error, output: resultText(part.content) });
    } else if (part.type === 'text') {
      userText(s, rec.timestamp, part.text);
    }
  }
}

function userText(s, ts, text) {
  if (!text) return;
  if (text.startsWith('[Request interrupted')) {
    s.push({ ts, kind: 'system', text: 'Interrupted by you' });
    return s.endTurn(ts);
  }
  // Slash commands and local command output are recorded as tagged text.
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (cmd) return s.userPrompt(ts, cmd[1]);
  if (/^<(local-command|bash-|task-notification)/.test(text)) return s.touch(ts);
  s.userPrompt(ts, text);
}

function describeTool(part) {
  const name = part.name || 'tool';
  const i = part.input || {};
  const files = [];
  let text;
  if (i.file_path) files.push(i.file_path);
  if (i.notebook_path) files.push(i.notebook_path);

  switch (name) {
    case 'Bash':
    case 'PowerShell':
      text = i.description ? `${i.description} — ${i.command}` : i.command;
      break;
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      text = i.file_path || i.notebook_path;
      break;
    case 'Grep':
    case 'Glob':
      text = i.pattern + (i.path ? ` in ${i.path}` : '');
      break;
    case 'WebFetch':
      text = i.url;
      break;
    case 'WebSearch':
      text = i.query;
      break;
    case 'Agent':
    case 'Task':
      text = i.description || i.prompt;
      break;
    case 'TodoWrite':
      text = (i.todos || []).map((t) => `${t.status === 'completed' ? '✓' : '○'} ${t.content}`).join('  ');
      break;
    case 'AskUserQuestion':
      text = (i.questions || []).map((q) => q.question).join(' / ');
      break;
    default:
      text = JSON.stringify(i);
  }
  return { id: part.id, tool: name, text, label: labelFor(name, i), files, edit: EDIT_TOOLS.has(name) };
}

// Short human description of a step, e.g. "Edit app.js".
function labelFor(name, i) {
  const base = (p) => path.basename(String(p || '').replace(/\\/g, '/'));
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return i.description || String(i.command || '').slice(0, 70);
    case 'Read':
      return `Read ${base(i.file_path)}`;
    case 'Edit':
    case 'MultiEdit':
      return `Edit ${base(i.file_path)}`;
    case 'Write':
      return `Write ${base(i.file_path)}`;
    case 'NotebookEdit':
      return `Edit ${base(i.notebook_path)}`;
    case 'Grep':
      return `Search for "${i.pattern}"`;
    case 'Glob':
      return `Find ${i.pattern}`;
    case 'WebFetch':
      try {
        return `Open ${new URL(i.url).hostname}`;
      } catch {
        return 'Open a web page';
      }
    case 'WebSearch':
      return `Search the web: ${i.query}`;
    case 'Agent':
    case 'Task':
      return `Delegate: ${i.description || 'subtask'}`;
    case 'AskUserQuestion':
      return 'Ask you a question';
    case 'TodoWrite':
      return 'Update the plan';
    default: {
      const m = /^mcp__(.+?)__(.+)$/.exec(name);
      return m ? `${m[1].replace(/^claude[-_]/, '')} · ${m[2].replace(/_/g, ' ')}` : name;
    }
  }
}

function resultText(c) {
  if (typeof c === 'string') return c;
  return asArray(c)
    .map((p) => p.text || '')
    .join(' ');
}

function asArray(x) {
  return Array.isArray(x) ? x : x ? [x] : [];
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

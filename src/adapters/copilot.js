// GitHub Copilot Chat in VS Code:
//   %APPDATA%/Code/User/workspaceStorage/<hash>/chatSessions/<id>.jsonl
//   (~/.config/Code/... on Linux)
// The file is an operation log: kind 0 = initial state, 1 = set value at key
// path, 2 = append to array at key path.

const fs = require('fs');
const path = require('path');
const { configDir } = require('../core/platform');

const APPDATA = configDir(); // %APPDATA% on Windows, ~/.config on Linux
const EDITIONS = ['Code', 'Code - Insiders'];

module.exports = {
  agent: 'copilot',
  label: 'GitHub Copilot',

  discover() {
    const out = [];
    for (const ed of EDITIONS) {
      const user = path.join(APPDATA, ed, 'User');
      const wsRoot = path.join(user, 'workspaceStorage');
      for (const hash of safeReaddir(wsRoot)) {
        const dir = path.join(wsRoot, hash, 'chatSessions');
        const cwd = workspaceFolder(path.join(wsRoot, hash, 'workspace.json'));
        for (const f of safeReaddir(dir)) {
          if (/\.jsonl?$/.test(f)) out.push({ id: 'copilot:' + f.replace(/\.jsonl?$/, ''), file: path.join(dir, f), cwd });
        }
      }
      const empty = path.join(user, 'globalStorage', 'emptyWindowChatSessions');
      for (const f of safeReaddir(empty)) {
        if (/\.jsonl?$/.test(f)) out.push({ id: 'copilot:' + f.replace(/\.jsonl?$/, ''), file: path.join(empty, f) });
      }
    }
    return out;
  },

  createState() {
    return { reqs: new Map(), orphans: [], maxIndex: -1 };
  },

  handle(s, op, st) {
    // While following a live file, ops carry no timestamps: use the clock.
    if (st.live) s.touch(Date.now());
    if (op.kind === 0) {
      const v = op.v || {};
      if (v.customTitle) s.title = v.customTitle;
      s.touch(v.creationDate);
      (v.requests || []).forEach((r, i) => addRequest(s, st, i, r));
      return;
    }
    const k = op.k || [];
    if (k[0] === 'customTitle') {
      s.title = op.v;
      return;
    }
    if (k[0] !== 'requests') return;

    if (k.length === 1) {
      if (op.kind === 2) for (const r of asArray(op.v)) pushRequest(s, st, r);
      return;
    }
    const rec = requestAt(s, st, k[1]);
    const field = k[2];
    if (field === 'response') {
      if (op.kind === 2) addParts(s, st, rec, asArray(op.v));
      else if (op.kind === 1) setParts(s, st, rec, asArray(op.v));
    } else if (op.kind === 1) {
      setField(s, st, rec, field, op.v);
    }
  },
};

function pushRequest(s, st, r) {
  if (st.maxIndex >= 0) addRequest(s, st, st.maxIndex + 1, r);
  else st.orphans.push(r); // joined mid-file; index learned from the next op
}

function requestAt(s, st, index) {
  let rec = st.reqs.get(index);
  if (rec) return rec;
  const r = st.orphans.shift();
  return addRequest(s, st, index, r || {});
}

function addRequest(s, st, index, r) {
  const rec = { parts: 0, tools: new Map(), reply: '', done: false, ts: r.timestamp || 0 };
  st.reqs.set(index, rec);
  st.maxIndex = Math.max(st.maxIndex, index);
  if (r.modelId) s.model = r.modelId.replace(/^copilot\//, '');
  if (r.message && r.message.text) s.userPrompt(r.timestamp, r.message.text);
  else if (r.timestamp) s.startTurn(r.timestamp);
  if (r.response) addParts(s, st, rec, r.response);
  for (const f of ['completionTokens', 'promptTokens', 'copilotCredits', 'modelState']) {
    if (r[f] != null) setField(s, st, rec, f, r[f]);
  }
  return rec;
}

function setField(s, st, rec, field, v) {
  const at = st.live ? Date.now() : rec.ts || s.lastActivity;
  if (field === 'completionTokens') {
    s.tokens.output += v || 0;
    s.addTokens(at, v);
  } else if (field === 'promptTokens') {
    s.tokens.input += v || 0;
    s.addTokens(at, v);
  }
  else if (field === 'copilotCredits') s.cost = { amount: (s.cost ? s.cost.amount : 0) + (v || 0), unit: 'credits' };
  else if (field === 'modelState' && v && v.completedAt && !rec.done) {
    rec.done = true;
    if (st.live) v = { ...v, completedAt: Math.max(v.completedAt, s.lastActivity) };
    if (rec.reply) s.reply(v.completedAt, rec.reply);
    if (v.value === 2) s.push({ ts: v.completedAt, kind: 'system', text: 'Cancelled' });
    s.endTurn(v.completedAt);
  }
}

// Full replacement of the response array: only process what is new, but
// re-check tool parts we already saw so completions are picked up.
function setParts(s, st, rec, parts) {
  for (const p of parts.slice(0, rec.parts)) {
    if (p.kind === 'toolInvocationSerialized' && p.isComplete) s.toolEnd(Date.now(), p.toolCallId);
  }
  addParts(s, st, rec, parts.slice(rec.parts));
}

function addParts(s, st, rec, parts) {
  const now = st.live ? Date.now() : Math.max(rec.ts || 0, s.lastActivity) || st.mtime || Date.now();
  for (const p of parts) {
    rec.parts++;
    if (!p.kind || p.kind === 'markdownContent') {
      rec.reply += (p.value || (p.content && p.content.value) || '');
    } else if (p.kind === 'toolInvocationSerialized' || p.kind === 'toolInvocation') {
      const uris = Object.keys((p.invocationMessage && p.invocationMessage.uris) || {});
      const msg = p.pastTenseMessage || p.invocationMessage;
      const text = mdText(msg && (msg.value || msg)) || p.generatedTitle || '';
      const edit = /edit|create|write|replace|apply|patch/i.test(p.toolId || '');
      const id = p.toolCallId || null;
      if (!rec.tools.has(id)) {
        rec.tools.set(id, true);
        s.toolStart(now, { id, tool: (p.toolId || 'tool').replace(/^copilot_/, ''), text, label: text, files: uris, edit });
      }
      if (p.isComplete) s.toolEnd(now, id);
    } else if (p.kind === 'textEditGroup' && p.uri) {
      s.fileTouched(uriPath(p.uri), true, now);
    }
  }
}

function mdText(v) {
  if (typeof v !== 'string') return '';
  // "[](file:///c%3A/x/y.png)" -> "y.png"
  return v.replace(/\[([^\]]*)\]\(([^)]+)\)/g, (_, label, href) => label || path.basename(decodeURIComponent(href)));
}

function uriPath(u) {
  if (typeof u === 'string') return u;
  return u.fsPath || u.path || u.external || '';
}

function workspaceFolder(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const f = j.folder || j.workspace || '';
    return decodeURIComponent(f.replace(/^file:\/\/\//, '')).replace(/\//g, path.sep);
  } catch {
    return '';
  }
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

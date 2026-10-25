const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Bridge } = require('./core/bridge');
const { Monitor, ADAPTERS } = require('./core/monitor');
const { Session } = require('./core/session');
const { Cowork } = require('./core/cowork');
const { LineTail } = require('./core/tail');
const zlib = require('zlib');

test('Ollama chats isolate history, workspace grants and follow-ups', async () => {
  const bridge = new Bridge();
  const monitor = new Monitor({});
  const started = [];
  const replies = [];
  bridge.ollamaModel = async () => 'test-model';
  bridge.requestOllama = async (_model, history, tools) => {
    replies.push({ prompts: history.filter(m => m.role === 'user').map(m => m.content), tools: tools.length });
    return { role: 'assistant', content: 'ok' };
  };
  bridge.on('event', ev => {
    monitor.ollamaEvent(ev);
    if (ev.kind === 'started') started.push(ev);
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  bridge.start({ agent: 'ollama', kind: 'work', cwd: __dirname, text: 'private task' });
  bridge.start({ agent: 'ollama', kind: 'chat', text: 'plain chat' });
  await settle();
  assert.notEqual(started[0].raw, started[1].raw);
  bridge.send({ agent: 'ollama', sessionId: started[0].raw, text: 'continue work' });
  await settle();
  assert.deepEqual(replies.map(r => r.prompts), [['private task'], ['plain chat'], ['private task', 'continue work']]);
  assert.ok(replies[0].tools > 0);
  assert.equal(replies[1].tools, 0);
  assert.equal(replies[2].tools, replies[0].tools);
  assert.equal(monitor.detail(started[0].raw).lastPrompt, 'continue work');
  assert.equal(monitor.detail(started[1].raw).lastPrompt, 'plain chat');
  assert.equal(monitor.detail(started[0].raw).status.key, 'finished');
});

test('monitor admits new sessions at capacity and keeps active sessions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-test-'));
  const original = ADAPTERS.map(a => a.discover);
  try {
    ADAPTERS.forEach(a => a.discover = () => []);
    const monitor = new Monitor({});
    const now = Date.now();
    for (let i = 0; i < 80; i++) {
      const file = path.join(dir, `${i}.jsonl`);
      fs.writeFileSync(file, '{}\n');
      fs.utimesSync(file, new Date(now - 100000), new Date(now - 100000));
      const session = new Session({ id: `old-${i}`, agent: 'claude', file });
      session.lastActivity = now - 100000;
      monitor.tracked.set(session.id, { session, tail: { file }, adapter: ADAPTERS[0] });
      monitor.lastStatus.set(session.id, 'idle');
    }
    monitor.tracked.get('old-0').session.startTurn(now);
    const file = path.join(dir, 'new.jsonl');
    fs.writeFileSync(file, '{}\n');
    ADAPTERS[0].discover = () => [{ id: 'new', file }];
    monitor.discover();
    assert.equal(monitor.tracked.size, 80);
    assert.ok(monitor.tracked.has('new'));
    assert.ok(monitor.tracked.has('old-0'));
    assert.equal(monitor.lastStatus.size, 79);
    monitor.discover();
    assert.ok(monitor.tracked.has('new'));
  } finally {
    ADAPTERS.forEach((a, i) => a.discover = original[i]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('clearing Room stops runs and ignores late events without affecting tasks', () => {
  const stopped = [];
  const cowork = new Cowork({ bridge: { stop: key => stopped.push(key) }, dataDir: __dirname });
  cowork.save = () => {};
  cowork.routes.set('old-room', { type: 'room', agent: 'ollama' });
  cowork.routes.set('task', { type: 'task', taskId: 'task' });
  cowork.roomClear();
  for (const ev of [
    { kind: 'started', newSessionId: 'old-session' },
    { kind: 'reply', text: 'late reply' },
    { kind: 'closed', code: 1, text: 'stopped' },
  ]) cowork.onEvent({ sessionId: 'old-room', ...ev });
  assert.deepEqual(stopped, ['old-room']);
  assert.deepEqual(cowork.room.messages, []);
  assert.deepEqual(cowork.room.sessions, {});
  assert.ok(cowork.routes.has('task'));
});

test('Ollama can be stopped before its queued start', async () => {
  const bridge = new Bridge();
  let called = false;
  bridge.ollamaChat = () => { called = true; };
  const key = bridge.start({ agent: 'ollama', kind: 'chat', text: 'cancel me' });
  assert.equal(bridge.stop(key), true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(called, false);
  assert.equal(bridge.running.size, 0);
});

test('Ollama refuses a follow-up while the first request is still running', async () => {
  const bridge = new Bridge();
  const started = [];
  let release;
  bridge.ollamaModel = async () => 'test-model';
  bridge.requestOllama = () => new Promise(resolve => (release = () => resolve({ role: 'assistant', content: 'ok' })));
  bridge.on('event', ev => { if (ev.kind === 'started') started.push(ev); });
  bridge.start({ agent: 'ollama', kind: 'chat', text: 'first' });
  // Before the start has even fired, the conversation already counts as busy.
  assert.throws(() => bridge.send({ agent: 'ollama', sessionId: [...bridge.ollamaConfigs.keys()][0].replace(/:direct$/, ''), text: 'too soon' }), /still running/);
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => bridge.send({ agent: 'ollama', sessionId: started[0].raw, text: 'second' }), /still running/);
  release();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.doesNotThrow(() => bridge.send({ agent: 'ollama', sessionId: started[0].raw, text: 'now fine' }));
});

test('monitor follows a Codex log that gets compressed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-test-'));
  const original = ADAPTERS.map(a => a.discover);
  try {
    ADAPTERS.forEach(a => a.discover = () => []);
    const monitor = new Monitor({});
    const plain = path.join(dir, 'rollout-x.jsonl');
    fs.writeFileSync(plain, '{}\n');
    ADAPTERS[1].discover = () => [{ id: 'codex:x', file: plain }];
    monitor.discover();
    fs.writeFileSync(plain + '.zst', zlib.zstdCompressSync(Buffer.from('{}\n{}\n')));
    fs.rmSync(plain);
    ADAPTERS[1].discover = () => [{ id: 'codex:x', file: plain + '.zst' }];
    monitor.discover();
    assert.equal(monitor.tracked.get('codex:x').tail.file, plain + '.zst');
  } finally {
    ADAPTERS.forEach((a, i) => a.discover = original[i]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a UTF-8 character split across two reads is decoded intact', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-test-'));
  try {
    const file = path.join(dir, 'log.jsonl');
    const euro = Buffer.from('€'); // 3 bytes
    fs.writeFileSync(file, Buffer.concat([Buffer.from('price '), euro.subarray(0, 1)]));
    const tail = new LineTail(file);
    tail.offset = 0;
    assert.deepEqual(tail.read(), []);
    fs.appendFileSync(file, Buffer.concat([euro.subarray(1), Buffer.from(' 5\n')]));
    assert.deepEqual(tail.read(), ['price € 5']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('collision alarm: strangers on one file trigger it, teammates do not', () => {
  const original = ADAPTERS.map(a => a.discover);
  try {
    ADAPTERS.forEach(a => a.discover = () => []);
    const monitor = new Monitor({ folders: [] });
    const now = Date.now();
    const add = (id, agent, file) => {
      const session = new Session({ id, agent, file: '' });
      session.toolStart(now, { tool: 'Edit', text: 'x', label: 'Edit', files: [file], edit: true });
      monitor.tracked.set(id, { session, tail: { file: '', read: () => [] }, adapter: { agent }, state: {} });
    };
    add('claude:a', 'claude', 'C:\\proj\\bridge.js');
    add('copilot:b', 'copilot', 'c:/proj/bridge.js'); // same file, other spelling
    add('claude:c', 'claude', 'C:\\proj\\other.js');
    const alarms = [];
    monitor.on('collision', c => alarms.push(c));
    monitor.checkCollisions(false);
    assert.equal(alarms.length, 1);
    assert.equal(alarms[0].name, 'bridge.js');
    assert.deepEqual(alarms[0].sessions.map(s => s.id).sort(), ['claude:a', 'copilot:b']);
    monitor.checkCollisions(false);
    assert.equal(alarms.length, 1, 'one notification per collision');
    // The same two sessions as one hub team: no alarm.
    monitor.teamOf = () => new Map([['claude:a', 'task:t1'], ['copilot:b', 'task:t1']]);
    assert.equal(monitor.findCollisions().length, 0);
    // A read never counts, only edits.
    monitor.teamOf = null;
    monitor.tracked.get('claude:c').session.toolStart(now, { tool: 'Read', text: 'x', label: 'Read', files: ['C:\\proj\\bridge.js'] });
    assert.equal(monitor.findCollisions().length, 1);
  } finally {
    ADAPTERS.forEach((a, i) => a.discover = original[i]);
  }
});

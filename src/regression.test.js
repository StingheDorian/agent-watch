const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Bridge } = require('./core/bridge');
const { BrowserControl } = require('./core/browser-control');
const { Monitor, ADAPTERS } = require('./core/monitor');
const { Session } = require('./core/session');
const { Cowork } = require('./core/cowork');
const { Review } = require('./core/review');
const { LineTail } = require('./core/tail');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

test('task review Undo restores only unchanged task files in a clean Git repo', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-review-test-'));
  try {
    const runGit = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' });
    runGit('init', '-q');
    runGit('config', 'user.email', 'review-test@example.invalid');
    runGit('config', 'user.name', 'Review Test');
    runGit('config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(root, 'app.txt'), 'before\n');
    runGit('add', 'app.txt');
    runGit('commit', '-qm', 'baseline');

    const snapshot = Review.prepare(root);
    assert.equal(snapshot.pending, true);
    fs.writeFileSync(path.join(root, 'app.txt'), 'agent change\n');
    const review = Review.finish(snapshot, [path.join(root, 'app.txt')]);
    assert.equal(review.available, true);
    assert.equal(Review.undo(review), 1);
    assert.equal(fs.readFileSync(path.join(root, 'app.txt'), 'utf8'), 'before\n');

    const guarded = Review.prepare(root);
    fs.writeFileSync(path.join(root, 'app.txt'), 'agent change again\n');
    const guardedReview = Review.finish(guarded, [path.join(root, 'app.txt')]);
    fs.writeFileSync(path.join(root, 'app.txt'), 'user changed it afterward\n');
    assert.throws(() => Review.undo(guardedReview), /changed after the task/);
    assert.equal(fs.readFileSync(path.join(root, 'app.txt'), 'utf8'), 'user changed it afterward\n');

    fs.writeFileSync(path.join(root, 'app.txt'), 'before\n');
    const coworkBase = Review.prepare(root);
    fs.writeFileSync(path.join(root, 'app.txt'), 'task change for cowork\n');
    const coworkReview = Review.finish(coworkBase, [path.join(root, 'app.txt')]);
    const cowork = new Cowork({ bridge: {}, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-cowork-review-')), continueSession() {} });
    cowork.save = () => {};
    cowork.tasks = [{ id: 'review-task', status: 'review', review: coworkReview, updatedAt: Date.now() }];
    assert.equal(cowork.undoTask('review-task'), 1);
    assert.equal(cowork.tasks[0].status, 'done');
    assert.equal(cowork.tasks[0].review.decision, 'undone');
    assert.equal(fs.readFileSync(path.join(root, 'app.txt'), 'utf8'), 'before\n');

    fs.writeFileSync(path.join(root, 'app.txt'), 'pre-existing user edit\n');
    assert.equal(Review.prepare(root).available, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Mission tasks and Room messages stay linked to their mission', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-mission-test-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-mission-folder-'));
  let runId = 0;
  const bridge = { start: () => `task-run-${++runId}`, stop() {} };
  const cowork = new Cowork({ bridge, dataDir: dir, continueSession() {} });
  cowork.save = () => {};
  const mission = cowork.createSpace({ name: 'Test mission', goal: 'Ship the feature', cwd, agents: ['claude', 'codex'] });
  const task = cowork.addTask({ prompt: 'Implement it', cwd, kind: 'work', agents: mission.agents, missionId: mission.id });
  assert.equal(task.missionId, mission.id);
  assert.equal(cowork.state().spaces[0].phase, 'ready');

  cowork.roomSay('Discuss the mission', mission.agents, 0, mission.id);
  cowork.room.busy.codex = true;
  assert.equal(cowork.state().spaces[0].phase, 'discussing');
  cowork.room.busy.codex = false;
  cowork.room.busy.claude = false;
  assert.equal(cowork.room.messages[0].missionId, mission.id);
  cowork.onEvent({ sessionId: 'task-run-2', kind: 'reply', text: 'Start with a small milestone.' });
  assert.equal(cowork.room.messages.at(-1).missionId, mission.id);
  cowork.runTask(task.id);
  assert.equal(cowork.state().spaces[0].phase, 'working');
  for (const run of task.runs) cowork.onEvent({ sessionId: run.key, kind: 'closed', code: 0 });
  assert.equal(cowork.state().spaces[0].phase, 'review');
  cowork.moveTask(task.id, 'done');
  assert.equal(cowork.state().spaces[0].phase, 'done');
});

test('Room keeps its title, shared direction and explicitly granted work folders', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-room-test-'));
  const folderA = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-room-a-'));
  const folderB = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-room-b-'));
  const started = [];
  const stopped = [];
  const bridge = { start: (opts) => (started.push(opts), `room-${started.length}`), stop: (key) => stopped.push(key) };
  try {
    const cowork = new Cowork({ bridge, dataDir: dir, continueSession() {} });
    cowork.save = () => {};
    cowork.updateRoom({ title: 'Design Room', direction: 'Ship a reliable feature', folders: [folderA, folderB], allowScripts: true, allowBrowser: true });
    cowork.roomSay('Review these changes', ['claude', 'codex', 'ollama'], -1);
    assert.equal(cowork.room.title, 'Design Room');
    assert.equal(cowork.room.direction, 'Ship a reliable feature');
    assert.equal(cowork.room.auto.infinite, true);
    assert.equal(started[0].kind, 'work');
    assert.equal(started[0].cwd, fs.realpathSync(folderA));
    assert.deepEqual(started[0].addDirs, [fs.realpathSync(folderB)]);
    assert.equal(started.find((opts) => opts.agent === 'ollama').allowScripts, true);
    assert.ok(started.every((opts) => opts.allowBrowser));
    assert.match(started[0].text, /Ship a reliable feature/);
    cowork.room.sessions.claude = 'claude:room-session';
    cowork.routes.set('room-1', { type: 'room', agent: 'claude' });
    cowork.updateRoom({ folders: [folderB] });
    assert.deepEqual(stopped, ['room-1', 'room-2', 'room-3']);
    assert.deepEqual(cowork.room.sessions, {});
    assert.deepEqual(cowork.room.folders, [fs.realpathSync(folderB)]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(folderA, { recursive: true, force: true });
    fs.rmSync(folderB, { recursive: true, force: true });
  }
});

test('Room browser permission is passed to all participants and revocation cancels pending requests', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-room-browser-'));
  const started = [];
  const stopped = [];
  let cancelledApprovals = 0;
  const bridge = { start: (opts) => (started.push(opts), `browser-room-${started.length}`), stop: (key) => stopped.push(key) };
  try {
    const cowork = new Cowork({ bridge, browserControl: { reset: () => cancelledApprovals++ }, dataDir: dir, continueSession() {} });
    cowork.save = () => {};
    cowork.updateRoom({ allowBrowser: true });
    cowork.roomSay('Search public docs', ['claude', 'codex', 'ollama'], 0);
    assert.ok(started.every((start) => start.allowBrowser));
    cowork.routes.set('browser-room-1', { type: 'room', agent: 'claude' });
    cowork.routes.set('browser-room-2', { type: 'room', agent: 'codex' });
    cowork.routes.set('browser-room-3', { type: 'room', agent: 'ollama' });
    cowork.updateRoom({ allowBrowser: false });
    assert.equal(cancelledApprovals, 2);
    assert.equal(stopped.length, 3);
    assert.equal(cowork.room.allowBrowser, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Browser approvals are one-shot and personal entry details are never written to disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-browser-approval-'));
  const resolutions = [];
  try {
    const browserControl = { resolveApproval: (id, approved) => (resolutions.push({ id, approved }), true), cancelApprovals() {} };
    const cowork = new Cowork({ bridge: {}, browserControl, dataDir: dir, continueSession() {} });
    cowork.save = () => {};
    cowork.requestBrowserApproval({ id: 'personal-1', agent: 'claude', category: 'personal-input', description: 'Enter email', value: 'person@example.invalid', ts: Date.now() });
    assert.equal(cowork.state().room.browserApprovals[0].value, 'person@example.invalid');
    cowork.flushSave();
    const saved = fs.readFileSync(path.join(dir, 'cowork.json'), 'utf8');
    assert.doesNotMatch(saved, /personal-1|person@example\.invalid/);
    cowork.resolveBrowserApproval('personal-1', true);
    assert.deepEqual(resolutions, [{ id: 'personal-1', approved: true }]);
    assert.deepEqual(cowork.state().room.browserApprovals, []);
    assert.throws(() => cowork.resolveBrowserApproval('personal-1', true), /expired/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Room conversation autosaves and explicit Save Room flushes immediately', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-room-save-'));
  try {
    const cowork = new Cowork({ bridge: { stop() {} }, dataDir: dir, continueSession() {} });
    cowork.updateRoom({ title: 'Saved Room', direction: 'Keep the notes' });
    cowork.roomSay('Remember this conversation', [], 0);
    await new Promise((resolve) => setTimeout(resolve, 360));
    const autosaved = JSON.parse(fs.readFileSync(path.join(dir, 'cowork.json'), 'utf8'));
    assert.equal(autosaved.room.messages.at(-1).text, 'Remember this conversation');
    assert.ok(autosaved.room.savedAt > 0);

    cowork.room.messages.push({ id: 'manual-entry', from: 'you', text: 'Save immediately', ts: Date.now() });
    const savedAt = cowork.saveRoom();
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'cowork.json'), 'utf8'));
    assert.equal(saved.room.messages.at(-1).text, 'Save immediately');
    assert.equal(saved.room.title, 'Saved Room');
    assert.equal(saved.room.direction, 'Keep the notes');
    assert.equal(saved.room.savedAt, savedAt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saved Room mission text migrates to the shared direction field', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-room-migrate-'));
  try {
    fs.writeFileSync(path.join(dir, 'cowork.json'), JSON.stringify({ room: { mission: 'Old Room brief', messages: [] } }));
    const cowork = new Cowork({ bridge: {}, dataDir: dir, continueSession() {} });
    cowork.save = () => {};
    assert.equal(cowork.room.direction, 'Old Room brief');
    assert.equal(Object.hasOwn(cowork.room, 'mission'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Room presents Ollama script requests and resolves each decision once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-room-approval-'));
  const decisions = [];
  try {
    const bridge = { resolveProjectScriptApproval: (id, approved) => (decisions.push({ id, approved }), true), stop() {} };
    const cowork = new Cowork({ bridge, dataDir: dir, continueSession() {} });
    cowork.save = () => {};
    cowork.onRoomEvent('ollama', { kind: 'script-approval-required', approvalId: 'request-1', script: 'test', folder: dir, ts: Date.now() });
    assert.deepEqual(cowork.state().room.scriptApprovals.map(({ id, script }) => ({ id, script })), [{ id: 'request-1', script: 'test' }]);
    cowork.resolveScriptApproval('request-1', true);
    assert.deepEqual(decisions, [{ id: 'request-1', approved: true }]);
    assert.deepEqual(cowork.state().room.scriptApprovals, []);
    assert.throws(() => cowork.resolveScriptApproval('request-1', true), /expired/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Room displays streamed Ollama text and replaces it with the final reply once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-room-stream-'));
  try {
    const cowork = new Cowork({ bridge: { stop() {} }, dataDir: dir, continueSession() {} });
    cowork.save = () => {};
    cowork.room.turn = 1;
    cowork.onRoomEvent('ollama', { kind: 'reply-delta', sessionId: 'room-stream', text: 'first part' });
    assert.equal(cowork.room.messages.at(-1).text, 'first part');
    cowork.onRoomEvent('ollama', { kind: 'reply-delta', sessionId: 'room-stream', text: ' second part' });
    cowork.onRoomEvent('ollama', { kind: 'reply', sessionId: 'room-stream', text: 'first part second part' });
    const replies = cowork.room.messages.filter((message) => message.from === 'ollama');
    assert.equal(replies.length, 1);
    assert.equal(replies[0].text, 'first part second part');
    assert.equal(Object.hasOwn(replies[0], 'streamed'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Room Ollama token deltas avoid full Cowork change broadcasts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-room-delta-'));
  try {
    const cowork = new Cowork({ bridge: { stop() {} }, dataDir: dir, continueSession() {} });
    cowork.save = () => {};
    let changes = 0;
    const deltas = [];
    cowork.on('change', () => changes++);
    cowork.on('room-delta', (delta) => deltas.push(delta));
    cowork.room.turn = 2;
    cowork.onRoomEvent('ollama', { kind: 'reply-delta', sessionId: 'smooth-stream', text: 'hello' });
    cowork.onRoomEvent('ollama', { kind: 'reply-delta', sessionId: 'smooth-stream', text: ' world' });
    assert.equal(changes, 0);
    assert.deepEqual(deltas.map((delta) => delta.text), ['hello', 'hello world']);
    assert.equal(deltas[0].id, deltas[1].id);
    assert.equal(cowork.state().room.messages.at(-1).text, 'hello world');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Ollama stream chunks do not invalidate the full monitored detail view', () => {
  const monitor = new Monitor({ agents: { ollama: true } });
  monitor.ollamaEvent({ sessionId: 'run-1', agent: 'ollama', kind: 'started', raw: 'ollama:run-1' });
  const session = monitor.hubSessions.get('ollama:run-1');
  const version = session.version;
  monitor.ollamaEvent({ sessionId: 'run-1', agent: 'ollama', kind: 'reply-delta', text: 'token' });
  assert.equal(session.lastReply, 'token');
  assert.equal(session.version, version);
  monitor.ollamaEvent({ sessionId: 'run-1', agent: 'ollama', kind: 'reply', text: 'token reply' });
  assert.ok(session.version > version);
});

test('Ollama emits generated text before the response finishes', async () => {
  const bridge = new Bridge();
  const events = [];
  let release;
  bridge.ollamaModel = async () => 'test-model';
  bridge.requestOllama = async (_model, _history, _tools, handle) => {
    handle.onText('This is a live');
    return new Promise((resolve) => {
      release = () => resolve({ role: 'assistant', content: 'This is a live response.' });
    });
  };
  bridge.on('event', (event) => events.push(event));
  bridge.ollamaChat({ key: 'stream', conv: 'stream', text: 'Say hello.' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(events.some((event) => event.kind === 'reply-delta' && event.text === 'This is a live'));
  release();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(events.some((event) => event.kind === 'reply' && event.text === 'This is a live response.'));
});

test('Ollama Room model selection overrides the loaded model and rejects missing models', async () => {
  const bridge = new Bridge();
  bridge.ollamaModels = async () => [{ name: 'qwen3-coder:30b' }, { name: 'qwen2.5-coder:7b' }];
  assert.equal(await bridge.ollamaModel('qwen3-coder:30b'), 'qwen3-coder:30b');
  await assert.rejects(bridge.ollamaModel('missing:model'), /not installed/);

  let requestedModel;
  bridge.ollamaModel = async (selected) => selected;
  bridge.requestOllama = async (model) => {
    requestedModel = model;
    return { role: 'assistant', content: 'Ready.' };
  };
  await new Promise((resolve, reject) => {
    const onEvent = (event) => {
      if (event.kind === 'closed') {
        bridge.off('event', onEvent);
        resolve();
      }
      if (event.kind === 'error') {
        bridge.off('event', onEvent);
        reject(new Error(event.text));
      }
    };
    bridge.on('event', onEvent);
    bridge.ollamaChat({ key: 'model-selection', conv: 'model-selection', config: { model: 'qwen3-coder:30b' }, text: 'Hello.' });
  });
  assert.equal(requestedModel, 'qwen3-coder:30b');
});

test('Room Ollama model preference is passed to new and resumed conversations', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-room-model-'));
  const started = [];
  const configs = [];
  let continuation;
  const bridge = {
    start: (opts) => (started.push(opts), `room-model-${started.length}`),
    setOllamaConversationConfig: (_session, _conv, config) => configs.push(config),
    stop() {},
  };
  try {
    const cowork = new Cowork({ bridge, dataDir: dir, continueSession: (_id, text) => (continuation = text) });
    cowork.save = () => {};
    cowork.updateRoom({ ollamaModel: 'qwen3-coder:30b' });
    cowork.roomSay('Use the stronger model', ['ollama'], 0);
    assert.equal(started[0].model, 'qwen3-coder:30b');

    cowork.room.sessions.ollama = 'ollama:existing';
    cowork.room.busy = {};
    cowork.roomSay('Continue with it', ['ollama'], 0);
    assert.equal(configs.at(-1).model, 'qwen3-coder:30b');
    assert.match(continuation, /Continue with it/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Ollama project scripts require one-time user approval before execution', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-script-test-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "console.log(\'tests passed\')"', start: 'node -e "console.log(\'not allowed\')"' } }));
    const bridge = new Bridge();
    const folder = { cwd: root, folders: [{ name: 'project', path: root }] };
    assert.equal(bridge.ollamaToolDefinitions({ ...folder, allowScripts: false }).some((tool) => tool.function.name === 'run_project_script'), false);
    await assert.rejects(bridge.ollamaTool('run_project_script', { script: 'test' }, folder), /disabled/);
    const enabled = { ...folder, allowScripts: true };
    const available = await bridge.ollamaTool('list_project_scripts', {}, enabled);
    assert.match(available, /test/);
    assert.doesNotMatch(available, /start/);
    await assert.rejects(bridge.ollamaTool('run_project_script', { script: 'test' }, enabled), /approved by the user/);

    bridge.ollamaConfigs.set('script-test', enabled);
    const handle = { conv: 'script-test', cancelled: false, pendingApprovals: new Set() };
    let request;
    bridge.once('event', (event) => { request = event; });
    const pending = bridge.runApprovedProjectScript({ sessionId: 'room-run', handle, root, script: 'test' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(request.kind, 'script-approval-required');
    assert.equal(request.script, 'test');
    assert.equal(bridge.pendingScriptApprovals.size, 1);
    assert.equal(bridge.resolveProjectScriptApproval(request.approvalId, true), true);
    const result = await pending;
    assert.match(result, /Exit code: 0/);
    assert.match(result, /tests passed/);

    let denied;
    bridge.once('event', (event) => { denied = event; });
    const declined = bridge.runApprovedProjectScript({ sessionId: 'room-run', handle, root, script: 'test' });
    await new Promise((resolve) => setImmediate(resolve));
    bridge.resolveProjectScriptApproval(denied.approvalId, false);
    assert.match(await declined, /User declined/);
    assert.equal(bridge.pendingScriptApprovals.size, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('work CLI conversations retain multiple folder grants on start and resume', () => {
  const bridge = new Bridge();
  const folders = [
    fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-grant-a-')),
    fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-grant-b-')),
  ];
  try {
    let call;
    bridge.exe = 'claude-test';
    bridge.spawnRun = (opts) => { call = opts; if (opts.onId) opts.onId('12345678-1234-4234-8234-123456789abc'); };
    bridge.start({ agent: 'claude', kind: 'work', cwd: folders[0], addDirs: [folders[1]], text: 'Discuss with access' });
    assert.ok(call.args.includes('--add-dir'));
    assert.ok(call.args.includes(fs.realpathSync(folders[1])));
    const claudeId = '12345678-1234-4234-8234-123456789abc';
    assert.deepEqual(bridge.hub[`claude:${claudeId}`].workFolders, folders.map((folder) => fs.realpathSync(folder)));
    bridge.send({ agent: 'claude', sessionId: `claude:${claudeId}`, cwd: folders[0], text: 'Continue with access', mode: 'auto' });
    assert.ok(call.args.includes('--resume'));
    assert.ok(call.args.includes(fs.realpathSync(folders[1])));

    bridge.codexExe = 'codex-test';
    bridge.spawnRun = (opts) => { call = opts; };
    bridge.start({ agent: 'codex', kind: 'work', cwd: folders[0], addDirs: [folders[1]], text: 'Work here' });
    assert.ok(call.args.includes('--add-dir'));
    assert.ok(call.args.includes(fs.realpathSync(folders[1])));
    const codexId = '22345678-1234-4234-8234-123456789abc';
    bridge.remember(`codex:${codexId}`, 'work', folders.map((folder) => fs.realpathSync(folder)));
    bridge.send({ agent: 'codex', sessionId: `codex:${codexId}`, threadId: codexId, cwd: folders[0], text: 'Continue here' });
    assert.ok(call.args.includes('resume'));
    assert.ok(call.args.includes(fs.realpathSync(folders[1])));
  } finally {
    folders.forEach((folder) => fs.rmSync(folder, { recursive: true, force: true }));
  }
});

test('Room browser MCP is injected into Claude and Codex chats and resumes only when enabled', () => {
  const bridge = new Bridge();
  bridge.exe = 'claude-test';
  bridge.codexExe = 'codex-test';
  bridge.setBrowserIntegration({
    configForAgent: () => ({ command: 'node.exe', args: ['C:/Agent Watch/browser-mcp.js'], env: { AGENT_WATCH_BROWSER_TOKEN: 'test-token' } }),
    request() {},
  });
  let call;
  bridge.spawnRun = (opts) => { call = opts; if (opts.onId) opts.onId('12345678-1234-4234-8234-123456789abc'); };
  bridge.start({ agent: 'claude', kind: 'chat', allowBrowser: true, text: 'Find current documentation' });
  const claudeConfig = JSON.parse(call.args[call.args.indexOf('--mcp-config') + 1]);
  assert.ok(call.args.includes('--strict-mcp-config'));
  assert.equal(claudeConfig.mcpServers.agent_watch_browser.env.AGENT_WATCH_BROWSER_TOKEN, 'test-token');
  const claudeId = '12345678-1234-4234-8234-123456789abc';
  assert.equal(bridge.hub[`claude:${claudeId}`].browserEnabled, true);
  bridge.send({ agent: 'claude', sessionId: `claude:${claudeId}`, text: 'Open the source' });
  assert.ok(call.args.includes('--resume'));
  assert.ok(call.args.includes('--mcp-config'));

  bridge.spawnRun = (opts) => { call = opts; if (opts.onId) opts.onId('22345678-1234-4234-8234-123456789abc'); };
  bridge.start({ agent: 'codex', kind: 'chat', allowBrowser: true, text: 'Search public docs' });
  assert.ok(call.args.some((arg) => String(arg).includes('mcp_servers.agent_watch_browser')));
  assert.ok(!call.args.includes('mcp_servers={}'));
  const codexId = '22345678-1234-4234-8234-123456789abc';
  bridge.spawnRun = (opts) => { call = opts; };
  bridge.send({ agent: 'codex', sessionId: `codex:${codexId}`, threadId: codexId, text: 'Read the page' });
  assert.ok(call.args.includes('resume'));
  assert.ok(call.args.some((arg) => String(arg).includes('mcp_servers.agent_watch_browser')));
});

test('Ollama browser tools are available in Room chat without granting any workspace files', async () => {
  const bridge = new Bridge();
  const calls = [];
  bridge.setBrowserIntegration({ configForAgent() {}, request: async (request) => (calls.push(request), 'public page text') });
  const tools = bridge.ollamaToolDefinitions({ cwd: null, allowBrowser: true });
  assert.ok(tools.some((tool) => tool.function.name === 'browser_search'));
  assert.equal(tools.some((tool) => tool.function.name === 'read_file'), false);
  const result = await bridge.ollamaTool('browser_search', { query: 'public standards' }, { cwd: null, allowBrowser: true });
  assert.equal(result, 'public page text');
  assert.deepEqual(calls, [{ agent: 'ollama', action: 'search', args: { query: 'public standards' } }]);
});

test('browser MCP server uses newline JSON-RPC and marks personal-entry tool input', () => {
  const server = path.join(__dirname, 'core', 'browser-mcp.js');
  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  ].join('\n') + '\n';
  const output = execFileSync(process.execPath, [server], { input, encoding: 'utf8', env: { ...process.env, AGENT_WATCH_BROWSER_ENDPOINT: 'http://127.0.0.1:1', AGENT_WATCH_BROWSER_TOKEN: 'test-token' } });
  const messages = output.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(messages[0].result.serverInfo.name, 'agent-watch-browser');
  const typeTool = messages[1].result.tools.find((tool) => tool.name === 'browser_type');
  assert.ok(typeTool.inputSchema.properties.sensitive);
  assert.ok(typeTool.description.includes('sensitive=true'));
});

test('browser MCP server speaks newline JSON-RPC and exposes sensitive-entry approval', () => {
  const server = path.join(__dirname, 'core', 'browser-mcp.js');
  const input = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  ].join('\n') + '\n';
  const output = execFileSync(process.execPath, [server], { input, encoding: 'utf8', env: { ...process.env, AGENT_WATCH_BROWSER_ENDPOINT: 'http://127.0.0.1:1', AGENT_WATCH_BROWSER_TOKEN: 'test-token' } });
  const messages = output.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(messages[0].result.serverInfo.name, 'agent-watch-browser');
  const typeTool = messages[1].result.tools.find((tool) => tool.name === 'browser_type');
  assert.ok(typeTool.inputSchema.properties.sensitive);
  assert.ok(typeTool.description.includes('sensitive=true'));
});

test('isolated browser blocks private/non-HTTPS targets and detects personal fields', async () => {
  const browser = new BrowserControl();
  await assert.rejects(browser.isPublicHttps('http://example.com'), /HTTPS/);
  await assert.rejects(browser.isPublicHttps('https://user:pass@example.com'), /embedded credentials/);
  await assert.rejects(browser.isPublicHttps('https://127.0.0.1'), /Private and reserved/);
  await assert.rejects(browser.isPublicHttps('https://localhost'), /Private and local/);
  assert.equal(browser.sensitiveField({ type: 'password' }, 'anything'), true);
  assert.equal(browser.sensitiveField({ type: 'email', label: 'Email address' }, 'person@example.invalid'), true);
  assert.equal(browser.sensitiveField({ type: 'text', label: 'Search' }, 'public libraries'), false);
  assert.equal(browser.sensitiveField({ type: 'text', label: 'Message' }, 'code', true), true);
});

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

test('hub follow-ups to idle VS Code Claude chats resume the same transcript', () => {
  const bridge = new Bridge();
  const id = '12345678-1234-4234-8234-123456789abc';
  bridge.exe = 'claude-test';
  bridge.hub[`claude:${id}`] = { kind: 'work' };
  let call;
  bridge.spawnRun = (opts) => { call = opts; };
  bridge.send({ sessionId: `claude:${id}`, agent: 'claude', cwd: process.cwd(), text: 'Continue here', mode: 'auto', live: { kind: 'foreground', status: 'idle' } });
  assert.equal(call.key, `claude:${id}`);
  assert.equal(call.requestedId, id);
  assert.ok(call.args.includes('--resume'));
  assert.ok(call.args.includes(id));
  assert.equal(call.args.includes('--fork-session'), false);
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

// zstd arrived in Node 22.15; Electron ships a newer Node, plain `node` may not.
test('monitor follows a Codex log that gets compressed', { skip: !zlib.zstdCompressSync && 'needs Node 22.15+ for zstd' }, () => {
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
    // Windows paths are case-insensitive, so there the second session spells the file differently.
    const win = process.platform === 'win32';
    const bridgeFile = win ? 'C:\\proj\\bridge.js' : '/proj/bridge.js';
    add('claude:a', 'claude', bridgeFile);
    add('copilot:b', 'copilot', win ? 'c:/proj/bridge.js' : '/proj/bridge.js'); // same file, other spelling on Windows
    add('claude:c', 'claude', win ? 'C:\\proj\\other.js' : '/proj/other.js');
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
    monitor.tracked.get('claude:c').session.toolStart(now, { tool: 'Read', text: 'x', label: 'Read', files: [bridgeFile] });
    assert.equal(monitor.findCollisions().length, 1);
  } finally {
    ADAPTERS.forEach((a, i) => a.discover = original[i]);
  }
});

test('plan limits: newest reading wins, stale limit hits vanish, warnings fire once', () => {
  const limits = require('./core/limits');
  const now = Date.now();
  const sessions = [
    { agent: 'codex', limits: { at: now - 60000, windows: [{ key: 'five_hour', label: '5h', used: 40, resetsAt: now + 3600000 }] } },
    { agent: 'codex', limits: { at: now - 1000, windows: [{ key: 'five_hour', label: '5h', used: 85, resetsAt: now + 3600000 }] } },
    { agent: 'claude', limits: { at: now - 7200000, windows: [{ key: 'five_hour', label: '5h', used: 100, hit: true, resetsAt: now - 3600000 }] } },
  ];
  const out = limits.collect(sessions, os.tmpdir(), now);
  assert.equal(out.codex[0].used, 85);
  assert.deepEqual(out.claude, []);
  const seen = new Set();
  assert.equal(limits.crossings(out, seen).length, 1);
  assert.equal(limits.crossings(out, seen).length, 0);
  assert.deepEqual(limits.windowFromMinutes(300), { key: 'five_hour', label: '5h' });
  assert.deepEqual(limits.windowFromMinutes(10080), { key: 'seven_day', label: 'week' });
});

test('Claude status line connects, never replaces a foreign one, and disconnects', () => {
  const limits = require('./core/limits');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-home-'));
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = process.env.HOME = home;
  try {
    const file = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({ model: 'opus' }));
    assert.equal(limits.claudeStatus(), 'none');
    assert.equal(limits.connectClaude(), 'ours');
    const after = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(after.model, 'opus', 'other settings are kept');
    assert.match(after.statusLine.command, /statusline\.js/);
    assert.ok(fs.existsSync(file + '.agent-watch-backup'));
    assert.equal(limits.disconnectClaude(), 'none');
    fs.writeFileSync(file, JSON.stringify({ statusLine: { type: 'command', command: 'my-own-line' } }));
    assert.equal(limits.claudeStatus(), 'other');
    assert.throws(() => limits.connectClaude(), /already has its own status line/);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).statusLine.command, 'my-own-line');
  } finally {
    Object.assign(process.env, saved);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a task silent for an hour reads Stopped, not Stalled', () => {
  const s = new Session({ id: 'copilot:x', agent: 'copilot', file: '' });
  const t0 = Date.now() - 3 * 3600_000;
  s.startTurn(t0);
  s.touch(t0);
  assert.equal(s.status(t0 + 20 * 60_000).key, 'stalled');
  const later = s.status(t0 + 2 * 3600_000);
  assert.equal(later.key, 'idle');
  assert.equal(later.label, 'Stopped');
});

test('"needs you" pings once per request; guesses wait 30 s', () => {
  const original = ADAPTERS.map(a => a.discover);
  try {
    ADAPTERS.forEach(a => a.discover = () => []);
    const monitor = new Monitor({ folders: [] });
    const pings = [];
    monitor.on('needs', e => pings.push(e.session.status.label));
    const s = new Session({ id: 'codex:y', agent: 'codex', file: '' });
    monitor.tracked.set(s.id, { session: s });
    const t0 = Date.now();
    s.startTurn(t0);
    s.toolStart(t0, { id: 'a', tool: 'Edit', text: 'x', label: 'Edit' });
    // A guess ("Needs you?" after 10 s) does not ping before it has held 30 s.
    monitor.checkNeeds(s, t0 + 15_000, false);
    assert.equal(pings.length, 0);
    monitor.checkNeeds(s, t0 + 45_000, false);
    assert.deepEqual(pings, ['Needs you?']);
    monitor.checkNeeds(s, t0 + 50_000, false);
    assert.equal(pings.length, 1, 'same request, no second ping');
    // A question to the user is sure: it pings at once.
    s.toolEnd(t0 + 51_000, 'a', {});
    s.toolStart(t0 + 52_000, { id: 'b', tool: 'AskUserQuestion', text: 'q', label: 'Ask' });
    monitor.checkNeeds(s, t0 + 52_500, false);
    assert.deepEqual(pings, ['Needs you?', 'Asking you']);
  } finally {
    ADAPTERS.forEach((a, i) => a.discover = original[i]);
  }
});

test('setup wizard counts recent logs per AI and suggests real project folders, busiest first', () => {
  const { detectAgents, suggestFolders } = require('./core/setup');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-setup-test-'));
  const cleanup = [root];
  try {
    const now = Date.now();
    const log = (name, ageDays, body = '{}\n') => {
      const file = path.join(root, name);
      fs.writeFileSync(file, body);
      const t = (now - ageDays * 86400_000) / 1000;
      fs.utimesSync(file, t, t);
      return file;
    };
    const fresh = log('a.jsonl', 1);
    const old = log('b.jsonl', 90);
    const empty = log('c.jsonl', 1, '');
    const rows = detectAgents([
      { agent: 'claude', label: 'Claude Code', discover: () => [{ file: fresh }, { file: old }, { file: empty }] },
      { agent: 'codex', label: 'Codex', discover: () => [] },
      { agent: 'copilot', label: 'Copilot', discover: () => { throw new Error('no VS Code'); } },
    ], now);
    assert.deepEqual(rows.map((r) => [r.agent, r.found, r.logs, r.recent]), [['claude', true, 2, 1], ['codex', false, 0, 0], ['copilot', false, 0, 0]]);

    // Temp folders are never suggested, so the projects live beside the repo.
    const projects = fs.mkdtempSync(path.join(__dirname, '..', 'setup-test-'));
    cleanup.push(projects);
    const proj = path.join(projects, 'proj');
    const other = path.join(projects, 'other');
    fs.mkdirSync(proj);
    fs.mkdirSync(other);
    const folders = suggestFolders([
      { agent: 'claude', cwd: other, lastActivity: 5 },
      { agent: 'codex', cwd: proj, lastActivity: 1 },
      { agent: 'claude', cwd: proj.toUpperCase(), lastActivity: 2 },
      { agent: 'claude', cwd: path.join(projects, 'gone'), lastActivity: 9 },
      { agent: 'folders', cwd: other, lastActivity: 9 },
      { agent: 'claude', cwd: 'C:\\Users\\x\\AppData\\Local\\Temp\\run', lastActivity: 9 },
      { agent: 'claude', cwd: projects, lastActivity: 9 }, // the home folder below
      { agent: 'claude', cwd: path.parse(projects).root, lastActivity: 9 },
    ], 8, projects);
    assert.deepEqual(folders.map((f) => [f.path, f.sessions]), [[proj, 2], [other, 1]]);
  } finally {
    for (const dir of cleanup) fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('recap gives each session one line: today’s requests, time worked, tokens and files; board-task runs stay with their task', () => {
  const { buildRecap } = require('./core/recap');
  const now = new Date(2026, 9, 29, 18, 0).getTime();
  const at = (h, m = 0) => new Date(2026, 9, 29, h, m).getTime();
  const cwd = path.resolve('/proj');
  const make = (id, agent) => {
    const s = new Session({ id, agent, file: '' });
    s.cwd = cwd;
    return s;
  };

  const solo = make('claude:a', 'claude');
  solo.userPrompt(at(0, 0) - 3600_000, 'yesterday’s ask'); // before midnight: not today
  solo.endTurn(at(0, 0) - 1800_000);
  solo.userPrompt(at(9), 'Fix the login bug');
  solo.toolStart(at(9, 5), { tool: 'Edit', text: 'login.js', label: 'Edit login.js', files: [path.join(cwd, 'login.js')], edit: true });
  solo.addTokens(at(9, 5), 1200);
  solo.reply(at(9, 30), 'Fixed: the token was compared before trimming.');
  solo.endTurn(at(9, 30));
  solo.userPrompt(at(14), 'Add a test for it');
  solo.endTurn(at(14, 10));

  const hub = make('codex:b', 'codex');
  hub.userPrompt(at(11), 'board work');
  hub.endTurn(at(11, 5));

  const stale = make('copilot:c', 'copilot');
  stale.userPrompt(at(0, 0) - 7200_000, 'old');
  stale.endTurn(at(0, 0) - 7000_000);

  const tasks = [{ id: 't1', title: 'Board task', status: 'done', agents: ['codex'], createdAt: at(10), updatedAt: at(11, 5), runs: [{ agent: 'codex', sessionId: 'codex:b', startedAt: at(11), endedAt: at(11, 5) }] }];
  const recap = buildRecap({ sessions: [solo, hub, stale], tasks, now });

  assert.deepEqual(recap.sessions.map((s) => s.id), ['claude:a']);
  const line = recap.sessions[0];
  assert.deepEqual(line.requests, ['Fix the login bug', 'Add a test for it']);
  assert.equal(line.workedMs, 40 * 60_000);
  assert.equal(line.tokens, 1200);
  assert.equal(line.reply, 'Fixed: the token was compared before trimming.');
  assert.deepEqual(line.files, [path.join(cwd, 'login.js')]);
  assert.deepEqual(recap.tasks.map((task) => task.id), ['t1']);
  assert.deepEqual(recap.tokensByAgent, { claude: 1200 });
  assert.deepEqual(recap.files.map((f) => [path.basename(f.path), f.edits, f.sessions]), [['login.js', 1, ['claude:a']]]);
});
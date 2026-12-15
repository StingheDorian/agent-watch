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
    const autosavedRoom = autosaved.rooms.find((room) => room.id === autosaved.activeRoomId);
    assert.equal(autosavedRoom.messages.at(-1).text, 'Remember this conversation');
    assert.ok(autosavedRoom.savedAt > 0);

    cowork.room.messages.push({ id: 'manual-entry', from: 'you', text: 'Save immediately', ts: Date.now() });
    const savedAt = cowork.saveRoom();
    const savedFile = JSON.parse(fs.readFileSync(path.join(dir, 'cowork.json'), 'utf8'));
    const saved = { room: savedFile.rooms.find((room) => room.id === savedFile.activeRoomId) };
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

test('a Codex log too big to read whole still knows its thread id, so Rooms can resume it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-test-'));
  const original = ADAPTERS.map(a => a.discover);
  try {
    ADAPTERS.forEach(a => a.discover = () => []);
    const threadId = '01a25c6a-47d0-7d01-81c4-76ba8c3a2847';
    const file = path.join(dir, `rollout-2026-12-09T21-06-39-${threadId}.jsonl`);
    const meta = JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: threadId, cwd: dir } });
    const filler = JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'noise', pad: 'x'.repeat(1000) } });
    fs.writeFileSync(file, meta + '\n' + (filler + '\n').repeat(7000)); // ~7 MB, past the 6 MB tail
    const codex = ADAPTERS.find(a => a.agent === 'codex');
    codex.discover = () => [{ id: 'codex:' + path.basename(file, '.jsonl'), file, threadId }];
    const monitor = new Monitor({});
    monitor.discover();
    monitor.poll(true);
    assert.equal(monitor.detail('codex:' + path.basename(file, '.jsonl')).threadId, threadId);
  } finally {
    ADAPTERS.forEach((a, i) => a.discover = original[i]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('folder watch never stats build output or .asar files (Electron would lock them)', () => {
  const { FolderWatcher } = require('./adapters/folders');
  const { Session } = require('./core/session');
  const watcher = new FolderWatcher(() => {});
  const session = new Session({ id: 'folder:x', agent: 'folders', file: 'x' });
  const statSync = fs.statSync;
  const statted = [];
  fs.statSync = (p, ...rest) => (statted.push(String(p)), statSync(p, ...rest));
  try {
    for (const name of [
      'release\\win-unpacked\\resources\\default_app.asar',
      'release-build\\win-unpacked.tmp\\resources\\app.asar',
      'vendor\\tool.asar',
      'vendor\\tool.asar.unpacked\\native.node',
      'vendor/app.ASAR',
    ]) watcher.changed(session, os.tmpdir(), name);
    assert.deepEqual(statted, []);
    assert.equal(session.events.length, 0);
    watcher.changed(session, os.tmpdir(), 'src\\main.js');
    assert.equal(statted.length, 1);
  } finally {
    fs.statSync = statSync;
  }
});

test('a UTF-8 character split across two reads is decoded intact', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-test-'));
  try {
    const file = path.join(dir, 'log.jsonl');
    const euro = Buffer.from('ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬'); // 3 bytes
    fs.writeFileSync(file, Buffer.concat([Buffer.from('price '), euro.subarray(0, 1)]));
    const tail = new LineTail(file);
    tail.offset = 0;
    assert.deepEqual(tail.read(), []);
    fs.appendFileSync(file, Buffer.concat([euro.subarray(1), Buffer.from(' 5\n')]));
    assert.deepEqual(tail.read(), ['price ÃƒÂ¢Ã¢â‚¬Å¡Ã‚Â¬ 5']);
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
test('recap gives each session one line: todayÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢s requests, time worked, tokens and files; board-task runs stay with their task', () => {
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
  solo.userPrompt(at(0, 0) - 3600_000, 'yesterdayÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢s ask'); // before midnight: not today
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
test('several Rooms: the old Room and Missions migrate (with a backup), and events go to the Room that asked', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-rooms-'));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-rooms-folder-'));
  const started = [];
  const bridge = { start: (opts) => (started.push(opts), `run-${started.length}`), stop() {} };
  try {
    fs.writeFileSync(path.join(dir, 'cowork.json'), JSON.stringify({
      room: { title: 'The APP', participants: ['codex'], messages: [{ id: 'm1', from: 'you', text: 'hello', ts: 1 }] },
      spaces: [{ id: 's1', name: 'nafcom', goal: 'Ship it', cwd: folder, agents: ['claude', 'codex'] }],
    }));
    const cowork = new Cowork({ bridge, dataDir: dir, continueSession() {} });
    assert.deepEqual(cowork.rooms.map((r) => [r.title, r.messages.length, r.team.map((m) => m.agent).join()]), [['The APP', 1, 'codex'], ['nafcom', 0, 'claude,codex']]);
    assert.equal(cowork.rooms[1].direction, 'Ship it');
    assert.deepEqual(cowork.rooms[1].folders, [folder]);
    cowork.saveRoom();
    assert.ok(fs.existsSync(path.join(dir, 'cowork.v1-backup.json')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'cowork.json'), 'utf8')).rooms.length, 2);

    const first = cowork.room;
    cowork.roomSay('question for room one', ['codex'], 0);
    const second = cowork.createRoom({ title: 'Second', team: [{ agent: 'claude', role: 'lead' }] });
    assert.equal(cowork.room, second);
    cowork.onEvent({ sessionId: 'run-1', kind: 'reply', text: 'answer for room one' });
    assert.equal(first.messages.at(-1).text, 'answer for room one');
    assert.equal(second.messages.length, 0);
    cowork.switchRoom(first.id);
    assert.equal(cowork.room, first);
    cowork.deleteRoom(second.id);
    assert.equal(cowork.rooms.includes(second), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('Room working rules reach new sessions with the intro and existing sessions once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-rules-'));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-rules-folder-'));
  const started = [];
  let failNext = false;
  const record = (opts) => {
    if (failNext) { failNext = false; throw new Error('send failed'); }
    return started.push(opts), `run-${started.length}`;
  };
  const bridge = { start: record, stop() {} };
  try {
    const cowork = new Cowork({ bridge, dataDir: dir, continueSession: (_id, text, opts) => record({ ...opts, text }) });
    cowork.save = () => {};
    cowork.updateRoom({ folders: [folder], team: [{ agent: 'claude', role: 'builder', access: 'edit' }] });
    cowork.roomSay('first', ['claude'], 0);
    assert.match(started[0].text, /You are Claude[\s\S]*Don't assume facts/);
    assert.doesNotMatch(started[0].text, /Hub working rules/);

    const room = cowork.room;
    room.busy = {};
    room.sessions.claude = 'old-session';
    delete room.rulesSent;
    failNext = true;
    cowork.roomSay('lost', ['claude'], 0);
    room.busy = {};
    cowork.roomSay('second', ['claude'], 0);
    assert.match(started[1].text, /^Hub working rules: Don't assume facts/);
    room.busy = {};
    cowork.roomSay('third', ['claude'], 0);
    assert.doesNotMatch(started[2].text, /Hub working rules/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('Room restarts keep context: notes file, own replies and history without tool noise reach the new session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-notes-'));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-notes-folder-'));
  const started = [];
  const bridge = { start: (opts) => (started.push(opts), `run-${started.length}`), stop() {} };
  try {
    fs.writeFileSync(path.join(folder, 'ROOM_NOTES.md'), 'GPU: RTX 5060 Ti 16 GB');
    const cowork = new Cowork({ bridge, dataDir: dir, continueSession: () => 'run-x' });
    cowork.save = () => {};
    cowork.updateRoom({ folders: [folder], team: [{ agent: 'claude', role: 'builder', access: 'edit' }] });
    const room = cowork.room;
    room.messages.push({ id: 'a', from: 'you', text: 'my specs are in the notes', ts: 1 });
    room.messages.push({ id: 'b', from: 'claude', text: 'noted the GPU', ts: 2 });
    for (let i = 0; i < 80; i++) room.messages.push({ id: 't' + i, from: 'system', text: 'Claude: PowerShell', ts: 3 });
    cowork.roomSay('continue', ['claude'], 0);
    const text = started[0].text;
    assert.match(text, /Room notes[\s\S]*RTX 5060 Ti/);
    assert.match(text, /Keep lasting facts/);
    assert.match(text, /my specs are in the notes/);
    assert.match(text, /\[Claude\]: noted the GPU/);
    assert.doesNotMatch(text, /PowerShell|\[undefined\]/);

    // A running session gets the notes again only when they change.
    cowork.onRoomEvent('claude', { kind: 'started', newSessionId: 's1' });
    room.busy = {};
    cowork.roomSay('next', ['claude'], 0);
    assert.equal(started.length, 1);
    const resumed = [];
    cowork.continueSession = (_id, t) => (resumed.push(t), 'run-y');
    room.busy = {};
    cowork.roomSay('again', ['claude'], 0);
    assert.doesNotMatch(resumed.at(-1), /Room notes/);
    fs.writeFileSync(path.join(folder, 'ROOM_NOTES.md'), 'GPU: RTX 5060 Ti 16 GB\nPSU: 750 W');
    room.busy = {};
    cowork.roomSay('psu added', ['claude'], 0);
    assert.match(resumed.at(-1), /^Room notes were updated[\s\S]*PSU: 750 W/);
    room.busy = {};
    cowork.roomSay('once more', ['claude'], 0);
    assert.doesNotMatch(resumed.at(-1), /Room notes/);

    // Changing the folders restarts the session; the replacement keeps notes and history.
    const folder2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-notes-folder2-'));
    try {
      cowork.updateRoom({ folders: [folder, folder2], team: [{ agent: 'claude', role: 'builder', access: 'edit' }] });
      assert.equal(room.sessions.claude, undefined);
      room.busy = {};
      cowork.roomSay('after restart', ['claude'], 0);
      const restarted = started.at(-1).text;
      assert.match(restarted, /You are Claude[\s\S]*Room notes[\s\S]*PSU: 750 W/);
      assert.match(restarted, /my specs are in the notes[\s\S]*after restart/);
      assert.doesNotMatch(restarted, /PowerShell|\[undefined\]/);
    } finally {
      fs.rmSync(folder2, { recursive: true, force: true });
    }

    // Oversized notes are flagged, not silently cut.
    fs.writeFileSync(path.join(folder, 'ROOM_NOTES.md'), 'x'.repeat(13000));
    cowork.onRoomEvent('claude', { kind: 'started', newSessionId: 's2' });
    room.busy = {};
    cowork.roomSay('big notes', ['claude'], 0);
    assert.match(resumed.at(-1), /only the first 12000 are shown/);
    assert.ok(room.messages.some((m) => m.from === 'system' && /over the 12000/.test(m.text)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('a failed send retries both the missed messages and the updated notes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-retry-'));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-retry-folder-'));
  const sent = [];
  let fail = false;
  const bridge = { start: () => 'run-1', stop() {} };
  try {
    const cowork = new Cowork({ bridge, dataDir: dir, continueSession: (_id, t) => { if (fail) throw new Error('send failed'); sent.push(t); return 'run-x'; } });
    cowork.save = () => {};
    cowork.updateRoom({ folders: [folder], team: [{ agent: 'claude', role: 'builder', access: 'edit' }] });
    const room = cowork.room;
    cowork.roomSay('hello', ['claude'], 0);
    cowork.onRoomEvent('claude', { kind: 'started', newSessionId: 's1' });
    room.busy = {};
    fs.writeFileSync(path.join(folder, 'ROOM_NOTES.md'), 'PSU: 750 W');
    fail = true;
    cowork.roomSay('the psu is 750 W', ['claude'], 0);
    assert.equal(sent.length, 0);
    fail = false;
    room.busy = {};
    cowork.roomSay('next', ['claude'], 0);
    assert.match(sent[0], /Room notes were updated[\s\S]*PSU: 750 W/);
    assert.match(sent[0], /the psu is 750 W[\s\S]*send failed[\s\S]*next/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('Build review loop: VERDICT: CHANGES goes back to the Builder, READY or the round limit hands back to the user', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-loop-'));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-loop-folder-'));
  const started = [];
  const bridge = { start: (opts) => (started.push(opts), `run-${started.length}`), stop() {} };
  try {
    const cowork = new Cowork({ bridge, dataDir: dir, continueSession() {} });
    cowork.save = () => {};
    cowork.updateRoom({ folders: [folder], workflow: 'build', buildRounds: 2, team: [{ agent: 'claude', role: 'builder', access: 'edit' }, { agent: 'codex', role: 'reviewer', access: 'read' }] });
    const room = cowork.room;
    const review = (text) => {
      room.busy = {};
      cowork.nextBuildStep(room); // reviewer's turn
      assert.match(started.at(-1).text, /VERDICT: READY/);
      room.messages.push({ id: 'r' + started.length, from: 'codex', text, ts: Date.now() });
      room.busy = {};
      cowork.continueBuild('codex', room);
    };
    cowork.roomSay('Fix the bug', [], 0);
    assert.equal(started.at(-1).agent, 'claude');
    review('One blocker remains.\nVERDICT: CHANGES');
    assert.equal(started.at(-1).agent, 'claude');
    assert.match(started.at(-1).text, /Review round 1 of 2/);
    review('Still broken.\n**VERDICT: CHANGES**');
    assert.match(started.at(-1).text, /Review round 2 of 2/);
    const before = started.length;
    review('Nope.\nVERDICT: CHANGES');
    assert.equal(started.length, before + 1); // only the reviewer's turn, no third round
    assert.match(room.messages.at(-1).text, /Stopped after 2 review rounds/);
    assert.equal(room.buildLoop, null);

    cowork.roomSay('Another fix', [], 0);
    review('Looks good.\nVERDICT: READY');
    assert.equal(room.pipeline, null);
    assert.equal(room.buildLoop, null);
    assert.equal(started.at(-1).agent, 'codex');

    // A quoted CHANGES earlier in the reply doesn't count; the final line does.
    cowork.roomSay('Third fix', [], 0);
    review('You asked whether "VERDICT: CHANGES" still applies. It doesn\'t.\n\nVERDICT: READY');
    assert.equal(started.at(-1).agent, 'codex');
    assert.equal(room.pipeline, null);

    // A verdict that isn't the last line doesn't count either.
    cowork.roomSay('Fourth fix', [], 0);
    review('VERDICT: CHANGES\nActually, one more thought.');
    assert.equal(started.at(-1).agent, 'codex');

    // A review turn with no reply must not reuse an older review's CHANGES.
    room.messages.push({ id: 'old', from: 'codex', text: 'Old review\nVERDICT: CHANGES', ts: Date.now() });
    cowork.roomSay('Fifth fix', [], 0);
    room.busy = {};
    cowork.nextBuildStep(room);
    cowork.continueBuild('codex', room);
    assert.equal(started.at(-1).agent, 'codex');
    assert.equal(room.buildLoop, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('Build review loop runs from the real turn events: reply then closed hands back to the Builder', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-loop-ev-'));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-loop-ev-folder-'));
  const started = [];
  const bridge = { start: (opts) => (started.push(opts), `run-${started.length}`), stop() {} };
  try {
    const cowork = new Cowork({ bridge, dataDir: dir, continueSession() {} });
    cowork.save = () => {};
    cowork.updateRoom({ folders: [folder], workflow: 'build', team: [{ agent: 'claude', role: 'builder', access: 'edit' }, { agent: 'codex', role: 'reviewer', access: 'read' }] });
    const turn = (agent, text) => {
      cowork.onRoomEvent(agent, { kind: 'reply', sessionId: agent + '-s', text });
      cowork.onRoomEvent(agent, { kind: 'closed', code: 0 });
      t.mock.timers.tick(1000);
    };
    cowork.roomSay('Fix it', [], 0);
    assert.equal(started.at(-1).agent, 'claude');
    turn('claude', 'Fixed.');
    assert.equal(started.at(-1).agent, 'codex');
    turn('codex', 'Missing a test.\nVERDICT: CHANGES');
    assert.equal(started.at(-1).agent, 'claude');
    assert.match(started.at(-1).text, /Review round 1 of 3/);
    turn('claude', 'Test added.');
    turn('codex', 'All good.\nVERDICT: READY');
    assert.equal(started.at(-1).agent, 'codex');
    assert.equal(cowork.room.buildLoop, null);
    assert.equal(cowork.room.pipeline, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test('Room roles and access: read-only members and Discuss start read-only; Build asks Lead, Builder, Reviewer in turn', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-roles-'));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-roles-folder-'));
  const started = [];
  const bridge = { start: (opts) => (started.push(opts), `run-${started.length}`), stop() {} };
  try {
    const cowork = new Cowork({ bridge, dataDir: dir, continueSession() {} });
    cowork.save = () => {};
    const team = [{ agent: 'codex', role: 'reviewer', access: 'read' }, { agent: 'claude', role: 'builder', access: 'edit' }, { agent: 'ollama', role: 'lead', access: 'read' }];
    cowork.updateRoom({ folders: [folder], team });

    cowork.roomSay('Free mode question', ['claude', 'codex'], 0);
    assert.deepEqual(started.map((s) => [s.agent, s.kind]), [['claude', 'work'], ['codex', 'read']]);
    assert.match(started[0].text, /You are a Builder/);
    assert.match(started[0].text, /GPT \(Reviewer, read-only\)/);

    started.length = 0;
    cowork.updateRoom({ workflow: 'discuss' });
    cowork.roomSay('Talk only', [], 0);
    assert.deepEqual(started.map((s) => [s.agent, s.kind]), [['codex', 'read'], ['claude', 'read'], ['ollama', 'read']]);
    assert.match(started[0].text, /Discuss mode/);

    started.length = 0;
    cowork.updateRoom({ workflow: 'build' });
    cowork.room.busy = {};
    cowork.roomSay('Add a login page', [], 12);
    assert.equal(cowork.room.auto, null);
    assert.deepEqual(started.map((s) => s.agent), ['ollama']);
    assert.match(started[0].text, /you are the Lead/);
    const order = [];
    for (let i = 1; i <= 3; i++) {
      order.push(started.at(-1).agent);
      cowork.nextBuildStep(cowork.room);
    }
    assert.deepEqual(order, ['ollama', 'claude', 'codex']);
    assert.equal(cowork.room.pipeline, null);
    assert.match(started[1].text, /you are the Builder/);

    assert.throws(() => cowork.updateRoom({ title: 'Renamed', team: [{ agent: 'codex', role: 'reviewer', access: 'read' }] }), /Build needs someone who may edit/);
    assert.equal(cowork.room.team.length, 3); // a refused setup changes nothing
    assert.notEqual(cowork.room.title, 'Renamed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
test('Room Stop halts writing AIs and queued turns but keeps the conversation; Close files a Room away and reopening restores it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-stop-'));
  const started = [];
  const stopped = [];
  const bridge = { start: (opts) => (started.push(opts), `run-${started.length}`), stop: (key) => stopped.push(key) };
  try {
    const cowork = new Cowork({ bridge, dataDir: dir, continueSession() {} });
    cowork.save = () => {};
    const room = cowork.room;
    room.sessions.codex = 'codex:kept';
    cowork.roomSay('Debate this', ['claude', 'ollama'], 8);
    assert.ok(room.auto);

    cowork.roomStop('ollama');
    assert.deepEqual(stopped, ['run-2']);
    assert.equal(room.busy.ollama, false);
    assert.equal(room.busy.claude, true);
    assert.deepEqual(room.auto.agents, ['claude']);
    assert.match(room.messages.at(-1).text, /Stopped Ollama/);

    cowork.roomStop();
    assert.deepEqual(stopped, ['run-2', 'run-1']);
    assert.equal(room.busy.claude, false);
    assert.equal(room.auto, null);
    assert.equal(room.messages[0].text, 'Debate this'); // conversation kept
    assert.equal(room.sessions.codex, 'codex:kept'); // sessions kept
    cowork.onEvent({ sessionId: 'run-1', kind: 'reply', text: 'late words' }); // a stopped run can't write any more
    assert.notEqual(room.messages.at(-1).text, 'late words');

    const other = cowork.createRoom({ title: 'Other' });
    cowork.closeRoom(other.id);
    assert.equal(other.closed, true);
    assert.equal(cowork.room, room);
    assert.equal(cowork.state().rooms.find((r) => r.id === other.id).closed, true);
    cowork.switchRoom(other.id);
    assert.equal(other.closed, false);
    assert.equal(cowork.room, other);

    cowork.closeRoom(room.id);
    cowork.closeRoom(other.id); // closing the last open Room leaves a fresh one to work in
    assert.equal(cowork.room.closed, undefined);
    assert.equal(cowork.rooms.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('an expired Claude login fails the run instead of being relayed as a reply', async () => {
  const bridge = new Bridge();
  const events = [];
  bridge.on('event', (ev) => events.push(ev));
  const synthetic = JSON.stringify({ type: 'assistant', error: 'authentication_failed', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Failed to authenticate: OAuth session expired and could not be refreshed' }] } });
  const closed = new Promise((resolve) => bridge.on('event', (ev) => ev.kind === 'closed' && resolve(ev)));
  // The CLI exits 0 after printing the synthetic error message.
  bridge.spawnRun({ key: 'claude:auth', agent: 'claude', exe: process.execPath, args: ['-e', `process.stdin.resume();process.stdin.on('end',()=>console.log(${JSON.stringify(synthetic)}))`], cwd: process.cwd(), text: 'hi' });
  const ev = await closed;
  assert.equal(ev.code, 1);
  assert.equal(ev.auth, true);
  assert.match(ev.text, /Sign in to Claude/);
  assert.equal(events.filter((e) => e.kind === 'reply' || e.kind === 'error').length, 0);

  // A Room on autopilot stops relaying when a run fails, even without stderr text.
  const cowork = new Cowork({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'aw-auth-')), bridge: { on() {} } });
  cowork.room.auto = { left: 5 };
  cowork.room.busy.claude = true;
  cowork.onRoomEvent('claude', { kind: 'closed', code: 1, text: '' });
  assert.equal(cowork.room.auto, null);
  assert.match(cowork.room.messages.at(-1).text, /Claude stopped: exited with code 1/);
});
test('typing "stop" in a Room stops everyone and does not restart autopilot', () => {
  const { isStopRequest } = require('./core/cowork');
  for (const t of ['stop', 'STOP!', 'Stop talking', 'ok stop please', 'stop it now', 'please stop talking to each other', 'enough', "that's enough", 'shut up', 'Stopp', 'hört auf', 'bitte aufhören', 'Schluss jetzt']) assert.equal(isStopRequest(t), true, t);
  for (const t of ['stop using var in this file', "don't stop", 'why did the build stop?', 'add a pause button', 'Stop the server and restart it on port 3000']) assert.equal(isStopRequest(t), false, t);

  const sent = [];
  const stopped = [];
  const bridge = { on() {}, start: (opts) => (sent.push(opts.text), 'claude:new'), stop: (key) => stopped.push(key) };
  const cowork = new Cowork({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'aw-stop-')), bridge, continueSession: (id, text) => sent.push(text) });
  const room = cowork.room;
  room.sessions = { claude: 'claude:s1', codex: 'codex:s2' };
  cowork.roomSay('Discuss the plan', ['claude', 'codex'], 12);
  assert.equal(sent.length, 2);
  assert.ok(room.auto);
  room.routesForTest = [...cowork.routes.keys()];

  cowork.roomSay('stop', ['claude', 'codex'], 12);
  assert.equal(room.auto, null);
  assert.equal(sent.length, 2); // nobody was asked to answer "stop"
  assert.deepEqual(stopped.sort(), room.routesForTest.sort()); // running turns were killed
  // Late replies and finished turns from the stopped runs don't restart anything.
  cowork.onEvent({ sessionId: room.routesForTest[0], kind: 'closed', code: 0 });
  assert.equal(sent.length, 2);

  // The next real message reaches the AIs without the "stop" in it.
  room.busy = {};
  cowork.roomSay('New topic: pricing', ['claude'], 0);
  assert.equal(sent.length, 3);
  assert.doesNotMatch(sent[2], /\[User\]: stop/);
  assert.match(sent[2], /New topic: pricing/);
});
test('a sign-in error without the CLI error flag still fails the run as a sign-in problem', async () => {
  const bridge = new Bridge();
  const events = [];
  bridge.on('event', (ev) => events.push(ev));
  const synthetic = JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again' }] } });
  const harmless = JSON.stringify({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } });
  const closed = new Promise((resolve) => bridge.on('event', (ev) => ev.kind === 'closed' && resolve(ev)));
  bridge.spawnRun({ key: 'claude:auth2', agent: 'claude', exe: process.execPath, args: ['-e', `process.stdin.resume();process.stdin.on('end',()=>{console.log(${JSON.stringify(harmless)});console.log(${JSON.stringify(synthetic)})})`], cwd: process.cwd(), text: 'hi' });
  const ev = await closed;
  assert.equal(ev.code, 1);
  assert.equal(ev.auth, true);
  assert.deepEqual(events.filter((e) => e.kind === 'reply').map((e) => e.text), ['No response requested.']);
});

test('a Room session older than the lookback window is brought back instead of "Session not found"', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-watch-ensure-'));
  const original = ADAPTERS.map((a) => a.discover);
  try {
    ADAPTERS.forEach((a) => (a.discover = () => []));
    const file = path.join(dir, 'old.jsonl');
    fs.writeFileSync(file, '{}\n');
    const old = (Date.now() - 10 * 24 * 3600_000) / 1000;
    fs.utimesSync(file, old, old);
    ADAPTERS.find((a) => a.agent === 'claude').discover = () => [{ id: 'claude:old', file }];
    const monitor = new Monitor({ lookbackHours: 168 });
    monitor.discover();
    assert.equal(monitor.detail('claude:old'), null);
    assert.equal(monitor.ensure('claude:old'), true);
    assert.ok(monitor.detail('claude:old'));
    assert.equal(monitor.ensure('claude:gone'), false);
  } finally {
    ADAPTERS.forEach((a, i) => (a.discover = original[i]));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // If the log is gone for good, the Room starts that AI fresh with recent context.
  const started = [];
  const bridge = { on() {}, start: (opts) => (started.push(opts), 'run-new'), stop() {} };
  const cowork = new Cowork({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'aw-gone-')), bridge, continueSession: () => { throw new Error('Session not found.'); } });
  cowork.save = () => {};
  const room = cowork.room;
  room.sessions = { claude: 'claude:deleted' };
  room.seen = { claude: 0 };
  room.messages.push({ id: 'm0', from: 'you', text: 'Earlier plan: ship the parser', ts: 1 });
  room.seen.claude = 1;
  cowork.roomSay('hey', ['claude'], 0);
  assert.equal(started.length, 1);
  assert.match(started[0].text, /Earlier plan: ship the parser/);
  assert.match(started[0].text, /\[User\]: hey/);
  assert.equal(room.busy.claude, true);
  assert.ok(room.messages.some((m) => /earlier session is gone/.test(m.text)));
  assert.ok(!room.messages.some((m) => /Claude: Session not found/.test(m.text)));
});

test('a Room turn waits while its session is busy in another window, then sends; Stop cancels the wait', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let busy = 2;
  const sent = [];
  const continueSession = (id, text) => {
    if (busy-- > 0) throw new Error('This session is busy right now. Wait until it finishes, then send.');
    sent.push(text);
  };
  const cowork = new Cowork({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'aw-busy-')), bridge: { on() {}, start() {}, stop() {} }, continueSession });
  cowork.save = () => {};
  const room = cowork.room;
  room.sessions = { claude: 'claude:vscode' };
  cowork.roomSay('Check the parser', ['claude'], 0);
  assert.equal(sent.length, 0);
  assert.equal(room.busy.claude, true);
  t.mock.timers.tick(15_000);
  assert.equal(sent.length, 0); // still busy on the second try
  t.mock.timers.tick(15_000);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /Check the parser/);
  assert.equal(room.messages.filter((m) => /busy in another window/.test(m.text)).length, 1); // one note, not one per try
  assert.ok(!room.messages.some((m) => /Claude: This session is busy/.test(m.text)));

  // Stop drops a waiting turn.
  busy = 99;
  room.busy = {};
  cowork.roomSay('Another thing', ['claude'], 0);
  cowork.roomStop();
  t.mock.timers.tick(60_000);
  assert.equal(room.busy.claude, false);
  assert.equal(sent.length, 1);
});

test('autopilot loop guard: classifies real Room endings', () => {
  const { classifyTurn } = require('./core/cowork');
  // Endings seen in real Rooms.
  for (const t of ['👍', '(Holding.)', '(Holding until the user replies.)', 'I’ve covered my recommendation; I’ll leave it there.', 'Agreed.', 'Sounds good, GPT!', 'Nothing more to add from me.', '**Standing by.**']) assert.equal(classifyTurn(t), 'quiet', t);
  for (const t of ['[PASS]', ' [pass] ', '*[PASS]*', '']) assert.equal(classifyTurn(t), 'pass', t);
  assert.equal(classifyTurn('[DONE] We settled on tagging claims [stable]/[dated]/[verify].'), 'done');
  assert.equal(classifyTurn('Failed to authenticate: OAuth session expired and could not be refreshed'), 'error');
  // Real content keeps going, even when it opens with "Agreed".
  assert.equal(classifyTurn('Agreed. One refinement: for research, let’s separate stable background knowledge from time-sensitive claims, and say plainly when a point needs a current source.'), 'content');
  assert.equal(classifyTurn('Good idea. `ollama stop <model>` frees the memory at once, so a tray toggle for Pause covers it.'), 'content');
  assert.equal(classifyTurn('```js\nok\n```'), 'content');
  // A near-repeat of the same AI's last turn is not new.
  const said = 'User, please reconnect Claude in the hub; meanwhile send me the task and I can review it here.';
  assert.equal(classifyTurn('User, please reconnect Claude in the hub; meanwhile send me the task and I will review it here.', said), 'quiet');
  assert.equal(classifyTurn('Here is a different plan: split the parser into two passes and cache the token stream.', said), 'content');
});

test('autopilot loop guard: Rooms stop relaying when everyone is quiet, done, or a reply is an error', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const setup = (turns = 12) => {
    const asked = [];
    const bridge = { on() {}, start: () => 'run-x', stop() {} };
    const cowork = new Cowork({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'aw-loop-')), bridge, continueSession: (id, text) => asked.push({ id, text }) });
    cowork.save = () => {};
    cowork.room.sessions = { claude: 'claude:c', codex: 'codex:g' };
    cowork.roomSay('Plan the Jarvis setup', ['claude', 'codex'], turns);
    const turn = (agent, text, ev = {}) => {
      if (text != null) cowork.onRoomEvent(agent, { kind: 'reply', sessionId: agent + '-s', text });
      cowork.onRoomEvent(agent, { kind: 'closed', code: 0, ...ev });
      t.mock.timers.tick(2000);
    };
    return { cowork, room: cowork.room, asked, turn };
  };
  const notes = (room) => room.messages.filter((m) => m.from === 'system' && !m.tool).map((m) => m.text);

  // 1. Idle ping-pong: 👍 / (Holding.) ends it instead of using all 12 turns.
  {
    const { room, asked, turn } = setup();
    assert.match(asked[0].text, /reply with only \[PASS\]/);
    assert.doesNotMatch(asked[0].text, /Don't just say you'll wait/);
    turn('claude', 'Run Jarvis on your existing Qwen3 and unload it after ten idle minutes.');
    turn('codex', 'Add a visible Pause Jarvis control next to the idle timeout so you can free memory on demand.');
    turn('claude', '(Holding.)');
    assert.ok(room.auto); // GPT's last turn still had content
    turn('codex', '👍');
    assert.equal(room.auto, null);
    assert.match(notes(room).at(-1), /Claude and GPT had nothing new to add/);
    assert.equal(asked.length, 4); // 2 opening turns + 2 relays, not 12
  }

  // 2. [DONE] plus an "Agreed." ends it; the marker isn't shown.
  {
    const { room, turn } = setup();
    turn('claude', 'Tag every claim [stable], [dated] or [verify].');
    turn('codex', 'Each [verify] should say what would settle it.');
    turn('claude', '[DONE] We tag claims and every [verify] names its check.');
    assert.equal(room.messages.filter((m) => m.from === 'claude').at(-1).text, 'We tag claims and every [verify] names its check.');
    turn('codex', 'Agreed.');
    assert.equal(room.auto, null);
    assert.match(notes(room).at(-1), /Claude called it done/);
  }

  // 3. [PASS] is a quiet note, not a message, and gives its turn back.
  {
    const { room, turn } = setup(4);
    turn('claude', 'Plan A: local model.');
    turn('codex', 'Plan B: cloud fallback for long jobs.');
    const left = room.auto.left;
    turn('claude', '[PASS]');
    assert.ok(!room.messages.some((m) => /\[PASS\]/.test(m.text)));
    assert.ok(room.messages.some((m) => m.tool && /Claude has nothing to add/.test(m.text)));
    assert.equal(room.auto.left, left); // refunded, then spent on GPT's relay
  }

  // 4. An error reply is never relayed to the other AI.
  {
    const { room, asked, turn } = setup();
    turn('claude', 'Plan A: local model.');
    turn('codex', 'Plan B: cloud fallback.');
    const before = asked.length;
    turn('claude', 'Failed to authenticate: OAuth session expired and could not be refreshed');
    assert.equal(room.auto, null);
    assert.equal(asked.length, before); // GPT was not asked to answer the error
    assert.match(notes(room).at(-1), /looks like an error/);
  }
  // ...nor is a turn whose only output was an error event.
  {
    const { cowork, room, asked, turn } = setup();
    turn('claude', 'Plan A: local model.');
    turn('codex', 'Plan B: cloud fallback.');
    const before = asked.length;
    cowork.onRoomEvent('claude', { kind: 'error', text: 'stream disconnected before completion' });
    turn('claude', null);
    assert.equal(room.auto, null);
    assert.equal(asked.length, before);
  }

  // 5. ∞ is capped.
  {
    const { room } = setup(-1);
    assert.equal(room.auto.infinite, true);
    assert.equal(room.auto.left, 50);
  }
});

test('after signing in again, a Room resends the failed turn and resumes autopilot', () => {
  const sent = [];
  const bridge = { on() {}, start: (opts) => (sent.push(opts.text), 'claude:new') };
  const cowork = new Cowork({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'aw-signin-')), bridge, continueSession: (id, text) => sent.push(text) });
  const room = cowork.room;
  room.participants = ['claude', 'codex'];
  room.sessions.claude = 'claude:s1';
  room.messages.push({ id: 'm1', from: 'you', text: 'Plan the release', ts: 1 });
  room.auto = { left: 4 };
  cowork.roomAsk('claude', false, true, room);
  assert.equal(sent.length, 1);
  cowork.onRoomEvent('claude', { kind: 'closed', code: 1, auth: true, text: 'sign in' }, room);
  assert.equal(room.auto, null); // nothing relays into a signed-out Claude
  assert.ok(room.messages.some((m) => m.signIn));

  cowork.resumeAfterSignIn();
  assert.equal(sent.length, 2);
  assert.match(sent[1], /Plan the release/);
  assert.deepEqual(room.auto, { left: 4 });
  assert.ok(!room.messages.some((m) => m.signIn));
});
test('Claude sign-in status and sign-in run through the CLI', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-cli-'));
  const script = path.join(dir, 'fake-claude.js');
  fs.writeFileSync(script, `const a = process.argv.slice(2).join(' ');
if (a === 'auth status --json') { console.log(JSON.stringify({ loggedIn: process.env.FAKE_IN === '1' })); process.exit(process.env.FAKE_IN === '1' ? 0 : 1); }
if (a === 'auth login') { console.log('Opening https://claude.ai/oauth/authorize?x=1'); process.exit(Number(process.env.FAKE_LOGIN_CODE || 0)); }`);
  const bridge = new Bridge();
  bridge.exe = process.execPath;
  bridge.cliPrefix = [script];
  try {
    process.env.FAKE_IN = '0';
    assert.deepEqual(await bridge.claudeAuthStatus(), { loggedIn: false });
    process.env.FAKE_IN = '1';
    assert.deepEqual(await bridge.claudeAuthStatus(), { loggedIn: true });

    process.env.FAKE_LOGIN_CODE = '0';
    const a = bridge.claudeSignIn();
    assert.equal(bridge.claudeSignIn(), a); // one sign-in at a time
    assert.equal((await a).ok, true);
    process.env.FAKE_LOGIN_CODE = '1';
    const b = await bridge.claudeSignIn();
    assert.equal(b.ok, false);
    assert.equal(b.url, 'https://claude.ai/oauth/authorize?x=1');
  } finally {
    delete process.env.FAKE_IN;
    delete process.env.FAKE_LOGIN_CODE;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
test('the AI command feed reads shell commands and their output from Claude and Codex', () => {
  const bridge = new Bridge();
  const events = [];
  const emit = (ev) => events.push(ev);
  const commands = new Set();
  const line = (o) => JSON.stringify(o);
  bridge.claudeLine(line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npm test' } }, { type: 'tool_use', id: 'tu2', name: 'Read', input: { file_path: 'a.js' } }] } }), emit, () => {}, commands);
  bridge.claudeLine(line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', content: 'file text' }, { type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: '1 failing' }], is_error: true }] } }), emit, () => {}, commands);
  assert.deepEqual(events.filter((e) => e.kind.startsWith('command')), [
    { kind: 'command', callId: 'tu1', command: 'npm test' },
    { kind: 'command-output', callId: 'tu1', output: '1 failing', exitCode: 1 },
  ]);

  events.length = 0;
  bridge.codexLine(line({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'git status' } }), emit, () => {});
  bridge.codexLine(line({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'git status', aggregated_output: 'clean', exit_code: 0 } }), emit, () => {});
  assert.deepEqual(events.filter((e) => e.kind.startsWith('command')), [
    { kind: 'command', callId: 'c1', command: 'git status' },
    { kind: 'command-output', callId: 'c1', command: 'git status', output: 'clean', exitCode: 0 },
  ]);
});

test('terminals: one shell per create, output goes to its window, and a closed window takes its shells with it', () => {
  const { Terminals } = require('./core/terminals');
  const spawned = [];
  const fakePty = {
    spawn(file, args, opts) {
      const p = { file, opts, written: '', killed: false, onDataFn: null, onExitFn: null };
      p.onData = (fn) => (p.onDataFn = fn);
      p.onExit = (fn) => (p.onExitFn = fn);
      p.write = (d) => (p.written += d);
      p.resize = (c, r) => (p.size = [c, r]);
      p.kill = () => (p.killed = true);
      spawned.push(p);
      return p;
    },
  };
  const terminals = new Terminals({ loadPty: () => fakePty });
  const data = [];
  terminals.on('data', (d) => data.push(d));
  const a = terminals.create({ owner: 1, cwd: __dirname, cols: 90, rows: 20 });
  const b = terminals.create({ owner: 2, cwd: path.join(__dirname, 'does-not-exist') });
  assert.equal(spawned[0].opts.cwd, __dirname);
  assert.equal(spawned[1].opts.cwd, os.homedir()); // a missing folder falls back to home
  terminals.write(a.id, 'dir\r');
  assert.equal(spawned[0].written, 'dir\r');
  spawned[0].onDataFn('hello');
  assert.deepEqual(data, [{ id: a.id, owner: 1, data: 'hello' }]);
  assert.equal(terminals.list(1)[0].buffer, 'hello');
  terminals.resize(a.id, 120, 30);
  assert.deepEqual(spawned[0].size, [120, 30]);
  terminals.killOwner(1);
  assert.equal(spawned[0].killed, true);
  assert.equal(spawned[1].killed, false);
  assert.deepEqual(terminals.list(2).map((t) => t.id), [b.id]);
  terminals.killAll();
  assert.equal(spawned[1].killed, true);
});
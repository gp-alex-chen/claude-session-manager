import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppState } from '../src/state/app-state.js';
import { createAgentController } from '../src/agents/controller.js';

function fixture(fetch = async () => []) {
  const state = createAppState();
  const notices = [];
  const completions = [];
  const statuses = [];
  const logs = [];
  const intervals = [];
  const cleared = [];
  let nextTimer = 0;
  const controller = createAgentController({
    state,
    GetAgents: fetch,
    DebugLog: (message) => logs.push(message),
    NotifyBeep: () => { notices.push('beep'); },
    onTaskCompleted: (...args) => completions.push(args),
    setStatus: (message, kind) => statuses.push({ message, kind }),
    listRoot: null,
    refreshFoldState: () => {},
    setIntervalFn: (callback, delay) => {
      const timer = { id: ++nextTimer, callback, delay };
      intervals.push(timer);
      return timer;
    },
    clearIntervalFn: (timer) => cleared.push(timer),
    setTimeoutFn: (callback) => {
      callback();
      return null;
    },
    clearTimeoutFn: () => {},
  });
  return { state, controller, notices, completions, statuses, logs, intervals, cleared };
}

const agent = (sessionId, fields = {}) => ({ sessionId, ...fields });

test('Antigravity idle, errors and missing callbacks never imply successful completion', () => {
  const f = fixture();
  const token = 'new-antigravity-test';
  f.state.agentProviders.set('antigravity', { hasStatus: true });
  f.state.sessionProviders.set(token, 'antigravity');
  f.state.terminals.set(token, { exited: false });
  const update = (state, status) => f.controller.applyAgents([agent(token, { provider: 'antigravity', runtimeToken: token, kind: 'interactive', state, status })]);
  assert.equal(f.controller.classifyAgent(token), 'unknown-open');
  update('working', 'busy');
  assert.equal(f.controller.classifyAgent(token), 'working');
  update('blocked', 'waiting');
  assert.equal(f.controller.classifyAgent(token), 'blocked');
  update('working', 'busy');
  update('idle', 'idle');
  assert.equal(f.controller.classifyAgent(token), 'open');
  update('failed', 'error');
  assert.equal(f.controller.classifyAgent(token), 'failed');
  f.controller.applyAgents([]);
  assert.equal(f.notices.length, 0);
  assert.equal(f.completions.length, 0);
  assert.equal(f.state.unreadSessions.size, 0);
});

test('Codex waits, failures, interruptions and disconnects never signal success', () => {
  const f = fixture();
  f.state.agentProviders.set('codex', { hasStatus: true });
  f.state.sessionProviders.set('codex:id', 'codex');
  const snapshot = (state, fields = {}) => [agent('codex:id', { provider: 'codex', kind: 'interactive', state, ...fields })];
  f.controller.applyAgents(snapshot('working', { turnId: 'one', turnStatus: 'inProgress' }));
  for (const state of ['blocked', 'failed', 'interrupted', 'unknown']) {
    f.controller.applyAgents(snapshot(state, { turnId: 'one', turnStatus: state }));
    assert.equal(f.notices.length, 0);
  }
  f.controller.applyAgents([]);
  assert.equal(f.notices.length, 0);
  f.controller.applyAgents(snapshot('idle', { turnId: 'two', turnStatus: 'completed' }));
  f.controller.applyAgents(snapshot('idle', { turnId: 'two', turnStatus: 'completed' }));
  assert.equal(f.notices.length, 1);
  f.controller.applyAgents(snapshot('idle', { turnId: 'three', turnStatus: 'completed' }));
  assert.equal(f.notices.length, 2);
  assert.equal(f.completions.length, 2);
});

test('Claude blocked, failed, interrupted and ordinary session exit do not increment completion counts', () => {
  for (const state of ['blocked', 'failed', 'interrupted', 'unknown']) {
    const f = fixture();
    f.controller.applyAgents([agent('a', { kind: 'interactive', state: 'working', status: 'busy' })]);
    f.controller.applyAgents([agent('a', { kind: 'interactive', state })]);
    assert.equal(f.completions.length, 0, state);
  }
  const f = fixture();
  f.controller.applyAgents([agent('a', { kind: 'interactive', status: 'idle' })]);
  f.controller.applyAgents([]);
  assert.equal(f.completions.length, 0);
});

test('Codex authoritative status follows temporary runtime token without adopting history', () => {
  const f = fixture();
  f.state.agentProviders.set('codex', { hasStatus: true });
  f.state.sessionProviders.set('new-codex-1', 'codex');
  f.controller.applyAgents([agent('codex:uuid', { provider: 'codex', runtimeToken: 'new-codex-1', kind: 'interactive', state: 'working' })]);
  assert.equal(f.controller.classifyAgent('new-codex-1'), 'working');
  assert.equal(f.state.newToReal.size, 0);
});

test('Codex formal identity keeps status and completion notifications on its canonical row', () => {
  const f = fixture();
  const token='new-codex-formal',id='codex:uuid';
  f.state.agentProviders.set('codex',{hasStatus:true});
  f.state.sessionProviders.set(id,'codex');
  f.state.newToReal.set(token,id);f.state.realToNew.set(id,token);
  f.controller.applyAgents([agent(id,{provider:'codex',runtimeToken:token,kind:'interactive',state:'working',turnId:'one',turnStatus:'inProgress'})]);
  assert.equal(f.controller.classifyAgent(id),'working');
  f.controller.applyAgents([agent(id,{provider:'codex',runtimeToken:token,kind:'interactive',state:'idle',turnId:'one',turnStatus:'completed'})]);
  assert.equal(f.notices.length,1);
  assert.equal(f.state.unreadSessions.has(id),true);
  assert.equal(f.state.unreadSessions.has(token),false);
});

test('Codex terminal lifecycle never claims task completion or working state', () => {
  const f = fixture();
  f.state.sessionProviders.set('codex:id', 'codex');
  f.state.terminals.set('codex:id', { exited: false });
  assert.equal(f.controller.classifyAgent('codex:id'), 'unknown-open');
  f.controller.applyAgents([]);
  assert.equal(f.notices.length, 0);
  f.state.terminals.get('codex:id').exited = true;
  assert.equal(f.controller.classifyAgent('codex:id'), 'idle');
});

test('classifyAgent covers idle, working, blocked, open, and background', () => {
  const { state, controller } = fixture();
  state.runningAgents.set('working', agent('working', { state: 'working' }));
  state.runningAgents.set('blocked', agent('blocked', { state: 'blocked' }));
  state.runningAgents.set('open', agent('open', { kind: 'interactive', status: 'idle' }));
  state.runningAgents.set('bg', agent('bg', { kind: 'background', status: 'idle' }));
  state.runningAgents.set('done', agent('done', { state: 'done' }));

  assert.equal(controller.classifyAgent('missing'), 'idle');
  assert.equal(controller.classifyAgent('working'), 'working');
  assert.equal(controller.classifyAgent('blocked'), 'blocked');
  assert.equal(controller.classifyAgent('open'), 'open');
  assert.equal(controller.classifyAgent('bg'), 'bg');
  assert.equal(controller.classifyAgent('done'), 'idle');
});

test('first snapshot establishes a baseline without notifying', () => {
  const fixtureData = fixture();
  fixtureData.controller.applyAgents([agent('job', { kind: 'background', state: 'working' })]);
  assert.deepEqual(fixtureData.notices, []);
  assert.equal(fixtureData.state.previousRunningAgents.get('job').state, 'working');
});

test('done baseline and repeated done or disappearance stay silent', () => {
  const fixtureData = fixture();
  fixtureData.controller.applyAgents([agent('done', { state: 'done' })]);
  fixtureData.controller.applyAgents([agent('done', { state: 'done' })]);
  fixtureData.controller.applyAgents([]);
  assert.equal(fixtureData.notices.length, 0);
});

test('background completion or disappearance notifies only once', () => {
  const fixtureData = fixture();
  fixtureData.controller.applyAgents([agent('job', { kind: 'background', state: 'working' })]);
  fixtureData.controller.applyAgents([agent('job', { kind: 'background', state: 'done' })]);
  fixtureData.controller.applyAgents([agent('job', { kind: 'background', state: 'done' })]);
  fixtureData.controller.applyAgents([]);

  assert.equal(fixtureData.notices.length, 1);
  assert.match(fixtureData.statuses[0].message, /任务完成/);
  assert.equal(fixtureData.state.unreadSessions.has('job'), true);

  const disappeared = fixture();
  disappeared.controller.applyAgents([agent('gone', { kind: 'background', state: 'working' })]);
  disappeared.controller.applyAgents([]);
  assert.equal(disappeared.notices.length, 1);
  assert.match(disappeared.statuses[0].message, /任务完成/);
});

test('interactive busy-to-idle is completion, idle-to-gone is session end', () => {
  const busy = fixture();
  busy.controller.applyAgents([agent('interactive', { kind: 'interactive', status: 'busy' })]);
  busy.controller.applyAgents([agent('interactive', { kind: 'interactive', status: 'idle' })]);
  assert.match(busy.statuses[0].message, /任务完成/);

  const idle = fixture();
  idle.controller.applyAgents([agent('interactive', { kind: 'interactive', status: 'idle' })]);
  idle.controller.applyAgents([]);
  assert.match(idle.statuses[0].message, /会话结束/);
});

test('closed sessions are skipped and re-busy clears the completion latch', () => {
  const closed = fixture();
  closed.state.closedTokens.add('closed');
  closed.controller.applyAgents([agent('closed', { state: 'working' })]);
  closed.controller.applyAgents([agent('closed', { state: 'done' })]);
  assert.equal(closed.notices.length, 0);

  const repeated = fixture();
  repeated.controller.applyAgents([agent('job', { state: 'working' })]);
  repeated.controller.applyAgents([agent('job', { state: 'done' })]);
  repeated.controller.applyAgents([agent('job', { state: 'working' })]);
  repeated.controller.applyAgents([agent('job', { state: 'done' })]);
  assert.equal(repeated.notices.length, 2);
});

test('reopening after a skipped done does not replay stale completion', () => {
  const fixtureData = fixture();
  fixtureData.controller.applyAgents([agent('job', { state: 'working' })]);
  fixtureData.state.closedTokens.add('job');
  fixtureData.controller.applyAgents([agent('job', { state: 'done' })]);
  fixtureData.state.closedTokens.delete('job');
  fixtureData.controller.applyAgents([agent('job', { state: 'done' })]);
  assert.equal(fixtureData.notices.length, 0);

  fixtureData.controller.applyAgents([agent('job', { state: 'working' })]);
  fixtureData.controller.applyAgents([agent('job', { state: 'done' })]);
  assert.equal(fixtureData.notices.length, 1);
});

test('active sessions avoid unread but still notify', () => {
  const fixtureData = fixture();
  fixtureData.state.activeToken = 'job';
  fixtureData.controller.applyAgents([agent('job', { state: 'working' })]);
  fixtureData.controller.applyAgents([agent('job', { state: 'done' })]);
  assert.equal(fixtureData.state.unreadSessions.has('job'), false);
  assert.deepEqual(fixtureData.notices, ['beep']);
  assert.match(fixtureData.statuses[0].message, /任务完成/);
});

test('GetAgents rejection preserves the existing snapshot', async () => {
  const fixtureData = fixture(async () => { throw new Error('offline'); });
  fixtureData.controller.applyAgents([agent('job', { state: 'working' })]);
  await fixtureData.controller.refreshAgents();
  assert.equal(fixtureData.state.runningAgents.get('job').state, 'working');
  assert.equal(fixtureData.notices.length, 0);
});

test('start is idempotent and stop clears the status polling timer', () => {
  const fixtureData = fixture();
  fixtureData.controller.start();
  fixtureData.controller.start();
  assert.deepEqual(fixtureData.intervals.map((timer) => timer.delay), [30000]);
  fixtureData.controller.stop();
  fixtureData.controller.stop();
  assert.equal(fixtureData.cleared.length, 1);
  assert.deepEqual(fixtureData.cleared, fixtureData.intervals);
});
test('late completed after a mapped runtime was closed cannot restore completion counts', () => {
  const f = fixture();
  const token = 'new-codex-closed', id = 'codex:closed';
  f.state.newToReal.set(token, id); f.state.realToNew.set(id, token);
  f.controller.applyAgents([agent(id, { provider: 'codex', runtimeToken: token, state: 'working', turnId: 'one' })]);
  f.state.closedTokens.add(id); f.state.closedTokens.add(token);
  f.state.newToReal.delete(token); f.state.realToNew.delete(id);
  f.controller.applyAgents([agent(id, { provider: 'codex', runtimeToken: token, state: 'idle', turnId: 'one', turnStatus: 'completed' })]);
  assert.equal(f.completions.length, 0);
});

test('custom completion modes are explicit and never inferred from status or push capabilities', () => {
  for (const descriptor of [{hasCompletionSignal: false, completionMode: 'state_diff'}, {hasCompletionSignal: true, usagePush: true}]) {
    const f = fixture();f.state.agentProviders.set('custom', {hasStatus: true, ...descriptor});
    f.state.sessionProviders.set('custom-session', 'custom');
    f.controller.applyAgents([agent('custom-session', {provider: 'custom', state: 'working'})]);
    f.controller.applyAgents([agent('custom-session', {provider: 'custom', state: 'idle', kind: 'interactive'})]);
    f.controller.applyAgents([]);assert.equal(f.completions.length, 0);assert.equal(f.notices.length, 0);
  }
  const f = fixture();f.state.agentProviders.set('custom', {hasStatus: true, hasCompletionSignal: true, completionMode: 'native_turn'});
  const update = fields => f.controller.applyAgents([agent('custom-session', {provider: 'custom', kind: 'interactive', ...fields})]);
  update({state: 'working'});update({state: 'idle'});assert.equal(f.completions.length, 0);
  update({state: 'idle', turnStatus: 'completed'});assert.equal(f.completions.length, 0);
  update({state: 'idle', turnStatus: 'completed', turnId: 'one'});update({state: 'idle', turnStatus: 'completed', turnId: 'one'});
  assert.equal(f.completions.length, 1);
});

test('custom state-diff completion preserves Claude semantics when explicitly enabled', () => {
  const f = fixture();f.state.agentProviders.set('custom', {hasStatus: true, hasCompletionSignal: true, completionMode: 'state_diff'});
  f.controller.applyAgents([agent('custom-session', {provider: 'custom', state: 'working'})]);
  f.controller.applyAgents([agent('custom-session', {provider: 'custom', state: 'idle', kind: 'interactive'})]);
  assert.equal(f.completions.length, 1);
});

test('retired status reads and timer callbacks cannot affect a restarted agent controller', async () => {
  let resolve;
  const f = fixture(() => new Promise(done => {resolve = done;}));
  f.controller.start();
  f.controller.applyAgents([agent('job', {state: 'working', kind: 'interactive'})]);
  const retired = f.controller.refreshAgents();
  const oldTimer = f.intervals[0].callback;
  f.controller.stop();
  f.controller.start();
  f.controller.applyAgents([agent('job', {state: 'idle', kind: 'interactive'})]);
  assert.equal(f.completions.length, 0, 'a restarted lifecycle must not infer completion from its old baseline');
  resolve([agent('retired', {state: 'working'})]);await retired;
  assert.equal(f.state.runningAgents.has('job'), true);
  assert.equal(f.state.runningAgents.has('retired'), false);
  const before = resolve;
  oldTimer();
  assert.equal(resolve, before, 'a queued old interval cannot issue another pull');
  f.controller.stop();
});

test('a newer pushed status cannot be overwritten by an in-flight fallback read', async () => {
  let resolve;
  const f = fixture(() => new Promise(done => {resolve = done;}));
  f.controller.start();
  const pending = f.controller.refreshAgents();
  f.controller.applyAgents([agent('job', {state: 'working', kind: 'interactive'})]);
  resolve([agent('job', {state: 'idle', kind: 'interactive'})]);await pending;
  assert.equal(f.state.runningAgents.get('job').state, 'working');
  assert.equal(f.completions.length, 0);
  f.controller.stop();
});


test('custom runtime status retains provisional identity, native failures and strict terminal ownership', () => {
  const f = fixture();
  const token = 'custom:original', id = 'custom:next';
  f.state.agentProviders.set('custom', {hasStatus: true, statusKeyMode: 'runtime', statusMode: 'runtime'});
  for (const key of [id, token]) f.state.sessionProviders.set(key, 'custom');
  f.state.terminals.set(token, {exited: false});
  const update = (fields) => f.controller.applyAgents([agent(id, {provider: 'custom', runtimeToken: token, kind: 'interactive', ...fields})]);
  assert.equal(f.controller.classifyAgent(token), 'unknown-open');
  update({state: 'working'});
  assert.deepEqual([...f.state.runningAgents.keys()], [token]);
  assert.equal(f.controller.classifyAgent(token), 'working');
  assert.equal(f.state.newToReal.size, 0, 'status must not adopt an unconfirmed native ID');
  update({state: 'unknown'});
  assert.equal(f.controller.classifyAgent(token), 'unknown-open');
  update({state: 'idle', turnStatus: 'failed'});
  assert.equal(f.controller.classifyAgent(token), 'failed');
  update({state: 'idle', turnStatus: 'interrupted'});
  assert.equal(f.controller.classifyAgent(token), 'interrupted');
  update({state: 'blocked', turnStatus: 'failed'});
  assert.equal(f.controller.classifyAgent(token), 'blocked');
  f.state.newToReal.set(token, id);
  f.state.realToNew.set(id, token);
  update({state: 'idle'});
  assert.deepEqual([...f.state.runningAgents.keys()], [id]);
  assert.equal(f.controller.classifyAgent(id), 'open');
  assert.equal(f.controller.classifyAgent(token), 'idle', 'the original history key no longer owns this runtime');
  f.controller.applyAgents([]);
  assert.equal(f.controller.classifyAgent(id), 'unknown-open');
  f.state.terminals.get(token).exited = true;
  assert.equal(f.controller.classifyAgent(id), 'idle');
  assert.equal(f.completions.length, 0);
});

test('status key and classification capabilities are independent and override built-in names', () => {
  for (const [provider, statusKeyMode, statusMode, expectedKey, expectedKind] of [
    ['custom', 'session', 'runtime', 'session', 'failed'],
    ['claude', 'runtime', 'basic', 'runtime', 'open'],
    ['codex', 'session', 'basic', 'session', 'open'],
  ]) {
    const f = fixture();
    const id = `${provider}:session`, token = `${provider}:runtime`;
    f.state.agentProviders.set(provider, {hasStatus: true, statusKeyMode, statusMode});
    for (const key of [id, token]) f.state.sessionProviders.set(key, provider);
    f.controller.applyAgents([agent(id, {provider, runtimeToken: token, kind: 'interactive', state: 'idle', turnStatus: 'failed'})]);
    const key = expectedKey === 'runtime' ? token : id;
    assert.deepEqual([...f.state.runningAgents.keys()], [key], provider);
    assert.equal(f.controller.classifyAgent(key), expectedKind, provider);
  }
});

test('toast stack queues up to 3 concurrent notices, jumps to session on click, and supports manual dismiss', () => {
  const created = new Map();
  const makeNode = (tag) => {
    const classes = new Set();
    const listeners = new Map();
    const node = {
      tagName: tag.toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      children: [],
      parentNode: null,
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        contains: (n) => classes.has(n),
      },
      setAttribute() {},
      addEventListener: (name, fn) => listeners.set(name, fn),
      emit: (name, event = {}) => listeners.get(name)?.(event),
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        if (child.id) created.set(child.id, child);
        return child;
      },
      remove() {
        if (!this.parentNode) return;
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        this.parentNode = null;
      },
    };
    return node;
  };
  const body = makeNode('body');
  const documentRef = {
    body,
    createElement: makeNode,
    getElementById: (id) => created.get(id) || null,
  };
  const jumped = [];
  const controller = createAgentController({
    state: createAppState(),
    GetAgents: async () => [],
    DebugLog: () => {},
    NotifyBeep: () => {},
    setStatus: () => {},
    listRoot: null,
    documentRef,
    onToastSelect: (id) => jumped.push(id),
    setTimeoutFn: () => 1,
    clearTimeoutFn: () => {},
  });
  controller.showToast('完成 1', { sessionId: 's-1' });
  controller.showToast('完成 2', { sessionId: 's-2' });
  controller.showToast('完成 3', { sessionId: 's-3' });
  controller.showToast('完成 4', { sessionId: 's-4' });
  const stack = created.get('toast-stack');
  assert.ok(stack);
  assert.equal(stack.children.length, 3);
  assert.deepEqual(stack.children.map((item) => item.children[0].textContent), ['完成 2', '完成 3', '完成 4']);

  // Clicking actionable toast jumps to that session and dismisses the item.
  stack.children[0].children[0].emit('click');
  assert.deepEqual(jumped, ['s-2']);
  assert.equal(stack.children.length, 2);

  // Clicking dismiss button removes item without jumping.
  stack.children[0].children[1].emit('click', { stopPropagation() {} });
  assert.deepEqual(jumped, ['s-2']);
  assert.equal(stack.children.length, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppState } from '../src/state/app-state.js';
import { createUsageController } from '../src/usage/controller.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFixture(responses = [], options = {}) {
  const state = createAppState();
  const calls = [];
  const intervals = [];
  const cleared = [];
  const controller = createUsageController({
    state,
    GetUsageSummary: (sessionID, projectDir) => {
      calls.push({ sessionID, projectDir });
      const response = responses.shift();
      return response?.promise || response || { project_total: { input_tokens: 1 } };
    },
    setIntervalFn: (callback, delay) => {
      const timer = { callback, delay };
      intervals.push(timer);
      return timer;
    },
    clearIntervalFn: (timer) => cleared.push(timer),
    getVisibleAssignments: options.getVisibleAssignments,
    nowFn: options.nowFn,
    render: options.render,
  });
  return { state, controller, calls, intervals, cleared };
}

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
}

function realTerminal(state, token, dir) {
  state.terminals.set(token, { token, dir });
}

test('AG usage follows confirmed native identity without adopting the runtime or polling', async () => {
  const token = 'new-antigravity-one', provider = 'antigravity';
  const sessionId = 'antigravity:01900000-0000-7000-8000-000000000001';
  const summary = {provider, session_found: true, session_total: {input_tokens: 90}};
  const f = makeFixture([summary, summary], {getVisibleAssignments: () => [token]});
  f.state.terminals.set(token, {token, provider, dir: 'dir-ag'});
  f.state.agentProviders.set(provider, {hasUsage: true, usagePush: true});
  const agent = {runtimeToken: token, provider, sessionId, identityConfirmed: false};
  f.state.runningAgents.set(token, agent);
  f.controller.start();
  await f.controller.onActivate(token);
  await f.controller.observeUsageChanged([agent]);
  assert.equal(f.state.usageByToken.get(token).waiting, true);
  assert.equal(f.calls.length, 0);
  agent.identityConfirmed = true;
  await f.controller.syncUsageIdentities();
  assert.deepEqual(f.calls, [{sessionID: sessionId, projectDir: 'dir-ag'}]);
  assert.equal(f.state.newToReal.has(token), false);
  assert.equal(f.state.usageSummary, summary);
  f.intervals[0].callback();
  await f.controller.syncUsageIdentities();
  await f.controller.observeUsageChanged([{...agent, sessionId: 'antigravity:other'}]);
  assert.equal(f.calls.length, 1);
  await f.controller.observeUsageChanged([agent]);
  assert.equal(f.calls.length, 2);
  assert.equal(f.state.usageByProject.size, 0);
  agent.identityConfirmed = false;
  await f.controller.syncUsageIdentities();
  assert.equal(f.state.usageSummary, null);
  assert.equal(f.state.usageByToken.get(token).waiting, true);
  f.controller.stop();
});

test('Codex live usage queries temporary runtime and preserves Claude project cache', async () => {
  const summary = { provider: 'codex', session_found: true, session_total: { input_tokens: 20 }, project_found: false };
  const f = makeFixture([summary]);
  f.state.agentProviders.set('codex', { hasUsage: true });
  f.state.terminals.set('new-codex-1', { dir: 'C:/work', provider: 'codex' });
  const project = { project_found: true, project_total: { input_tokens: 7 } };
  f.state.usageByProject.set('C:/work', project);
  f.controller.start();
  await f.controller.onActivate('new-codex-1');
  assert.deepEqual(f.calls, [{ sessionID: 'new-codex-1', projectDir: 'C:/work' }]);
  assert.equal(f.state.usageByToken.get('new-codex-1').summary, summary);
  assert.equal(f.state.usageByProject.get('C:/work'), project);
  await f.controller.prefetchProjects([{ id: 'codex:uuid', dir: 'C:/work', provider: 'codex' }]);
  assert.equal(f.calls.length, 1);
});

test('Codex use never queries Claude statistics or overwrites project totals', async () => {
  const f = makeFixture();
  f.state.sessionProviders = new Map([['codex:id', 'codex']]);
  f.state.terminals.set('codex:id', { token: 'codex:id', dir: 'C:/work', provider: 'codex' });
  f.state.usageByProject.set('C:/work', { project_found: true, project_total: { input_tokens: 7 } });
  f.controller.start();
  await f.controller.onActivate('codex:id');
  await f.controller.prefetchProjects([{ id: 'codex:id', dir: 'C:/work', provider: 'codex' }]);
  assert.deepEqual(f.calls, []);
  assert.match(f.state.usageByToken.get('codex:id').error, /codex/i);
  assert.equal(f.state.usageByProject.get('C:/work').project_total.input_tokens, 7);
});

test('real session activation sends its real ID and project directory', async () => {
  const response = deferred();
  const fixture = makeFixture([response]);
  realTerminal(fixture.state, 'real-1', 'C:/work');
  fixture.controller.start();

  fixture.controller.onActivate('real-1');
  assert.deepEqual(fixture.calls, [{ sessionID: 'real-1', projectDir: 'C:/work' }]);
  response.resolve({ project_total: { input_tokens: 12 } });
  await settle();
  assert.equal(fixture.state.usageSummary.project_total.input_tokens, 12);
  assert.equal(fixture.state.usageSessionID, 'real-1');
});

test('unpaired new token waits without sending an empty session ID', async () => {
  const fixture = makeFixture();
  realTerminal(fixture.state, 'new-1', 'C:/work');
  fixture.state.pendingNew.push({ token: 'new-1', dir: 'C:/work' });
  fixture.controller.start();

  fixture.controller.onActivate('new-1');
  assert.deepEqual(fixture.calls, []);
  await settle();
  assert.equal(fixture.state.usageProjectDir, 'C:/work');
  assert.equal(fixture.state.usageByToken.get('new-1').waiting, true);
});

test('switching A to B prevents an older response from overwriting B', async () => {
  const first = deferred();
  const second = deferred();
  const fixture = makeFixture([first, second]);
  realTerminal(fixture.state, 'A', 'dir-a');
  realTerminal(fixture.state, 'B', 'dir-b');
  fixture.controller.start();
  fixture.controller.onActivate('A');
  fixture.controller.onActivate('B');

  second.resolve({ project_total: { input_tokens: 20 } });
  await settle();
  first.resolve({ project_total: { input_tokens: 10 } });
  await settle();
  assert.equal(fixture.state.usageToken, 'B');
  assert.equal(fixture.state.usageSummary.project_total.input_tokens, 20);
  assert.equal(fixture.state.usageProjectDir, 'dir-b');
});

test('a newer request in the same scope wins over an older response', async () => {
  const first = deferred();
  const second = deferred();
  const fixture = makeFixture([first, second]);
  realTerminal(fixture.state, 'A', 'dir-a');
  fixture.controller.start();
  fixture.controller.onActivate('A');
  fixture.controller.refreshActive();

  second.resolve({ project_total: { input_tokens: 22 } });
  await settle();
  first.resolve({ project_total: { input_tokens: 11 } });
  await settle();
  assert.equal(fixture.state.usageSummary.project_total.input_tokens, 22);
});

test('stop prevents a late response from writing state', async () => {
  const response = deferred();
  const fixture = makeFixture([response]);
  realTerminal(fixture.state, 'A', 'dir-a');
  fixture.controller.start();
  fixture.controller.onActivate('A');
  fixture.controller.stop();
  response.resolve({ project_total: { input_tokens: 99 } });
  await settle();
  assert.equal(fixture.state.usageSummary, null);
  assert.equal(fixture.state.usageLoading, false);
});

test('failure preserves the same scope value and marks it stale', async () => {
  const first = deferred();
  const second = deferred();
  const fixture = makeFixture([first, second]);
  realTerminal(fixture.state, 'A', 'dir-a');
  fixture.controller.start();
  fixture.controller.onActivate('A');
  first.resolve({ project_total: { input_tokens: 7 } });
  await settle();
  fixture.controller.refreshActive();
  second.reject(new Error('offline'));
  await settle();
  assert.equal(fixture.state.usageSummary.project_total.input_tokens, 7);
  assert.equal(fixture.state.usageStale, true);
  assert.equal(fixture.state.usageError, 'offline');
});

test('start and stop are idempotent with one independent five-second timer', () => {
  const fixture = makeFixture();
  fixture.controller.start();
  fixture.controller.start();
  assert.deepEqual(fixture.intervals.map((timer) => timer.delay), [5000]);
  fixture.controller.stop();
  fixture.controller.stop();
  assert.equal(fixture.cleared.length, 1);
});

test('pairing a new token changes the request identity to the real session', async () => {
  const paired = deferred();
  const fixture = makeFixture([paired]);
  realTerminal(fixture.state, 'new-1', 'dir-a');
  fixture.state.pendingNew.push({ token: 'new-1', dir: 'dir-a' });
  fixture.controller.start();
  fixture.controller.onActivate('new-1');
  assert.deepEqual(fixture.calls, []);
  fixture.state.newToReal.set('new-1', 'real-1');
  fixture.state.realToNew.set('real-1', 'new-1');
  fixture.state.sessionDirs.set('real-1', 'dir-a');
  fixture.controller.refreshActive();
  assert.deepEqual(fixture.calls, [
    { sessionID: 'real-1', projectDir: 'dir-a' },
  ]);

  paired.resolve({ project_total: { input_tokens: 2 } });
  await settle();
  assert.equal(fixture.state.usageSessionID, 'real-1');
  assert.equal(fixture.state.usageSummary.project_total.input_tokens, 2);
});

test('no active token or directory becomes unavailable without a backend call', async () => {
  const fixture = makeFixture();
  fixture.controller.start();
  await fixture.controller.onActivate(null);
  assert.deepEqual(fixture.calls, []);
  assert.equal(fixture.state.usageSummary, null);
  assert.equal(fixture.state.usageLoading, false);
});

test('prefetches one representative per project and populates the project cache', async () => {
  const first = deferred();
  const second = deferred();
  const fixture = makeFixture([first, second]);
  fixture.controller.start();
  const pending = fixture.controller.prefetchProjects([
    { id: 'a-1', dir: 'dir-a' },
    { id: 'a-2', dir: 'dir-a' },
    { id: 'b-1', dir: 'dir-b' },
  ]);
  assert.deepEqual(fixture.calls, [
    { sessionID: 'a-1', projectDir: 'dir-a' },
    { sessionID: 'b-1', projectDir: 'dir-b' },
  ]);
  first.resolve({ project_found: true, project_total: { input_tokens: 10 } });
  second.resolve({ project_found: true, project_total: { input_tokens: 20 } });
  await pending;
  assert.equal(fixture.state.usageByProject.get('dir-a').project_total.input_tokens, 10);
  assert.equal(fixture.state.usageByProject.get('dir-b').project_total.input_tokens, 20);
});

test('active refresh wins over an older prefetch for the same project', async () => {
  const prefetch = deferred();
  const active = deferred();
  const fixture = makeFixture([prefetch, active]);
  realTerminal(fixture.state, 'active', 'dir-a');
  fixture.controller.start();
  fixture.controller.prefetchProjects([{ id: 'representative', dir: 'dir-a' }]);
  fixture.controller.onActivate('active');

  active.resolve({ project_found: true, session_found: true, project_total: { input_tokens: 20 } });
  await settle();
  prefetch.resolve({ project_found: true, project_total: { input_tokens: 10 } });
  await settle();
  assert.equal(fixture.state.usageByProject.get('dir-a').project_total.input_tokens, 20);
  assert.equal(fixture.state.usageSummary.project_total.input_tokens, 20);
});

test('usage render observes the project cache from the same successful response', async () => {
  const response = deferred();
  const renderedProjectTotals = [];
  const fixture = makeFixture([response], {
    render: (state) => renderedProjectTotals.push(
      state.usageByProject.get('dir-a')?.project_total?.input_tokens,
    ),
  });
  realTerminal(fixture.state, 'A', 'dir-a');
  fixture.controller.start();
  fixture.controller.onActivate('A');
  response.resolve({ project_found: true, session_found: true, project_total: { input_tokens: 12 } });
  await settle();

  assert.equal(renderedProjectTotals.at(-1), 12);
});

test('prefetch failure keeps the existing project cache and stop blocks late writes', async () => {
  const failed = deferred();
  const fixture = makeFixture([failed]);
  fixture.state.usageByProject.set('dir-a', { project_found: true, project_total: { input_tokens: 8 } });
  fixture.controller.start();
  fixture.controller.prefetchProjects([{ id: 'a-1', dir: 'dir-a' }]);
  fixture.controller.stop();
  failed.resolve({ project_found: true, project_total: { input_tokens: 99 } });
  await settle();
  assert.equal(fixture.state.usageByProject.get('dir-a').project_total.input_tokens, 8);
});

test('refreshVisible requests each assigned real session independently', async () => {
  const first = deferred();
  const second = deferred();
  const fixture = makeFixture([first, second], {
    getVisibleAssignments: () => [{ token: 'A' }, { token: 'B' }],
  });
  realTerminal(fixture.state, 'A', 'dir-a');
  realTerminal(fixture.state, 'B', 'dir-b');
  fixture.controller.start();

  fixture.controller.refreshVisible();
  assert.deepEqual(fixture.calls, [
    { sessionID: 'A', projectDir: 'dir-a' },
    { sessionID: 'B', projectDir: 'dir-b' },
  ]);
  second.resolve({ project_found: true, session_found: true, session_total: { output_tokens: 20 } });
  first.resolve({ project_found: true, session_found: true, session_total: { output_tokens: 10 } });
  await settle();
  assert.equal(fixture.state.usageByToken.get('A').summary.session_total.output_tokens, 10);
  assert.equal(fixture.state.usageByToken.get('B').summary.session_total.output_tokens, 20);
});

test('refreshVisible deduplicates an in-flight request for the same token', () => {
  const response = deferred();
  const fixture = makeFixture([response], {
    getVisibleAssignments: () => [{ token: 'A' }],
  });
  realTerminal(fixture.state, 'A', 'dir-a');
  fixture.controller.start();

  fixture.controller.refreshVisible();
  fixture.controller.refreshVisible();

  assert.deepEqual(fixture.calls, [{ sessionID: 'A', projectDir: 'dir-a' }]);
});

test('cached usage becomes stale before its refresh request completes', async () => {
  const first = deferred();
  const second = deferred();
  let now = 1_000;
  const fixture = makeFixture([first, second], { nowFn: () => now });
  realTerminal(fixture.state, 'A', 'dir-a');
  fixture.controller.start();
  fixture.controller.onActivate('A');
  first.resolve({ project_found: true, session_found: true, session_total: { output_tokens: 10 } });
  await settle();

  now = 16_001;
  fixture.controller.refreshToken('A', { force: false });

  assert.equal(fixture.state.usageByToken.get('A').stale, true);
  assert.equal(fixture.state.usageByToken.get('A').loading, true);
  second.resolve({ project_found: true, session_found: true, session_total: { output_tokens: 11 } });
  await settle();
  assert.equal(fixture.state.usageByToken.get('A').stale, false);
});

test('an in-flight refresh still marks cached usage stale after the threshold', async () => {
  const first = deferred();
  const second = deferred();
  let now = 1_000;
  const fixture = makeFixture([first, second], {
    getVisibleAssignments: () => [{ token: 'A' }],
    nowFn: () => now,
  });
  realTerminal(fixture.state, 'A', 'dir-a');
  fixture.controller.start();
  fixture.controller.onActivate('A');
  first.resolve({ project_found: true, session_found: true, session_total: { output_tokens: 10 } });
  await settle();

  now = 6_001;
  fixture.controller.refreshToken('A', { force: false });
  now = 16_001;
  fixture.controller.refreshVisible();

  assert.equal(fixture.state.usageByToken.get('A').stale, true);
  assert.equal(fixture.calls.length, 2);
  second.resolve({ project_found: true, session_found: true, session_total: { output_tokens: 11 } });
  await settle();
  assert.equal(fixture.state.usageByToken.get('A').stale, false);
});

test('refreshVisible waits for an unpaired new token without calling the backend', () => {
  const fixture = makeFixture([], {
    getVisibleAssignments: () => [{ token: 'new-1' }],
  });
  realTerminal(fixture.state, 'new-1', 'dir-a');
  fixture.state.pendingNew.push({ token: 'new-1', dir: 'dir-a' });
  fixture.controller.start();

  fixture.controller.refreshVisible();

  assert.deepEqual(fixture.calls, []);
  assert.equal(fixture.state.usageByToken.get('new-1').waiting, true);
});

test('per-token failures do not mark another visible session stale', async () => {
  const first = deferred();
  const second = deferred();
  const fixture = makeFixture([first, second], {
    getVisibleAssignments: () => [{ token: 'A' }, { token: 'B' }],
  });
  realTerminal(fixture.state, 'A', 'dir-a');
  realTerminal(fixture.state, 'B', 'dir-b');
  fixture.controller.start();
  fixture.controller.refreshVisible();
  first.resolve({ project_found: true, session_found: true, session_total: { output_tokens: 10 } });
  await settle();
  second.reject(new Error('offline'));
  await settle();

  assert.equal(fixture.state.usageByToken.get('A').stale, false);
  assert.equal(fixture.state.usageByToken.get('A').summary.session_total.output_tokens, 10);
  assert.equal(fixture.state.usageByToken.get('B').error, 'offline');
  assert.equal(fixture.state.usageByToken.get('B').stale, false);
});

test('a successful older project request is retained when a newer one fails', async () => {
  const first = deferred();
  const second = deferred();
  const fixture = makeFixture([first, second], {
    getVisibleAssignments: () => [{ token: 'A' }, { token: 'B' }],
  });
  realTerminal(fixture.state, 'A', 'dir-a');
  realTerminal(fixture.state, 'B', 'dir-a');
  fixture.controller.start();
  fixture.controller.refreshVisible();

  second.reject(new Error('newer request offline'));
  await settle();
  first.resolve({ project_found: true, session_found: true, project_total: { input_tokens: 10 } });
  await settle();

  assert.equal(fixture.state.usageByProject.get('dir-a').project_total.input_tokens, 10);
});

test('pairing refreshes a waiting token with the real session identity', async () => {
  const paired = deferred();
  const fixture = makeFixture([paired], {
    getVisibleAssignments: () => [{ token: 'new-1' }],
  });
  realTerminal(fixture.state, 'new-1', 'dir-a');
  fixture.state.pendingNew.push({ token: 'new-1', dir: 'dir-a' });
  fixture.controller.start();
  fixture.controller.refreshVisible();

  fixture.state.newToReal.set('new-1', 'real-1');
  fixture.state.realToNew.set('real-1', 'new-1');
  fixture.state.sessionDirs.set('real-1', 'dir-a');
  fixture.controller.refreshToken('new-1', { force: true });
  assert.deepEqual(fixture.calls, [{ sessionID: 'real-1', projectDir: 'dir-a' }]);
  paired.resolve({ project_found: true, session_found: true, session_total: { output_tokens: 2 } });
  await settle();
  assert.equal(fixture.state.usageByToken.get('new-1').identity.sessionID, 'real-1');
  assert.equal(fixture.state.usageByToken.get('new-1').summary.session_total.output_tokens, 2);
});

test('removeToken invalidates its cache and late response', async () => {
  const response = deferred();
  const fixture = makeFixture([response], {
    getVisibleAssignments: () => [{ token: 'A' }],
  });
  realTerminal(fixture.state, 'A', 'dir-a');
  fixture.controller.start();
  fixture.controller.refreshVisible();
  fixture.controller.removeToken('A');
  response.resolve({ project_found: true, session_found: true, session_total: { output_tokens: 9 } });
  await settle();

  assert.equal(fixture.state.usageByToken.has('A'), false);
});

test('state usage containers are independent', () => {
  const first = createAppState();
  const second = createAppState();
  first.usageByProject.set('dir', { project_total: { input_tokens: 1 } });
  first.usageByToken.set('token', { summary: { project_total: { input_tokens: 1 } } });
  first.usageSummary = { project_total: { input_tokens: 1 } };
  assert.equal(second.usageByProject.size, 0);
  assert.equal(second.usageByToken.size, 0);
  assert.equal(second.usageSummary, null);
});

test('custom project usage controls prefetch, summary caching and provider-wide events while explicit false wins', async () => {
  const f = makeFixture([], {getVisibleAssignments: () => ['custom-session']});
  f.state.agentProviders.set('custom', {hasUsage: true, hasProjectUsage: true, usagePush: true});
  f.state.terminals.set('custom-session', {provider: 'custom', dir: 'dir-custom'});f.controller.start();
  await f.controller.prefetchProjects([{id: 'custom-session', provider: 'custom', dir: 'dir-custom'}]);
  assert.equal(f.calls.length, 1);assert.equal(f.state.usageByProject.has('dir-custom'), true);
  await f.controller.refreshVisible();const before = f.calls.length;
  f.intervals[0].callback();await settle();assert.equal(f.calls.length, before);
  await f.controller.observeUsageChanged([{provider: 'custom'}]);assert.equal(f.calls.length, before + 1);
  f.state.agentProviders.set('claude', {hasUsage: true, hasProjectUsage: false});
  await f.controller.prefetchProjects([{id: 'claude-session', provider: 'claude', dir: 'dir-claude'}]);
  assert.equal(f.calls.length, before + 1);f.controller.stop();
});

function codexTerminal(state, token, sessionID, dir = 'dir-codex') {
  state.agentProviders.set('codex', {hasUsage: true});
  state.terminals.set(token, {provider: 'codex', dir});
  if (sessionID) state.newToReal.set(token, sessionID);
}

test('five-second polling skips Codex push usage and retains non-push polling and manual reads', async () => {
  const f = makeFixture([], {getVisibleAssignments: () => ['new-codex-one', 'claude-one']});
  codexTerminal(f.state, 'new-codex-one', 'codex:one');realTerminal(f.state, 'claude-one', 'dir-claude');
  f.controller.start();await f.controller.refreshVisible();
  const before = f.calls.length;f.intervals[0].callback();await settle();
  assert.deepEqual(f.calls.slice(before), [{sessionID: 'claude-one', projectDir: 'dir-claude'}]);
  await f.controller.refreshToken('new-codex-one', {force: true});assert.equal(f.calls.at(-1).sessionID, 'new-codex-one');
  f.state.agentProviders.get('codex').usagePush = false;
  const polling = f.calls.length;f.intervals[0].callback();await settle();
  assert.equal(f.calls.length, polling + 2, 'explicit non-push capability restores Codex polling');f.controller.stop();
});

test('targeted usage events refresh only visible provider and runtime or canonical owners', async () => {
  const response = deferred();const f = makeFixture([response], {getVisibleAssignments: () => ['new-codex-one']});
  codexTerminal(f.state, 'new-codex-one', 'codex:one');codexTerminal(f.state, 'new-codex-hidden', 'codex:hidden');
  f.controller.start();
  await f.controller.observeUsageChanged([{provider: 'claude', runtimeToken: 'new-codex-one'},
    {provider: 'codex', runtimeToken: 'other', sessionId: 'codex:one'},
    {provider: 'codex', runtimeToken: 'new-codex-one', sessionId: 'codex:old'},
    {provider: 'codex', runtimeToken: 'new-codex-hidden'}, {provider: 'codex'},
    {provider: 'codex', runtimeToken: 0, sessionId: 'codex:one'}]);
  assert.deepEqual(f.calls, []);
  const reading = f.controller.observeUsageChanged([{provider: 'codex', sessionId: 'codex:one'},
    {provider: 'codex', runtimeToken: 'new-codex-one', sessionId: 'codex:one'}]);
  assert.deepEqual(f.calls, [{sessionID: 'new-codex-one', projectDir: 'dir-codex'}]);
  response.resolve({provider: 'codex', session_total: {input_tokens: 3}});await reading;
  assert.equal(f.state.usageByToken.get('new-codex-one').summary.session_total.input_tokens, 3);
  await f.controller.observeUsageChanged([{provider: 'codex', runtimeToken: 'new-codex-one'}]);
  assert.equal(f.calls.length, 2, 'events bypass a fresh frontend cache');
  f.state.terminals.get('new-codex-one').exited = true;
  await f.controller.observeUsageChanged([{provider: 'codex', runtimeToken: 'new-codex-one'}]);
  assert.equal(f.calls.length, 2);f.state.terminals.get('new-codex-one').exited = false;
  f.state.closedTokens.add('codex:one');
  await f.controller.observeUsageChanged([{provider: 'codex', runtimeToken: 'new-codex-one'}]);
  assert.equal(f.calls.length, 2);f.controller.stop();
});

test('in-flight usage events coalesce into one latest read and suppress superseded responses', async () => {
  const old = deferred(), latest = deferred();
  const f = makeFixture([old, latest], {getVisibleAssignments: () => ['new-codex-one']});
  codexTerminal(f.state, 'new-codex-one', 'codex:one');f.controller.start();
  const original = f.controller.refreshVisible();
  const event = [{provider: 'codex', runtimeToken: 'new-codex-one', sessionId: 'codex:one'}];
  const changed = f.controller.observeUsageChanged(event);f.controller.observeUsageChanged(event);f.controller.observeUsageChanged(event);
  assert.equal(f.calls.length, 1);old.resolve({session_total: {input_tokens: 1}});
  await settle();await settle();assert.equal(f.calls.length, 2);
  assert.equal(f.state.usageByToken.get('new-codex-one').summary, null);
  latest.resolve({session_total: {input_tokens: 9}});await changed;await original;
  assert.equal(f.calls.length, 2);assert.equal(f.state.usageByToken.get('new-codex-one').summary.session_total.input_tokens, 9);
  f.controller.stop();
});

test('Codex canonical identity changes reject old events and late data while retaining the runtime query ID', async () => {
  const old = deferred(), latest = deferred();
  const f = makeFixture([old, latest], {getVisibleAssignments: () => ['new-codex-one']});
  codexTerminal(f.state, 'new-codex-one', 'codex:old');f.controller.start();const original = f.controller.refreshVisible();
  f.state.runningAgents.set('new-codex-one', {provider: 'codex', runtimeToken: 'new-codex-one', sessionId: 'codex:old'});
  f.state.newToReal.set('new-codex-one', 'codex:new');
  await f.controller.observeUsageChanged([{provider: 'codex', runtimeToken: 'new-codex-one', sessionId: 'codex:old'}]);
  assert.equal(f.calls.length, 1);
  const changed = f.controller.observeUsageChanged([{provider: 'codex', runtimeToken: 'new-codex-one', sessionId: 'codex:new'}]);
  assert.deepEqual(f.calls.map(call => call.sessionID), ['new-codex-one', 'new-codex-one']);
  latest.resolve({session_total: {input_tokens: 8}});await changed;
  old.resolve({session_total: {input_tokens: 1}});await original;
  assert.equal(f.state.usageByToken.get('new-codex-one').summary.session_total.input_tokens, 8);f.controller.stop();
});

test('unconfirmed Codex observation switches invalidate old reads without changing the runtime query', async () => {
  const old = deferred(), latest = deferred();
  const f = makeFixture([old, latest], {getVisibleAssignments: () => ['new-codex-one']});
  codexTerminal(f.state, 'new-codex-one');
  f.state.pendingNew.push({token: 'new-codex-one', provider: 'codex', dir: 'dir-codex', identityKnown: true});
  const agent = sessionId => ({provider: 'codex', runtimeToken: 'new-codex-one', sessionId});
  f.state.runningAgents.set('new-codex-one', agent('codex:old'));f.controller.start();
  const original = f.controller.refreshVisible();f.state.runningAgents.set('new-codex-one', agent('codex:new'));
  await f.controller.observeUsageChanged([{provider: 'codex', runtimeToken: 'new-codex-one', sessionId: 'codex:old'}]);
  assert.equal(f.calls.length, 1);
  const changed = f.controller.observeUsageChanged([{provider: 'codex', runtimeToken: 'new-codex-one', sessionId: 'codex:new'}]);
  latest.resolve({session_total: {input_tokens: 5}});await changed;old.resolve({session_total: {input_tokens: 1}});await original;
  assert.deepEqual(f.calls.map(call => call.sessionID), ['new-codex-one', 'new-codex-one']);
  assert.equal(f.state.usageByToken.get('new-codex-one').identity.canonicalID, 'codex:new');
  assert.equal(f.state.usageByToken.get('new-codex-one').summary.session_total.input_tokens, 5);f.controller.stop();
});

test('queued usage events wait for visibility and disappear on stop or token removal', async () => {
  const old = deferred();let visible = ['new-codex-one'];
  const f = makeFixture([{session_total: {input_tokens: 0}}, old], {getVisibleAssignments: () => visible, nowFn: () => 0});
  codexTerminal(f.state, 'new-codex-one', 'codex:one');f.controller.start();await f.controller.refreshVisible();
  const original = f.controller.refreshVisible();
  f.controller.observeUsageChanged([{provider: 'codex', runtimeToken: 'new-codex-one'}]);visible = [];
  old.resolve({session_total: {input_tokens: 1}});await original;
  assert.equal(f.calls.length, 2);assert.equal(f.state.usageByToken.get('new-codex-one').loading, false);
  assert.equal(f.state.usageByToken.get('new-codex-one').summary.session_total.input_tokens, 0);
  visible = ['new-codex-one'];await f.controller.refreshVisible({force: false});assert.equal(f.calls.length, 3);
  f.controller.stop();await f.controller.observeUsageChanged([{provider: 'codex', runtimeToken: 'new-codex-one'}]);assert.equal(f.calls.length, 3);
  f.controller.start();f.controller.removeToken('new-codex-one');
  f.state.closedTokens.add('new-codex-one');
  await f.controller.observeUsageChanged([{provider: 'codex', runtimeToken: 'new-codex-one'}]);assert.equal(f.calls.length, 3);f.controller.stop();
});

test('old usage event requests cannot schedule reads or overwrite data after restart', async () => {
  const old = deferred(), latest = deferred();
  const f = makeFixture([old, latest], {getVisibleAssignments: () => ['new-codex-one']});
  codexTerminal(f.state, 'new-codex-one', 'codex:one');f.controller.start();
  const event = [{provider: 'codex', runtimeToken: 'new-codex-one'}];
  const first = f.controller.observeUsageChanged(event);f.controller.observeUsageChanged(event);f.controller.stop();f.controller.start();
  const restarted = f.controller.observeUsageChanged(event);latest.resolve({session_total: {input_tokens: 7}});await restarted;
  old.resolve({session_total: {input_tokens: 1}});await first;
  assert.equal(f.calls.length, 2);assert.equal(f.state.usageByToken.get('new-codex-one').summary.session_total.input_tokens, 7);f.controller.stop();
});

test('an already-hidden pushed usage update invalidates a fresh cache without querying the hidden pane', async () => {
  let visible = ['new-codex-one'];
  const f = makeFixture([{session_total: {input_tokens: 1}}, {session_total: {input_tokens: 9}}],
    {getVisibleAssignments: () => visible, nowFn: () => 0});
  codexTerminal(f.state, 'new-codex-one', 'codex:one');
  f.controller.start();
  await f.controller.refreshVisible();
  visible = [];
  await f.controller.observeUsageChanged([{provider: 'codex', runtimeToken: 'new-codex-one', sessionId: 'codex:one'}]);
  assert.equal(f.calls.length, 1, 'hidden panes must not trigger a read');
  visible = ['new-codex-one'];
  await f.controller.refreshVisible({force: false});
  assert.equal(f.calls.length, 2, 'the hidden invalidation must bypass an otherwise fresh cache');
  assert.equal(f.state.usageByToken.get('new-codex-one').summary.session_total.input_tokens, 9);
  f.controller.stop();
});

test('Claude project directory events refresh only visible Claude usage and keep fallback polling', async () => {
  const f = makeFixture([{session_total: {input_tokens: 3}}], {getVisibleAssignments: () => ['claude-one', 'new-codex-one']});
  realTerminal(f.state, 'claude-one', 'dir-claude');
  codexTerminal(f.state, 'new-codex-one', 'codex:one');
  f.controller.start();
  await f.controller.observeUsageChanged([{provider: 'claude'}]);
  assert.deepEqual(f.calls, [{sessionID: 'claude-one', projectDir: 'dir-claude'}]);
  assert.equal(f.state.usageByToken.get('claude-one').summary.session_total.input_tokens, 3);
  f.intervals[0].callback();await settle();
  assert.deepEqual(f.calls.slice(1), [{sessionID: 'claude-one', projectDir: 'dir-claude'}]);
  f.controller.stop();
});

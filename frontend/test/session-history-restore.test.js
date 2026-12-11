import test from 'node:test';
import assert from 'node:assert/strict';
import {createAppState} from '../src/state/app-state.js';
import {createSessionHistory} from '../src/sessions/history.js';
import {createSessionRestore} from '../src/sessions/restore.js';
import {FakeNode, fixtureElement, clickProvider} from './fixtures/session-ui.js';

const deferred = () => {
  let resolve;
  const promise = new Promise(finish => {resolve = finish;});
  return {promise, resolve};
};
const events = () => {
  const handlers = new Map();
  return {handlers, addEventListener: (type, fn) => handlers.set(type, fn),
    removeEventListener(type, fn) {if (handlers.get(type) === fn) handlers.delete(type);}};
};

function historyFixture(backend) {
  const state = createAppState(), documentRef = events(), windowRef = events(), timers = new Map(), rendered = [];
  let timerID = 0, now = 0, generation = 0;
  const filterRoot = new FakeNode();
  const history = createSessionHistory({state, backend, documentRef, windowRef, filterRoot, el: fixtureElement,
    getProviders: () => [{id: 'claude', name: 'Claude'}, {id: 'codex', name: 'Codex'}], getGeneration: () => generation,
    getRestoringIDs: () => [], isInitializing: () => false, isLaunching: () => false,
    prepareProviderRows: (id, rows) => rows.filter(row => (row.provider || 'claude') === id),
    withAntigravityAlias: row => row, isDeleted: () => false, pairNewSessions: async () => {}, hasPendingAdoptions: () => false,
    beginArchiveRequest: () => 1, isArchiveCurrent: () => true, replaceArchiveRows() {}, syncArchiveView() {}, refreshHidden() {},
    onRowsChanged: rows => rendered.push(rows.map(row => row.name)), onNoticeChanged() {}, setStatus() {},
    setIntervalFn: callback => {timers.set(++timerID, callback);return timerID;}, clearIntervalFn: id => timers.delete(id), nowFn: () => now});
  return {history, state, timers, rendered, documentRef, windowRef, filterRoot, setNow: value => {now = value;}, advanceGeneration: () => generation++};
}

test('history supersedes UI commits while retaining every startup partial callback', async () => {
  const codex = deferred(), claudeReady = deferred();let claudeReads = 0;
  const f = historyFixture({BeginSessionRestore() {}, ListSessionsForProviders: async ([id]) => id === 'codex' ? codex.promise
    : {sessions: [{id: 'claude', provider: 'claude', name: ++claudeReads === 1 ? 'First' : 'Latest'}], succeededProviders: [id], archivedSessions: []}});
  f.history.initializeFilter();
  const partials = [];
  const startup = f.history.loadHistorySnapshot({onHistory: result => {
    partials.push(result.succeededProviders[0]);if (result.succeededProviders[0] === 'claude') claudeReady.resolve();
  }});
  await claudeReady.promise;assert.deepEqual(f.rendered.at(-1), ['First']);
  await clickProvider(f.filterRoot, 'codex');assert.deepEqual(f.rendered.at(-1), ['Latest']);
  codex.resolve({sessions: [{id: 'codex:old', provider: 'codex', name: 'Stale'}], succeededProviders: ['codex'], archivedSessions: []});
  assert.equal((await startup).status, null);assert.deepEqual(partials, ['claude', 'codex']);
  assert.deepEqual(f.history.getRows().map(row => row.name), ['Latest']);
});

test('history stop and restart own one timer and reject a late read from the old request generation', async () => {
  const pending = deferred();
  const f = historyFixture({ListSessions: () => pending.promise});
  f.history.initializeFilter();f.history.start();f.history.start();assert.equal(f.timers.size, 1);
  const read = f.history.loadSessions();
  f.history.pause();f.history.stop();f.advanceGeneration();f.history.invalidateRequests();
  assert.equal(f.timers.size, 0);assert.equal(f.documentRef.handlers.has('visibilitychange'), false);
  pending.resolve([]);assert.equal(await read, null);assert.deepEqual(f.rendered, []);
  f.history.start();f.history.initializeFilter();assert.equal(f.timers.size, 1);
  assert.equal(f.windowRef.handlers.has('focus'), true);
  assert.equal(await f.history.requestHistoryRefresh(['claude', 'codex']), true, 'a late old load must not leave the restarted history busy');
  f.history.pause();f.history.stop();f.advanceGeneration();f.history.invalidateRequests();
});

test('history keeps the old default for untyped runtimes and switches only on structured provider metadata', async () => {
  const queries = [];
  const f = historyFixture({ListSessionsForProviders: async ids => {
    queries.push([...ids]);return {sessions: [], succeededProviders: ids, archivedSessions: []};
  }});
  f.history.initializeFilter();
  f.state.selectedProviders = new Set(['codex']);
  f.state.terminals.set('codex:untyped', {});
  await f.history.loadHistorySnapshot();
  assert.deepEqual(queries[0], ['claude', 'codex']);
  f.state.sessionProviders.set('codex:untyped', 'codex');
  await f.history.loadHistorySnapshot();
  assert.deepEqual(queries[1], ['codex']);
});

function restoreFixture(backend, options = {}) {
  const state = createAppState();state.agentProviders.set('antigravity', {id: 'antigravity'});state.agentProviders.set('claude', {id: 'claude'});
  const documentRef = {body: {}}, opened = [], focused = [];
  documentRef.activeElement = documentRef.body;
  const restore = createSessionRestore({state, backend, documentRef, getGeneration: () => 0,
    paneController: {getPaneFillOrder: () => ['pane-0', 'pane-1'], focusFirstAssigned: () => focused.push('focus')},
    terminalController: {activate: token => focused.push(token)}, setStatus() {}, loadAgentProviders: async () => {},
    initializeFilter() {}, loadProjects: async () => true, loadProjectFavorites: async () => true, refreshAgents: async () => {},
    loadHistorySnapshot: options.loadHistorySnapshot, renderHistory() {}, flushPendingHistory() {},
    openFromList: async (session, openOptions) => {opened.push([session.id, openOptions]);state.panes.find(pane => pane.id === openOptions.paneId).token = session.id;return true;}});
  return {restore, state, documentRef, opened, focused};
}

test('a late startup lease is owned and released by restore after stop without opening a terminal', async () => {
  const begin = deferred(), entered = deferred(), ended = [];
  const row = {id: 'antigravity:saved', provider: 'antigravity'};
  const f = restoreFixture({GetOpenSessionRefs: async () => [{id: row.id, provider: row.provider}],
    BeginSessionRestore: () => {entered.resolve();return begin.promise;}, EndSessionRestore: async token => ended.push(token)}, {
    loadHistorySnapshot: async options => {
      const result = await options.readStartupHistory('antigravity');
      await options.onHistory(result);
    }});
  const startup = f.restore.initialize();await entered.promise;
  const visibleIDs = f.restore.getRestoringIDs();visibleIDs.pop();
  assert.equal(f.restore.isRestoring(row.id), true, 'readers cannot mutate restore ownership through its ID snapshot');
  f.restore.stop();
  begin.resolve({token: 'late-lease', history: {sessions: [row], succeededProviders: ['antigravity']}});await startup;
  assert.deepEqual(ended, ['late-lease']);assert.deepEqual(f.opened, []);assert.deepEqual(f.focused, []);
  assert.deepEqual(f.restore.getRestoringIDs(), []);assert.equal(f.restore.isInitializing(), false);
});

test('restore reserves separate panes and auto-focuses only the first successful saved session', async () => {
  const rows = [{id: 'one', provider: 'claude'}, {id: 'two', provider: 'claude'}];
  const f = restoreFixture({GetOpenSessionRefs: async () => rows}, {
    loadHistorySnapshot: async options => {assert.equal(options.readStartupHistory, null);await options.onHistory({sessions: rows, succeededProviders: ['claude']});}});
  await f.restore.initialize();assert.deepEqual(f.opened.map(([id, options]) => [id, options.paneId, options.focus]), [['one', 'pane-0', false], ['two', 'pane-1', false]]);
  assert.deepEqual(f.focused, ['focus']);assert.equal(f.restore.isInitializing(), false);assert.deepEqual(f.restore.getRestoringIDs(), []);
});

test('legacy ID-only startup restore does not infer an Antigravity lease from an untyped key', async () => {
  const row = {id: 'antigravity:legacy', provider: 'claude'};
  const f = restoreFixture({GetOpenSessions: async () => [row.id]}, {
    loadHistorySnapshot: async options => {
      assert.equal(options.readStartupHistory, null);
      await options.onHistory({sessions: [row], succeededProviders: ['claude']});
    }});
  await f.restore.initialize();
  assert.deepEqual(f.opened.map(([id]) => id), [row.id]);
  assert.equal(f.opened[0][1].restoreToken, undefined);
});

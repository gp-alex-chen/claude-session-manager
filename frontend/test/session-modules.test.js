import test from 'node:test';
import assert from 'node:assert/strict';
import {createAppState} from '../src/state/app-state.js';
import {createSessionProjects} from '../src/sessions/projects.js';
import {createSessionArchive} from '../src/sessions/archive.js';
import {createSessionIdentities} from '../src/sessions/identities.js';
import {session} from './fixtures/session-ui.js';

const deferred = () => {
  let resolve;
  const promise = new Promise(finish => {resolve = finish;});
  return {promise, resolve};
};

function dom() {
  const documentRef = {};
  function el(tag = 'div', className = '', textContent = '') {
    const listeners = new Map(), classes = new Set(className.split(' '));
    return {tag, className, textContent, children: [], dataset: {}, value: '', hidden: false,
      classList: {add: name => classes.add(name), toggle(name, enabled) {if (enabled) classes.add(name);else classes.delete(name);}},
      append(...nodes) {this.children.push(...nodes);}, appendChild(node) {this.children.push(node);return node;},
      set innerHTML(value) {this.children = [];}, setAttribute() {},
      addEventListener(type, callback) {if (!listeners.has(type)) listeners.set(type, new Set());listeners.get(type).add(callback);},
      removeEventListener(type, callback) {listeners.get(type)?.delete(callback);},
      click() {return [...(listeners.get('click') || [])][0]?.({target: this});},
      dispatch(type, event) {for (const callback of listeners.get(type) || []) callback(event);},
      focus() {documentRef.activeElement = this;}, querySelectorAll() {return [];},
      count(type) {return listeners.get(type)?.size || 0;},
    };
  }
  Object.assign(documentRef, el('document'));
  return {el, documentRef};
}

test('projects bind import once and reject chooser and load results from an older lifecycle', async () => {
  const {el} = dom(), state = createAppState(), button = el('button'), choose = deferred(), load = deferred();
  let generation = 0, added = 0, renders = 0;
  const projects = createSessionProjects({state, addProjectButton: button,
    backend: {ChooseProjectDir: () => choose.promise, AddProject: async () => added++, ListProjects: () => load.promise},
    getGeneration: () => generation, hasLoadedSessions: () => false, renderHistory() {},
    renderNavigation: () => renders++, syncArchiveView() {}, hasOpenSessionInDirectory: () => false, setStatus() {}});
  projects.bindProjectButton();projects.bindProjectButton();assert.equal(button.count('click'), 1);
  const choosing = button.click();generation++;choose.resolve('synthetic/old');await choosing;assert.equal(added, 0);
  const current = generation, loading = projects.loadProjects(() => current === generation);
  generation++;state.projects = ['synthetic/current'];load.resolve(['synthetic/old']);
  assert.equal(await loading, false);assert.deepEqual(state.projects, ['synthetic/current']);assert.equal(renders, 0);
  await projects.loadProjects();await projects.loadProjects();
  assert.equal(button.count('click'), 1, 'project refreshes must not rebind the import control');
});

test('project removal updates normalized import and favorite lists and retains live-session notice', async () => {
  const state = createAppState();state.projects = ['C:/synthetic', 'D:/keep'];state.projectFavorites = ['c:/synthetic/'];
  const calls = [], notices = [];
  const projects = createSessionProjects({state, backend: {DeleteProject: async dir => calls.push(dir)},
    getGeneration: () => 0, hasLoadedSessions: () => true, renderHistory: () => calls.push('render'),
    renderNavigation() {}, syncArchiveView: () => calls.push('archive'), hasOpenSessionInDirectory: () => true,
    setStatus: message => notices.push(message)});
  assert.equal(await projects.removeProject({dir: 'C:/synthetic'}), true);
  assert.deepEqual(state.projects, ['D:/keep']);assert.deepEqual(state.projectFavorites, []);
  assert.deepEqual(calls, ['C:/synthetic', 'render', 'archive']);assert.match(notices[0], /已打开会话保留/);
});

test('archive owns request invalidation and removes modal listeners across stop and restart', async () => {
  const {el, documentRef} = dom(), state = createAppState(), pending = deferred();
  state.projects = ['work'];state.selectedProviders = new Set(['claude']);
  const hiddenPanel = el(), hiddenCount = el(), hiddenButton = el('button'), archiveOverlay = el(), workspaceRoot = {};
  const archive = createSessionArchive({state, backend: {ListHiddenSessionsForProviders: () => pending.promise},
    hiddenPanel, hiddenCount, hiddenButton, archiveOverlay, archiveDialog: el(), archiveSearch: el('input'), archiveClose: el('button'),
    documentRef, workspaceRoot, el, setStatus() {}, getFilterGeneration: () => 0,
    getProviders: () => [{id: 'claude'}], importedDirectories: () => new Set(['work']),
    prepareProviderRows: (id, rows) => rows.filter(row => (row.provider || 'claude') === id), withAntigravityAlias: row => row,
    historyResponse: response => response, matchesSearch: () => true, loadSessions: async () => true});
  archive.start();archive.start();assert.equal(documentRef.count('keydown'), 1);
  const loading = archive.refreshHidden(false);archive.stop();assert.equal(documentRef.count('keydown'), 0);
  pending.resolve({sessions: [{id: 'old', dir: 'work', name: 'Old'}], succeededProviders: ['claude']});await loading;
  assert.equal(hiddenCount.textContent, '');
  archive.start();assert.equal(documentRef.count('keydown'), 1);
  archive.replaceRows([{id: 'current', dir: 'work', name: 'Current'}], ['claude']);archive.syncArchiveView();
  assert.equal(hiddenCount.textContent, ' · 1');
  hiddenButton.click();assert.equal(archiveOverlay.hidden, false);assert.equal(workspaceRoot.inert, true);
  documentRef.dispatch('keydown', {key: 'Escape', preventDefault() {}, stopPropagation() {}});
  assert.equal(archiveOverlay.hidden, true);assert.equal(workspaceRoot.inert, false);assert.equal(documentRef.activeElement, hiddenButton);
  archive.removeSession('current');archive.syncArchiveView();assert.equal(hiddenCount.textContent, '');archive.stop();
});

function identityFixture(backend = {}, extra = {}) {
  const state = createAppState(), events = [];
  let history = [];
  const identities = createSessionIdentities({state, backend, terminalController: {disposeSession: token => events.push('dispose:' + token)},
    paneController: null, setStatus: message => events.push(message), getLastLoaded: () => history, getClaudeHistory: () => history,
    updateHistoryName: (id, provider, name) => {
      const row = history.find(item => item.id === id && item.provider === provider);
      if (row) row.name = name;
    },
    renderHistory: () => events.push('render'), renderNavigation() {}, syncActiveHighlight() {},
    removeHistorySession: id => events.push('history:' + id), removeArchivedSession: id => events.push('archive:' + id),
    syncArchiveView: () => events.push('archive-sync'), ...extra});
  return {state, identities, events, setHistory: rows => {history = rows;}};
}

test('identity pairing keeps Claude FIFO and serializes backend adoption', async () => {
  const first = deferred(), calls = [];
  const f = identityFixture({AdoptSession: (token, id) => {calls.push([token, id]);return calls.length === 1 ? first.promise : Promise.resolve();}});
  f.state.pendingNew.push({token: 'new-1', dir: 'work'}, {token: 'new-2', dir: 'work'});
  f.state.terminals.set('new-1', {});f.state.terminals.set('new-2', {});
  const old = session('old', 'work', 'Old');
  f.setHistory([old]);
  const pairing = f.identities.pairNewSessions([old, session('one', 'work', 'One'), session('two', 'work', 'Two')]);
  assert.deepEqual(calls, [['new-1', 'one']]);assert.equal(f.state.realToNew.get('two'), 'new-2');
  first.resolve();await pairing;assert.deepEqual(calls, [['new-1', 'one'], ['new-2', 'two']]);
  assert.equal(f.identities.hasPendingAdoptions(), false);
});

test('identity retries a failed durable adoption on the next history observation', async () => {
  const calls = [];
  const f = identityFixture({AdoptSession: async (token, id) => {
    calls.push([token, id]);
    if (calls.length === 1) throw new Error('disk full');
  }});
  const old = session('old', 'work', 'Old');
  const rows = [old, session('real-retry', 'work', 'Retry')];
  f.setHistory([old]);
  f.state.pendingNew.push({token: 'new-retry', dir: 'work'});
  f.state.terminals.set('new-retry', {});
  await f.identities.pairNewSessions(rows);
  assert.deepEqual(calls, [['new-retry', 'real-retry']]);
  assert.equal(f.identities.hasPendingAdoptions(), true);
  assert.match(f.events.at(-1), /disk full/);
  f.setHistory(rows);
  await f.identities.pairNewSessions(rows);
  assert.deepEqual(calls, [['new-retry', 'real-retry'], ['new-retry', 'real-retry']]);
  assert.equal(f.identities.hasPendingAdoptions(), false);
});

test('terminal exit drops a failed adoption rather than retrying a dead runtime', async () => {
  let attempts = 0;
  const f = identityFixture({AdoptSession: async () => { attempts++; throw new Error('token exited'); }});
  const old = session('old', 'work', 'Old');
  const rows = [old, session('real-dead', 'work', 'Dead')];
  f.setHistory([old]);
  f.state.pendingNew.push({token: 'new-dead', dir: 'work'});
  f.state.terminals.set('new-dead', {});
  await f.identities.pairNewSessions(rows);
  assert.equal(f.identities.hasPendingAdoptions(), true);
  f.identities.handleTerminalExit('new-dead');
  f.setHistory(rows);
  await f.identities.pairNewSessions(rows);
  assert.equal(attempts, 1);
  assert.equal(f.identities.hasPendingAdoptions(), false);
});

test('identity stop invalidates in-flight adoption and observes only after restart', async () => {
  const pending = deferred(), calls = [];
  const f = identityFixture({AdoptSession: (token, id) => {calls.push([token, id]);return pending.promise;}});
  f.state.pendingNew.push({token: 'new-1', dir: 'work'});f.state.terminals.set('new-1', {});
  const pairing = f.identities.pairNewSessions([{id: 'one', dir: 'work', name: 'One'}]);
  const generation = f.identities.getGeneration();f.identities.stop();assert.equal(f.identities.getGeneration(), generation + 1);
  pending.resolve();await pairing;assert.equal(f.identities.hasPendingAdoptions(), false);
  f.state.terminals.set('codex-runtime', {});
  const observation = [{provider: 'codex', runtimeToken: 'codex-runtime', sessionId: 'codex:one', restorable: true}];
  f.identities.handleAgentIdentities(observation);assert.equal(f.state.newToReal.has('codex-runtime'), false);
  f.identities.start();f.identities.handleAgentIdentities(observation);assert.equal(f.state.newToReal.get('codex-runtime'), 'codex:one');
});

test('a restarted identity lifecycle waits for the previous adoption before persisting its own queue', async () => {
  const first = deferred(), calls = [];
  const f = identityFixture({AdoptSession: (token, id) => {calls.push([token, id]);return calls.length === 1 ? first.promise : Promise.resolve();}});
  f.state.pendingNew.push({token: 'old-runtime', dir: 'work'});f.state.terminals.set('old-runtime', {});
  const old = f.identities.pairNewSessions([{id: 'old-session', dir: 'work', name: 'Old'}]);
  f.identities.stop();f.identities.start();
  f.state.pendingNew.push({token: 'new-runtime', dir: 'work'});f.state.terminals.set('new-runtime', {});
  const current = f.identities.pairNewSessions([{id: 'new-session', dir: 'work', name: 'New'}]);
  assert.deepEqual(calls, [['old-runtime', 'old-session']]);
  first.resolve();await Promise.all([old, current]);
  assert.deepEqual(calls, [['old-runtime', 'old-session'], ['new-runtime', 'new-session']]);
  assert.equal(f.identities.hasPendingAdoptions(), false);
});

test('Antigravity aliases decorate observations without creating Claude or Codex identity mappings', () => {
  const f = identityFixture();
  const row = {id: 'antigravity:one', provider: 'antigravity', dir: 'work', name: 'History', alias: 'Local alias'};
  f.identities.prepareProviderRows('antigravity', [row]);
  f.state.pendingNew.push({token: 'runtime', provider: 'antigravity', dir: 'work'});f.state.terminals.set('runtime', {});
  f.identities.handleAgentIdentities([{provider: 'antigravity', runtimeToken: 'runtime', sessionId: row.id, name: 'Native', identityConfirmed: true}]);
  assert.equal(f.state.pendingNew[0].renameID, row.id);assert.equal(f.state.pendingNew[0].name, row.alias);
  assert.equal(f.state.terminals.get('runtime').labelText, row.alias);assert.equal(f.state.realToNew.size, 0);
  assert.equal(f.state.newToReal.size, 0);assert.equal(f.identities.withAntigravityAlias({...row, name: 'Later'}).name, row.alias);
});

test('Antigravity promotes confirmed pending sessions on matching native history, preserves explicit titles, and demotes on ambiguity', () => {
  const paired = [];
  const f = identityFixture({}, {onPair: (...args) => paired.push(args)});
  const token = 'new-antigravity-promote';
  const id = 'antigravity:01900000-0000-7000-8000-000000000011';
  const row = {id, provider: 'antigravity', dir: 'c:/work/proj/', name: 'Cached history title', time: '12-15 11:30', updatedAtMs: 2000};
  f.state.pendingNew.push({token, provider: 'antigravity', dir: 'C:\\work\\proj', name: 'Antigravity 新会话 1'});
  f.state.terminals.set(token, {dir: 'C:\\work\\proj', provider: 'antigravity', labelText: 'Antigravity 新会话 1'});
  f.state.runningAgents.set(token, {provider: 'antigravity', runtimeToken: token, sessionId: id, state: 'idle', identityConfirmed: true});
  assert.equal(f.identities.canSyncAntigravity(token), true);

  f.identities.handleAgentIdentities([{provider: 'antigravity', runtimeToken: token, sessionId: id, name: 'Explicit /rename title', state: 'idle', identityConfirmed: true}]);
  assert.equal(f.state.newToReal.size, 0, 'cannot promote before ACP history contains the matching session');

  f.setHistory([row]);
  assert.equal(f.identities.syncHistory([row]), true);
  assert.equal(f.state.pendingNew.length, 0);
  assert.equal(f.state.newToReal.get(token), id);
  assert.equal(f.state.realToNew.get(id), token);
  assert.equal(f.state.terminals.get(token).labelText, 'Explicit /rename title');
  assert.equal(row.name, 'Explicit /rename title', 'explicit status-line title survives older cached history');
  assert.equal(f.state.runningAgents.has(token), false);
  assert.equal(f.state.runningAgents.get(id)?.sessionId, id);
  assert.equal(paired.length, 1);
  assert.equal(f.identities.canSyncAntigravity(token), false);

  f.identities.handleAgentIdentities([{provider: 'antigravity', runtimeToken: token, sessionId: id, name: '', state: 'unknown', identityConfirmed: false}]);
  assert.equal(f.state.newToReal.size, 0);
  assert.equal(f.state.realToNew.size, 0);
  assert.equal(f.state.pendingNew.length, 1);
  assert.equal(f.state.pendingNew[0].token, token);
  assert.equal(f.state.pendingNew[0].ambiguous, true);
  assert.equal(f.state.pendingNew[0].observedID, undefined, 'detached ambiguous terminal must not hide original history');
  assert.equal(f.identities.canSyncAntigravity(token), false);
});

test('review deletion delegates history and archive removal and preserves a switched runtime', () => {
  const f = identityFixture();f.state.realToNew.set('codex:old', 'runtime');f.state.newToReal.set('runtime', 'codex:new');
  f.state.terminals.set('runtime', {});f.state.reviewSessions = [{id: 'review'}];
  f.identities.forgetDeletedReview({reviewId: 'review', targetId: 'codex:old'});
  assert.deepEqual(f.events, ['history:codex:old', 'archive:codex:old', 'render', 'archive-sync']);
  assert.equal(f.identities.isDeleted('codex:old'), true);assert.equal(f.state.closedTokens.has('codex:old'), true);
  assert.equal(f.state.newToReal.get('runtime'), 'codex:new');
  assert.deepEqual(f.identities.prepareProviderRows('codex', [{id: 'codex:old', provider: 'codex'}, {id: 'codex:new', provider: 'codex'}]), [{id: 'codex:new', provider: 'codex'}]);
});

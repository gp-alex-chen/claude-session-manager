import test from 'node:test';
import assert from 'node:assert/strict';

import { createAppState } from '../src/state/app-state.js';
import { createPaneController } from '../src/panes/controller.js';
import { createSessionController } from '../src/sessions/controller.js';
import { FakeNode, session, clickProvider } from './fixtures/session-ui.js';

function makeFixture(options = {}) {
  const state = createAppState();
  const listRoot = new FakeNode();
  const addProjectButton = new FakeNode();
  let renderCount = 0;
  Object.defineProperty(listRoot, 'innerHTML', {
    get() { return ''; },
    set(value) {
      listRoot._innerHTML = String(value);
      listRoot.children = [];
      renderCount += 1;
    },
  });
  const hiddenPanel = new FakeNode();
  const hiddenCount = new FakeNode();
  const hiddenButton = new FakeNode();
  const eyeButton = new FakeNode();
  const filterRoot = new FakeNode();
  const filterTrigger = options.filterTrigger || null;
  const filterPopover = options.filterPopover || null;
  const searchInput = new FakeNode();
  const openedButton = new FakeNode();
  const archiveOverlay = new FakeNode();
  const archiveDialog = new FakeNode();
  const archiveSearch = new FakeNode();
  const archiveClose = new FakeNode();
  const workspaceRoot = new FakeNode();
  const historyNotice = new FakeNode();
  const documentListeners = new Map();
  const documentRef = {
    body: new FakeNode(),
    createElement: () => new FakeNode(),
    addEventListener: (name, callback) => documentListeners.set(name, callback),
    removeEventListener: (name, callback) => { if (documentListeners.get(name) === callback) documentListeners.delete(name); },
  };
  for (const element of [archiveSearch, archiveClose, hiddenButton]) element.focus = () => { documentRef.activeElement = element; };
  archiveDialog.querySelectorAll = () => [archiveClose, archiveSearch];
  const windowListeners = new Map();
  const windowRef = {
    innerWidth: 1000,
    innerHeight: 800,
    prompt: options.prompt || (() => 'Renamed'),
    confirm: options.confirm || (() => options.confirmResult ?? true),
    addEventListener: (name, handler) => windowListeners.set(name, handler),
    removeEventListener: (name, handler) => { if (windowListeners.get(name) === handler) windowListeners.delete(name); },
  };
  const terminals = new Map();
  const terminalController = {
    openTab(token, name) {
      const terminal = { token, labelText: name, exited: false };
      terminals.set(token, terminal);
      state.terminals.set(token, terminal);
      return terminal;
    },
    activate(token) { terminalController.activations.push(token); },
    activations: [],
    disposeSession(token) {
      terminals.delete(token);
      state.terminals.delete(token);
      terminalController.disposed.push(token);
    },
    disposed: [],
    closeTab(token) {
      terminalController.closeChecks?.(token);
      terminals.delete(token);
      state.terminals.delete(token);
      terminalController.closed.push(token);
    },
    closed: [],
  };
  const paneController = options.paneController || null;
  const agentController = {
    classifyAgent: options.classifyAgent || (() => 'idle'),
    refreshAgents: options.refreshAgents || (async () => {}),
    renderUnreadMarks: () => {},
  };
  const statuses = [];
  let listIndex = 0;
  const listCalls = [];
  const openCalls = [];
  const projectCalls = [];
  const projectAddCalls = [];
  const chooserCalls = [];
  const folderCalls = [];
  const favoriteCalls = [];
  const adoptionCalls = [];
  let projectIndex = 0;
  let favoriteIndex = 0;
  const listResults = options.listResults || [[]];
  const projectResults = options.projectResults || [[]];
  const favoriteResults = options.favoriteResults || [[]];
  const backend = {
    ListSessions: async () => {
      listCalls.push(true);
      if (options.listWait) return options.listWait;
      const result = listResults[Math.min(listIndex++, listResults.length - 1)];
      if (result instanceof Error) throw result;
      return result;
    },
    ListHiddenSessions: options.ListHiddenSessions || (async () => []),
    ListSessionsForProviders: options.ListSessionsForProviders,
    RefreshSessionsForProviders: options.RefreshSessionsForProviders,
    ListHiddenSessionsForProviders: options.ListHiddenSessionsForProviders,
    RenameSession: options.RenameSession || (async () => {}),
    DeleteSession: options.DeleteSession || (async () => {}),
    UnhideSession: async () => {},
    StartSession: options.StartSession || (async () => {}),
	TermKill: options.TermKill,
    StartNew: options.StartNew || (async () => 'new-1'),
    StartNewAgent: options.StartNewAgent,
    ListAgentProviders: options.ListAgentProviders,
    AdoptSession: options.AdoptSession || (async (token, realId) => {
      adoptionCalls.push([token, realId]);
    }),
    GetOpenSessions: options.GetOpenSessions || (async () => { openCalls.push(true); return []; }),
    GetOpenSessionRefs: options.GetOpenSessionRefs,
    BeginSessionRestore: options.BeginSessionRestore,
    RestoreSession: options.RestoreSession,
    EndSessionRestore: options.EndSessionRestore,
    ListProjects: options.ListProjects || (async () => {
      const result = projectResults[Math.min(projectIndex++, projectResults.length - 1)];
      if (result instanceof Error) throw result;
      return result;
    }),
    ChooseProjectDir: options.ChooseProjectDir || (async () => {
      chooserCalls.push(true);
      return options.chosenDir || '';
    }),
    AddProject: options.AddProject || (async (dir) => { projectAddCalls.push(dir); }),
    DeleteProject: options.DeleteProject,
    OpenFolder: options.OpenFolder || (async (dir) => { folderCalls.push(dir); }),
    ListProjectFavorites: options.ListProjectFavorites || (async () => {
      const result = favoriteResults[Math.min(favoriteIndex++, favoriteResults.length - 1)];
      if (result instanceof Error) throw result;
      return result;
    }),
    SetProjectFavorite: options.SetProjectFavorite || (async (dir, favorite) => {
      favoriteCalls.push([dir, favorite]);
    }),
  };
  const intervals = [];
  const cleared = [];
  let clock = 0;
  const controller = createSessionController({
    state,
    backend,
    terminalController,
    paneController,
    agentController,
    listRoot,
    filterRoot,
    filterTrigger,
    filterPopover,
    storageRef: options.storageRef,
    addProjectButton,
    hiddenPanel,
    hiddenCount,
    hiddenButton,
    searchInput, openedButton, archiveOverlay, archiveDialog, archiveSearch, archiveClose, workspaceRoot, historyNotice,
    eyeButton,
    documentRef,
    windowRef,
    el: (tag, cls, text) => {
      const node = new FakeNode();
      node.className = cls;
      node.textContent = text || '';
      return node;
    },
    setStatus: (message, kind) => statuses.push({ message, kind }),
    onProjects: (list) => projectCalls.push(list),
    loadReviews: options.loadReviews,
    onReview: options.onReview,
    onReviewFeedback: options.onReviewFeedback,
    onFileInstruction: options.onFileInstruction,
    onDeleteReview: options.onDeleteReview,
    setIntervalFn: (callback, delay) => {
      const timer = { callback, delay };
      intervals.push(timer);
      return timer;
    },
    clearIntervalFn: (timer) => cleared.push(timer),
    nowFn: options.nowFn || (() => clock),
  });
  return {
    state, controller, backend, terminals, statuses, intervals, cleared, listCalls, windowListeners,
    listRoot, addProjectButton, terminalController, projectCalls, projectAddCalls,
    chooserCalls, openCalls,
    documentRef, folderCalls,
    favoriteCalls,
    adoptionCalls,
    filterRoot, hiddenCount, hiddenButton, hiddenPanel,
    paneController,
    searchInput, openedButton, archiveOverlay, archiveSearch, archiveClose, workspaceRoot, historyNotice, documentListeners,
    advanceHistoryClock(ms) { clock += ms; },
    get renderCount() { return renderCount; },
  };
}


// Deliver a synthetic history response through the actual controller entry point;
// never set the owner's cached rows through a test-only facade method.
async function publishHistory(fixture, rows) {
  const previous = fixture.backend.ListSessions;
  const previousFiltered = fixture.backend.ListSessionsForProviders;
  fixture.backend.ListSessions = async () => rows;
  if (typeof previousFiltered === 'function') {
    fixture.backend.ListSessionsForProviders = async ids => ({
      sessions: rows.filter(row => ids.includes(row.provider || 'claude')),
      succeededProviders: ids, warnings: [],
    });
  }
  try {
    assert.equal(await fixture.controller.loadSessions(), true);
  } finally {
    fixture.backend.ListSessions = previous;
    fixture.backend.ListSessionsForProviders = previousFiltered;
  }
}

const settleAsync = () => new Promise(resolve => setImmediate(resolve));

// Fire the real periodic scheduler with a virtual clock. No forced-refresh
// production method is needed for tests that need a due reconciliation.
function tickHistory(fixture, elapsed = 30_000) {
  fixture.advanceHistoryClock(elapsed);
  const timer = fixture.intervals.findLast(candidate => !fixture.cleared.includes(candidate));
  assert.ok(timer, 'history reconciliation timer must be active');
  timer.callback();
  return settleAsync();
}


// Open/reopen the actual archive control. Settle immediate fixture responses,
// but leave deliberately deferred backend responses under each test's ownership.
async function refreshArchive(fixture, keepOpen = true) {
  if (fixture.hiddenButton.attributes.get('aria-expanded') === 'true') fixture.hiddenButton.click();
  fixture.hiddenButton.click();
  await settleAsync();
  if (!keepOpen) fixture.hiddenButton.click();
}

const filterAgents = [{ id: 'claude', name: 'Claude' }, { id: 'codex', name: 'Codex' }];

test('native review cleanup removes target history and archive caches while preserving parent and switched runtime', async () => {
  const target = {id:'codex:01900000-0000-7000-8000-000000000001',provider:'codex',dir:'work',name:'审核'};
  const parent = {id:'parent',provider:'claude',dir:'work',name:'原会话'};
  let unavailable = false;
  const f = makeFixture({
    projectResults: [['work']], ListAgentProviders: async () => filterAgents,
    ListSessionsForProviders: async ids => ({sessions: unavailable ? [] : [parent,target],succeededProviders: unavailable ? [] : ids,warnings: unavailable ? ['offline'] : []}),
    ListHiddenSessionsForProviders: async ids => ({sessions:unavailable ? [] : [target],succeededProviders:unavailable ? [] : ids,warnings:[]}),
  });
  await f.controller.initialize();await refreshArchive(f, false);
  assert.ok(f.state.sessionNames.has(target.id), 'target must be present in the history before deletion');
  assert.equal(f.hiddenCount.textContent, ' · 1');
  f.state.reviewSessions=[{id:'review',childId:target.id,parentId:parent.id,provider:'codex',dir:'work'}];
  f.state.reviewDeletions=[{reviewId:'review',targetId:target.id,phase:'pending'}];
  const runtime='new-codex-review-fixture',other='codex:01900000-0000-7000-8000-000000000002';
  f.state.terminals.set(runtime,{token:runtime,provider:'codex',dir:'work',exited:false});
  f.state.realToNew.set(target.id,runtime);f.state.newToReal.set(runtime,other);
  f.controller.forgetDeletedReview({reviewId:'review',targetId:target.id});
  unavailable=true;await f.controller.loadSessions();await refreshArchive(f, false);
  assert.ok(f.state.sessionNames.has(parent.id));assert.equal(f.state.sessionNames.has(target.id),false);
  assert.equal(f.state.reviewSessions.length,0);assert.equal(f.state.reviewDeletions.length,0);
  assert.equal(f.hiddenCount.textContent,'');assert.ok(f.state.terminals.has(runtime));assert.equal(f.state.newToReal.get(runtime),other);
  assert.deepEqual(f.terminalController.disposed,[]);
});

test('pending deletion row opens verification instead of starting a terminal',async()=>{
  const opened=[],starts=[];
  const f=makeFixture({onDeleteReview:row=>opened.push(row.reviewId),StartSession:async id=>starts.push(id)});
  await f.controller.openFromList({id:'target',reviewId:'review',deletionPending:true,dir:'work'});
  assert.deepEqual(opened,['review']);assert.deepEqual(starts,[]);assert.equal(f.state.terminals.size,0);
});

test('history responses already in flight cannot resurrect a natively deleted review',async()=>{
  const target={id:'deleted-review',provider:'claude',dir:'work',name:'审核'},parent={id:'parent',provider:'claude',dir:'work',name:'父会话'};
  let finishHistory,finishArchive;
  const f=makeFixture({ListSessionsForProviders:()=>new Promise(resolve=>{finishHistory=resolve;}),ListHiddenSessionsForProviders:()=>new Promise(resolve=>{finishArchive=resolve;})});
  f.state.projects=['work'];
  const history=f.controller.loadSessions();
  f.hiddenButton.click();
  assert.equal(typeof finishHistory, 'function');assert.equal(typeof finishArchive, 'function');
  f.controller.forgetDeletedReview({reviewId:'review',targetId:target.id});
  finishHistory({sessions:[parent,target],archivedSessions:[target],succeededProviders:['claude'],warnings:[]});finishArchive({sessions:[target],succeededProviders:['claude'],warnings:[]});
  await history;await settleAsync();
  assert.ok(f.state.sessionNames.has(parent.id));assert.equal(f.state.sessionNames.has(target.id),false);assert.equal(f.hiddenCount.textContent,'');
});

test('Antigravity review keeps its child relation after native observation, close, and same-renderer history refresh', async () => {
  const f = makeFixture({projectResults: [['work']], ListAgentProviders: async () => [{id: 'antigravity', name: 'Antigravity'}]});
  await f.controller.initialize();
  const rec = {id: 'review', parentId: 'original', parentName: '原会话', runtimeToken: 'new-antigravity-review-one', provider: 'antigravity', dir: 'work', childId: ''};
  f.controller.openReviewSession(rec);
  const key = 'antigravity:01900000-0000-7000-8000-000000000001';
  f.controller.handleAgentIdentities([{provider: 'antigravity', runtimeToken: rec.runtimeToken, sessionId: key, identityConfirmed: true, name: '审核结果'}]);
  f.controller.closeRealSession(rec.runtimeToken);
  await publishHistory(f, [{id: key, dir: 'work', provider: 'antigravity', name: '审核结果'}]);
  const rows = f.listRoot.children[0].children[1].children;
  assert.deepEqual(rows.map(row => row.dataset.id), ['original', key]);
  assert.equal(rows[1].dataset.reviewParentId, 'original');
  assert.equal(f.adoptionCalls.length, 0);
});

test('history refresh reloads a review relation captured at terminal close without a frontend identity poll', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000001';
  const record = {id: 'review', parentId: 'original', parentName: '原会话', runtimeToken: 'new-antigravity-review-one', provider: 'antigravity', dir: 'work', childId: key};
  const f = makeFixture({listResults: [[{id: key, provider: 'antigravity', name: '审核', dir: 'work'}]], projectResults: [['work']],
    ListAgentProviders: async () => [{id: 'antigravity', name: 'Antigravity'}],
    loadReviews: async () => {f.state.reviewSessions = [record];}});
  await f.controller.initialize();
  await f.controller.loadSessions();
  const rows = f.listRoot.children[0].children[1].children;
  assert.deepEqual(rows.map(row => row.dataset.id), ['original', key]);
  assert.equal(rows[1].dataset.reviewParentId, 'original');
});

test('project counts do not shrink with search or opened-only navigation', async () => {
  const f = makeFixture();
  f.state.projects = ['work'];
  f.state.terminals.set('one', { exited: false });
  await publishHistory(f, [session('one'), session('two')]);
  const count = () => f.listRoot.children[0].children[0].children.find(child => child.className === 'group-count').textContent;
  assert.equal(count(), '1/2');
  f.searchInput.value = 'one';
  f.searchInput.listeners.get('input')();
  assert.equal(f.listRoot.children[0].children[1].children.length, 1);
  assert.equal(count(), '1/2');
  f.openedButton.click();
  assert.equal(count(), '1/2');
});

test('history failure stays local and retry keeps live terminals without repeating restoration', async () => {
  const f = makeFixture({ listResults: [[session('one')], new Error('offline'), [session('one'), session('two')]] });
  await f.controller.initialize();
  f.state.terminals.set('one', { exited: false });
  const terminal = f.state.terminals.get('one');
  const restoreReads = f.openCalls.length;
  await f.controller.loadSessions();
  assert.equal(f.historyNotice.hidden, false);
  assert.match(f.historyNotice.children[0].textContent, /offline/);
  assert.equal(f.state.terminals.get('one'), terminal);
  await f.historyNotice.children[1].click();
  assert.equal(f.historyNotice.hidden, true);
  assert.equal(f.state.terminals.get('one'), terminal);
  assert.equal(f.openCalls.length, restoreReads);
});
const filterClaude = { ...session('claude-old', 'work', 'Claude old'), provider: 'claude' };
const filterCodex = { ...session('codex:01900000-0000-7000-8000-000000000001', 'work', 'Codex old'), provider: 'codex' };

test('native Codex identity replaces temporary row and follows authoritative history without another terminal', async () => {
  const f = makeFilterFixture({ StartNewAgent: async () => 'new-codex-native', read: async ids => ({ sessions: [], succeededProviders: ids, warnings: [] }) });
  await f.controller.initialize();
  await f.controller.startNew('work', 'codex');
  const snapshot = [{ provider: 'codex', runtimeToken: 'new-codex-native', sessionId: filterCodex.id, restorable: true }];
  f.controller.handleAgentIdentities(snapshot);
  assert.equal(f.state.pendingNew.length, 0);
  assert.equal(f.state.newToReal.get('new-codex-native'), filterCodex.id);
  assert.deepEqual(visibleIDs(f), [filterCodex.id]);
  assert.doesNotMatch(f.listRoot.children[0].children.at(-1).textContent || '', /重启不恢复/);
  await publishHistory(f, [filterCodex]);
  assert.deepEqual(visibleIDs(f), [filterCodex.id]);
  assert.equal(f.state.terminals.get('new-codex-native').labelText, filterCodex.name);
  await f.controller.openFromList(filterCodex);
  assert.equal(f.state.terminals.size, 1);
  assert.equal(f.adoptionCalls.length, 0, 'Codex binding must not use Claude directory adoption');
  f.controller.closeRealSession(filterCodex.id);
  f.controller.handleAgentIdentities(snapshot);
  assert.equal(f.state.terminals.size, 0, 'late identity cannot reopen a closed terminal');
});

test('native Codex remains pending until saved and /new removes its old formal identity', async () => {
  const f = makeFilterFixture({StartNewAgent:async()=> 'new-codex-switch'});
  await f.controller.initialize();
  await f.controller.startNew('work','codex');
  const info = {provider:'codex',runtimeToken:'new-codex-switch',sessionId:filterCodex.id};
  f.controller.handleAgentIdentities([info]);
  assert.equal(f.state.newToReal.size,0);
  assert.equal(f.state.pendingNew[0].identityKnown,true);
  f.controller.handleAgentIdentities([{...info,restorable:true}]);
  assert.equal(f.state.newToReal.get(info.runtimeToken),filterCodex.id);
  const next = {...info,sessionId:'codex:01900000-0000-7000-8000-000000000002'};
  f.controller.handleAgentIdentities([next]);
  assert.equal(f.state.newToReal.size,0);
  assert.equal(f.state.realToNew.size,0);
  assert.equal(f.state.pendingNew.length,1);
  f.controller.handleAgentIdentities([{...next,restorable:true,name:'New native title'}]);
  assert.equal(f.state.pendingNew.length,0);
  assert.equal(f.state.newToReal.get(info.runtimeToken),next.sessionId);
  assert.equal(f.state.terminals.get(info.runtimeToken).labelText,'New native title');
  assert.equal(f.state.terminals.size,1);
});

test('a restored Codex terminal switched to another thread cannot be opened or closed as the old history', async () => {
  const f = makeFilterFixture({GetOpenSessionRefs:async()=>[{id:filterCodex.id,provider:'codex'}]});
  await f.controller.initialize();
  f.controller.handleAgentIdentities([{provider:'codex',runtimeToken:filterCodex.id,sessionId:'codex:01900000-0000-7000-8000-000000000002',restorable:true}]);
  assert.equal(await f.controller.openFromList(filterCodex),false);
  f.controller.closeRealSession(filterCodex.id);
  assert.equal(f.state.terminals.has(filterCodex.id),true);
  assert.match(f.statuses.at(-1).message,/已切换/);
  const label = f.state.terminals.get(filterCodex.id).labelText;
  await f.controller.renameSession(filterCodex);
  assert.equal(f.state.terminals.get(filterCodex.id).labelText,label,'renaming old history must not rename the switched terminal');
  f.state.selectedProviders = new Set(['claude']);
  f.controller.refreshSessionVisibility();
  assert.deepEqual(visibleIDs(f),['codex:01900000-0000-7000-8000-000000000002',filterClaude.id]);
});

function makeFilterFixture(options = {}) {
  const saved = options.saved || new Map();
  const queries = [];
  const hiddenQueries = [];
  const fixture = makeFixture({
    projectResults: [['work']],
    ...options,
    storageRef: { getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value) },
    ListAgentProviders: options.ListAgentProviders || (async () => filterAgents),
    GetOpenSessionRefs: options.GetOpenSessionRefs || (async () => []),
    ListSessionsForProviders: async (ids) => {
      queries.push(ids);
      if (options.read) return options.read(ids, queries.length);
      return { sessions: [filterClaude, filterCodex].filter((row) => ids.includes(row.provider)), succeededProviders: ids, warnings: [] };
    },
    ListHiddenSessionsForProviders: async (ids) => {
      hiddenQueries.push(ids);
      if (options.readHidden) return options.readHidden(ids, hiddenQueries.length);
      return { sessions: [], succeededProviders: ids, warnings: [] };
    },
  });
  return { ...fixture, saved, queries, hiddenQueries };
}

function visibleIDs(fixture) {
  return fixture.listRoot.children.flatMap((group) => (group.children[1]?.children || []).map((row) => row.dataset.id));
}

function pickerFixture(rows) {
  const paneController = {};
  let counter = 0;
  const f = makeFilterFixture({
    paneController,
    nowFn: () => 3000 + counter,
    StartNew: async () => 'pending-' + ++counter,
    read: async ids => ({ sessions: rows.filter(row => ids.includes(row.provider)), succeededProviders: ids, warnings: [] }),
  });
  Object.assign(paneController, createPaneController({
    state: f.state, terminalController: f.terminalController, documentRef: f.documentRef,
    terminalRoot: new FakeNode(), statusBar: new FakeNode(), requestFrame: () => 1,
  }));
  paneController.initialize();
  const selector = paneController.view.paneSelector('pane-0');
  return { ...f, selector, choices: () => selector.children.flatMap(group => group.children.map(option => option.value)) };
}

test('opening newer history synchronizes picker order immediately even during a sidebar search', async () => {
  const recent = { ...filterCodex, updatedAtMs: 2000 };
  const older = { ...filterClaude, updatedAtMs: 1000 };
  const f = pickerFixture([recent, older]);
  await f.controller.initialize();
  const reads = f.queries.length;
  await f.controller.openFromList(older);
  assert.deepEqual(f.choices(), [older.id]);
  f.searchInput.value = 'Codex';
  f.searchInput.dispatchEvent({type:'input'});
  await f.controller.openFromList(recent);
  assert.deepEqual(visibleIDs(f), [recent.id]);
  assert.deepEqual(f.choices(), [recent.id, older.id]);
  assert.equal(f.selector.value, recent.id);
  f.searchInput.value = '';
  f.searchInput.dispatchEvent({type:'input'});
  assert.deepEqual(f.choices(), visibleIDs(f));
  assert.equal(f.queries.length, reads);
});

test('unpaired Claude terminals are newest first in the picker until adoption supplies navigation order', async () => {
  const rows = [{ ...filterClaude, updatedAtMs: 2000 }];
  const f = pickerFixture(rows);
  await f.controller.initialize();
  await f.controller.openFromList(rows[0]);
  await f.controller.startNew('work', 'claude');
  await f.controller.startNew('work', 'claude');
  assert.deepEqual(f.choices(), ['pending-2', 'pending-1', filterClaude.id]);
  assert.deepEqual(visibleIDs(f), ['pending-2', 'pending-1', filterClaude.id]);
  rows.push({ ...filterClaude, id: 'paired', name: 'Paired', updatedAtMs: 1000 });
  await f.controller.loadSessions();
  assert.deepEqual(f.choices(), ['pending-2', filterClaude.id, 'pending-1']);
  assert.equal(f.selector.value, 'pending-2');
  assert.equal(f.state.newToReal.get('pending-1'), 'paired');
});

test('unimported history never adds project groups, archive counts, or project prefetches', async () => {
  const rows = [session('a', 'C:/projects/a'), session('b', 'C:/projects/b')];
  const f = makeFixture({ projectResults: [[], ['C:/projects/a']], chosenDir: 'C:/projects/a',
    favoriteResults: [['C:/projects/b']], listResults: [rows], ListHiddenSessions: async () => rows });
  await f.controller.initialize();
  await refreshArchive(f, false);
  assert.deepEqual(visibleIDs(f), []);
  assert.equal(f.listRoot.children.filter(node => node.className === 'group').length, 0);
  assert.match(f.listRoot.children[0].textContent, /导入文件夹/);
  assert.equal(f.hiddenCount.textContent, '');
  assert.ok(f.projectCalls.every(rows => rows.length === 0));
  assert.equal(f.state.sessionNames.get('b'), 'b', 'raw history remains available for identity matching');
  assert.deepEqual(f.projectAddCalls, []);
  await f.addProjectButton.click();
  assert.deepEqual(visibleIDs(f), ['a']);
  assert.equal(f.hiddenCount.textContent, ' · 1', 'cached archive count follows the imported directory');
  assert.equal(f.listRoot.children[0].classList.contains('collapsed'), false, 'manual import expands the project');
});

test('imports match the full normalized directory and scope archive, search, and usage', async () => {
  const imported = 'C:\\Projects\\Alpha\\';
  const rows = [session('included', 'c:/projects/alpha'), session('sibling', 'C:/Projects/Alpha-old'),
    session('nested', 'C:/Projects/Alpha/subproject'), session('other', 'D:/Projects/Beta')];
  const f = makeFixture({ projectResults: [[imported]], listResults: [rows], ListHiddenSessions: async () => rows });
  await f.controller.initialize();
  await refreshArchive(f, false);
  assert.deepEqual(visibleIDs(f), ['included']);
  assert.equal(f.hiddenCount.textContent, ' · 1');
  assert.deepEqual(f.projectCalls.at(-1).map(row => row.id), ['included']);
  f.searchInput.value = 'Beta'; f.searchInput.dispatchEvent({ type: 'input' });
  assert.deepEqual(visibleIDs(f), []);
  assert.equal(f.listRoot.children[0].textContent, '没有匹配的项目或会话');
});

test('only live terminal owners remain outside imported projects and disappear after close', async () => {
  const rows = [session('old', 'C:/outside'), session('current', 'C:/outside'), session('unopened', 'C:/outside')];
  const f = makeFixture({ projectResults: [[]], listResults: [rows] });
  await f.controller.initialize();
  f.state.realToNew.set('old', 'runtime');
  f.state.realToNew.set('current', 'runtime');
  f.state.newToReal.set('runtime', 'current');
  f.state.terminals.set('runtime', { token: 'runtime', dir: 'C:/outside', exited: false });
  await publishHistory(f, rows);
  assert.deepEqual(visibleIDs(f), ['current']);
  assert.deepEqual(f.projectCalls.at(-1), [], 'live exceptions do not prefetch unimported projects');
  assert.deepEqual(f.state.projects, []);
  f.state.terminals.get('runtime').exited = true;
  f.controller.refreshSessionVisibility();
  assert.deepEqual(visibleIDs(f), []);
  f.state.terminals.get('runtime').exited = false;
  f.state.closedTokens.add('current');
  f.controller.refreshSessionVisibility();
  assert.deepEqual(visibleIDs(f), [], 'closed identity cannot retain a stale runtime entry');
  f.state.closedTokens.delete('current');
  f.controller.closeRealSession('current');
  assert.deepEqual(visibleIDs(f), []);
  assert.equal(f.listRoot.children.filter(node => node.className === 'group').length, 0);
});

test('folder import remains available during history loading and immediately shows an empty project', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const dirs = [];
  const f = makeFixture({ ListProjects: async () => [...dirs], chosenDir: 'C:/chosen',
    AddProject: async dir => { dirs.push(dir); }, listWait: pending });
  const loading = f.controller.initialize();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(f.listRoot.children[0].textContent, /导入文件夹/);
  assert.ok(f.listRoot.children[0].children.some(node => node.className === 'empty-add-project'));
  await f.addProjectButton.click();
  const groups = f.listRoot.children.filter(node => node.className === 'group');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].children[0].dataset.dir, 'c:/chosen');
  assert.equal(groups[0].children[1].children.length, 0);
  finish([session('unrelated', 'D:/not-imported')]); await loading;
  assert.deepEqual(visibleIDs(f), []);
  assert.deepEqual(f.state.projects, ['C:/chosen']);
});

test('saved imports and prior open sessions survive a fresh renderer without importing other history', async () => {
  const persisted = { projects: [], open: [] };
  const rows = [session('selected', 'C:/chosen'), session('restored', 'D:/outside'), session('noise', 'E:/other')];
  const make = () => makeFixture({ ListProjects: async () => [...persisted.projects],
    chosenDir: 'C:/chosen', AddProject: async dir => { persisted.projects = [dir]; },
    GetOpenSessions: async () => [...persisted.open], listResults: [rows] });
  const first = make(); await first.controller.initialize();
  await first.addProjectButton.click();
  await first.controller.openFromList(rows[1]);
  first.controller.stop();
  persisted.open = [...first.state.terminals.keys()];
  const restarted = make(); await restarted.controller.initialize();
  assert.deepEqual(restarted.state.projects, ['C:/chosen']);
  assert.deepEqual(visibleIDs(restarted), ['restored', 'selected']);
  assert.equal(restarted.state.terminals.has('restored'), true);
  assert.deepEqual(restarted.projectAddCalls, []);
  restarted.controller.closeRealSession('restored');
  assert.deepEqual(visibleIDs(restarted), ['selected']);
});

test('history failure does not disable folder import or reveal unrelated cached history', async () => {
  const f = makeFixture({ projectResults: [[], ['C:/chosen']], chosenDir: 'C:/chosen', listResults: [new Error('offline')] });
  await f.controller.initialize();
  assert.equal(f.historyNotice.hidden, false);
  assert.ok(f.listRoot.children[0].children.some(node => node.className === 'empty-add-project'));
  await f.addProjectButton.click();
  assert.equal(f.listRoot.children[0].children[0].dataset.dir, 'c:/chosen');
  assert.equal(f.historyNotice.hidden, false);
  assert.deepEqual(f.state.projects, ['C:/chosen']);
});

test('late project loading cannot repaint or replace imports from a newer startup', async () => {
  let finish;
  let reads = 0;
  const pending = new Promise(resolve => { finish = resolve; });
  const f = makeFixture({ ListProjects: async () => ++reads === 1 ? pending : ['C:/current'] });
  const old = f.controller.initialize();
  await new Promise(resolve => setImmediate(resolve));
  f.controller.stop();
  await f.controller.initialize();
  finish(['D:/stale']); await old;
  assert.deepEqual(f.state.projects, ['C:/current']);
  assert.equal(f.listRoot.children[0].children[0].dataset.dir, 'c:/current');
});

function projectMenu(f, dir) {
  const group = f.listRoot.children.find(node => node.className === 'group'
    && node.children[0].children[1].title === dir);
  assert.ok(group, 'project group exists');
  group.children[0].listeners.get('contextmenu')({ clientX: 20, clientY: 30, preventDefault() {} });
  return f.documentRef.body.children.find(node => node.id === 'ctx-menu');
}

function removeProjectAction(f, dir) {
  const action = projectMenu(f, dir).children.find(node => node.textContent === '移除项目');
  assert.ok(action, 'imported project offers removal');
  return action;
}

test('removing a folder persists only its import removal, scopes archives, and permits reimport', async () => {
  const removed = 'C:\\Projects\\Alpha';
  const kept = 'D:/projects/keep';
  let dirs = [removed, kept];
  let favorites = ['c:/projects/alpha/', kept];
  const rows = [session('alpha', 'c:/projects/alpha/'), session('keep', kept)];
  const calls = [];
  const make = () => makeFixture({ ListProjects: async () => [...dirs],
    ListProjectFavorites: async () => [...favorites], listResults: [rows], ListHiddenSessions: async () => rows,
    chosenDir: removed, AddProject: async dir => { dirs.push(dir); },
    DeleteProject: async dir => { calls.push(dir); dirs = [kept]; favorites = [kept]; },
    DeleteSession: async () => { throw new Error('must not archive history'); } });
  const f = make(); await f.controller.initialize(); await refreshArchive(f, false);
  assert.equal(f.hiddenCount.textContent, ' · 2');
  await removeProjectAction(f, removed).click();
  assert.deepEqual(calls, [removed]);
  assert.deepEqual(f.state.projects, [kept]);
  assert.deepEqual(f.state.projectFavorites, [kept]);
  assert.deepEqual(visibleIDs(f), ['keep']);
  assert.deepEqual(f.projectCalls.at(-1).map(row => row.id), ['keep']);
  assert.equal(f.hiddenCount.textContent, ' · 1');
  assert.equal(f.state.sessionNames.get('alpha'), 'alpha');
  assert.deepEqual(f.terminalController.closed, []);
  f.controller.stop();
  const fresh = make(); await fresh.controller.initialize();
  assert.deepEqual(visibleIDs(fresh), ['keep']);
  await fresh.addProjectButton.click();
  assert.deepEqual(visibleIDs(fresh), ['keep', 'alpha']);
  assert.deepEqual(fresh.state.projects, [kept, removed]);
});

test('removing a folder retains its open terminal until it closes and hides other history', async () => {
  const dir = 'C:/project';
  const rows = [session('live', dir), session('idle', dir)];
  const f = makeFixture({ projectResults: [[dir]], listResults: [rows], DeleteProject: async () => {} });
  await f.controller.initialize(); await f.controller.openFromList(rows[0]);
  const terminal = f.state.terminals.get('live');
  await removeProjectAction(f, dir).click();
  assert.deepEqual(f.state.projects, []);
  assert.deepEqual(visibleIDs(f), ['live']);
  assert.equal(f.state.terminals.get('live'), terminal);
  assert.equal(f.state.closedTokens.has('live'), false);
  assert.deepEqual(f.terminalController.closed, []);
  assert.deepEqual(f.terminalController.disposed, []);
  assert.equal(projectMenu(f, dir).children.some(node => node.textContent === '移除项目'), false);
  f.controller.closeRealSession('live');
  assert.equal(f.listRoot.children.some(node => node.className === 'group'), false);
});

test('failed folder removal preserves imports, favorites and the current terminal', async () => {
  const dir = 'C:/project';
  const f = makeFixture({ projectResults: [[dir]], favoriteResults: [[dir]], listResults: [[session('live', dir)]],
    DeleteProject: async () => { throw new Error('disk offline'); } });
  await f.controller.initialize(); await f.controller.openFromList(session('live', dir));
  const terminal = f.state.terminals.get('live');
  await removeProjectAction(f, dir).click();
  assert.deepEqual(f.state.projects, [dir]);
  assert.deepEqual(f.state.projectFavorites, [dir]);
  assert.equal(f.state.terminals.get('live'), terminal);
  assert.match(f.statuses.at(-1).message, /移除.*disk offline/);
});

test('late folder removal cannot change a newer renderer lifecycle', async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const f = makeFixture({ projectResults: [['C:/project'], ['D:/fresh']], DeleteProject: async () => pending });
  await f.controller.initialize();
  const removing = removeProjectAction(f, 'C:/project').click();
  f.controller.stop(); await f.controller.initialize();
  const before = f.renderCount;
  finish(); await removing;
  assert.deepEqual(f.state.projects, ['D:/fresh']);
  assert.equal(f.renderCount, before);
});

test('search expands matches without changing provider reads, history names or pane choices', async () => {
  let choices=[];
  const f=makeFilterFixture({paneController:{setSessionOptions:list=>{choices=list;}}});
  await f.controller.initialize();
  const before=f.queries.length;
  f.searchInput.value='CLAUDE';f.searchInput.dispatchEvent({type:'input'});
  assert.deepEqual(visibleIDs(f),[filterClaude.id]);
  assert.equal(f.listRoot.children[0].classList.contains('collapsed'),false);
  assert.equal(f.listRoot.children[0].children[1].children[0].classList.contains('fold-hidden'),false);
  assert.equal(f.state.collapsedDirs.has('work'),true);
  assert.deepEqual(choices.map(row=>row.id),[filterClaude.id,filterCodex.id]);
  assert.equal(f.state.sessionNames.get(filterCodex.id),filterCodex.name);
  f.searchInput.value='WORK';f.searchInput.dispatchEvent({type:'input'});
  assert.deepEqual(visibleIDs(f),[filterClaude.id,filterCodex.id]);
  f.searchInput.value='no match';f.searchInput.dispatchEvent({type:'input'});
  assert.deepEqual(visibleIDs(f),[]);
  assert.equal(f.listRoot.children[0].textContent,'没有匹配的项目或会话');
  assert.equal(f.queries.length,before);
});

test('opened filter combines with search and follows live, exited and temporary terminals', async () => {
  const f=makeFilterFixture();await f.controller.initialize();
  f.state.terminals.set(filterClaude.id,{exited:false});
  f.state.terminals.set(filterCodex.id,{exited:true});
  f.state.terminals.set('new-codex-test',{exited:false,provider:'codex'});
  f.state.pendingNew.push({token:'new-codex-test',dir:'work',provider:'codex',name:'Temporary'});
  f.openedButton.click();
  assert.deepEqual(visibleIDs(f),[filterClaude.id,'new-codex-test']);
  assert.equal(f.openedButton.textContent,'已打开 2');
  f.searchInput.value='Temporary';f.searchInput.dispatchEvent({type:'input'});
  assert.deepEqual(visibleIDs(f),['new-codex-test']);
  f.controller.closeRealSession('new-codex-test');
  assert.deepEqual(visibleIDs(f),[]);
  assert.equal(f.openedButton.textContent,'已打开 1');
  assert.equal(f.state.terminals.has(filterClaude.id),true);
});

test('archive dialog searches locally, restores the original identity, and releases focus and inert state', async () => {
  let archived=[filterClaude,filterCodex];
  const f=makeFilterFixture({readHidden:async ids=>({sessions:archived.filter(row=>ids.includes(row.provider)),succeededProviders:ids,warnings:[]})});
  const restored=[];
  f.backend.UnhideSession=async id=>{restored.push(id);archived=archived.filter(row=>row.id!==id);};
  f.controller.start();await f.controller.initialize();
  const navigation=visibleIDs(f);
  await refreshArchive(f);
  assert.equal(f.archiveOverlay.hidden,false);
  assert.equal(f.workspaceRoot.inert,true);
  assert.equal(f.documentRef.activeElement,f.archiveSearch);
  f.archiveSearch.value='Codex';f.archiveSearch.dispatchEvent({type:'input'});
  assert.equal(f.hiddenPanel.children.length,1);
  assert.equal(f.hiddenCount.textContent,' · 2');
  assert.deepEqual(visibleIDs(f),navigation);
  await f.hiddenPanel.children[0].children.at(-1).click();
  await settleAsync();
  assert.deepEqual(restored,[filterCodex.id]);
  assert.equal(f.hiddenPanel.children[0].textContent,'没有匹配的归档会话');
  f.documentListeners.get('keydown')({key:'Tab',shiftKey:false,preventDefault(){}});
  assert.equal(f.documentRef.activeElement,f.archiveClose);
  f.documentListeners.get('keydown')({key:'Escape',preventDefault(){}});
  assert.equal(f.archiveOverlay.hidden,true);
  assert.equal(f.workspaceRoot.inert,false);
  assert.equal(f.documentRef.activeElement,f.hiddenButton);
  f.controller.stop();assert.equal(f.documentListeners.has('keydown'),false);
});

test('navigation search never prevents restoring a filtered-out provider at startup', async () => {
  const f=makeFilterFixture({saved:new Map([['session-provider-filter','["claude"]']]),
    GetOpenSessionRefs:async()=>[{id:filterCodex.id,provider:'codex'}]});
  f.searchInput.value='no match';f.searchInput.dispatchEvent({type:'input'});
  await f.controller.initialize();
  assert.equal(f.state.terminals.has(filterCodex.id),true);
  assert.deepEqual(visibleIDs(f),[]);
  assert.equal(f.state.sessionNames.get(filterCodex.id),filterCodex.name);
});

test('brand filter trigger toggles the agent popover, updates summary, and closes on outside click or Escape', async () => {
  const filterTrigger = new FakeNode();
  const summaryNode = new FakeNode();
  summaryNode.className = 'brand-filter-summary';
  filterTrigger.appendChild(summaryNode);
  filterTrigger.querySelector = (selector) => (selector === '.brand-filter-summary' ? summaryNode : null);
  const filterPopover = new FakeNode();
  filterPopover.hidden = true;
  const fixture = makeFilterFixture({ filterTrigger, filterPopover });
  filterPopover.appendChild(fixture.filterRoot);
  filterTrigger.focus = () => { fixture.documentRef.activeElement = filterTrigger; };
  await fixture.controller.initialize();

  assert.equal(filterPopover.hidden, true);
  assert.equal(summaryNode.textContent, '全部 Agent');
  assert.equal(filterTrigger.classList.contains('is-filtered'), false);

  await filterTrigger.click();
  assert.equal(filterPopover.hidden, false);
  assert.equal(filterTrigger.attributes.get('aria-expanded'), 'true');

  // Toggling a provider keeps the popover open and updates the trigger summary.
  await fixture.filterRoot.children[1].click();
  assert.equal(filterPopover.hidden, false);
  assert.equal(summaryNode.textContent, 'Claude');
  assert.equal(filterTrigger.classList.contains('is-filtered'), true);

  // Clicking inside the popover keeps it open; clicking outside closes it.
  fixture.documentListeners.get('pointerdown')?.({ target: fixture.filterRoot.children[0] });
  assert.equal(filterPopover.hidden, false);
  fixture.documentListeners.get('pointerdown')?.({ target: fixture.listRoot });
  assert.equal(filterPopover.hidden, true);
  assert.equal(filterTrigger.attributes.get('aria-expanded'), 'false');

  // Re-opening and pressing Escape closes the popover and restores trigger focus.
  await filterTrigger.click();
  assert.equal(filterPopover.hidden, false);
  fixture.documentListeners.get('keydown')?.({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(filterPopover.hidden, true);
  assert.equal(fixture.documentRef.activeElement, filterTrigger);

  // dismissTransientMenus closes an open filter popover and detaches document listeners.
  await filterTrigger.click();
  assert.equal(filterPopover.hidden, false);
  fixture.controller.dismissTransientMenus();
  assert.equal(filterPopover.hidden, true);
  assert.equal(fixture.documentListeners.has('pointerdown'), false);
  assert.equal(fixture.documentListeners.has('keydown'), false);
});

test('provider buttons default to both, persist filtering, and protect the last selection', async () => {
  const fixture = makeFilterFixture();
  await fixture.controller.initialize();
  assert.deepEqual([...fixture.state.selectedProviders], ['claude', 'codex']);
  assert.deepEqual(fixture.filterRoot.children.map((button) => button.attributes.get('aria-pressed')), ['true', 'true']);
  await fixture.filterRoot.children[1].click();
  assert.deepEqual(visibleIDs(fixture), [filterClaude.id]);
  assert.deepEqual(fixture.queries.at(-1), ['claude']);
  assert.equal(fixture.saved.get('session-provider-filter'), '["claude"]');
  assert.equal(fixture.filterRoot.children[0].disabled, true);
  const calls = fixture.queries.length;
  await clickProvider(fixture.filterRoot, 'claude');
  assert.equal(fixture.queries.length, calls);
  const restarted = makeFilterFixture({ saved: fixture.saved });
  await restarted.controller.initialize();
  assert.deepEqual(restarted.queries[0], ['claude']);
  assert.deepEqual(visibleIDs(restarted), [filterClaude.id]);
});

test('invalid and unavailable saved sources safely restore both buttons', async () => {
  for (const value of ['{', '[]', '["unknown"]']) {
    const fixture = makeFilterFixture({ saved: new Map([['session-provider-filter', value]]) });
    await fixture.controller.initialize();
    assert.deepEqual(fixture.queries[0], ['claude', 'codex']);
  }
});

test('filtered-out restored Codex stays visible until its tab closes', async () => {
  const fixture = makeFilterFixture({
    saved: new Map([['session-provider-filter', '["claude"]']]),
    GetOpenSessionRefs: async () => [{ id: filterCodex.id, provider: 'codex' }],
  });
  await fixture.controller.initialize();
  assert.deepEqual(fixture.queries[0], ['claude', 'codex']);
  assert.ok(fixture.state.terminals.has(filterCodex.id));
  assert.ok(visibleIDs(fixture).includes(filterCodex.id));
  fixture.controller.closeRealSession(filterCodex.id);
  assert.deepEqual(visibleIDs(fixture), [filterClaude.id]);
  await fixture.controller.loadSessions();
  assert.deepEqual(fixture.queries.at(-1), ['claude']);
});

test('unselected temporary Codex stays visible without querying its history', async () => {
  const fixture = makeFilterFixture({
    saved: new Map([['session-provider-filter', '["claude"]']]),
    StartNewAgent: async () => 'new-codex-fixture',
  });
  await fixture.controller.initialize();
  await fixture.controller.startNew('work', 'codex');
  await fixture.controller.loadSessions();
  assert.deepEqual(fixture.queries.at(-1), ['claude']);
  assert.ok(visibleIDs(fixture).includes('new-codex-fixture'));
});

test('Codex-only startup preflights Claude before launch and adopts only genuinely new history', async () => {
  let launched = false;
  let newHistory = false;
  const oldTwo = { ...filterClaude, id: 'claude-old-two' };
  const newRow = { ...filterClaude, id: 'claude-new', name: 'New Claude' };
  const fixture = makeFilterFixture({
    saved: new Map([['session-provider-filter', '["codex"]']]),
    read: async (ids) => ({
      sessions: [...(ids.includes('codex') ? [filterCodex] : []),
        ...(ids.includes('claude') ? [filterClaude, oldTwo, ...(newHistory ? [newRow] : [])] : [])],
      succeededProviders: ids, warnings: [],
    }),
    StartNew: async () => { launched = true; return 'new-claude'; },
  });
  await fixture.controller.initialize();
  assert.deepEqual(fixture.queries[0], ['codex']);
  await fixture.controller.startNew('work', 'claude');
  assert.equal(launched, true);
  assert.deepEqual(fixture.queries[1], ['claude']);
  assert.deepEqual(fixture.adoptionCalls, []);
  await fixture.controller.loadSessions();
  assert.deepEqual(fixture.adoptionCalls, []);
  newHistory = true;
  await fixture.controller.loadSessions();
  assert.deepEqual(fixture.adoptionCalls, [['new-claude', 'claude-new']]);
  assert.ok(visibleIDs(fixture).includes('claude-new'));
});

test('failed Claude preflight cannot launch or adopt a terminal', async () => {
  let launches = 0;
  const fixture = makeFilterFixture({
    saved: new Map([['session-provider-filter', '["codex"]']]),
    read: async (ids) => ({ sessions: [], succeededProviders: ids.filter((id) => id !== 'claude'), warnings: ids.includes('claude') ? ['unreadable'] : [] }),
    StartNew: async () => { launches++; return 'new-claude'; },
  });
  await fixture.controller.initialize();
  await fixture.controller.startNew('work', 'claude');
  assert.equal(launches, 0);
  assert.equal(fixture.state.terminals.size, 0);
  assert.match(fixture.statuses.at(-1).message, /不能安全建立新会话身份/);
});

test('older filter requests and errors cannot overwrite a newer selection', async () => {
  const fixture = makeFilterFixture();
  await fixture.controller.initialize();
  let rejectOld;
  fixture.backend.ListSessionsForProviders = () => new Promise((_, reject) => { rejectOld = reject; });
  const old = clickProvider(fixture.filterRoot, 'codex');
  fixture.backend.ListSessionsForProviders = async (ids) => ({ sessions: [filterCodex], succeededProviders: ids, warnings: [] });
  await clickProvider(fixture.filterRoot, 'codex');
  await clickProvider(fixture.filterRoot, 'claude');
  const statusCount = fixture.statuses.length;
  rejectOld(new Error('stale failure'));
  await old;
  assert.deepEqual([...fixture.state.selectedProviders], ['codex']);
  assert.deepEqual(visibleIDs(fixture), [filterCodex.id]);
  assert.equal(fixture.statuses.length, statusCount);
  assert.equal(fixture.historyNotice.hidden, true, 'a stale failure must not reopen the notice');
});

test('archive follows selection and rejects stale counts from older requests', async () => {
  const fixture = makeFilterFixture({ readHidden: async (ids) => ({ sessions: [filterClaude, filterCodex].filter((row) => ids.includes(row.provider)), succeededProviders: ids, warnings: [] }) });
  await fixture.controller.initialize();
  await refreshArchive(fixture);
  assert.equal(fixture.hiddenCount.textContent, ' · 2');
  let resolveOld;
  fixture.backend.ListHiddenSessionsForProviders = () => new Promise((resolve) => { resolveOld = resolve; });
  await refreshArchive(fixture);
  assert.equal(typeof resolveOld, 'function');
  fixture.backend.ListHiddenSessionsForProviders = async (ids) => ({ sessions: [filterClaude], succeededProviders: ids, warnings: [] });
  await clickProvider(fixture.filterRoot, 'codex');
  await refreshArchive(fixture);
  resolveOld({ sessions: [filterClaude, filterCodex], succeededProviders: ['claude', 'codex'], warnings: [] });
  await settleAsync();
  assert.equal(fixture.hiddenCount.textContent, ' · 1');
  assert.equal(fixture.hiddenPanel.children.length, 1);
});

test('archive accepts successful providers and retains cached rows for failed providers', async () => {
  const agy = { ...session('antigravity:archived', 'work', 'Antigravity archived'), provider: 'antigravity' };
  const warning = 'Antigravity history: agy unavailable';
  let response = { sessions: [filterClaude], succeededProviders: ['claude', 'codex'], warnings: [warning] };
  const f = makeFilterFixture({
    ListAgentProviders: async () => [...filterAgents, { id: 'antigravity', name: 'Antigravity' }],
    readHidden: async () => response,
  });
  await f.controller.initialize();
  await refreshArchive(f);
  assert.equal(f.hiddenCount.textContent, ' · 1');
  assert.equal(f.hiddenPanel.children.length, 1);
  assert.ok(f.statuses.some(status => status.kind === 'warn' && status.message.includes(warning)));

  response = { sessions: [filterClaude, agy], succeededProviders: ['claude', 'codex', 'antigravity'], warnings: [] };
  await refreshArchive(f);
  assert.equal(f.hiddenCount.textContent, ' · 2');

  response = { sessions: [], succeededProviders: ['claude', 'codex'], warnings: [warning] };
  await refreshArchive(f);
  assert.equal(f.hiddenCount.textContent, ' · 1');
  f.archiveSearch.value = agy.name;
  f.archiveSearch.dispatchEvent({ type: 'input' });
  assert.notEqual(f.hiddenPanel.children[0].textContent, '没有匹配的归档会话');
});

test('late successful history response cannot replace a newer filter result', async () => {
  const fixture = makeFilterFixture();
  await fixture.controller.initialize();
  let resolveOld;
  fixture.backend.ListSessionsForProviders = () => new Promise((resolve) => { resolveOld = resolve; });
  const old = fixture.controller.loadSessions();
  fixture.backend.ListSessionsForProviders = async (ids) => ({ sessions: [filterClaude], succeededProviders: ids, warnings: [] });
  await clickProvider(fixture.filterRoot, 'codex');
  resolveOld({ sessions: [{ ...filterClaude, name: 'Stale name' }, filterCodex], succeededProviders: ['claude', 'codex'], warnings: [] });
  await old;
  assert.deepEqual(visibleIDs(fixture), [filterClaude.id]);
  assert.equal(fixture.state.sessionNames.get(filterClaude.id), filterClaude.name);
});

test('stop during restore identity lookup prevents history reads and terminal launches', async () => {
  let resolveRefs;
  let enteredLookup;
  const entered = new Promise((resolve) => { enteredLookup = resolve; });
  const fixture = makeFilterFixture({ GetOpenSessionRefs: () => new Promise((resolve) => { resolveRefs = resolve; enteredLookup(); }) });
  const initializing = fixture.controller.initialize();
  await entered;
  fixture.controller.stop();
  resolveRefs([{ id: filterCodex.id, provider: 'codex' }]);
  await initializing;
  assert.deepEqual(fixture.queries, []);
  assert.equal(fixture.state.terminals.size, 0);
});

test('automatic refresh waits for provider preferences before reading any history', async () => {
  let resolveProviders;
  const fixture = makeFilterFixture({
    saved: new Map([['session-provider-filter', '["claude"]']]),
    ListAgentProviders: () => new Promise((resolve) => { resolveProviders = resolve; }),
  });
  fixture.controller.start();
  const initializing = fixture.controller.initialize();
  await tickHistory(fixture);
  const earlyQueries = fixture.queries.slice();
  resolveProviders(filterAgents);
  await initializing;
  await tickHistory(fixture);
  assert.deepEqual(earlyQueries, []);
  assert.ok(fixture.queries.length >= 2, 'a due periodic read must occur after initialization');
  assert.ok(fixture.queries.every((ids) => JSON.stringify(ids) === '["claude"]'));
});

test('automatic refresh cannot cancel a user initiated Claude history preflight', async () => {
  let launches = 0;
  const fixture = makeFilterFixture({
    saved: new Map([['session-provider-filter', '["codex"]']]),
    StartNew: async () => { launches++; return 'new-claude'; },
  });
  await fixture.controller.initialize();
  fixture.controller.start();
  const resolveReads = [];
  let reads = 0;
  fixture.backend.ListSessionsForProviders = () => { reads++; return new Promise((resolve) => { resolveReads.push(resolve); }); };
  const launch = fixture.controller.startNew('work', 'claude');
  const refresh = tickHistory(fixture);
  for (const resolve of resolveReads) resolve({ sessions: [filterClaude], succeededProviders: ['claude'], warnings: [] });
  await Promise.all([launch, refresh]);
  assert.equal(reads, 1);
  assert.equal(launches, 1);
  assert.deepEqual(fixture.adoptionCalls, []);
});

test('Antigravity terminals update titles without directory adoption and explain exit-time recovery', async () => {
  let counter = 0;
  const f = makeFixture({
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasStatus: true, hasHistory: false, hasRename: false, newSessionRestorable: false }],
    StartNewAgent: async () => 'new-antigravity-' + (++counter),
  });
  await f.controller.initialize();
  await f.controller.startNew('C:\\synthetic', 'antigravity');
  await f.controller.startNew('C:\\synthetic', 'antigravity');
  assert.match(f.statuses.at(-1).message, /退出时确认保存.*下次启动自动打开/);
  assert.doesNotMatch(f.statuses.at(-1).message, /自动加入恢复/);
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: 'new-antigravity-1', name: 'First native title' }]);
  assert.equal(f.state.terminals.get('new-antigravity-1').labelText, 'First native title');
  assert.notEqual(f.state.terminals.get('new-antigravity-2').labelText, 'First native title');
  assert.equal(f.state.newToReal.size, 0);
  assert.equal(f.adoptionCalls.length, 0);
  const rows = f.listRoot.children.flatMap(group => group.children[1]?.children || []);
  assert.ok(rows.length >= 2);
  f.controller.closeRealSession('new-antigravity-1');
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: 'new-antigravity-1', name: 'Late title' }]);
  assert.equal(f.state.terminals.has('new-antigravity-1'), false);
  assert.equal(f.state.terminals.has('new-antigravity-2'), true);
});

test('Antigravity history context menu saves a local name that survives status and history refresh', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000001';
  const history = { ...session(key, 'C:\\synthetic', 'Native title'), provider: 'antigravity' };
  const calls = [];
  let options = [];
  const f = makeFixture({
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasRename: false, hasLocalRename: true }],
    listResults: [[history]],
    RenameSession: async (...args) => { calls.push(args); },
    paneController: { setSessionOptions: (sessions) => { options = sessions; } },
    prompt: (message, current) => {
      assert.match(message, /TheOne/);
      assert.equal(current, 'Native title');
      return '  本地标题  ';
    },
  });
  await f.controller.initialize();
  await f.controller.openFromList(history);
  const menu = f.documentRef.body.children.find((node) => node.id === 'ctx-menu');
  const row = f.listRoot.children[0].children[1].children[0];
  row.listeners.get('contextmenu')({ clientX: 20, clientY: 30, preventDefault() {} });
  assert.deepEqual(menu.children.map((item) => item.textContent), ['重命名…', '归档（不再显示）']);
  const previousReads = f.listCalls.length;
  await menu.children[0].click();
  assert.deepEqual(calls, [[key, '本地标题']]);
  assert.equal(f.listCalls.length, previousReads);
  f.controller.handleAgentIdentities([{
    provider: 'antigravity', runtimeToken: key, sessionId: key, name: 'Later CLI title', identityConfirmed: true,
  }]);
  await f.controller.loadSessions();
  assert.equal(f.state.sessionNames.get(key), '本地标题');
  assert.equal(f.state.terminals.get(key).labelText, '本地标题');
  assert.equal(options.find(({ id }) => id === key).name, '本地标题');

  const persisted = { ...history, name: '本地标题', alias: '本地标题' };
  const restarted = makeFixture({
    ListAgentProviders: f.backend.ListAgentProviders,
    listResults: [[persisted]],
  });
  await restarted.controller.initialize();
  await restarted.controller.openFromList(persisted);
  restarted.controller.handleAgentIdentities([{
    provider: 'antigravity', runtimeToken: key, sessionId: key, name: 'Later CLI title', identityConfirmed: true,
  }]);
  assert.equal(restarted.state.terminals.get(key).labelText, '本地标题');
});

test('only confirmed Antigravity temporary sessions offer rename and use their runtime token to save', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000001';
  const token = 'new-antigravity-rename-fixture';
  const calls = [];
  const f = makeFixture({
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasRename: false, hasLocalRename: true }],
    StartNewAgent: async () => token,
    RenameSession: async (...args) => { calls.push(args); },
  });
  await f.controller.initialize();
  await f.controller.startNew('C:\\synthetic', 'antigravity');
  const menu = f.documentRef.body.children.find((node) => node.id === 'ctx-menu');
  const click = () => f.listRoot.children[0].children[1].children[0]
    .listeners.get('contextmenu')({ clientX: 20, clientY: 30, preventDefault() {} });
  click();
  assert.deepEqual(menu.children.map((item) => item.textContent), ['同步会话']);
  const status = { provider: 'antigravity', runtimeToken: token, sessionId: key, name: 'Native title', identityConfirmed: true };
  f.controller.handleAgentIdentities([status]);
  click();
  assert.deepEqual(menu.children.map((item) => item.textContent), ['同步会话', '重命名…']);
  await menu.children[1].click();
  assert.deepEqual(calls, [[token, 'Renamed']]);
  f.controller.handleAgentIdentities([{ ...status, name: 'Late native title' }]);
  assert.equal(f.state.pendingNew[0].name, 'Renamed');
  assert.equal(f.state.terminals.get(token).labelText, 'Renamed');
  assert.equal(f.state.newToReal.size, 0);
  f.controller.handleAgentIdentities([{ ...status, name: '', identityConfirmed: false }]);
  click();
  assert.notEqual(menu.style.display, 'block');
});

test('confirmed Antigravity session auto-promotes once matching native history arrives and unlocks full context menu', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000021';
  const token = 'new-antigravity-auto-sync';
  const dir = 'C:\\synthetic';
  const native = { id: key, provider: 'antigravity', dir: 'c:/synthetic/', name: 'Python Code Feedback Test', time: '12-15 11:40', updatedAtMs: 5000 };
  const reviewed = [], renamed = [], archived = [];
  const f = makeFixture({
    projectResults: [[dir]],
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasStatus: true, hasHistory: true, hasRename: false, hasLocalRename: true }],
    StartNewAgent: async () => token,
    RenameSession: async (...args) => { renamed.push(args); },
    DeleteSession: async id => { archived.push(id); },
    onReview: target => reviewed.push(target),
  });
  await f.controller.initialize();
  await f.controller.startNew(dir, 'antigravity');
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: token, sessionId: key, name: native.name, state: 'idle', identityConfirmed: true }]);
  assert.equal(f.state.newToReal.size, 0, 'stays temporary until native history confirms persistence');
  await publishHistory(f, [{ ...native, dir: 'C:\\elsewhere' }]);
  assert.equal(f.state.newToReal.size, 0, 'mismatched directory must not promote');

  await publishHistory(f, [native]);
  assert.equal(f.state.pendingNew.length, 0);
  assert.equal(f.state.newToReal.get(token), key);
  assert.equal(f.state.realToNew.get(key), token);
  assert.equal(f.adoptionCalls.length, 0, 'Antigravity promotion must not use Claude AdoptSession');
  assert.deepEqual(visibleIDs(f), [key]);
  const row = f.listRoot.children[0].children[1].children[0];
  assert.equal(row.dataset.temporary, 'false');
  const menu = f.documentRef.body.children.find(node => node.id === 'ctx-menu');
  row.listeners.get('contextmenu')({ clientX: 20, clientY: 30, preventDefault() {} });
  assert.deepEqual(menu.children.map(item => item.textContent), ['审核…', '重命名…', '归档（不再显示）']);

  await menu.children[0].click();
  assert.equal(reviewed.length, 1);
  assert.equal(reviewed[0].id, key);
  assert.equal(reviewed[0].temporary, undefined);

  row.listeners.get('contextmenu')({ clientX: 20, clientY: 30, preventDefault() {} });
  await menu.children[1].click();
  assert.deepEqual(renamed, [[key, 'Renamed']]);
  assert.equal(f.state.terminals.get(token).labelText, 'Renamed');

  // Even a stale temporary target captured before auto-promotion still renames cleanly.
  await f.controller.renameSession({ id: token, dir, name: 'Renamed', provider: 'antigravity', temporary: true });
  assert.deepEqual(renamed.at(-1), [token, 'Renamed']);

  f.controller.closeRealSession(key);
  assert.deepEqual(f.terminalController.closed, [token]);
  assert.deepEqual(visibleIDs(f), [key]);
});

test('confirmed Antigravity session promotes immediately when native history is already loaded and guards duplicate live terminals', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000022';
  const dir = 'C:\\synthetic';
  const native = { id: key, provider: 'antigravity', dir, name: 'Already in history', time: '12-15 11:40', updatedAtMs: 5000 };
  let count = 0;
  const f = makeFixture({
    projectResults: [[dir]],
    listResults: [[native]],
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasStatus: true, hasHistory: true, hasRename: false, hasLocalRename: true }],
    StartNewAgent: async () => 'new-antigravity-dup-' + (++count),
  });
  await f.controller.initialize();
  await f.controller.startNew(dir, 'antigravity');
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: 'new-antigravity-dup-1', sessionId: key, name: native.name, state: 'idle', identityConfirmed: true }]);
  assert.equal(f.state.newToReal.get('new-antigravity-dup-1'), key);
  assert.equal(f.state.realToNew.get(key), 'new-antigravity-dup-1');

  await f.controller.startNew(dir, 'antigravity');
  f.controller.handleAgentIdentities([
    { provider: 'antigravity', runtimeToken: 'new-antigravity-dup-1', sessionId: key, name: native.name, state: 'idle', identityConfirmed: true },
    { provider: 'antigravity', runtimeToken: 'new-antigravity-dup-2', sessionId: key, name: native.name, state: 'idle', identityConfirmed: true },
  ]);
  assert.equal(f.state.realToNew.get(key), 'new-antigravity-dup-1');
  assert.equal(f.state.newToReal.has('new-antigravity-dup-2'), false);
});

test('unpromoted Antigravity session triggers a fresh history check on turn finish and stops refreshing once promoted', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000023';
  const token = 'new-antigravity-turn-finish';
  const dir = 'work';
  const native = { id: key, provider: 'antigravity', dir, name: 'Saved after first turn', time: 'now', updatedAtMs: 6000 };
  let freshCalls = 0;
  const f = makeFilterFixture({
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasStatus: true, hasHistory: true, hasLocalRename: true }],
    StartNewAgent: async () => token,
    read: async ids => ({ sessions: [], succeededProviders: ids, warnings: [] }),
    RefreshSessionsForProviders: async ids => {
      freshCalls++;
      return { sessions: ids.includes('antigravity') ? [native] : [], succeededProviders: ids, warnings: [] };
    },
  });
  await f.controller.initialize();
  await f.controller.startNew(dir, 'antigravity');
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: token, sessionId: key, name: '', state: 'working', identityConfirmed: true }]);
  assert.equal(freshCalls, 0);
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: token, sessionId: key, name: '', state: 'idle', identityConfirmed: true }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(freshCalls, 1);
  assert.equal(f.state.newToReal.get(token), key);
  assert.deepEqual(visibleIDs(f), [key]);

  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: token, sessionId: key, name: native.name, state: 'working', identityConfirmed: true }]);
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: token, sessionId: key, name: native.name, state: 'idle', identityConfirmed: true }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(freshCalls, 1, 'promoted sessions must not poll history on subsequent turns');
});

test('promoted Antigravity session and review child demote cleanly on /new ambiguity without keeping stale menu actions', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000024';
  const token = 'new-antigravity-review-demote';
  const dir = 'work';
  const native = { id: key, provider: 'antigravity', dir, name: 'AG 审核', time: 'now', updatedAtMs: 7000 };
  const rec = { id: 'rev-ag', parentId: 'parent-1', parentName: '原会话', runtimeToken: token, provider: 'antigravity', dir, childId: '' };
  const f = makeFixture({
    projectResults: [[dir]],
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasStatus: true, hasHistory: true, hasRename: false, hasLocalRename: true }],
    onReviewFeedback: () => {},
    onDeleteReview: () => {},
  });
  await f.controller.initialize();
  f.controller.openReviewSession(rec);
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: token, sessionId: key, name: native.name, state: 'idle', identityConfirmed: true }]);
  await publishHistory(f, [native]);
  assert.equal(f.state.newToReal.get(token), key);
  const rows = f.listRoot.children[0].children[1].children;
  const reviewRow = rows.find(row => row.dataset.id === key);
  assert.equal(reviewRow.dataset.temporary, 'false');
  const menu = f.documentRef.body.children.find(node => node.id === 'ctx-menu');
  reviewRow.listeners.get('contextmenu')({ clientX: 20, clientY: 30, preventDefault() {} });
  assert.deepEqual(menu.children.map(item => item.textContent), ['审核结果与反馈…', '删除会话（Agent 原生）…', '重命名…', '归档（不再显示）']);

  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: token, sessionId: key, name: '', state: 'unknown', identityConfirmed: false }]);
  assert.equal(f.state.newToReal.size, 0);
  assert.equal(f.state.realToNew.size, 0);
  const detachedRows = f.listRoot.children[0].children[1].children;
  const detached = detachedRows.find(row => row.dataset.id === token);
  const savedChild = detachedRows.find(row => row.dataset.id === key);
  assert.ok(detached, 'switched terminal remains visible as a detached temporary session');
  assert.ok(savedChild, 'original saved review child remains under parent');
  assert.equal(detached.dataset.reviewId, undefined);
  assert.match(detached.title, /会话已切换/);
  detached.listeners.get('contextmenu')({ clientX: 20, clientY: 30, preventDefault() {} });
  assert.notEqual(menu.style.display, 'block');
});

test('temporary Antigravity right-click sync promotes on fresh history even when filtered out and reports clear failure states', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000025';
  const token = 'new-antigravity-manual-sync';
  const dir = 'work';
  const native = { id: key, provider: 'antigravity', dir, name: 'Manual Synced AG', time: 'now', updatedAtMs: 8000 };
  let mode = 'empty';
  let freshQueries = 0;
  let releasePending;
  const f = makeFilterFixture({
    ListAgentProviders: async () => [
      { id: 'claude', name: 'Claude', hasHistory: true },
      { id: 'antigravity', name: 'Antigravity', hasStatus: true, hasHistory: true, hasRename: false, hasLocalRename: true },
    ],
    saved: new Map([['session-provider-filter', '["claude"]']]),
    StartNewAgent: async () => token,
    onReview: () => {},
    read: async ids => ({ sessions: [], succeededProviders: ids, warnings: [] }),
    RefreshSessionsForProviders: async ids => {
      freshQueries++;
      if (mode === 'fail') return { sessions: [], succeededProviders: [], warnings: ['antigravity: ACP unavailable'] };
      if (mode === 'pending') return new Promise(resolve => { releasePending = () => resolve({ sessions: [native], succeededProviders: ids, warnings: [] }); });
      return { sessions: mode === 'found' && ids.includes('antigravity') ? [native] : [], succeededProviders: ids, warnings: [] };
    },
  });
  await f.controller.initialize();
  await f.controller.startNew(dir, 'antigravity');
  const menu = f.documentRef.body.children.find(node => node.id === 'ctx-menu');
  const openMenu = () => f.listRoot.children[0].children[1].children[0]
    .listeners.get('contextmenu')({ clientX: 20, clientY: 30, preventDefault() {} });

  // 1. Before identity confirmation: offers sync only and explains identity is not yet confirmed.
  openMenu();
  assert.deepEqual(menu.children.map(item => item.textContent), ['同步会话']);
  await menu.children[0].click();
  assert.equal(freshQueries, 1);
  assert.match(f.statuses.at(-1).message, /身份尚未确认/);

  // 2. Identity confirmed, but ACP history does not yet contain the conversation.
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: token, sessionId: key, name: native.name, state: 'idle', identityConfirmed: true }]);
  openMenu();
  assert.deepEqual(menu.children.map(item => item.textContent), ['同步会话', '重命名…']);
  await menu.children[0].click();
  assert.equal(freshQueries, 2);
  assert.match(f.statuses.at(-1).message, /原生历史中尚未找到/);

  // 3. ACP query failure reports failure without crashing or promoting.
  mode = 'fail';
  openMenu();
  await menu.children[0].click();
  assert.equal(freshQueries, 3);
  assert.equal(f.state.newToReal.size, 0);
  assert.match(f.statuses.at(-1).message, /读取 Antigravity 原生历史失败/);

  // 4. Concurrent clicks while a sync is in flight are deduplicated, and success promotes even when AG filter is off.
  mode = 'pending';
  openMenu();
  const firstClick = menu.children[0].click();
  openMenu();
  const secondClick = menu.children[0].click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(freshQueries, 4, 'duplicate clicks while syncing must not start a second query');
  releasePending();
  await Promise.all([firstClick, secondClick]);
  assert.equal(f.state.newToReal.get(token), key);
  assert.deepEqual(visibleIDs(f), [key]);
  assert.match(f.statuses.at(-1).message, /已同步 Antigravity 会话/);

  openMenu();
  assert.deepEqual(menu.children.map(item => item.textContent), ['审核…', '重命名…', '归档（不再显示）']);
});

test('Antigravity pending title follows native history when status-line title stays empty', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000001';
  const token = 'new-antigravity-generated-title';
  let paneRefreshes = 0;
  const f = makeFixture({
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasStatus: true, hasHistory: true, hasRename: false, newSessionRestorable: false }],
    StartNewAgent: async () => token,
    paneController: { setSessionOptions() {}, refresh() { paneRefreshes++; } },
  });
  await f.controller.initialize();
  await f.controller.startNew('C:\\synthetic', 'antigravity');
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: token, sessionId: key, name: '', state: 'idle' }]);
  const before = paneRefreshes;
  await publishHistory(f, [{ id: key, provider: 'antigravity', dir: 'C:\\synthetic', name: 'Native generated greeting title', time: 'now' }]);
  assert.equal(f.state.pendingNew[0].name, 'Native generated greeting title');
  assert.equal(f.state.terminals.get(token).labelText, 'Native generated greeting title');
  assert.equal(f.state.sessionNames.get(token), 'Native generated greeting title');
  assert.ok(paneRefreshes > before);
  assert.deepEqual(visibleIDs(f), [token]);
  assert.equal(f.state.newToReal.size, 0);
  assert.equal(f.adoptionCalls.length, 0);
});

test('Antigravity title handles history arriving first and preserves a later native rename', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000001';
  const token = 'new-antigravity-history-first';
  const native = { id: key, provider: 'antigravity', dir: 'C:\\synthetic', name: 'Generated title' };
  const f = makeFixture({
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasHistory: true }],
    StartNewAgent: async () => token,
  });
  await f.controller.initialize();
  await f.controller.startNew(native.dir, 'antigravity');
  const initialTitle = f.state.terminals.get(token).labelText;
  await publishHistory(f, [native]);
  assert.equal(f.state.terminals.get(token).labelText, initialTitle, 'history alone cannot identify the live terminal');
  const identity = { provider: 'antigravity', runtimeToken: token, sessionId: key, name: '' };
  f.controller.handleAgentIdentities([identity]);
  assert.equal(f.state.terminals.get(token).labelText, native.name);
  f.controller.handleAgentIdentities([{ ...identity, name: 'Explicit native rename' }]);
  await publishHistory(f, [{ ...native, name: 'Older cached title' }]);
  f.controller.handleAgentIdentities([identity]);
  assert.equal(f.state.pendingNew[0].name, 'Explicit native rename');
  assert.equal(f.state.terminals.get(token).labelText, 'Explicit native rename');
});

test('Antigravity title matches both observed identity and directory and ignores exited terminals', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000001';
  const token = 'new-antigravity-isolated-title';
  const native = { id: key, provider: 'antigravity', dir: 'C:\\synthetic', name: 'Matching generated title' };
  const f = makeFixture({
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasHistory: true }],
    StartNewAgent: async () => token,
  });
  await f.controller.initialize();
  await f.controller.startNew(native.dir, 'antigravity');
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: token, sessionId: key, name: '' }]);
  const terminal = f.state.terminals.get(token);
  const initialTitle = terminal.labelText;
  await publishHistory(f, [
    { ...native, id: 'antigravity:01900000-0000-7000-8000-000000000002', name: 'Other session in same directory' },
    { ...native, dir: 'C:\\elsewhere', name: 'Mismatched directory' },
  ]);
  assert.equal(terminal.labelText, initialTitle);
  await publishHistory(f, [{ ...native, dir: 'c:/synthetic/' }]);
  assert.equal(terminal.labelText, native.name);
  terminal.exited = true;
  await publishHistory(f, [{ ...native, name: 'Late title after exit' }]);
  assert.equal(terminal.labelText, native.name);
});

test('Antigravity live title keeps refreshing when its history filter is deselected', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000001';
  const token = 'new-antigravity-filtered-title';
  const native = { id: key, provider: 'antigravity', dir: 'C:\\synthetic', name: 'Generated while filtered out' };
  const f = makeFilterFixture({
    ListAgentProviders: async () => [{ id: 'claude', name: 'Claude' }, { id: 'antigravity', name: 'Antigravity', hasHistory: true }],
    saved: new Map([['session-provider-filter', '["claude"]']]),
    StartNewAgent: async () => token,
    read: async ids => ({ sessions: ids.includes('antigravity') ? [native] : [], succeededProviders: ids, warnings: [] }),
  });
  await f.controller.initialize();
  await f.controller.startNew(native.dir, 'antigravity');
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: token, sessionId: key, name: '' }]);
  await f.controller.loadSessions();
  assert.ok(f.queries.at(-1).includes('antigravity'));
  assert.equal(f.state.terminals.get(token).labelText, native.name);
  assert.deepEqual(visibleIDs(f), [token]);
  assert.equal(f.state.newToReal.size, 0);
  assert.equal(f.adoptionCalls.length, 0);
});

test('Antigravity native history is hidden behind its live temporary terminal without adopting it', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000001';
  const token = 'new-antigravity-live-history';
  const native = { id: key, provider: 'antigravity', name: 'Saved native title', dir: 'C:\\synthetic', time: 'now' };
  const f = makeFixture({
    projectResults: [[native.dir]],
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasStatus: true, hasHistory: true, hasRename: false, newSessionRestorable: false }],
    listResults: [[native]], StartNewAgent: async () => token,
  });
  await f.controller.initialize();
  await f.controller.startNew(native.dir, 'antigravity');
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: token, sessionId: key, name: native.name }]);
  assert.deepEqual(visibleIDs(f), [token]);
  assert.equal(f.state.newToReal.size, 0);
  assert.equal(f.adoptionCalls.length, 0);
  f.controller.closeRealSession(token);
  assert.deepEqual(visibleIDs(f), [key]);
});

test('Antigravity known history opens the exact ID and waits for native confirmation', async () => {
  const calls = [];
  const native = { id: 'antigravity:01900000-0000-7000-8000-000000000001', provider: 'antigravity', name: 'Native title', dir: 'C:\\synthetic', time: 'now' };
  const f = makeFixture({ listResults: [[native]], StartSession: async (...args) => calls.push(args) });
  await f.controller.initialize();
  await f.controller.openFromList(native);
  assert.deepEqual(calls, [[native.id, native.dir]]);
  assert.match(f.statuses.at(-1).message, /等待原生会话确认/);
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: native.id, sessionId: native.id, name: 'Renamed natively' }]);
  assert.equal(f.state.terminals.get(native.id).labelText, 'Renamed natively');
  assert.equal(f.state.newToReal.size, 0);
});

test('startup automatically opens saved Antigravity IDs even when its history filter is off', async () => {
  const native = { id: 'antigravity:01900000-0000-7000-8000-000000000001', provider: 'antigravity', dir: 'C:\\synthetic', name: 'Saved native context' };
  const opened = [];
  const f = makeFilterFixture({
    ListAgentProviders: async () => [{ id: 'claude', name: 'Claude' }, { id: 'antigravity', name: 'Antigravity', hasHistory: true, newSessionRestorable: true }],
    saved: new Map([['session-provider-filter', '["claude"]']]),
    GetOpenSessionRefs: async () => [{ id: native.id, provider: native.provider }],
    read: async ids => ({ sessions: ids.includes('antigravity') ? [native] : [], succeededProviders: ids, warnings: [] }),
    StartSession: async (...args) => opened.push(args),
    StartNewAgent: async () => { throw new Error('restore must never create a fresh conversation'); },
  });
  await f.controller.initialize();
  assert.deepEqual(opened, [[native.id, native.dir]]);
  assert.equal(f.state.terminals.has(native.id), true);
  assert.equal(f.state.selectedProviders.has('antigravity'), false);
  assert.ok(visibleIDs(f).includes(native.id));
});

test('startup restores Antigravity when a periodic refresh fires during slow history lookup', async () => {
  const native = { id: 'antigravity:01900000-0000-7000-8000-000000000001', provider: 'antigravity', dir: 'C:\\synthetic', name: 'Saved native context' };
  let enterHistory, finishHistory, finishRefresh;
  const historyEntered = new Promise(resolve => { enterHistory = resolve; });
  const historyPending = new Promise(resolve => { finishHistory = resolve; });
  const refreshPending = new Promise(resolve => { finishRefresh = resolve; });
  const opened = [];
  let reads = 0;
  const f = makeFilterFixture({
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasHistory: true, newSessionRestorable: true }],
    GetOpenSessionRefs: async () => [{ id: native.id, provider: native.provider }],
    read: async ids => {
      reads++;
      if (reads === 1) { enterHistory(); await historyPending; }
      else await refreshPending;
      return { sessions: [native], succeededProviders: ids, warnings: [] };
    },
    StartSession: async (...args) => opened.push(args),
  });
  f.controller.start();
  const initializing = f.controller.initialize();
  await historyEntered;
  const refreshing = tickHistory(f);
  finishHistory();
  await initializing;
  finishRefresh();
  await refreshing;
  assert.deepEqual(opened, [[native.id, native.dir]]);
  assert.equal(f.state.terminals.has(native.id), true);
  assert.equal(f.statuses.some(status => /恢复失败/.test(status.message)), false);
  f.controller.stop();
});

test('startup restores its Antigravity snapshot when a filter change supersedes its UI request', async () => {
  const native = { id: 'antigravity:01900000-0000-7000-8000-000000000001', provider: 'antigravity', dir: 'C:\\synthetic', name: 'Saved native context' };
  let enterHistory, finishHistory;
  const entered = new Promise(resolve => { enterHistory = resolve; });
  const pending = new Promise(resolve => { finishHistory = resolve; });
  const opened = [];
  const f = makeFilterFixture({
    ListAgentProviders: async () => [{ id: 'claude', name: 'Claude' }, { id: 'antigravity', name: 'Antigravity', hasHistory: true }],
    GetOpenSessionRefs: async () => [{ id: native.id, provider: native.provider }],
    read: async (ids, call) => {
      if (call === 1) { enterHistory(); await pending; }
      return { sessions: call === 1 ? [native] : [], succeededProviders: ids, warnings: [] };
    },
    StartSession: async (...args) => opened.push(args),
  });
  const initializing = f.controller.initialize();
  await entered;
  await clickProvider(f.filterRoot, 'antigravity');
  finishHistory();
  await initializing;
  assert.deepEqual(opened, [[native.id, native.dir]]);
  assert.deepEqual([...f.state.selectedProviders], ['claude']);
  assert.equal(f.state.terminals.has(native.id), true);
  assert.ok(visibleIDs(f).includes(native.id));
  f.controller.handleAgentIdentities([{ provider: 'antigravity', runtimeToken: native.id, sessionId: native.id, name: 'Native updated title' }]);
  assert.equal(f.state.sessionNames.get(native.id), 'Native updated title');
  assert.equal(f.state.terminals.get(native.id).labelText, 'Native updated title');
  f.controller.closeRealSession(native.id);
  assert.equal(visibleIDs(f).includes(native.id), false);
  assert.equal(f.statuses.some(status => /恢复失败/.test(status.message)), false);
});

test('a late old startup cannot release a newer startup or consume its restore snapshot', async () => {
  for (const stop of [false, true]) {
    const native = { id: 'antigravity:01900000-0000-7000-8000-000000000001', provider: 'antigravity', dir: 'C:\\synthetic', name: 'Saved native context' };
    const entered = [], finish = [], opened = [];
    let notify;
    const f = makeFilterFixture({
      ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasHistory: true }],
      GetOpenSessionRefs: async () => [{ id: native.id, provider: native.provider }],
      read: async ids => {
        const pending = new Promise(resolve => { finish.push(resolve); });
        entered.push(true); notify?.();
        await pending;
        return { sessions: [native], succeededProviders: ids, warnings: [] };
      },
      StartSession: async (...args) => opened.push(args),
    });
    const waitForRead = async count => { while (entered.length < count) await new Promise(resolve => { notify = resolve; }); };
    f.controller.start();
    const old = f.controller.initialize();
    await waitForRead(1);
    if (stop) { f.controller.stop(); f.controller.start(); }
    const fresh = f.controller.initialize();
    await waitForRead(2);
    finish[0]();
    await old;
    await tickHistory(f);
    const readsBeforeFinish = entered.length;
    // A broken owner may start an extra request; release it for clean teardown.
    finish[2]?.();
    finish[1]();
    await fresh;
    assert.equal(readsBeforeFinish, 2, 'old finally released the new initialization guard');
    assert.deepEqual(opened, [[native.id, native.dir]], 'only the current startup restores once');
    assert.equal(f.state.terminals.has(native.id), true);
    assert.equal(f.statuses.some(status => /恢复失败/.test(status.message)), false);
  }
});

test('startup distinguishes unavailable Antigravity history from a genuinely missing ID', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000001';
  let starts = 0;
  const f = makeFilterFixture({
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasHistory: true }],
    GetOpenSessionRefs: async () => [{ id: key, provider: 'antigravity' }],
    read: async () => ({ sessions: [], succeededProviders: [], warnings: ['ACP unavailable'] }),
    StartSession: async () => { starts++; }, StartNewAgent: async () => { starts++; },
  });
  await f.controller.initialize();
  assert.equal(starts, 0);
  assert.ok(f.statuses.some(status => /恢复失败.*读取.*历史失败/.test(status.message)));
  assert.equal(f.statuses.some(status => /原生历史未返回/.test(status.message)), false);
});

test('startup reports a missing saved Antigravity conversation without silently creating one', async () => {
  const key = 'antigravity:01900000-0000-7000-8000-000000000001';
  let starts = 0;
  const f = makeFixture({
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasHistory: true, newSessionRestorable: true }],
    GetOpenSessionRefs: async () => [{ id: key, provider: 'antigravity' }],
    StartSession: async () => { starts++; }, StartNewAgent: async () => { starts++; },
  });
  await f.controller.initialize();
  assert.equal(starts, 0);
  assert.ok(f.statuses.some(status => /恢复失败.*原生历史未返回/.test(status.message)));
});

test('closing Antigravity while native preflight is pending cannot revive the tab', async () => {
  let resolveStart;
  const killed = [];
  const native = { id: 'antigravity:01900000-0000-7000-8000-000000000001', provider: 'antigravity', name: 'Saved', dir: 'C:\\synthetic' };
  const f = makeFixture({ StartSession: () => new Promise(resolve => { resolveStart = resolve; }), TermKill: token => killed.push(token) });
  const opening = f.controller.openFromList(native);
  f.controller.closeRealSession(native.id);
  resolveStart();
  assert.equal(await opening, false);
  assert.equal(f.state.terminals.has(native.id), false);
  assert.deepEqual(killed, [native.id]);
  assert.equal(f.statuses.some(item => /等待原生会话确认/.test(item.message)), false);
});

test('failed old Antigravity open cannot dispose a replacement tab with the same native key', async () => {
  const starts = [];
  const native = { id: 'antigravity:01900000-0000-7000-8000-000000000001', provider: 'antigravity', name: 'Saved', dir: 'C:\\synthetic' };
  const f = makeFixture({ StartSession: () => new Promise((resolve, reject) => starts.push({ resolve, reject })) });
  const first = f.controller.openFromList(native);
  f.controller.closeRealSession(native.id);
  const second = f.controller.openFromList(native);
  const replacement = f.state.terminals.get(native.id);
  starts[0].reject(new Error('old canceled request'));
  assert.equal(await first, false);
  assert.equal(f.state.terminals.get(native.id), replacement);
  starts[1].resolve();
  assert.equal(await second, true);
});

test('Codex temporary terminals remain visible without adopting new history', async () => {
  const calls = [];
  const f = makeFixture({ListAgentProviders: async () => filterAgents, StartNewAgent: async (provider, dir) => {
    calls.push([provider, dir]); return 'new-codex-1';
  } });
  await f.controller.initialize();
  await f.controller.startNew('C:/work', 'codex');
  assert.deepEqual(calls, [['codex', 'C:/work']]);
  assert.equal(f.state.terminals.get('new-codex-1').provider, 'codex');
  assert.equal(f.state.pendingNew[0].provider, 'codex');
  const row = f.listRoot.children[0].children[1].children[0];
  assert.equal(row.dataset.id, 'new-codex-1');
  f.backend.ListSessions = async () => [{ id: 'codex:real', provider: 'codex', dir: 'C:/work', name: 'Native history' }];
  await f.controller.loadSessions();
  assert.equal(f.state.sessionNames.get('codex:real'), 'Native history');
  assert.equal(f.state.newToReal.has('new-codex-1'), false);
  assert.equal(f.adoptionCalls.length, 0);
  assert.equal(f.state.pendingNew.length, 1);
  f.controller.handleTerminalExit('new-codex-1');
  assert.equal(f.state.pendingNew.length, 0);
});

test('project plus offers registered agents and routes Codex to its backend', async () => {
  const calls = [];
  const f = makeFixture({
    projectResults: [['C:/work']],
    ListAgentProviders: async () => [
      { id: 'claude', name: 'Claude', hasUsage: true, hasStatus: true },
      { id: 'codex', name: 'Codex', hasUsage: false, hasStatus: false },
    ],
    StartNewAgent: async (provider, dir) => { calls.push([provider, dir]); return 'new-codex-menu'; },
  });
  await f.controller.initialize();
  const plus = f.listRoot.children[0].children[0].children.find((node) => node.className === 'plus');
  plus.click();
  const menu = f.documentRef.body.children.find((node) => node.id === 'agent-ring');
  const choices = menu.children.filter((node) => node.dataset.provider);
  assert.deepEqual(choices.map((node) => node.dataset.provider), ['claude', 'codex']);
  await choices[1].click();
  assert.deepEqual(calls, [['codex', 'C:/work']]);
});

test('opened Codex and AG session menus keep review actions without a standalone file sender', async () => {
  for (const provider of ['codex', 'antigravity']) {
    const reviews=[];
    const f=makeFixture({projectResults: [['work']], ListAgentProviders: async () => [{id: provider, name: provider}],
      onReview:target=>reviews.push(target.id),onFileInstruction:()=>assert.fail('standalone sender must not open')});
    await f.controller.initialize();
    const target={...session(provider+':existing'),provider};
    f.state.terminals.set(target.id,{token:target.id,provider,exited:false});
    await publishHistory(f, [target]);
    const row=f.listRoot.children[0].children[1].children[0];
    row.listeners.get('contextmenu')({clientX:12,clientY:34,preventDefault(){}});
    const menu=f.documentRef.body.children.find(node=>node.id==='ctx-menu');
    assert.deepEqual(menu.children.map(node=>node.textContent),['审核…','重命名…','归档（不再显示）']);
    await menu.children[0].click();assert.deepEqual(reviews,[target.id]);
  }
});

test('rendering a session list invokes the single project prefetch entry point', async () => {
  const fixture = makeFixture();
  fixture.state.projects = ['work', 'other'];
  const sessions = [session('one', 'work'), session('two', 'other')];
  await publishHistory(fixture, sessions);
  assert.deepEqual(fixture.projectCalls, [sessions]);
});

test('directory context menu calls the backend to open the project folder', async () => {
  const dir = 'C:\\work\\open-me';
  const fixture = makeFixture({ projectResults: [[dir]], listResults: [[]] });

  await fixture.controller.initialize();

  const head = fixture.listRoot.children[0].children[0];
  const event = {
    clientX: 12,
    clientY: 34,
    preventDefault() { this.prevented = true; },
  };
  head.listeners.get('contextmenu')(event);
  const menu = fixture.documentRef.body.children.find((node) => node.id === 'ctx-menu');

  assert.equal(event.prevented, true);
  assert.equal(menu.children.length, 3);
  assert.equal(menu.children[1].textContent, '打开文件夹');
  assert.equal(menu.children[2].textContent, '移除项目');
  await menu.children[1].click();
  assert.deepEqual(fixture.folderCalls, [dir]);
});

test('an unimported live session directory can be favorited without importing it', async () => {
  const dir = 'C:\\work\\session-only';
  const fixture = makeFixture({
    projectResults: [[]],
    GetOpenSessions: async () => ['one'],
    listResults: [[session('one', dir)]],
    favoriteResults: [[]],
  });

  await fixture.controller.initialize();

  const head = fixture.listRoot.children[0].children[0];
  head.listeners.get('contextmenu')({
    clientX: 12,
    clientY: 34,
    preventDefault() {},
  });
  const menu = fixture.documentRef.body.children.find((node) => node.id === 'ctx-menu');

  assert.equal(menu.children[0].textContent, '添加收藏');
  await menu.children[0].click();

  assert.deepEqual(fixture.favoriteCalls, [[dir, true]]);
  assert.deepEqual(fixture.state.projectFavorites, [dir]);
  const groups = fixture.listRoot.children.filter((node) => node.className === 'group');
  assert.equal(groups[0].children[0].children[0].classList.contains('favorite'), true);
});

test('failed directory favorite writes leave the group unchanged', async () => {
  const dir = 'C:\\work\\favorite-failure';
  const fixture = makeFixture({
    projectResults: [[]],
    GetOpenSessions: async () => ['one'],
    listResults: [[session('one', dir)]],
    favoriteResults: [[]],
    SetProjectFavorite: async () => { throw new Error('disk full'); },
  });

  await fixture.controller.initialize();
  const head = fixture.listRoot.children[0].children[0];
  head.listeners.get('contextmenu')({ clientX: 12, clientY: 34, preventDefault() {} });
  const menu = fixture.documentRef.body.children.find((node) => node.id === 'ctx-menu');

  await menu.children[0].click();

  assert.deepEqual(fixture.state.projectFavorites, []);
  assert.equal(fixture.listRoot.children[0].children[0].children[0].classList.contains('favorite'), false);
  assert.match(fixture.statuses.at(-1).message, /添加收藏失败/);
});

test('adding a project favorite pins its group and updates the folder icon', async () => {
  const favorite = 'C:\\work\\favorite';
  const regular = 'C:\\work\\regular';
  const fixture = makeFixture({
    projectResults: [[regular, favorite]],
    listResults: [[]],
    favoriteResults: [[]],
  });

  await fixture.controller.initialize();

  const regularHead = fixture.listRoot.children[0].children[0];
  regularHead.listeners.get('contextmenu')({
    clientX: 12,
    clientY: 34,
    preventDefault() { this.prevented = true; },
  });
  const menu = fixture.documentRef.body.children.find((node) => node.id === 'ctx-menu');

  assert.equal(menu.children[0].textContent, '添加收藏');
  await menu.children[0].click();

  assert.deepEqual(fixture.favoriteCalls, [[regular, true]]);
  assert.deepEqual(fixture.state.projectFavorites, [regular]);
  const groups = fixture.listRoot.children.filter((node) => node.className === 'group');
  const favoriteGroup = groups[0];
  assert.equal(favoriteGroup.children[0].dataset.dir, regular.toLowerCase().replaceAll('\\', '/'));
  assert.equal(favoriteGroup.children[0].children[0].classList.contains('favorite'), true);
});

test('a favorited project offers remove favorite and restores normal ordering', async () => {
  const favorite = 'C:\\work\\favorite';
  const regular = 'C:\\work\\regular';
  const fixture = makeFixture({
    projectResults: [[regular, favorite]],
    listResults: [[]],
    favoriteResults: [[favorite]],
  });

  await fixture.controller.initialize();

  const favoriteHead = fixture.listRoot.children[0].children[0];
  favoriteHead.listeners.get('contextmenu')({
    clientX: 12,
    clientY: 34,
    preventDefault() {},
  });
  const menu = fixture.documentRef.body.children.find((node) => node.id === 'ctx-menu');

  assert.equal(menu.children[0].textContent, '取消收藏');
  await menu.children[0].click();

  assert.deepEqual(fixture.favoriteCalls, [[favorite, false]]);
  assert.deepEqual(fixture.state.projectFavorites, []);
  const groups = fixture.listRoot.children.filter((node) => node.className === 'group');
  assert.equal(groups[0].children[0].children[1].textContent, 'regular');
  assert.equal(groups[1].children[0].children[1].textContent, 'favorite');
});

test('cancelled project chooser does not call AddProject', async () => {
  const fixture = makeFixture({ chosenDir: '' });

  await fixture.addProjectButton.click();

  assert.equal(fixture.chooserCalls.length, 1);
  assert.deepEqual(fixture.projectAddCalls, []);
});

test('project load failure reports status but still loads sessions and open sessions', async () => {
  const fixture = makeFixture({ ListProjects: async () => { throw new Error('projects offline'); } });

  await fixture.controller.initialize();

  assert.equal(fixture.listCalls.length, 1);
  assert.equal(fixture.openCalls.length, 1);
  assert.match(fixture.statuses[0].message, /项目/);
});

test('adding a chosen project refreshes session-list with an empty directory group', async () => {
  const dir = 'C:\\work\\chosen';
  const fixture = makeFixture({ chosenDir: dir, projectResults: [[], [dir]], listResults: [[]] });

  await fixture.controller.initialize();
  await fixture.addProjectButton.click();

  assert.equal(fixture.addProjectButton.listenerCounts.get('click'), 1);
  assert.equal(fixture.chooserCalls.length, 1);
  assert.deepEqual(fixture.projectAddCalls, [dir]);
  assert.deepEqual(fixture.state.projects, [dir]);
  const groups = fixture.listRoot.children.filter((node) => node.className === 'group');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].children[0].className, 'group-head');
  assert.equal(groups[0].children[1].className, 'group-body');
  assert.equal(groups[0].children[1].children.length, 0);
  assert.equal(groups[0].children[0].children.find((child) => child.className === 'plus').className, 'plus');
});

test('initialize renders a saved project as an empty session-list group', async () => {
  const dir = 'C:\\work\\startup';
  const fixture = makeFixture({ projectResults: [[dir]], listResults: [[]] });

  await fixture.controller.initialize();

  const groups = fixture.listRoot.children.filter((node) => node.className === 'group');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].children[0].className, 'group-head');
  assert.equal(groups[0].children[1].className, 'group-body');
  assert.equal(groups[0].children[1].children.length, 0);
});

test('saved project group plus start failure leaves pending sessions empty', async () => {
  const dir = 'C:\\missing\\later';
  const fixture = makeFixture({
    projectResults: [[dir]],
    listResults: [[]],
    StartNew: async () => { throw new Error('start failed'); },
  });

  await fixture.controller.initialize();
  const groups = fixture.listRoot.children.filter((node) => node.className === 'group');
  await groups[0].children[0].children.find((child) => child.className === 'plus').click();

  assert.deepEqual(fixture.state.pendingNew, []);
  assert.match(fixture.statuses.at(-1).message, /新建失败/);
});

test('session restoration uses the session directory instead of the project list', async () => {
  const projectDir = 'C:\\configured\\project';
  const sessionDir = 'C:\\actual\\session-dir';
  const started = [];
  const fixture = makeFixture({
    projectResults: [[projectDir]],
    listResults: [[session('real', sessionDir)]],
    GetOpenSessions: async () => ['real'],
    StartSession: async (id, dir) => { started.push([id, dir]); },
  });

  await fixture.controller.initialize();

  assert.deepEqual(started, [['real', sessionDir]]);
});

test('openFromList activates existing, preserves exited on reopen failure, cleans failed fresh starts, and rebuilds exited on success', async () => {
  const fixture = makeFixture({ StartSession: async (id) => {
    if (id === 'bad' || id === 'fresh-bad') throw new Error('failed');
  } });
  fixture.state.unreadSessions.add('running');
  fixture.terminalController.openTab('running', 'Running');
  await fixture.controller.openFromList(session('running'));
  assert.deepEqual(fixture.terminalController.activations, ['running']);
  assert.equal(fixture.state.terminals.get('running').dir, 'work');
  assert.equal(fixture.state.unreadSessions.has('running'), false);

  // Reopen failure on an exited terminal must preserve its last screen.
  const exited = fixture.terminalController.openTab('bad', 'Bad');
  exited.exited = true;
  assert.equal(await fixture.controller.openFromList(session('bad')), false);
  assert.equal(fixture.state.terminals.get('bad'), exited);
  assert.deepEqual(fixture.terminalController.disposed, []);

  // Failed fresh start still cleans up its tentative tab.
  assert.equal(await fixture.controller.openFromList(session('fresh-bad')), false);
  assert.equal(fixture.state.terminals.has('fresh-bad'), false);
  assert.deepEqual(fixture.terminalController.disposed, ['fresh-bad']);

  // Successful reopen of an exited terminal replaces it with a fresh live session.
  const exitedGood = fixture.terminalController.openTab('good', 'Good');
  exitedGood.exited = true;
  assert.equal(await fixture.controller.openFromList(session('good')), true);
  assert.notEqual(fixture.state.terminals.get('good'), exitedGood);
  assert.equal(fixture.state.terminals.get('good').exited, false);
  assert.equal(fixture.state.terminals.get('good').dir, 'work');
  assert.deepEqual(fixture.terminalController.disposed, ['fresh-bad', 'good']);
});

test('pane-aware opening assigns sessions without using the legacy single-terminal activation', async () => {
  const calls = [];
  const paneController = {
    showSession: (token, options) => { calls.push(['show', token, options]); return true; },
    getVisiblePaneIds: () => ['pane-0', 'pane-1'],
    focusFirstAssigned: () => calls.push(['focus-first']),
    setSessionOptions: () => {},
  };
  const fixture = makeFixture({
    paneController,
    listResults: [[session('one'), session('two')]],
    GetOpenSessions: async () => ['one', 'two'],
  });

  await fixture.controller.initialize();

  assert.deepEqual(fixture.terminalController.activations, []);
  assert.deepEqual(calls, [
    ['show', 'one', { paneId: 'pane-0', focus: false }],
    ['focus-first'],
    ['show', 'two', { paneId: 'pane-1', focus: false }],
  ]);
});

test('pane-aware restoration uses the layout-specific four-pane fill order', async () => {
  const calls = [];
  const paneController = {
    showSession: (token, options) => { calls.push(['show', token, options]); return true; },
    getVisiblePaneIds: () => ['pane-0', 'pane-1', 'pane-2', 'pane-3'],
    getPaneFillOrder: () => ['pane-0', 'pane-2', 'pane-1', 'pane-3'],
    focusFirstAssigned: () => calls.push(['focus-first']),
    setSessionOptions: () => {},
  };
  const fixture = makeFixture({
    paneController,
    listResults: [[session('one'), session('two'), session('three'), session('four')]],
    GetOpenSessions: async () => ['one', 'two', 'three', 'four'],
  });

  await fixture.controller.initialize();

  assert.deepEqual(calls, [
    ['show', 'one', { paneId: 'pane-0', focus: false }],
    ['focus-first'],
    ['show', 'two', { paneId: 'pane-2', focus: false }],
    ['show', 'three', { paneId: 'pane-1', focus: false }],
    ['show', 'four', { paneId: 'pane-3', focus: false }],
  ]);
});

test('pane-aware restoration does not replace earlier sessions when more are open than panes', async () => {
  const calls = [];
  const starts = [];
  const paneController = {
    showSession: (token, options) => { calls.push(['show', token, options]); return true; },
    getVisiblePaneIds: () => ['pane-0', 'pane-1'],
    focusFirstAssigned: () => calls.push(['focus-first']),
    setSessionOptions: () => {},
  };
  const fixture = makeFixture({
    paneController,
    listResults: [[session('one'), session('two'), session('three')]],
    StartSession: async (...args) => { starts.push(args); },
    GetOpenSessions: async () => ['one', 'two', 'three'],
  });

  await fixture.controller.initialize();

  assert.deepEqual(calls, [
    ['show', 'one', { paneId: 'pane-0', focus: false }],
    ['focus-first'],
    ['show', 'two', { paneId: 'pane-1', focus: false }],
  ]);
  assert.deepEqual(starts, [['one', 'work'], ['two', 'work'], ['three', 'work']]);
});

test('async session opening keeps the pane chosen before backend startup', async () => {
  const calls = [];
  let targetPane = 'pane-0';
  let resolveStart;
  const paneController = {
    getTargetPaneId: () => targetPane,
    showSession: (token, options) => { calls.push([token, options]); return true; },
    setSessionOptions: () => {},
  };
  const fixture = makeFixture({
    paneController,
    StartSession: () => new Promise((resolve) => { resolveStart = resolve; }),
  });

  const pending = fixture.controller.openFromList(session('async'));
  targetPane = 'pane-1';
  resolveStart();
  await pending;

  assert.deepEqual(calls, [['async', { paneId: 'pane-0' }]]);
});

test('async new session opening keeps the pane chosen before backend startup', async () => {
  const calls = [];
  let targetPane = 'pane-0';
  let resolveStart;
  const paneController = {
    getTargetPaneId: () => targetPane,
    showSession: (token, options) => { calls.push([token, options]); return true; },
    setSessionOptions: () => {},
  };
  const fixture = makeFixture({
    paneController,
    StartNew: () => new Promise((resolve) => { resolveStart = () => resolve('async-new'); }),
  });

  const pending = fixture.controller.startNew('work');
  targetPane = 'pane-1';
  resolveStart();
  await pending;

  assert.deepEqual(calls, [['async-new', { paneId: 'pane-0' }]]);
});

test('pane-aware new sessions are shown in the pane layer after backend startup', async () => {
  const calls = [];
  const paneController = {
    showSession: (token, options) => { calls.push([token, options]); return true; },
    setSessionOptions: () => {},
  };
  const fixture = makeFixture({ paneController, StartNew: async () => 'new-pane' });

  await fixture.controller.startNew('work');

  assert.deepEqual(calls, [['new-pane', {}]]);
  assert.deepEqual(fixture.terminalController.activations, []);
});

test('startNew only records pending state after successful backend start', async () => {
  const failed = makeFixture({ StartNew: async () => { throw new Error('failed'); } });
  await failed.controller.startNew('work');
  assert.deepEqual(failed.state.pendingNew, []);

  const created = makeFixture({ StartNew: async () => 'new-success' });
  await created.controller.startNew('work');
  assert.deepEqual(created.state.pendingNew, [{ token: 'new-success', dir: 'work', provider: 'claude', name: '新会话 1 · work', updatedAtMs: 0 }]);
  assert.equal(created.state.terminals.get('new-success').dir, 'work');
  assert.deepEqual(created.terminalController.activations, ['new-success']);
});

test('controller stop invalidates an in-flight history adoption before restarting', async () => {
  let resolveAdoption, enteredAdoption;
  const entered = new Promise(resolve => { enteredAdoption = resolve; });
  const pending = new Promise(resolve => { resolveAdoption = resolve; });
  const old = session('old', 'work', 'Old');
  const real = session('real-stop', 'work', 'Stop');
  const calls = [];
  const fixture = makeFixture({
    listResults: [[old], [old, real]],
    AdoptSession: (token, id) => { calls.push([token, id]); enteredAdoption(); return pending; },
  });
  fixture.controller.start();
  await fixture.controller.loadSessions();
  fixture.state.pendingNew.push({ token: 'new-stop', dir: 'work' });
  fixture.terminalController.openTab('new-stop', '新会话');
  const pairing = fixture.controller.loadSessions();
  await entered;
  fixture.controller.stop();
  resolveAdoption();
  await pairing;

  fixture.controller.start();
  await fixture.controller.loadSessions();
  assert.deepEqual(calls, [['new-stop', 'real-stop']]);
  fixture.controller.stop();
});

test('full refresh pairs pending sessions before replacing the loaded snapshot', async () => {
  const old = session('old', 'work', 'Old');
  const real = session('real', 'work', 'Real name');
  const fixture = makeFixture({ listResults: [[old], [old, real]] });
  await fixture.controller.loadSessions();
  fixture.state.activeToken = 'new-1';
  fixture.state.pendingNew.push({ token: 'new-1', dir: 'work' });
  fixture.terminalController.openTab('new-1', '新会话 1');

  await fixture.controller.loadSessions();

  assert.equal(fixture.state.realToNew.get('real'), 'new-1');
  assert.equal(fixture.state.newToReal.get('new-1'), 'real');
  assert.deepEqual(fixture.state.pendingNew, []);
  assert.equal(fixture.state.terminals.get('new-1').labelText, 'Real name');
  assert.deepEqual(fixture.adoptionCalls, [['new-1', 'real']]);
});

test('rename updates the mapped temporary terminal label', async () => {
  const fixture = makeFixture();
  fixture.state.realToNew.set('real', 'new-real');
  fixture.state.newToReal.set('new-real', 'real');
  fixture.terminalController.openTab('new-real', 'Old');
  await fixture.controller.renameSession(session('real', 'work', 'Old'));
  assert.equal(fixture.state.terminals.get('new-real').labelText, 'Renamed');
});

test('native rename rejects blank names and preserves UI after native failure', async () => {
  let calls = 0;
  const blank = makeFixture({ prompt: () => '   ', RenameSession: async () => { calls++; } });
  await blank.controller.renameSession(session('real', 'work', 'Old'));
  assert.equal(calls, 0);
  assert.equal(blank.statuses.at(-1).message, '会话名称不能为空');
  const failed = makeFixture({ RenameSession: async () => { throw new Error('native denied'); } });
  failed.terminalController.openTab('real', 'Old');
  await failed.controller.renameSession(session('real', 'work', 'Old'));
  assert.equal(failed.state.terminals.get('real').labelText, 'Old');
  assert.equal(failed.state.sessionNames.has('real'), false);
  assert.equal(failed.listCalls.length, 0);
  assert.match(failed.statuses.at(-1).message, /native denied/);
});

test('Codex native rename uses the provider key and refreshes authoritative names', async () => {
  const key = 'codex:01900000-0000-7000-8000-000000000001';
  const title = '中文 "名字" C:\\work & $(literal)';
  const calls = [];
  const fixture = makeFixture({
    prompt: (message) => { assert.match(message, /原生/); return ' ' + title + ' '; },
    RenameSession: async (...args) => { calls.push(args); },
    listResults: [[{ ...session(key, 'work', title), provider: 'codex' }]],
  });
  fixture.terminalController.openTab(key, 'Old');
  await fixture.controller.renameSession({ ...session(key, 'work', 'Old'), provider: 'codex' });
  assert.deepEqual(calls, [[key, title]]);
  assert.equal(fixture.state.terminals.get(key).labelText, title);
  assert.equal(fixture.state.sessionNames.get(key), title);
  assert.equal(fixture.listCalls.length, 1);
});

test('successful native rename preserves its name and warns when history refresh fails', async () => {
  let calls = 0;
  const fixture = makeFixture({
    RenameSession: async () => { calls++; },
    listResults: [new Error('history unavailable')],
  });
  fixture.terminalController.openTab('real', 'Old');
  await fixture.controller.renameSession(session('real', 'work', 'Old'));
  assert.equal(calls, 1);
  assert.equal(fixture.state.terminals.get('real').labelText, 'Renamed');
  assert.equal(fixture.state.sessionNames.get('real'), 'Renamed');
  assert.equal(fixture.statuses.at(-1).kind, 'warn');
  assert.match(fixture.statuses.at(-1).message, /原生重命名成功.*列表刷新失败/);
});

test('closing mapped real id marks real closed before closing mapped token', () => {
  const fixture = makeFixture();
  fixture.state.realToNew.set('real', 'new-real');
  fixture.state.newToReal.set('new-real', 'real');
  fixture.terminalController.closeChecks = (token) => {
    assert.equal(token, 'new-real');
    assert.equal(fixture.state.closedTokens.has('real'), true);
  };
  fixture.controller.closeRealSession('real');
  assert.deepEqual(fixture.terminalController.closed, ['new-real']);
});

test('periodic refresh skips unchanged signatures, guards reentry, and recovers after failure', async () => {
  let resolveList;
  const first = [session('a')];
  const fixture = makeFixture({ listResults: [first, first, [session('a', 'work', 'Changed')], new Error('offline'), [session('b')]] });
  fixture.controller.start();
  await fixture.controller.initialize();
  const firstRender = fixture.renderCount;
  await tickHistory(fixture);
  assert.equal(fixture.renderCount, firstRender);

  const pending = new Promise((resolve) => { resolveList = resolve; });
  const concurrent = makeFixture();
  concurrent.controller.start();
  await concurrent.controller.initialize();
  const initialCalls = concurrent.listCalls.length;
  const initialRenders = concurrent.renderCount;
  concurrent.backend.ListSessions = async () => { concurrent.listCalls.push(true); return pending; };
  const firstRequest = tickHistory(concurrent);
  const secondRequest = tickHistory(concurrent);
  assert.equal(concurrent.listCalls.length - initialCalls, 1);
  resolveList([]);
  await Promise.all([firstRequest, secondRequest]);
  assert.equal(concurrent.listCalls.length - initialCalls, 1);
  assert.equal(concurrent.renderCount, initialRenders);

  await tickHistory(fixture);
  assert.ok(fixture.renderCount > firstRender);
  await tickHistory(fixture);
  assert.equal(fixture.historyNotice.hidden, false);
  assert.match(fixture.historyNotice.children[0].textContent, /offline/);
  await tickHistory(fixture);
  assert.equal(fixture.historyNotice.hidden, true);
  assert.ok(fixture.state.sessionNames.has('b'));
  fixture.controller.stop();concurrent.controller.stop();
});

test('start is idempotent and stop clears one five-second timer', () => {
  const fixture = makeFixture();
  fixture.controller.start();
  fixture.controller.start();
  assert.deepEqual(fixture.intervals.map((timer) => timer.delay), [5000]);
  fixture.controller.stop();
  fixture.controller.stop();
  assert.equal(fixture.cleared.length, 1);
});

test('initialize continues restoring later open sessions after one failure', async () => {
  const started = [];
  const fixture = makeFixture({
    listResults: [[session('one'), session('two')]],
    GetOpenSessions: async () => ['missing', 'one', 'two'],
    StartSession: async (id) => {
      started.push(id);
      if (id === 'one') throw new Error('failed');
    },
  });
  await fixture.controller.initialize();
  assert.deepEqual(started, ['one', 'two']);
});


test('background restoration preserves panes and focus used while its backend is pending', async () => {
  let enteredStart, finishStart;
  const entered = new Promise(resolve => { enteredStart = resolve; });
  const pending = new Promise(resolve => { finishStart = resolve; });
  const shown = [];
  let focused = 0;
  const paneController = {
    getPaneFillOrder: () => ['pane-0', 'pane-1'],
    showSession: (token, options) => { shown.push([token, options]); return true; },
    focusFirstAssigned: () => { focused++; }, setSessionOptions() {}, refresh() {},
  };
  const f = makeFixture({ paneController, listResults: [[session('saved')]],
    GetOpenSessions: async () => ['saved'],
    StartSession: async () => { enteredStart(); await pending; },
  });
  const initializing = f.controller.initialize();
  await entered;
  f.terminalController.openTab('manual', 'Manual session');
  f.state.panes[0].token = 'manual';
  f.state.activeToken = 'manual';
  finishStart();
  await initializing;
  assert.deepEqual(shown, [['saved', { paneId: 'pane-1', focus: false }]]);
  assert.equal(focused, 0);
  assert.equal(f.state.activeToken, 'manual');
});


test('startup uses one backend-owned Antigravity batch and releases it after both restores', async () => {
  const rows = [1,2].map(n => ({ id: 'antigravity:01900000-0000-7000-8000-00000000000' + n,
    provider: 'antigravity', dir: 'C:\\synthetic', name: 'Saved ' + n }));
  const calls = [];
  const f = makeFilterFixture({
    ListAgentProviders: async () => [{ id: 'antigravity', name: 'Antigravity', hasHistory: true }],
    GetOpenSessionRefs: async () => rows.map(row => ({ id: row.id, provider: row.provider })),
    BeginSessionRestore: async provider => { calls.push(['begin',provider]); return { token: 'opaque', history: { sessions: rows, succeededProviders: [provider], warnings: [] } }; },
    RestoreSession: async (...args) => { calls.push(['restore',...args]); },
    EndSessionRestore: async token => { calls.push(['end',token]); },
    StartSession: async () => { throw new Error('startup must reuse its trusted batch'); },
  });
  await f.controller.initialize();
  assert.deepEqual(calls, [['begin','antigravity'], ['restore','opaque',rows[0].id], ['restore','opaque',rows[1].id], ['end','opaque']]);
  assert.equal(f.state.terminals.size,2);
  assert.deepEqual(f.queries,[],'startup must not read the same catalog through the ordinary API');
});


test('an unavailable Antigravity startup batch does not prevent Claude restoration', async () => {
  const opened=[];
  const f=makeFilterFixture({
    ListAgentProviders:async()=>[{id:'claude',name:'Claude'},{id:'antigravity',name:'Antigravity',hasHistory:true}],
    GetOpenSessionRefs:async()=>[{id:filterClaude.id,provider:'claude'},
      {id:'antigravity:01900000-0000-7000-8000-000000000001',provider:'antigravity'}],
    BeginSessionRestore:async()=>{throw new Error('agy unavailable');},
    read:async ids=>({sessions:[filterClaude],succeededProviders:ids,warnings:[]}),
    StartSession:async(...args)=>opened.push(args),
  });
  await f.controller.initialize();
  assert.deepEqual(opened,[[filterClaude.id,filterClaude.dir]]);
  assert.ok(f.statuses.some(s=>s.message.includes('agy unavailable')));
});

test('startup reads ordinary Antigravity history when there is no saved Antigravity session', async () => {
  let batches = 0;
  const f = makeFilterFixture({
    ListAgentProviders: async () => [...filterAgents, { id: 'antigravity', name: 'Antigravity' }],
    GetOpenSessionRefs: async () => [{ id: filterClaude.id, provider: 'claude' }],
    BeginSessionRestore: async () => {
      batches++;
      return { token: 'unused', history: { sessions: [], succeededProviders: ['antigravity'], warnings: [] } };
    },
  });
  await f.controller.initialize();
  assert.equal(batches, 0);
  assert.ok(f.queries.some(ids => ids.length === 1 && ids[0] === 'antigravity'));
  assert.ok(f.state.terminals.has(filterClaude.id));
});


test('closing a saved session before startup history completes prevents automatic reopening', async () => {
 let enter,finish;
 const entered=new Promise(resolve=>{enter=resolve;});
 const pending=new Promise(resolve=>{finish=resolve;});
 const opened=[];
 const f=makeFilterFixture({GetOpenSessionRefs:async()=>[{id:filterCodex.id,provider:'codex'}],
  read:async ids=>{enter();await pending;return {sessions:[filterCodex],succeededProviders:ids,warnings:[]};},
  StartSession:async id=>opened.push(id)});
 const initializing=f.controller.initialize();await entered;
 f.state.closedTokens.add(filterCodex.id);
 finish();await initializing;
 assert.deepEqual(opened,[]);
});


test('fast provider history and restoration complete while Antigravity history is pending', async () => {
 let finishAgy;
 const agyPending=new Promise(resolve=>{finishAgy=resolve;});
 const opened=[];
  const focused=[];
 const agy={id:'antigravity:01900000-0000-7000-8000-000000000001',provider:'antigravity',dir:'C:\\synthetic',name:'Agy'};
 const f=makeFilterFixture({
   paneController:{
    getPaneFillOrder:()=>['pane-0','pane-1'],
    showSession(token,{paneId}){ f.state.panes.find(pane=>pane.id===paneId).token=token; return true; },
    focusFirstAssigned(){ f.state.activeToken=f.state.panes.find(pane=>pane.token)?.token; focused.push(f.state.activeToken); },
    setSessionOptions(){},
   },
  ListAgentProviders:async()=>[{id:'claude',name:'Claude'},{id:'antigravity',name:'Antigravity',hasHistory:true}],
  GetOpenSessionRefs:async()=>[{id:filterClaude.id,provider:'claude'},{id:agy.id,provider:'antigravity'}],
  BeginSessionRestore:async()=>{await agyPending;return {token:'batch',history:{sessions:[agy],succeededProviders:['antigravity'],warnings:[]}};},
  read:async ids=>({sessions:[filterClaude],succeededProviders:ids,warnings:[]}),
  StartSession:async id=>opened.push(id),RestoreSession:async(_,id)=>opened.push(id),EndSessionRestore:async()=>{},
 });
 const initializing=f.controller.initialize();
 await new Promise(resolve=>setImmediate(resolve));
 const fastWasVisible=visibleIDs(f).includes(filterClaude.id);
 const fastWasOpened=opened.includes(filterClaude.id);
  const fastWasFocused=f.state.activeToken===filterClaude.id;
 finishAgy();await initializing;
 assert.equal(fastWasVisible,true,'fast history waited for the slow provider');
 assert.equal(fastWasOpened,true,'fast automatic restoration waited for the slow provider');
  assert.equal(fastWasFocused,true,'the first restored pane waited to receive focus');
  assert.deepEqual(focused,[filterClaude.id]);
 assert.deepEqual(opened,[filterClaude.id,agy.id]);
 assert.equal(f.state.terminals.size,2);
});

test('background restore leaves focus in an input the user chose while waiting', async () => {
  let entered, finish;
  const launching = new Promise(resolve => { entered = resolve; });
  const pending = new Promise(resolve => { finish = resolve; });
  let focused = 0;
  const f = makeFixture({
    paneController: {
      getPaneFillOrder: () => ['pane-0'],
      showSession: () => true,
      focusFirstAssigned: () => { focused++; },
      setSessionOptions() {},
    },
    listResults: [[session('saved')]],
    GetOpenSessions: async () => ['saved'],
    StartSession: async () => { entered(); await pending; },
  });
  const initializing = f.controller.initialize();
  await launching;
  f.documentRef.activeElement = f.searchInput;
  finish();
  await initializing;
  assert.equal(focused, 0);
  assert.equal(f.documentRef.activeElement, f.searchInput);
});


test('progressive history preserves a fast update and cached rows when another source fails', async () => {
 let failSlow;
 let second=false;
 const pending=new Promise(resolve=>{failSlow=resolve;});
 const f=makeFilterFixture({BeginSessionRestore:async()=>{throw new Error('not requested');},
  read:async ids=>{
   const id=ids[0];
   if(second && id==='codex'){await pending;return {sessions:[],succeededProviders:[],warnings:['codex offline']};}
   const row=id==='claude'?{...filterClaude,name:second?'Updated Claude':filterClaude.name}:filterCodex;
   return {sessions:[row],succeededProviders:ids,warnings:[]};
  }});
 await f.controller.initialize();second=true;
 const loading=f.controller.loadSessions();
 await new Promise(resolve=>setImmediate(resolve));
 const earlyName=f.state.sessionNames.get(filterClaude.id);
 failSlow();await loading;
 assert.equal(earlyName,'Updated Claude');
 assert.equal(f.state.sessionNames.get(filterClaude.id),'Updated Claude');
 assert.ok(visibleIDs(f).includes(filterCodex.id));
 assert.ok(f.statuses.some(s=>s.message.includes('codex offline')));
});

test('history refresh scoped to one source preserves the other source warning and snapshot', async () => {
  let claudeOffline = false;
  const fixture = makeFilterFixture({
    BeginSessionRestore: async () => { throw new Error('No restore expected'); },
    read: async ([id]) => claudeOffline && id === 'claude'
      ? { sessions: [], succeededProviders: [], warnings: ['Claude history offline'] }
      : { sessions: [id === 'claude' ? filterClaude : filterCodex], succeededProviders: [id], warnings: [] },
  });
  await fixture.controller.initialize();
  claudeOffline = true;
  await fixture.controller.loadSessions();
  const before = fixture.queries.length;
  assert.equal(await fixture.controller.loadSessions({ providerIDs: ['codex'] }), true);
  assert.deepEqual(fixture.queries.slice(before), [['codex']]);
  assert.match(fixture.historyNotice.children[0].textContent, /Claude history offline/);
  assert.ok(visibleIDs(fixture).includes(filterClaude.id));
});

test('source changes received during a refresh coalesce into a follow-up read', async () => {
  let enterRead, releaseRead;
  const entered = new Promise(resolve => { enterRead = resolve; });
  const pending = new Promise(resolve => { releaseRead = resolve; });
  let block = false;
  const fixture = makeFilterFixture({
    BeginSessionRestore: async () => { throw new Error('No restore expected'); },
    read: async ([id]) => {
      if (block && id === 'codex') {
        block = false;
        enterRead();
        await pending;
      }
      return { sessions: [id === 'claude' ? filterClaude : filterCodex], succeededProviders: [id], warnings: [] };
    },
  });
  fixture.controller.start();
  await fixture.controller.initialize();
  const before = fixture.queries.length;
  block = true;
  const running = tickHistory(fixture);
  await entered;
  const changes = [fixture.controller.requestHistoryRefresh(['codex']), fixture.controller.requestHistoryRefresh(['codex'])];
  releaseRead();
  await Promise.all([running, ...changes]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fixture.queries.slice(before), [['claude'], ['codex'], ['codex']]);
});

test('idle sources use common reconciliation and a pending Claude needs an earlier read', async () => {
  let now = 0;
  const antigravity = { ...session('antigravity:current'), provider: 'antigravity' };
  const fixture = makeFilterFixture({
    nowFn: () => now,
    ListAgentProviders: async () => [...filterAgents, { id: 'antigravity', name: 'Antigravity' }],
    BeginSessionRestore: async () => { throw new Error('No restore expected'); },
    read: async ([id]) => ({
      sessions: [filterClaude, filterCodex, antigravity].filter(row => row.provider === id),
      succeededProviders: [id],
      warnings: [],
    }),
  });
  fixture.controller.start();
  await fixture.controller.initialize();
  const tick = fixture.intervals.find(timer => timer.delay === 5000).callback;
  const queries = fixture.queries;
  queries.length = 0;

  now = 5000;
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(queries, []);

  await fixture.controller.startNew('work', 'claude');
  queries.length = 0;
  now = 10000;
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(queries, [['claude']]);

  queries.length = 0;
  now = 40000;
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(queries, [['antigravity'], ['claude'], ['codex']]);
  fixture.controller.stop();
});

test('window focus reconciles stale sources and releases its listener on stop', async () => {
  let now = 0;
  const fresh = [];
  const fixture = makeFilterFixture({
    nowFn: () => now,
    BeginSessionRestore: async () => { throw new Error('No restore expected'); },
    RefreshSessionsForProviders: async ids => {
      fresh.push(ids);
      return { sessions: [filterClaude, filterCodex].filter(row => ids.includes(row.provider)), succeededProviders: ids, warnings: [] };
    },
  });
  fixture.controller.start();
  await fixture.controller.initialize();

  now = 1000;
  fixture.windowListeners.get('focus')();
  assert.deepEqual(fresh, []);
  now = 10_000;
  fixture.windowListeners.get('focus')();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(fresh, [['claude'], ['codex']]);

  fixture.controller.stop();
  assert.equal(fixture.windowListeners.has('focus'), false);
});

test('history retry forces a new read only for the affected source', async () => {
  const fresh = [];
  const fixture = makeFilterFixture({
    BeginSessionRestore: async () => { throw new Error('No restore expected'); },
    read: async ([id]) => id === 'claude'
      ? { sessions: [filterClaude], succeededProviders: [id], warnings: [] }
      : { sessions: [], succeededProviders: [], warnings: ['Codex history offline'] },
    RefreshSessionsForProviders: async ids => {
      fresh.push(ids);
      return { sessions: [filterCodex], succeededProviders: ids, warnings: [] };
    },
  });
  await fixture.controller.initialize();
  assert.match(fixture.historyNotice.children[0].textContent, /Codex history offline/);
  await fixture.historyNotice.children[1].click();
  assert.deepEqual(fresh, [['codex']]);
  assert.equal(fixture.historyNotice.hidden, true);
  assert.ok(visibleIDs(fixture).includes(filterCodex.id));
});

test('an unchanged multi-provider poll shares archive data and skips sidebar and usage work', async () => {
  let now = 0;
  const agy = { ...session('antigravity:current'), provider: 'antigravity' };
  const archived = { ...session('antigravity:archived'), provider: 'antigravity' };
  const providers = [...filterAgents, { id: 'antigravity', name: 'Antigravity' }];
  let agyName = agy.name;
  let archiveReads = 0;
  const history = ids => ({
    sessions: [filterClaude, filterCodex, { ...agy, name: agyName }].filter(row => ids.includes(row.provider)),
    archivedSessions: ids.includes('antigravity') ? [archived] : [],
    succeededProviders: ids,
    warnings: [],
  });
  const f = makeFixture({
    nowFn: () => now,
    projectResults: [['work']],
    ListAgentProviders: async () => providers,
    GetOpenSessionRefs: async () => [],
    ListSessionsForProviders: async ids => history(ids),
    BeginSessionRestore: async id => ({ token: 'batch', history: history([id]) }),
    ListHiddenSessionsForProviders: async ids => {
      archiveReads++;
      return { sessions: [], succeededProviders: ids, warnings: [] };
    },
  });
  f.controller.start();
  await f.controller.initialize();
  assert.equal(f.hiddenCount.textContent, ' · 1');
  assert.equal(archiveReads, 0);
  const renders = f.renderCount;
  const prefetches = f.projectCalls.length;
  const tick = f.intervals.find(timer => timer.delay === 5000).callback;
  now += 30_000;
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.renderCount, renders);
  assert.equal(archiveReads, 0);
  assert.equal(f.projectCalls.length, prefetches);

  agyName = 'Updated Antigravity title';
  now += 30_000;
  tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.renderCount, renders + 1);
  assert.equal(f.state.sessionNames.get(agy.id), agyName);
  assert.equal(f.hiddenCount.textContent, ' · 1');
  assert.equal(archiveReads, 0);
  f.controller.stop();
});

test('progressive startup restores a filtered-out source without overwriting newer visible history', async () => {
 let finishAgy;
 const pending=new Promise(resolve=>{finishAgy=resolve;});
 const agy={id:'antigravity:01900000-0000-7000-8000-000000000001',provider:'antigravity',dir:'C:\\synthetic',name:'Agy'};
 let reads=0;const opened=[],ended=[];
 const f=makeFilterFixture({
  ListAgentProviders:async()=>[{id:'claude',name:'Claude'},{id:'antigravity',name:'Antigravity',hasHistory:true}],
  GetOpenSessionRefs:async()=>[{id:agy.id,provider:'antigravity'}],
  BeginSessionRestore:async()=>{await pending;return {token:'original',history:{sessions:[agy],succeededProviders:['antigravity'],warnings:[]}};},
  read:async ids=>{reads++;return {sessions:[{...filterClaude,name:reads>1?'Latest Claude':'Old Claude'}],succeededProviders:ids,warnings:[]};},
  RestoreSession:async(...args)=>opened.push(args),EndSessionRestore:async token=>ended.push(token),
 });
 const initializing=f.controller.initialize();
 await new Promise(resolve=>setImmediate(resolve));
 await clickProvider(f.filterRoot, 'antigravity');
 finishAgy();await initializing;
 assert.deepEqual(opened,[['original',agy.id]]);
 assert.deepEqual([...f.state.selectedProviders],['claude']);
 assert.equal(f.state.sessionNames.get(filterClaude.id),'Latest Claude');
 assert.ok(visibleIDs(f).includes(agy.id));
 assert.deepEqual(ended,['original']);
});

test('a startup batch returned after stop is released without restoring or painting late rows', async () => {
 let finish;
 const pending=new Promise(resolve=>{finish=resolve;});
 const ended=[],opened=[];
 const agy={id:'antigravity:01900000-0000-7000-8000-000000000001',provider:'antigravity',dir:'C:\\synthetic',name:'Agy'};
 const f=makeFilterFixture({
  ListAgentProviders:async()=>[{id:'antigravity',name:'Antigravity',hasHistory:true}],
  GetOpenSessionRefs:async()=>[{id:agy.id,provider:'antigravity'}],
  BeginSessionRestore:async()=>{await pending;return {token:'late',history:{sessions:[agy],succeededProviders:['antigravity'],warnings:[]}};},
  RestoreSession:async(...args)=>opened.push(args),EndSessionRestore:async token=>ended.push(token),
 });
 const initializing=f.controller.initialize();
 await new Promise(resolve=>setImmediate(resolve));
 const showedProgress=f.statuses.some(status=>status.message.includes('正在后台'));
 f.controller.stop();finish();await initializing;
 assert.equal(showedProgress,true);
 assert.deepEqual(opened,[]);assert.deepEqual(ended,['late']);assert.deepEqual(visibleIDs(f),[]);
});

test('opened Antigravity sessions and newer cross-provider history sort ahead of unopened Codex sessions', async () => {
 const dir='C:\\synthetic';
 const codexNewest={id:'codex:01900000-0000-7000-8000-000000000011',provider:'codex',dir,name:'Codex Newest',time:'12-14 11:00',updatedAtMs:4000};
 const codexOlder={id:'codex:01900000-0000-7000-8000-000000000012',provider:'codex',dir,name:'Codex Older',time:'12-14 10:00',updatedAtMs:2000};
 const agyOpen={id:'antigravity:01900000-0000-7000-8000-000000000021',provider:'antigravity',dir,name:'Agy Open',time:'12-14 09:00',updatedAtMs:1000};
 const agyClosedNewest={id:'antigravity:01900000-0000-7000-8000-000000000022',provider:'antigravity',dir,name:'Agy Closed Newest',time:'12-14 11:10',updatedAtMs:5000};
 const claudeArchived={id:'claude-archived',provider:'claude',dir,name:'Claude Archived',time:'12-14 08:00',updatedAtMs:1000};
 const agyArchived={id:'antigravity:01900000-0000-7000-8000-000000000023',provider:'antigravity',dir,name:'Agy Archived Newer',time:'12-14 11:20',updatedAtMs:6000};
 const byProvider={
  claude:{sessions:[],archivedSessions:[claudeArchived]},
  codex:{sessions:[codexNewest,codexOlder],archivedSessions:[]},
  antigravity:{sessions:[agyClosedNewest,agyOpen],archivedSessions:[agyArchived]},
 };
 const f=makeFilterFixture({
  ListProjects:async()=>[dir],
  nowFn:()=>9000,
  ListAgentProviders:async()=>[
   {id:'claude',name:'Claude',hasHistory:true},
   {id:'codex',name:'Codex',hasHistory:true},
   {id:'antigravity',name:'Antigravity',hasHistory:true},
  ],
  GetOpenSessionRefs:async()=>[{id:agyOpen.id,provider:'antigravity'}],
  BeginSessionRestore:async()=>({token:'restore-1',history:{sessions:byProvider.antigravity.sessions,archivedSessions:byProvider.antigravity.archivedSessions,succeededProviders:['antigravity'],warnings:[]}}),
  RestoreSession:async()=>{},
  EndSessionRestore:async()=>{},
  StartNewAgent:async()=>'new-antigravity-1',
  read:async ids=>({
   sessions:ids.flatMap(id=>byProvider[id]?.sessions||[]),
   archivedSessions:ids.flatMap(id=>byProvider[id]?.archivedSessions||[]),
   succeededProviders:ids,warnings:[],
  }),
 });
 await f.controller.initialize();
 assert.deepEqual(visibleIDs(f),[agyOpen.id,agyClosedNewest.id,codexNewest.id,codexOlder.id]);
 await f.controller.startNew(dir,'antigravity');
 assert.deepEqual(visibleIDs(f),['new-antigravity-1',agyOpen.id,agyClosedNewest.id,codexNewest.id,codexOlder.id]);
 f.hiddenButton.click();
 const archivedNames=f.hiddenPanel.children.map(row=>row.children[0].textContent);
 assert.deepEqual(archivedNames,['Agy Archived Newer','Claude Archived']);
});

test('non-favorited project with an opened Antigravity session ranks ahead of projects with only unopened Codex sessions while favorites stay pinned', async () => {
 const dirFav='C:\\work\\fav';
 const dirCodex='C:\\work\\codex-only';
 const dirAgy='C:\\work\\agy-open';
 const codexRow={id:'codex:01900000-0000-7000-8000-000000000031',provider:'codex',dir:dirCodex,name:'Codex Closed',updatedAtMs:9000};
 const agyRow={id:'antigravity:01900000-0000-7000-8000-000000000032',provider:'antigravity',dir:dirAgy,name:'Agy Open',updatedAtMs:1000};
 const favRow={id:'claude-fav',provider:'claude',dir:dirFav,name:'Fav Closed',updatedAtMs:500};
 const byProvider={claude:[favRow],codex:[codexRow],antigravity:[agyRow]};
 const f=makeFilterFixture({
  ListProjects:async()=>[dirCodex,dirAgy,dirFav],
  ListProjectFavorites:async()=>[dirFav],
  ListAgentProviders:async()=>[
   {id:'claude',name:'Claude',hasHistory:true},
   {id:'codex',name:'Codex',hasHistory:true},
   {id:'antigravity',name:'Antigravity',hasHistory:true},
  ],
  GetOpenSessionRefs:async()=>[{id:agyRow.id,provider:'antigravity'}],
  BeginSessionRestore:async()=>({token:'restore-2',history:{sessions:[agyRow],succeededProviders:['antigravity'],warnings:[]}}),
  RestoreSession:async()=>{},
  EndSessionRestore:async()=>{},
  read:async ids=>({sessions:ids.flatMap(id=>byProvider[id]||[]),succeededProviders:ids,warnings:[]}),
 });
 await f.controller.initialize();
 const groupDirs=f.listRoot.children.filter(node=>node.className==='group').map(node=>node.children[0].dataset.dir);
 assert.deepEqual(groupDirs,['c:/work/fav','c:/work/agy-open','c:/work/codex-only']);
});

test('new Claude sessions appear immediately as temporary sidebar cards and archive uses bottom-left copy with ok status', async () => {
  const confirms = [];
  const f = makeFilterFixture({
    nowFn: () => 5000,
    StartNew: async () => 'new-claude-1',
    confirm: (msg) => { confirms.push(msg); return true; },
    read: async (ids) => ({ sessions: [filterClaude], succeededProviders: ids, warnings: [] }),
  });
  await f.controller.initialize();
  await f.controller.startNew('work', 'claude');
  assert.deepEqual(visibleIDs(f), ['new-claude-1', filterClaude.id]);
  f.controller.closeRealSession('new-claude-1');
  assert.deepEqual(visibleIDs(f), [filterClaude.id]);

  await f.controller.openFromList(filterClaude);
  const row = f.listRoot.children[0].children[1].children[0];
  row.listeners.get('contextmenu')({ clientX: 20, clientY: 20, preventDefault() {} });
  const menu = f.documentRef.body.children.find(node => node.id === 'ctx-menu');
  const archiveItem = menu.children.find(node => node.textContent.includes('归档'));
  await archiveItem.click();
  assert.match(confirms[0], /左下角「归档」/);
  assert.match(confirms[0], /Claude/);
  assert.match(confirms[0], /关闭/);
  assert.equal(f.statuses.at(-1).kind, 'ok');
});

test('context menu renders button menuitems, clamps inside viewport, supports keyboard navigation and Escape restore', async () => {
  const docListeners = new Map();
  const f = makeFilterFixture({
    read: async (ids) => ({ sessions: [filterClaude], succeededProviders: ids, warnings: [] }),
  });
  f.documentRef.addEventListener = (name, fn) => {
    if (!docListeners.has(name)) docListeners.set(name, new Set());
    docListeners.get(name).add(fn);
  };
  f.documentRef.removeEventListener = (name, fn) => { docListeners.get(name)?.delete(fn); };
  await f.controller.initialize();
  const row = f.listRoot.children[0].children[1].children[0];
  let rowFocused = 0;
  row.focus = () => { rowFocused += 1; f.documentRef.activeElement = row; };
  row.focus();
  row.listeners.get('contextmenu')({ clientX: 980, clientY: 790, preventDefault() {} });
  const menu = f.documentRef.body.children.find(node => node.id === 'ctx-menu');
  assert.equal(menu.style.display, 'block');
  assert.ok(menu.children.every(item => item.type === 'button' && item.attributes.get('role') === 'menuitem'));
  assert.ok(parseInt(menu.style.left, 10) <= 1000 - 210 - 8);
  assert.ok(parseInt(menu.style.top, 10) <= 800 - 44 - 8);

  const focusedItems = [];
  for (const item of menu.children) item.focus = () => { focusedItems.push(item.textContent); f.documentRef.activeElement = item; };
  f.documentRef.activeElement = menu.children[0];
  for (const fn of docListeners.get('keydown') || []) fn({ key: 'ArrowDown', preventDefault() {}, stopPropagation() {} });
  assert.equal(focusedItems.at(-1), menu.children[1].textContent);

  for (const fn of docListeners.get('keydown') || []) fn({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(menu.style.display, 'none');
  assert.equal(rowFocused, 2);
});

function enableTreeQueries(root) {
  const all = (node) => [node, ...(node.children || []).flatMap(all)];
  const matches = (node, selector) => selector.split(/\s+/).every((part) => {
    const cls = part.startsWith('.') ? part.slice(1) : part;
    return part === '.group' ? true : (node.className || '').split(/\s+/).includes(cls) || node.classList?.contains(cls);
  });
  const wire = (node) => {
    node.querySelectorAll = (sel) => {
      const target = sel.trim().split(/\s+/).at(-1);
      const cls = target.startsWith('.') ? target.slice(1) : target;
      const found = all(node).slice(1).filter((child) => (child.className || '').split(/\s+/).includes(cls) || child.classList?.contains(cls));
      found.forEach(wire);
      return found;
    };
    node.querySelector = (sel) => node.querySelectorAll(sel)[0] || null;
  };
  wire(root);
  return root;
}

test('new Claude session inside a collapsed project stays visible until eyeGlobalOff is turned on and leaves one row after pairing', async () => {
  const f = makeFilterFixture({
    nowFn: () => 5000,
    StartNew: async () => 'new-claude-collapsed',
    read: async (ids) => ({ sessions: [filterClaude], succeededProviders: ids, warnings: [] }),
  });
  enableTreeQueries(f.listRoot);
  await f.controller.initialize();
  const groupDir = 'work';
  f.state.collapsedDirs.add(groupDir);
  f.state.eyeGlobalOff = false;
  f.controller.refreshFoldState();

  await f.controller.startNew(groupDir, 'claude');
  const findRow = (id) => f.listRoot.querySelectorAll('.session-item').find(node => node.dataset.id === id);
  const newRow = findRow('new-claude-collapsed');
  assert.ok(newRow, 'temporary Claude row must be rendered');
  assert.equal(newRow.classList.contains('fold-hidden'), false, 'live temporary row must stay visible in collapsed project when eye is on');
  assert.equal(newRow.tabIndex, 0);
  assert.equal(newRow.inert, false);
  const closeBtn = newRow.querySelector('.s-close');
  assert.equal(closeBtn.hidden, false);
  assert.equal(closeBtn.tabIndex, 0);

  // refreshFoldState must preserve visibility while eyeGlobalOff is false.
  f.controller.refreshFoldState();
  assert.equal(newRow.classList.contains('fold-hidden'), false);

  // Turning eyeGlobalOff on hides all rows under collapsed projects.
  f.state.eyeGlobalOff = true;
  f.controller.refreshFoldState();
  assert.equal(newRow.classList.contains('fold-hidden'), true);
  assert.equal(newRow.tabIndex, -1);
});

test('open Agent Ring rebinds to the new plus trigger on sidebar re-render and context menu obeys workspaceRoot.inert', async () => {
  const docListeners = new Map();
  const f = makeFilterFixture({
    ListAgentProviders: async () => [
      { id: 'claude', name: 'Claude', hasHistory: true },
      { id: 'codex', name: 'Codex', hasHistory: true },
    ],
    read: async (ids) => ({ sessions: [filterClaude], succeededProviders: ids, warnings: [] }),
  });
  enableTreeQueries(f.listRoot);
  f.documentRef.addEventListener = (name, fn) => {
    if (!docListeners.has(name)) docListeners.set(name, new Set());
    docListeners.get(name).add(fn);
  };
  f.documentRef.removeEventListener = (name, fn) => { docListeners.get(name)?.delete(fn); };
  await f.controller.initialize();

  // Open Agent Ring from the first .plus button (with real currentTarget).
  const oldPlus = f.listRoot.querySelectorAll('.group-head')[0].querySelector('.plus');
  oldPlus.listeners.get('click')({ currentTarget: oldPlus, stopPropagation() {} });
  const ring = f.documentRef.body.children.find(node => node.id === 'agent-ring');
  assert.equal(ring.hidden, false);
  assert.equal(oldPlus.attributes.get('aria-expanded'), 'true');

  // Re-render navigation (replaces DOM nodes): ring must rebind to the new .plus trigger.
  await f.controller.loadSessions();
  const newPlus = f.listRoot.querySelectorAll('.group-head')[0].querySelector('.plus');
  assert.notEqual(newPlus, oldPlus);
  assert.equal(ring.hidden, false);
  assert.equal(newPlus.attributes.get('aria-expanded'), 'true');
  assert.equal(newPlus.attributes.get('aria-controls'), 'agent-ring');
  let newPlusFocused = 0;
  newPlus.focus = () => { newPlusFocused += 1; f.documentRef.activeElement = newPlus; };
  ring.listeners.get('keydown')({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(ring.hidden, true);
  assert.equal(newPlusFocused, 1, 'Escape must restore focus to the replacement .plus button');

  // Context menu must refuse to open or handle keys when a modal marks workspaceRoot inert.
  const menu = f.documentRef.body.children.find(node => node.id === 'ctx-menu');
  const row = f.listRoot.querySelectorAll('.session-item')[0];
  f.workspaceRoot.inert = true;
  row.listeners.get('contextmenu')({ clientX: 20, clientY: 20, preventDefault() {} });
  assert.notEqual(menu.style.display, 'block');

  // If inert turns true after opening, keydown closes the menu without moving focus into menu items.
  f.workspaceRoot.inert = false;
  row.listeners.get('contextmenu')({ clientX: 20, clientY: 20, preventDefault() {} });
  assert.equal(menu.style.display, 'block');
  f.workspaceRoot.inert = true;
  for (const fn of docListeners.get('keydown') || []) fn({ key: 'End', preventDefault() {}, stopPropagation() {} });
  assert.equal(menu.style.display, 'none');
});

test('reopenSession restores an exited paired session in the same pane and sidebar reopen clears crashed ghost tabs', async () => {
  const started = [];
  const shown = [];
  const paneAssignments = new Map([['pane-1', 'new-antigravity-crashed']]);
  const f = makeFixture({
    projectResults: [['D:/plug/fyne-sidebar']],
    listResults: [[{ id: 'antigravity:b22', provider: 'antigravity', dir: 'D:/plug/fyne-sidebar', name: '添加右键同步功能建议' }]],
    StartSession: async (id, dir) => { started.push([id, dir]); return id; },
    paneController: {
      findPaneByToken: (token) => {
        for (const [paneId, assigned] of paneAssignments) if (assigned === token) return { id: paneId, token: assigned };
        return null;
      },
      getTargetPaneId: (paneId) => paneId || 'pane-0',
      showSession: (token, options) => {
        shown.push([token, options]);
        paneAssignments.set(options?.paneId || 'pane-0', token);
      },
      setSessionOptions() {},
      refresh() {},
    },
  });
  await f.controller.initialize();

  // Case 1: Reopen button on an exited paired temporary session targets its original pane.
  const crashed = {
    token: 'new-antigravity-crashed',
    reopenId: 'antigravity:b22',
    exited: true,
    dir: 'D:/plug/fyne-sidebar',
    provider: 'antigravity',
    labelText: '添加右键同步功能建议',
  };
  f.state.terminals.set(crashed.token, crashed);
  const ok = await f.controller.reopenSession(crashed);
  assert.equal(ok, true);
  assert.equal(f.state.terminals.has('new-antigravity-crashed'), false);
  assert.deepEqual(started, [['antigravity:b22', 'D:/plug/fyne-sidebar']]);
  assert.equal(shown[0][0], 'antigravity:b22');
  assert.equal(shown[0][1].paneId, 'pane-1');

  // Case 2: Clicking the sidebar card while a crashed ghost tab holds that reopenId disposes the ghost and reuses its pane.
  f.state.terminals.delete('antigravity:b22');
  paneAssignments.set('pane-2', 'new-antigravity-ghost');
  f.state.terminals.set('new-antigravity-ghost', {
    token: 'new-antigravity-ghost',
    reopenId: 'antigravity:b22',
    exited: true,
    dir: 'D:/plug/fyne-sidebar',
    provider: 'antigravity',
  });
  const opened = await f.controller.openFromList({
    id: 'antigravity:b22',
    provider: 'antigravity',
    dir: 'D:/plug/fyne-sidebar',
    name: '添加右键同步功能建议',
  });
  assert.equal(opened, true);
  assert.equal(f.state.terminals.has('new-antigravity-ghost'), false);
  assert.equal(shown.at(-1)[1].paneId, 'pane-2');
});

test('open parent session keeps its closed review children visible under collapsed fold and opened-only filter', async () => {
  const parent = { id: 'antigravity:parent', provider: 'antigravity', dir: 'work', name: '主会话' };
  const reviewClosed = { id: 'codex:review-closed', provider: 'codex', dir: 'work', name: '已关闭的审核' };
  const reviewSecond = { id: 'codex:review-second', provider: 'codex', dir: 'work', name: '第二条审核' };
  const unrelated = { id: 'claude:other', provider: 'claude', dir: 'work', name: '无关历史' };
  const f = makeFixture({
    projectResults: [['work']],
    listResults: [[parent, reviewClosed, reviewSecond, unrelated]],
    ListAgentProviders: async () => [
      { id: 'claude', name: 'Claude' },
      { id: 'codex', name: 'Codex' },
      { id: 'antigravity', name: 'Antigravity' },
    ],
  });
  f.state.reviewSessions = [
    { id: 'rev-1', parentId: parent.id, childId: reviewClosed.id, runtimeToken: reviewClosed.id, provider: 'codex', dir: 'work' },
    { id: 'rev-2', parentId: parent.id, childId: reviewSecond.id, runtimeToken: reviewSecond.id, provider: 'codex', dir: 'work' },
  ];
  enableTreeQueries(f.listRoot);
  await f.controller.initialize();

  const rowById = (id) => f.listRoot.querySelectorAll('.session-item').find((row) => row.dataset.id === id) || null;
  const visibleRowIds = () => f.listRoot.querySelectorAll('.session-item')
    .filter((row) => !row.classList.contains('fold-hidden'))
    .map((row) => row.dataset.id);

  // Project starts collapsed (eye on). With nothing open, all rows are folded.
  assert.equal(f.state.collapsedDirs.has('work'), true);
  assert.deepEqual(visibleRowIds(), []);

  // Opening the parent session keeps its closed review children visible while unrelated closed history stays folded.
  f.state.terminals.set(parent.id, { exited: false, provider: 'antigravity' });
  f.controller.refreshFoldState();
  assert.deepEqual(visibleRowIds(), [parent.id, reviewClosed.id, reviewSecond.id]);
  assert.equal(rowById(reviewClosed.id).tabIndex, 0);
  assert.equal(rowById(reviewClosed.id).attributes.get('aria-hidden'), 'false');
  assert.equal(rowById(unrelated.id).classList.contains('fold-hidden'), true);

  // Global eye-off hides the entire collapsed group, including the open parent and its review children.
  f.state.eyeGlobalOff = true;
  f.controller.refreshFoldState();
  assert.deepEqual(visibleRowIds(), []);
  f.state.eyeGlobalOff = false;
  f.controller.refreshFoldState();
  assert.deepEqual(visibleRowIds(), [parent.id, reviewClosed.id, reviewSecond.id]);

  // Opened-only filter also retains closed review children of an open parent without inflating the live open count.
  f.openedButton.click();
  assert.deepEqual(f.listRoot.querySelectorAll('.session-item').map((row) => row.dataset.id), [parent.id, reviewClosed.id, reviewSecond.id]);
  assert.equal(f.openedButton.textContent, '已打开 1');

  // Closing the parent while one review child is open keeps only that open child + parent context, hiding the closed sibling.
  f.state.terminals.delete(parent.id);
  f.state.terminals.set(reviewClosed.id, { exited: false, provider: 'codex' });
  f.controller.refreshSessionVisibility();
  assert.deepEqual(f.listRoot.querySelectorAll('.session-item').map((row) => row.dataset.id), [parent.id, reviewClosed.id]);

  // Turning off opened-only filter back to collapsed project also keeps only parent context + open review child visible.
  f.openedButton.click();
  assert.deepEqual(visibleRowIds(), [parent.id, reviewClosed.id]);
  assert.equal(rowById(reviewSecond.id).classList.contains('fold-hidden'), true);

  // Closing the last open review child folds the whole group again.
  f.state.terminals.delete(reviewClosed.id);
  f.controller.refreshFoldState();
  assert.deepEqual(visibleRowIds(), []);
});

test('closing an open parent session cascades to its owned live review children while review children close independently', async () => {
  const parent = { id: 'antigravity:parent', provider: 'antigravity', dir: 'work', name: '主会话' };
  const reviewFormal = { id: 'codex:review-1', provider: 'codex', dir: 'work', name: '正式审核' };
  const reviewSwitched = { id: 'codex:review-switched', provider: 'codex', dir: 'work', name: '已切走审核' };
  const reviewIndependent = { id: 'codex:review-solo', provider: 'codex', dir: 'work', name: '可单独关闭审核' };
  const unrelated = { id: 'claude:other', provider: 'claude', dir: 'work', name: '无关会话' };
  const tempToken = 'new-antigravity-review-temp';
  const switchedToken = 'new-codex-switched-away';

  const f = makeFixture({
    projectResults: [['work']],
    listResults: [[parent, reviewFormal, reviewSwitched, reviewIndependent, unrelated]],
    ListAgentProviders: async () => [
      { id: 'claude', name: 'Claude' },
      { id: 'codex', name: 'Codex' },
      { id: 'antigravity', name: 'Antigravity' },
    ],
  });
  f.state.reviewSessions = [
    { id: 'rev-formal', parentId: parent.id, childId: reviewFormal.id, runtimeToken: reviewFormal.id, provider: 'codex', dir: 'work' },
    { id: 'rev-temp', parentId: parent.id, childId: '', runtimeToken: tempToken, provider: 'antigravity', dir: 'work' },
    { id: 'rev-switched', parentId: parent.id, childId: reviewSwitched.id, runtimeToken: switchedToken, provider: 'codex', dir: 'work' },
    { id: 'rev-solo', parentId: parent.id, childId: reviewIndependent.id, runtimeToken: reviewIndependent.id, provider: 'codex', dir: 'work' },
  ];
  await f.controller.initialize();

  f.state.terminals.set(parent.id, { token: parent.id, exited: false, provider: 'antigravity' });
  f.state.terminals.set(reviewFormal.id, { token: reviewFormal.id, exited: false, provider: 'codex' });
  f.state.terminals.set(reviewIndependent.id, { token: reviewIndependent.id, exited: false, provider: 'codex' });
  f.state.terminals.set(unrelated.id, { token: unrelated.id, exited: false, provider: 'claude' });
  f.state.terminals.set(tempToken, { token: tempToken, exited: false, provider: 'antigravity' });
  f.state.pendingNew.push({ token: tempToken, dir: 'work', provider: 'antigravity', name: '临时审核' });
  // Simulate a review terminal that switched via /new to a different conversation.
  f.state.terminals.set(switchedToken, { token: switchedToken, exited: false, provider: 'codex' });
  f.state.realToNew.set(reviewSwitched.id, switchedToken);
  f.state.newToReal.set(switchedToken, 'codex:other-thread');

  // 1. Closing a review child independently closes ONLY that review child; parent and siblings stay open.
  f.controller.closeRealSession(reviewIndependent.id);
  assert.deepEqual(f.terminalController.closed, [reviewIndependent.id]);
  assert.equal(f.state.terminals.has(parent.id), true);
  assert.equal(f.state.terminals.has(reviewFormal.id), true);
  assert.equal(f.state.terminals.has(tempToken), true);

  // 2. Closing the open parent cascades to owned live review children (formal + unpaired temp),
  // skips the switched /new terminal and unrelated sessions, and preserves review records.
  f.terminalController.closed.length = 0;
  f.controller.closeRealSession(parent.id);
  assert.deepEqual(f.terminalController.closed, [parent.id, reviewFormal.id, tempToken]);
  assert.equal(f.state.terminals.has(parent.id), false);
  assert.equal(f.state.terminals.has(reviewFormal.id), false);
  assert.equal(f.state.terminals.has(tempToken), false);
  assert.equal(f.state.pendingNew.some((item) => item.token === tempToken), false);
  assert.equal(f.state.terminals.has(switchedToken), true, 'switched /new terminal must not be mis-killed');
  assert.equal(f.state.terminals.has(unrelated.id), true, 'unrelated live session must stay open');
  assert.equal(f.state.reviewSessions.length, 4, 'cascade close must not delete review relationships');
  assert.match(f.statuses.at(-1).message, /已关闭主会话及 2 个关联审核会话/);

  // 3. Closing an already-closed parent does not kill an independently reopened review child.
  f.terminalController.closed.length = 0;
  f.state.closedTokens.delete(reviewFormal.id);
  f.state.terminals.set(reviewFormal.id, { token: reviewFormal.id, exited: false, provider: 'codex' });
  f.controller.closeRealSession(parent.id);
  assert.deepEqual(f.terminalController.closed, [parent.id]);
  assert.equal(f.state.terminals.has(reviewFormal.id), true);
});

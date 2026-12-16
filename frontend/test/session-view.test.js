import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppState } from '../src/state/app-state.js';
import { createAgentController } from '../src/agents/controller.js';
import { renderSessionList, renderHiddenSessions, updateNavigationPresentation } from '../src/sessions/view.js';
import { FakeNode, session } from './fixtures/session-ui.js';

function renderProjectGroups(
  projects,
  list,
  onStartNew = () => {},
  onToggleGroup = () => {},
  favoriteProjects = [],
) {
  const listRoot = new FakeNode();
  renderSessionList({
    listRoot,
    projects,
    list,
    state: createAppState(),
    favoriteProjects,
    agentController: { classifyAgent: () => 'idle' },
    el: (tag, className, text) => {
      const node = new FakeNode();
      node.className = className;
      node.textContent = text || '';
      return node;
    },
    onStartNew,
    onToggleGroup,
    onOpen() {},
    onClose() {},
    onContextMenu() {},
  });
  return listRoot;
}

function iconTestElement(tag, className, text) {
  const node = new FakeNode();
  node.className = className;
  node.textContent = text || '';
  return node;
}

test('session rows keep their custom context menu and prevent the native menu', () => {
  const listRoot = new FakeNode();
  let opened = null;
  renderSessionList({
    listRoot,
    list: [session('session-1')],
    state: createAppState(),
    agentController: { classifyAgent: () => 'idle' },
    el: (tag, className, text) => {
      const node = new FakeNode();
      node.className = className;
      node.textContent = text || '';
      return node;
    },
    onStartNew() {},
    onToggleGroup() {},
    onOpen() {},
    onClose() {},
    onContextMenu: (x, y, target) => { opened = { x, y, target }; },
  });

  const row = listRoot.children[0].children[1].children[0];
  const event = {
    clientX: 12,
    clientY: 34,
    preventDefault() { this.prevented = true; },
  };
  row.listeners.get('contextmenu')(event);

  assert.equal(event.prevented, true);
  assert.deepEqual(opened, {
    x: 12,
    y: 34,
    target: { type: 'session', id: 'session-1', dir: 'work', name: 'session-1', provider: 'claude' },
  });
});

test('directory group heads open the custom context menu for their folder', () => {
  const listRoot = new FakeNode();
  let opened = null;
  renderSessionList({
    listRoot,
    list: [session('session-1', 'C:\\work\\project')],
    state: createAppState(),
    agentController: { classifyAgent: () => 'idle' },
    el: (tag, className, text) => {
      const node = new FakeNode();
      node.className = className;
      node.textContent = text || '';
      return node;
    },
    onStartNew() {},
    onToggleGroup() {},
    onOpen() {},
    onClose() {},
    onContextMenu: (x, y, target) => { opened = { x, y, target }; },
  });

  const head = listRoot.children[0].children[0];
  const event = {
    clientX: 12,
    clientY: 34,
    preventDefault() { this.prevented = true; },
  };
  head.listeners.get('contextmenu')(event);

  assert.equal(event.prevented, true);
  assert.deepEqual(opened, {
    x: 12,
    y: 34,
    target: {
      type: 'directory', dir: 'C:\\work\\project', favorite: false,
    },
  });
});

test('group heads show a stateful folder icon and an icon-only new-session button', () => {
  const listRoot = new FakeNode();
  renderSessionList({
    listRoot,
    list: [session('session-1', 'work')],
    state: createAppState(),
    agentController: { classifyAgent: () => 'idle' },
    usageByProject: new Map([['work', {
      project_found: true,
      project_total: { input_tokens: 1000, output_tokens: 20 },
    }]]),
    el: (tag, className, text) => {
      const node = new FakeNode();
      node.className = className;
      node.textContent = text || '';
      return node;
    },
    onStartNew() {},
    onToggleGroup() {},
    onOpen() {},
    onClose() {},
    onContextMenu() {},
  });
  const head = listRoot.children[0].children[0];
  assert.equal(head.children[0].className, 'folder-icon');
  assert.match(head.children[0].innerHTML, /folder-open/);
  assert.match(head.children[0].innerHTML, /folder-closed/);
  assert.match(head.children[0].innerHTML, /viewBox="0 0 24 24"/);
  assert.match(head.children[0].innerHTML, /stroke-width="1\.8"/);
  assert.match(head.children[0].innerHTML, /m6 14 1\.5-2\.9A2 2/);
  assert.match(head.children[0].innerHTML, /M20 20a2 2 0 0 0 2-2/);
  assert.equal(head.children.some((child) => child.className === 'chevron'), false);
  assert.equal(head.children[2].className, 'group-count');
  assert.equal(head.children[3].className, 'group-usage');
  assert.equal(head.children[3].textContent, '1.02K');
  assert.equal(head.children[4].className, 'plus');
  assert.match(head.children[4].innerHTML, /<svg/);
  assert.equal(head.children[4].type, 'button');
  assert.match(head.children[4].innerHTML, /M5 12h14M12 5v14/);
  assert.equal(head.children[4].attributes.get('aria-haspopup'), 'menu');
  assert.match(head.children[3].title, /项目累计 1.02K/);
});

test('favorited project groups render first and highlight their folder icon', () => {
  const favorite = 'C:\\work\\favorite';
  const regular = 'C:\\work\\regular';
  const listRoot = renderProjectGroups(
    [regular, favorite],
    [session('regular', regular), session('favorite', favorite)],
    () => {},
    () => {},
    [favorite],
  );
  const groups = listRoot.children.filter((node) => node.className === 'group');

  assert.equal(groups.length, 2);
  assert.equal(groups[0].children[0].dataset.dir, favorite.toLowerCase().replaceAll('\\', '/'));
  assert.equal(groups[0].children[0].children[0].classList.contains('favorite'), true);
  assert.equal(groups[1].children[0].children[0].classList.contains('favorite'), false);
});

test('collapsed group renders the closed folder variant', () => {
  const state = createAppState();
  state.collapsedDirs.add('work');
  const listRoot = new FakeNode();
  renderSessionList({
    listRoot,
    list: [session('session-1', 'work')],
    state,
    agentController: { classifyAgent: () => 'idle' },
    el: (tag, className, text) => {
      const node = new FakeNode();
      node.className = className;
      node.textContent = text || '';
      return node;
    },
    onStartNew() {},
    onToggleGroup() {},
    onOpen() {},
    onClose() {},
    onContextMenu() {},
  });

  const group = listRoot.children[0];
  assert.equal(group.classList.contains('collapsed'), true);
  assert.match(group.children[0].children[0].innerHTML, /folder-closed/);
});

test('a saved project with no sessions renders one empty group', () => {
  const dir = 'C:\\work\\empty';
  const listRoot = renderProjectGroups([dir], []);

  assert.equal(listRoot.children.filter((node) => node.className === 'group').length, 1);
  assert.equal(listRoot.children[0].children[1].children.length, 0);
});

test('a project and a session with the same directory render one group', () => {
  const projectDir = 'C:\\Work\\Alpha';
  const sessionDir = 'c:/work/alpha/';
  const listRoot = renderProjectGroups([projectDir], [session('one', sessionDir)]);

  assert.equal(listRoot.children.filter((node) => node.className === 'group').length, 1);
  assert.equal(listRoot.children[0].children[1].children.length, 1);
});

test('case, slash, and non-root trailing-slash differences do not duplicate a group', () => {
  const listRoot = renderProjectGroups([
    'C:\\Work\\Alpha',
    'c:/work/alpha/',
  ], []);

  assert.equal(listRoot.children.filter((node) => node.className === 'group').length, 1);
});

test('an empty project group plus starts a session with the saved directory', () => {
  const dir = 'C:\\work\\empty';
  const started = [];
  const listRoot = renderProjectGroups([dir], [], (projectDir) => started.push(projectDir));

  const plus = listRoot.children[0].children[0].children.find((child) => child.className === 'plus');
  plus.click();
  assert.deepEqual(started, [dir]);
});

test('group plus does not toggle its group header', () => {
  let toggled = 0;
  const listRoot = renderProjectGroups(
    ['C:\\work\\empty'],
    [],
    () => {},
    () => { toggled += 1; },
  );

  const plus = listRoot.children[0].children[0].children.find((child) => child.className === 'plus');
  plus.click();

  assert.equal(toggled, 0);
});

test('a normalized project/session group plus passes the saved project directory', () => {
  const projectDir = 'C:\\Work\\Alpha';
  const sessionDir = 'c:/work/alpha/';
  const started = [];
  const listRoot = renderProjectGroups(
    [projectDir],
    [session('one', sessionDir)],
    (dir) => started.push(dir),
  );

  listRoot.children[0].children[0].children.find((child) => child.className === 'plus').click();
  assert.deepEqual(started, [projectDir]);
});

test('directories with the same leaf name remain separate groups', () => {
  const listRoot = renderProjectGroups([
    'C:\\one\\same',
    'C:\\two\\same',
  ], []);

  assert.equal(listRoot.children.filter((node) => node.className === 'group').length, 2);
  assert.deepEqual(listRoot.children.map(group => group.children[0].children[1].textContent), [
    'same · one', 'same · two',
  ]);
});

test('same-name saved project and worktree history have distinct labels and launch directories', () => {
  const saved = 'D:\\projects\\sample';
  const worktree = 'C:\\workspace\\worktrees\\task-one\\sample';
  const started = [];
  const listRoot = renderProjectGroups([saved], [session('worktree-session', worktree)], dir => started.push(dir));
  const heads = listRoot.children.map(group => group.children[0]);
  assert.deepEqual(heads.map(head => head.children[1].textContent), ['sample · task-one', 'sample · projects']);
  assert.deepEqual(heads.map(head => head.children[1].title), [worktree, saved]);
  assert.deepEqual(listRoot.children.map(group => group.children[1].children.length), [1, 0]);
  for (const head of heads) {
    const plus = head.children.find(child => child.className === 'plus');
    assert.ok(plus.attributes.get('aria-label').includes(head.children[1].textContent));
    plus.click();
  }
  assert.deepEqual(started, [worktree, saved]);
});

test('same-name labels extend the parent suffix until distinct, including drive and UNC server', () => {
  for (const [dirs, labels] of [
    [['C:\\one\\shared\\app', 'D:\\two\\shared\\app'], ['app · one/shared', 'app · two/shared']],
    [['C:\\work\\app', 'D:\\work\\app'], ['app · C:/work', 'app · D:/work']],
    [['\\\\server-one\\share\\app', '\\\\server-two\\share\\app'], ['app · server-one/share', 'app · server-two/share']],
  ]) {
    const listRoot = renderProjectGroups(dirs, []);
    assert.deepEqual(listRoot.children.map(group => group.children[0].children[1].textContent), labels);
  }
});

test('case differences in leaf labels still disambiguate different Windows directories', () => {
  const listRoot = renderProjectGroups(['C:\\one\\App', 'D:\\two\\app'], []);
  assert.deepEqual(listRoot.children.map(group => group.children[0].children[1].textContent), ['App · one', 'app · two']);
});

test('normalized duplicate directories keep a single short label from the saved project', () => {
  const saved = 'C:\\Work\\Alpha';
  const listRoot = renderProjectGroups([saved, 'c:/work/alpha/'], [session('one', 'c:/work/alpha/')]);
  assert.equal(listRoot.children.length, 1);
  assert.equal(listRoot.children[0].children[0].children[1].textContent, 'Alpha');
  assert.equal(listRoot.children[0].children[0].children[1].title, saved);
});

test('unique projects and drive roots keep their short labels', () => {
  const listRoot = renderProjectGroups(['C:\\', 'D:\\', 'C:\\work\\unique\\'], []);
  assert.deepEqual(listRoot.children.map(group => group.children[0].children[1].textContent), ['C:\\', 'D:\\', 'unique']);
});

test('session rows combine provider and status on the left without a duplicate right icon', () => {
  const listRoot = new FakeNode();
  const state = createAppState();
  state.agentProviders.set('future', { name: '<Future Agent>' });
  renderSessionList({
    listRoot,
    list: [session('claude'), { ...session('codex'), provider: 'codex', temporary: true },
      { ...session('future'), provider: 'future' }],
    state, agentController: { classifyAgent: () => 'idle' }, el: iconTestElement,
    onStartNew() {}, onToggleGroup() {}, onOpen() {}, onClose() {}, onContextMenu() {},
  });
  const rows = listRoot.children[0].children[1].children;
  for (const [index, provider] of ['Claude', 'Codex'].entries()) {
    const nameRow = rows[index].children[0];
    assert.equal(nameRow.children.length, 4); // badge, name, indicator, floating actions
    const source = nameRow.children[0];
    assert.equal(source.attributes.get('role'), 'img');
    assert.match(source.attributes.get('aria-label'), new RegExp(provider + ' · 未打开'));
    assert.match(source.innerHTML, /<svg aria-hidden="true" focusable="false"/);
    assert.match(source.innerHTML, /fill="currentColor"/);
    assert.equal(nameRow.children[1].textContent, provider.toLowerCase());
    assert.equal(nameRow.children[2].className, 's-indicator');
    assert.equal(nameRow.children[2].hidden, true);
    const actions = nameRow.children[3];
    assert.equal(actions.className, 's-actions');
    assert.equal(actions.children[0].textContent, '⋯');
    assert.equal(actions.children[1].textContent, '×');
  }
  assert.equal(rows[0].children[0].children[0].title, 'Claude · 未打开');
  assert.match(rows[1].children[0].children[0].title, /Codex.*临时终端，重启不自动恢复/);
  const fallback = rows[2].children[0].children[0];
  assert.equal(fallback.textContent, '●');
  assert.equal(fallback.title, '<Future Agent> · 未打开');
  assert.equal(fallback.innerHTML, '');
});

test('sidebar shows and clears Antigravity background tasks while the session waits for input', () => {
  const listRoot = new FakeNode();
  const state = createAppState();
  const id = 'new-antigravity-tasks';
  state.terminals.set(id, { exited: false });
  state.runningAgents.set(id, { provider: 'antigravity', backgroundTasks: 1 });
  const agentController = { classifyAgent: () => 'open' };
  renderSessionList({
    listRoot, list: [{ ...session(id), provider: 'antigravity' }],
    state, agentController, el: iconTestElement,
    onStartNew() {}, onToggleGroup() {}, onOpen() {}, onClose() {}, onContextMenu() {},
  });
  const row = listRoot.children[0].children[1].children[0];
  const meta = row.children[1];
  const status = meta.children.find(child => child.className === 's-status');
  assert.equal(meta.hidden, false);
  assert.equal(status.textContent, '等待输入 · 后台 1');
  assert.equal(status.title, '等待输入 · 1 个后台任务运行中');

  row.querySelector = selector => selector === '.s-status' ? status : selector === '.s-time' ? meta : null;
  listRoot.querySelectorAll = selector => selector === '.session-item' ? [row] : [];
  state.runningAgents.set(id, { provider: 'antigravity' });
  updateNavigationPresentation({ listRoot, state, agentController, projectStats: new Map() });
  assert.equal(meta.hidden, true);
  assert.equal(status.textContent, '等待输入');
  assert.equal(status.title, '等待输入');
  assert.equal(status.dataset.status, 'open');
});

test('hidden sessions show product icons without changing names or restore targets', () => {
  const hiddenPanel = new FakeNode();
  const list = [session('claude'), { ...session('codex'), provider: 'codex' }];
  const restored = [];
  renderHiddenSessions({ hiddenPanel, list, el: iconTestElement,
    onRestore: (item) => restored.push(item) });
  for (const [index, provider] of ['Claude', 'Codex'].entries()) {
    const row = hiddenPanel.children[index];
    assert.equal(row.children[0].textContent, list[index].name);
    assert.equal(row.children[1].attributes.get('aria-label'), provider);
    row.children[3].click();
  }
  assert.deepEqual(restored, list);
});

test('unopened session rows hide the close button while opened rows expose it', () => {
  const listRoot = new FakeNode();
  const state = createAppState();
  state.terminals.set('open-1', { exited: false });
  const agentController = { classifyAgent: (id) => id === 'open-1' ? 'open' : 'idle' };
  renderSessionList({
    listRoot,
    list: [session('open-1'), session('closed-1')],
    state, agentController, el: iconTestElement,
    onStartNew() {}, onToggleGroup() {}, onOpen() {}, onClose() {}, onContextMenu() {},
  });
  const [openRow, closedRow] = listRoot.children[0].children[1].children;
  const openClose = openRow.children[0].children[3].children[1];
  const closedClose = closedRow.children[0].children[3].children[1];
  assert.equal(openClose.hidden, false);
  assert.equal(openClose.tabIndex, 0);
  assert.equal(closedClose.hidden, true);
  assert.equal(closedClose.tabIndex, -1);

  state.terminals.get('open-1').exited = true;
  openRow.querySelector = (selector) => selector === '.s-close' ? openClose : null;
  closedRow.querySelector = (selector) => selector === '.s-close' ? closedClose : null;
  listRoot.querySelectorAll = (selector) => selector === '.session-item' ? [openRow, closedRow] : [];
  updateNavigationPresentation({ listRoot, state, agentController, projectStats: new Map() });
  assert.equal(openClose.hidden, true);
  assert.equal(openClose.tabIndex, -1);
});

test('temporary Claude and Codex review sessions still open their context menu', () => {
  const listRoot = new FakeNode();
  const opened = [];
  renderSessionList({
    listRoot,
    list: [
      { ...session('new-codex-review'), provider: 'codex', temporary: true, reviewParentId: 'parent-1', reviewId: 'rev-1' },
      { ...session('new-codex-plain'), provider: 'codex', temporary: true },
    ],
    state: createAppState(),
    agentController: { classifyAgent: () => 'open' },
    el: iconTestElement,
    onStartNew() {}, onToggleGroup() {}, onOpen() {}, onClose() {},
    onContextMenu: (x, y, target) => opened.push({ x, y, target }),
  });
  const [reviewRow, plainRow] = listRoot.children[0].children[1].children;
  reviewRow.listeners.get('contextmenu')({ clientX: 10, clientY: 20, preventDefault() {} });
  plainRow.listeners.get('contextmenu')({ clientX: 10, clientY: 20, preventDefault() {} });
  assert.equal(opened.length, 1);
  assert.equal(opened[0].target.reviewId, 'rev-1');
  assert.equal(opened[0].target.temporary, true);
});

test('more action button and Shift+F10 open session context menu while review-context rows stay non-interactive', () => {
  const listRoot = new FakeNode();
  const opened = [];
  renderSessionList({
    listRoot,
    list: [
      session('normal-1'),
      { ...session('ctx-1'), reviewContext: true },
    ],
    state: createAppState(),
    agentController: { classifyAgent: () => 'idle' },
    el: iconTestElement,
    onStartNew() {}, onToggleGroup() {}, onOpen() {}, onClose() {},
    onContextMenu: (x, y, target) => opened.push({ x, y, target }),
  });
  const [normalRow, ctxRow] = listRoot.children[0].children[1].children;
  const moreBtn = normalRow.children[0].children[3].children[0];
  assert.equal(moreBtn.hidden, false);
  assert.equal(normalRow.children[0].children[3].hidden, false);
  moreBtn.click();
  normalRow.listeners.get('keydown')({ target: normalRow, key: 'F10', shiftKey: true, preventDefault() {} });
  assert.equal(opened.length, 2);
  assert.equal(opened[0].target.id, 'normal-1');
  assert.equal(opened[1].target.id, 'normal-1');

  assert.equal(ctxRow.tabIndex, -1);
  assert.equal(ctxRow.attributes.get('role'), undefined);
  assert.equal(ctxRow.children[0].children[3].children[0].hidden, true);
  assert.equal(ctxRow.children[0].children[3].hidden, true);
});

test('normal Claude, Codex and Antigravity rows are draggable while review-context and temporary rows are not', () => {
  const listRoot = new FakeNode();
  renderSessionList({
    listRoot,
    list: [
      { ...session('claude-normal'), provider: 'claude' },
      { ...session('codex-normal'), provider: 'codex' },
      { ...session('ag-normal'), provider: 'antigravity' },
      { ...session('codex-ctx'), provider: 'codex', reviewContext: true },
      { ...session('ag-temp'), provider: 'antigravity', temporary: true },
    ],
    state: createAppState(),
    agentController: { classifyAgent: () => 'idle' },
    el: iconTestElement,
    onStartNew() {}, onToggleGroup() {}, onOpen() {}, onClose() {}, onContextMenu() {},
  });
  const [claudeRow, codexRow, agRow, ctxRow, tempRow] = listRoot.children[0].children[1].children;
  for (const row of [claudeRow, codexRow, agRow]) {
    assert.equal(row.draggable, true);
    assert.match(row.title, /拖到任意已打开的终端/);
  }
  for (const row of [ctxRow, tempRow]) {
    assert.equal(row.draggable, false);
    assert.doesNotMatch(row.title, /拖到任意已打开的终端/);
  }
});

test('pure session cards hide time and idle text rows while preserving full metadata in tooltips', () => {
  const listRoot = new FakeNode();
  const state = createAppState();
  state.terminals.set('parent-ag', { exited: false });
  state.terminals.set('child-codex', { exited: false });
  renderSessionList({
    listRoot,
    list: [
      { ...session('parent-ag', 'D:/work', 'Fix Terminal Auto Exit Issue'), provider: 'antigravity' },
      {
        ...session('child-codex', 'D:/work', '独立审核近期终端自动退出修复'),
        provider: 'codex',
        reviewParentId: 'parent-ag',
        reviewId: 'rev-1',
      },
    ],
    state,
    agentController: { classifyAgent: () => 'open' },
    el: iconTestElement,
    onStartNew() {}, onToggleGroup() {}, onOpen() {}, onClose() {}, onContextMenu() {},
  });
  const [parentRow, childRow] = listRoot.children[0].children[1].children;
  for (const row of [parentRow, childRow]) {
    assert.equal(row.children[0].children[2].hidden, true, 'normal idle/open cards show no indicator dot');
    assert.equal(row.children[1].hidden, true, 'metadata row stays hidden without background tasks');
  }
  assert.match(parentRow.title, /Antigravity/);
  assert.match(childRow.title, /审核会话 · Codex/);
  assert.equal(childRow.classList.contains('review-session'), true);
});

test('same-title cross-agent sessions stay distinguishable via brand SVGs and map states to pure indicators', () => {
  const listRoot = new FakeNode();
  const state = createAppState();
  state.agentProviders.set('codex', { id: 'codex', name: 'Codex', hasStatus: true, statusMode: 'runtime' });
  state.agentProviders.set('antigravity', { id: 'antigravity', name: 'Antigravity', hasStatus: true, statusMode: 'runtime' });
  state.agentProviders.set('claude', { id: 'claude', name: 'Claude', hasStatus: true });
  state.terminals.set('codex:same', { exited: false });
  state.terminals.set('antigravity:same', { exited: false });
  state.terminals.set('claude-working', { exited: false });
  state.terminals.set('claude-unread', { exited: false });
  state.runningAgents.set('codex:same', { provider: 'codex', runtimeToken: 'codex:same', state: 'blocked', waitingFor: 'approval' });
  state.runningAgents.set('antigravity:same', { provider: 'antigravity', runtimeToken: 'antigravity:same', state: 'failed' });
  state.runningAgents.set('claude-working', { provider: 'claude', state: 'working' });
  state.runningAgents.set('claude-unread', { provider: 'claude', kind: 'interactive', state: 'idle' });
  state.unreadSessions.add('codex:same');
  state.unreadSessions.add('antigravity:same');
  state.unreadSessions.add('claude-working');
  state.unreadSessions.add('claude-unread');
  const agentController = createAgentController({
    state, listRoot, documentRef: null, GetAgents: async () => [], DebugLog() {}, setStatus() {},
  });
  renderSessionList({
    listRoot,
    list: [
      { ...session('codex:same', 'D:/work', '整理工作区'), provider: 'codex' },
      { ...session('antigravity:same', 'D:/work', '整理工作区'), provider: 'antigravity' },
      { ...session('claude-working', 'D:/work', '运行中会话'), provider: 'claude' },
      { ...session('claude-unread', 'D:/work', '未读会话'), provider: 'claude' },
    ],
    state,
    agentController,
    el: iconTestElement,
    onStartNew() {}, onToggleGroup() {}, onOpen() {}, onClose() {}, onContextMenu() {},
  });
  const [codexRow, agRow, workingRow, unreadRow] = listRoot.children[0].children[1].children;
  const codexBadge = codexRow.children[0].children[0];
  const agBadge = agRow.children[0].children[0];
  assert.match(codexBadge.innerHTML, /<svg/);
  assert.match(agBadge.innerHTML, /<svg/);
  assert.notEqual(codexBadge.innerHTML, agBadge.innerHTML, 'cross-agent rows must keep distinct brand SVGs');

  const indicatorOf = (row) => row.children[0].children[2];
  // Blocked -> orange attention exclamation SVG (takes precedence over unread).
  assert.equal(indicatorOf(codexRow).hidden, false);
  assert.equal(indicatorOf(codexRow).dataset.indicator, 'attention');
  assert.match(indicatorOf(codexRow).innerHTML, /<svg/);
  assert.equal(indicatorOf(codexRow).title, '待审批');
  assert.match(codexRow.title, /待审批/);

  // Failed -> red error exclamation SVG (takes precedence over unread).
  assert.equal(indicatorOf(agRow).hidden, false);
  assert.equal(indicatorOf(agRow).dataset.indicator, 'error');
  assert.match(indicatorOf(agRow).innerHTML, /<svg/);
  assert.equal(indicatorOf(agRow).title, '任务失败');
  assert.match(agRow.title, /任务失败/);

  // Working -> green breathing dot (takes precedence over unread, no SVG).
  assert.equal(indicatorOf(workingRow).hidden, false);
  assert.equal(indicatorOf(workingRow).dataset.indicator, 'working');
  assert.equal(indicatorOf(workingRow).innerHTML, '');
  assert.match(workingRow.title, /执行中/);

  // Unread only -> blue static dot (no SVG), disappears after reading.
  assert.equal(indicatorOf(unreadRow).hidden, false);
  assert.equal(indicatorOf(unreadRow).dataset.indicator, 'unread');
  assert.equal(indicatorOf(unreadRow).innerHTML, '');
  assert.match(unreadRow.title, /有未读动态/);

  unreadRow.querySelector = (sel) => sel === '.s-indicator' ? indicatorOf(unreadRow) : null;
  listRoot.querySelectorAll = (sel) => sel === '.session-item' ? [unreadRow] : [];
  state.unreadSessions.delete('claude-unread');
  updateNavigationPresentation({ listRoot, state, agentController, projectStats: new Map() });
  assert.equal(indicatorOf(unreadRow).hidden, true);
  assert.equal(indicatorOf(unreadRow).dataset.indicator, 'none');
  assert.doesNotMatch(unreadRow.title, /有未读动态/);
});

test('historical review child entering deletionPending exposes readable card tooltip and badge aria-label', () => {
  const listRoot = new FakeNode();
  const state = createAppState();
  state.agentProviders.set('codex', { id: 'codex', name: 'Codex', hasStatus: true, statusMode: 'runtime' });
  const agentController = createAgentController({
    state, listRoot, documentRef: null, GetAgents: async () => [], DebugLog() {}, setStatus() {},
  });
  renderSessionList({
    listRoot,
    list: [{
      ...session('codex:review-del', 'D:/work', '审核 · 主会话'),
      provider: 'codex',
      reviewParentId: 'parent-1',
      reviewId: 'rev-del',
      deletionPending: true,
    }],
    state,
    agentController,
    el: iconTestElement,
    onStartNew() {}, onToggleGroup() {}, onOpen() {}, onClose() {}, onContextMenu() {},
  });
  const row = listRoot.children[0].children[1].children[0];
  const badge = row.children[0].children[0];
  const indicator = row.children[0].children[2];
  assert.equal(indicator.hidden, false);
  assert.equal(indicator.dataset.indicator, 'attention');
  assert.equal(indicator.title, '删除待核验');
  assert.match(row.title, /审核会话 · Codex · 删除待核验/);
  assert.match(badge.title, /Codex · 删除待核验/);
  assert.match(badge.attributes.get('aria-label'), /Codex · 删除待核验/);
});

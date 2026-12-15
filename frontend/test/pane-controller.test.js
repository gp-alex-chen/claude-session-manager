import test from 'node:test';
import assert from 'node:assert/strict';

import { createPaneController } from '../src/panes/controller.js';
import { createAppState } from '../src/state/app-state.js';

class FakeClassList {
  constructor() { this.values = new Set(); }
  add(...names) { names.forEach((name) => this.values.add(name)); }
  remove(...names) { names.forEach((name) => this.values.delete(name)); }
  contains(name) { return this.values.has(name); }
  toggle(name, force) {
    const next = force === undefined ? !this.values.has(name) : force;
    if (next) this.values.add(name);
    else this.values.delete(name);
    return next;
  }
  forEach(callback) { this.values.forEach(callback); }
}

class FakeNode {
  constructor(tag = 'div') {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.classList = new FakeClassList();
    this.listeners = new Map();
    this.attributes = new Map();
    this.style = {
      values: new Map(),
      setProperty: (name, value) => this.style.values.set(name, String(value)),
      getPropertyValue: (name) => this.style.values.get(name) || '',
    };
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.textContent = '';
    this.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
  }
  append(...children) { children.forEach((child) => this.appendChild(child)); }
  appendChild(child) {
    if (child.parentNode) child.parentNode.children = child.parentNode.children.filter((item) => item !== child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  replaceChildren(...children) {
    this.children = [];
    children.forEach((child) => this.appendChild(child));
  }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  removeEventListener(name, callback) {
    if (this.listeners.get(name) === callback) this.listeners.delete(name);
  }
  dispatchEvent(event) { return this.listeners.get(event.type)?.(event); }
  click() {
    return this.dispatchEvent({ type: 'click', target: this, stopPropagation() {} });
  }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((item) => item !== this);
    this.parentNode = null;
  }
  contains(target) {
    return target === this || this.children.some((child) => child.contains?.(target));
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name); }
}

class FakeResizeObserver {
  static instances = [];
  constructor(callback) {
    this.callback = callback;
    this.targets = [];
    FakeResizeObserver.instances.push(this);
  }
  observe(target) { this.targets.push(target); }
  disconnect() { this.targets = []; }
  trigger(...paneIds) {
    this.callback(paneIds.map((paneId) => ({ target: paneId })));
  }
}

function makeFixture(options = {}) {
  const state = createAppState();
  const terminalRoot = new FakeNode('main');
  const statusBar = new FakeNode('header');
  const documentRef = new FakeNode('document');
  documentRef.createElement = (tag) => new FakeNode(tag);
  const frames = [];
  const storageValues = new Map();
  if (options.layoutMode) storageValues.set('terminal-layout-mode', options.layoutMode);
  if (options.splitRatios) {
    storageValues.set('terminal-layout-split-ratios', JSON.stringify(options.splitRatios));
  }
  const mounts = [];
  const unmounts = [];
  const disposes = [];
  const focuses = [];
  const resizes = [];
  const statuses = [];
  const changes = [];
  const terminalController = {
    mountSession(token, body) { mounts.push([token, body]); },
    unmountSession(token, pool) { unmounts.push([token, pool]); },
    disposeSession(token) { disposes.push(token); state.terminals.delete(token); },
    focusSession(token, options) { focuses.push([token, options]); },
    resizeVisible(tokens) { resizes.push(tokens); },
  };
  const controller = createPaneController({
    state,
    terminalController,
    terminalRoot,
    statusBar,
    documentRef,
    storageRef: {
      getItem: (key) => storageValues.get(key) || null,
      setItem: (key, value) => storageValues.set(key, value),
    },
    el: (tag, className, text) => {
      const node = new FakeNode(tag);
      node.className = className || '';
      node.textContent = text || '';
      return node;
    },
    setStatus: (message, kind) => statuses.push({ message, kind }),
    onFocus: (token) => focuses.push([token, { empty: true }]),
    onChange: (nextState) => changes.push(nextState),
    requestFrame: (callback) => { frames.push(callback); return frames.length; },
    ResizeObserverCtor: FakeResizeObserver,
  });
  for (const token of ['a', 'b', 'c', 'd']) {
    state.terminals.set(token, { token, labelText: 'Session ' + token, exited: false, visible: false, host: new FakeNode() });
  }
  return {
    state,
    controller,
    terminalRoot,
    statusBar,
    documentRef,
    mounts,
    unmounts,
    disposes,
    focuses,
    resizes,
    statuses,
    changes,
    storageValues,
    frames,
    flushFrame: () => frames.shift()?.(),
    observer: () => FakeResizeObserver.instances.at(-1),
  };
}

function paneDrag(fixture, source = 'pane-0') {
  const icon = fixture.controller.view.paneSurfaces().find(({ id }) => id === source).providerIcon;
  const data = new Map();
  const dataTransfer = { setData: (key, value) => data.set(key, value) };
  const event = (type, extra = {}) => ({
    type, dataTransfer, preventDefault() { this.prevented = true; }, stopPropagation() {}, ...extra,
  });
  icon.dispatchEvent(event('dragstart'));
  return { icon, event, dataTransfer };
}

test('divider drag uses actual CSS content size for both regular and compact card insets', () => {
  for (const padding of [14, 4]) {
    const f = makeFixture();
    f.documentRef.defaultView = { getComputedStyle: () => ({ paddingLeft: `${padding}px`, paddingRight: `${padding}px`, paddingTop: `${padding}px`, paddingBottom: `${padding}px` }) };
    f.controller.setLayout('split-cols-2');
    const divider = f.controller.view.divider('vertical');
    divider.dispatchEvent({ type: 'pointerdown', button: 0, pointerId: 1, clientX: 50, currentTarget: divider });
    f.documentRef.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 50 + (100 - padding * 2 - 8) * 0.2 });
    assert.ok(Math.abs(parseFloat(f.terminalRoot.style.getPropertyValue('--terminal-split-columns-first')) - 0.7) < 1e-9);
    f.documentRef.dispatchEvent({ type: 'pointerup', pointerId: 1 });
  }
});

test('dragging the provider icon swaps occupied panes and focuses the moved session', () => {
  const fixture = makeFixture();
  fixture.controller.setLayout('split-cols-2');
  const sessions = [...fixture.state.terminals.values()];
  const { icon, event, dataTransfer } = paneDrag(fixture);
  assert.equal(icon.draggable, true);
  assert.equal(dataTransfer.effectAllowed, 'move');
  const target = fixture.controller.view.paneRoot('pane-1');
  const over = event('dragover');
  target.dispatchEvent(over);
  assert.equal(over.prevented, true);
  assert.equal(target.classList.contains('is-drop-target'), true);
  target.dispatchEvent(event('drop'));
  assert.deepEqual(fixture.state.panes.map(pane => pane.token), ['b', 'a', null, null]);
  assert.equal(fixture.state.activeToken, 'a');
  assert.equal(fixture.state.focusedPaneId, 'pane-1');
  assert.deepEqual([...fixture.state.terminals.values()], sessions);
  assert.equal(fixture.unmounts.length, 0);
  assert.equal(target.classList.contains('is-drop-target'), false);
  assert.equal(fixture.terminalRoot.classList.contains('is-session-dragging'), false);
});

test('dragging to an empty pane moves the session without collapsing the layout', () => {
  const fixture = makeFixture();
  fixture.controller.setLayout('grid-2x2');
  fixture.controller.clearPane('pane-3', { collapse: false });
  const { event } = paneDrag(fixture);
  fixture.controller.view.paneRoot('pane-3').dispatchEvent(event('drop'));
  assert.deepEqual(fixture.state.panes.map(pane => pane.token), [null, 'c', 'b', 'a']);
  assert.equal(fixture.state.layoutMode, 'grid-2x2');
  assert.equal(fixture.state.activeToken, 'a');
});

test('cancelled and same-pane drags leave sessions in place and clear feedback', () => {
  const fixture = makeFixture();
  fixture.controller.setLayout('split-rows-2');
  const { icon, event } = paneDrag(fixture);
  assert.equal(fixture.terminalRoot.classList.contains('is-session-dragging'), true);
  fixture.controller.view.paneRoot('pane-1').dispatchEvent(event('dragover'));
  icon.dispatchEvent(event('dragend'));
  assert.equal(fixture.controller.view.paneRoot('pane-1').classList.contains('is-drop-target'), false);
  assert.deepEqual(fixture.state.panes.map(pane => pane.token), ['a', 'b', null, null]);
  const next = paneDrag(fixture);
  fixture.controller.view.paneRoot('pane-0').dispatchEvent(next.event('drop'));
  assert.deepEqual(fixture.state.panes.map(pane => pane.token), ['a', 'b', null, null]);
  assert.equal(fixture.terminalRoot.classList.contains('is-session-dragging'), false);
});

test('external drags, hidden targets and stale sources cannot replace pane sessions', () => {
  const fixture = makeFixture();
  fixture.controller.setLayout('split-main-left-3');
  const external = { type: 'dragover', preventDefault() { this.prevented = true; } };
  fixture.controller.view.paneRoot('pane-1').dispatchEvent(external);
  assert.equal(external.prevented, undefined);
  const hidden = paneDrag(fixture);
  fixture.controller.view.paneRoot('pane-3').dispatchEvent(hidden.event('drop'));
  assert.deepEqual(fixture.state.panes.map(pane => pane.token), ['a', 'b', 'c', null]);
  const stale = paneDrag(fixture);
  fixture.state.terminals.get('a').exited = true;
  fixture.controller.view.paneRoot('pane-1').dispatchEvent(stale.event('drop'));
  assert.deepEqual(fixture.state.panes.map(pane => pane.token), ['a', 'b', 'c', null]);
  assert.equal(fixture.terminalRoot.classList.contains('is-session-dragging'), false);
});

test('layout changes and controller stop cancel an ongoing session drag', () => {
  const fixture = makeFixture();
  fixture.controller.start();
  fixture.controller.setLayout('split-cols-2');
  const drag = paneDrag(fixture);
  fixture.controller.setLayout('grid-2x2');
  fixture.controller.view.paneRoot('pane-1').dispatchEvent(drag.event('drop'));
  assert.deepEqual(fixture.state.panes.map(pane => pane.token), ['a', 'c', 'b', 'd']);
  const next = paneDrag(fixture);
  fixture.controller.view.paneRoot('pane-1').dispatchEvent(next.event('dragover'));
  fixture.controller.stop();
  assert.equal(fixture.terminalRoot.classList.contains('is-session-dragging'), false);
  assert.equal(fixture.controller.view.paneRoot('pane-1').classList.contains('is-drop-target'), false);
});

test('mixed providers can swap in every split layout without changing their terminal hosts', () => {
  for (const mode of ['split-rows-2', 'split-cols-2', 'split-main-left-3', 'grid-2x2']) {
    const fixture = makeFixture();
    fixture.state.terminals.get('a').provider = 'codex';
    fixture.controller.setLayout(mode);
    const before = fixture.state.panes.map(pane => pane.token);
    const targetId = fixture.controller.getVisiblePaneIds().at(-1);
    const targetIndex = fixture.state.panes.findIndex(pane => pane.id === targetId);
    const host = fixture.state.terminals.get('a').host;
    const { event } = paneDrag(fixture);
    fixture.controller.view.paneRoot(targetId).dispatchEvent(event('drop'));
    const expected = [...before];
    [expected[0], expected[targetIndex]] = [expected[targetIndex], expected[0]];
    assert.deepEqual(fixture.state.panes.map(pane => pane.token), expected, mode);
    assert.equal(fixture.state.terminals.get('a').host, host);
    assert.equal(fixture.controller.view.paneSurfaces().find(pane => pane.id === targetId).providerIcon.dataset.provider, 'codex');
    assert.equal(fixture.resizes.at(-1).includes('a'), true);
  }
});

test('refresh cancels a drag when its source session changes and empty or exited icons cannot start one', () => {
  const fixture = makeFixture();
  fixture.controller.setLayout('split-cols-2');
  const { event } = paneDrag(fixture);
  fixture.controller.showSession('c', { paneId: 'pane-0' });
  assert.equal(fixture.terminalRoot.classList.contains('is-session-dragging'), false);
  fixture.controller.view.paneRoot('pane-1').dispatchEvent(event('drop'));
  assert.deepEqual(fixture.state.panes.map(pane => pane.token), ['c', 'b', null, null]);
  fixture.state.terminals.get('c').exited = true;
  fixture.controller.refresh();
  assert.equal(paneDrag(fixture).icon.draggable, false);
  assert.equal(fixture.terminalRoot.classList.contains('is-session-dragging'), false);
  fixture.controller.clearPane('pane-1', { collapse: false });
  assert.equal(paneDrag(fixture, 'pane-1').icon.draggable, false);
  assert.equal(fixture.terminalRoot.classList.contains('is-session-dragging'), false);
});

test('fixed layouts expose the requested visible pane geometry', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();

  for (const mode of ['split-rows-2', 'split-cols-2', 'split-main-left-3', 'grid-2x2']) {
    fixture.controller.setLayout(mode);
    const visible = fixture.state.panes.filter((pane) => !fixture.controller.view.paneRoot(pane.id).hidden);
    const expected = mode === 'split-main-left-3' ? 3 : (mode === 'grid-2x2' ? 4 : 2);
    assert.equal(visible.length, expected, mode);
    assert.equal(fixture.terminalRoot.dataset.layoutMode, mode);
    assert.equal(fixture.terminalRoot.dataset.focusedPaneId, 'pane-0', mode);
  }
});

test('split layouts expose only the divider orientation they need', () => {
  const fixture = makeFixture();
  const vertical = fixture.controller.view.divider('vertical');
  const horizontal = fixture.controller.view.divider('horizontal');

  assert.equal(vertical.hidden, true);
  assert.equal(horizontal.hidden, true);

  fixture.controller.setLayout('split-cols-2');
  assert.equal(vertical.hidden, false);
  assert.equal(horizontal.hidden, true);
  assert.equal(vertical.getAttribute('role'), 'separator');
  assert.equal(vertical.getAttribute('aria-orientation'), 'vertical');
  assert.equal(vertical.getAttribute('aria-label'), '调整左右窗格宽度');

  fixture.controller.setLayout('split-rows-2');
  assert.equal(vertical.hidden, true);
  assert.equal(horizontal.hidden, false);
  assert.equal(horizontal.getAttribute('aria-orientation'), 'horizontal');
  assert.equal(horizontal.getAttribute('aria-label'), '调整上下窗格高度');

  fixture.controller.setLayout('grid-2x2');
  assert.equal(vertical.hidden, false);
  assert.equal(horizontal.hidden, false);
});

test('pointer dragging adjusts a vertical divider, persists it, and resizes visible terminals', () => {
  const fixture = makeFixture();
  fixture.controller.setLayout('split-cols-2');
  fixture.flushFrame();
  const divider = fixture.controller.view.divider('vertical');
  let prevented = false;

  divider.dispatchEvent({
    type: 'pointerdown',
    button: 0,
    pointerId: 7,
    clientX: 50,
    clientY: 20,
    currentTarget: divider,
    preventDefault: () => { prevented = true; },
  });
  assert.equal(prevented, true);
  assert.equal(fixture.terminalRoot.classList.contains('is-resizing'), true);

  fixture.documentRef.dispatchEvent({
    type: 'pointermove',
    pointerId: 7,
    clientX: 70,
    clientY: 20,
    preventDefault() {},
  });
  const ratio = Number.parseFloat(
    fixture.terminalRoot.style.getPropertyValue('--terminal-split-columns-first'),
  );
  assert.ok(ratio > 0.7 && ratio < 0.73, ratio);
  assert.equal(fixture.frames.length, 1);

  fixture.flushFrame();
  assert.deepEqual(fixture.resizes.at(-1), ['a', 'b']);
  fixture.documentRef.dispatchEvent({ type: 'pointerup', pointerId: 7 });
  assert.equal(fixture.terminalRoot.classList.contains('is-resizing'), false);

  const persisted = JSON.parse(fixture.storageValues.get('terminal-layout-split-ratios'));
  assert.deepEqual(persisted['split-cols-2'].vertical, { first: ratio });
});

test('horizontal divider keyboard controls clamp and resize its row split', () => {
  const fixture = makeFixture();
  fixture.controller.setLayout('split-rows-2');
  const divider = fixture.controller.view.divider('horizontal');
  let prevented = 0;

  divider.dispatchEvent({ type: 'keydown', key: 'ArrowDown', shiftKey: false, preventDefault: () => { prevented += 1; } });
  assert.equal(divider.getAttribute('aria-valuenow'), '52');
  divider.dispatchEvent({ type: 'keydown', key: 'Home', preventDefault: () => { prevented += 1; } });
  assert.equal(divider.getAttribute('aria-valuenow'), '16');
  divider.dispatchEvent({ type: 'keydown', key: 'End', preventDefault: () => { prevented += 1; } });
  assert.equal(divider.getAttribute('aria-valuenow'), '84');
  divider.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', preventDefault: () => { prevented += 1; } });
  assert.equal(divider.getAttribute('aria-valuenow'), '84');
  assert.equal(prevented, 3);
});

test('saved split ratios restore independently for each layout', () => {
  const fixture = makeFixture({
    splitRatios: {
      'split-cols-2': { vertical: { first: 0.72 } },
      'split-rows-2': { horizontal: { first: 0.28 } },
    },
  });

  fixture.controller.setLayout('split-cols-2');
  assert.equal(fixture.controller.view.divider('vertical').getAttribute('aria-valuenow'), '72');
  assert.equal(
    fixture.terminalRoot.style.getPropertyValue('--terminal-split-columns-first'),
    '0.72fr',
  );

  fixture.controller.setLayout('split-rows-2');
  assert.equal(fixture.controller.view.divider('horizontal').getAttribute('aria-valuenow'), '28');
  assert.equal(
    fixture.terminalRoot.style.getPropertyValue('--terminal-split-rows-first'),
    '0.28fr',
  );
});

test('pane headers combine identity, status, usage, and clear without a footer or current marker', () => {
  const fixture = makeFixture();
  const firstRoot = fixture.controller.view.paneRoot('pane-0');
  const firstHeader = firstRoot.children[0];

  assert.deepEqual(firstHeader.children.map((child) => child.className), [
    'terminal-pane-provider',
    'terminal-pane-identity',
    'terminal-pane-state',
    'terminal-pane-usage-summary',
    'terminal-pane-clear',
  ]);
  assert.deepEqual(firstRoot.children.map(child => child.className), ['terminal-pane-header', 'terminal-pane-body']);
  assert.ok(fixture.terminalRoot.children.some(child => child.className === 'terminal-pane-usage-details'));
  assert.equal(firstHeader.children[0].hidden, true);
  assert.match(firstRoot.getAttribute('aria-label'), /当前焦点/);
  assert.equal(fixture.controller.view.paneRoot('pane-1').children[0].children[0].getAttribute('aria-hidden'), 'true');
  assert.equal(firstHeader.children.some((child) => child.className === 'terminal-pane-title'), false);
  assert.equal(firstHeader.children[2].hidden, true, 'empty pane has no running status');
  assert.equal(fixture.controller.view.paneUsageSummary('pane-0').disabled, true);
});

test('focused pane changes its border state without adding a label slot', () => {
  const fixture = makeFixture();
  fixture.controller.setLayout('split-cols-2');
  fixture.controller.view.paneBody('pane-1').click();

  assert.equal(fixture.controller.view.paneRoot('pane-0').classList.contains('is-focused'), false);
  assert.equal(fixture.controller.view.paneRoot('pane-1').classList.contains('is-focused'), true);
  assert.doesNotMatch(fixture.controller.view.paneRoot('pane-0').getAttribute('aria-label'), /当前焦点/);
  assert.match(fixture.controller.view.paneRoot('pane-1').getAttribute('aria-label'), /当前焦点/);
});

test('pane product icon follows the assigned terminal and clearing preserves the terminal', () => {
  const f=makeFixture();
  f.state.terminals.get('b').provider='codex';
  f.controller.showSession('b',{paneId:'pane-0'});
  const surface=f.controller.view.paneSurfaces()[0];
  assert.equal(surface.providerIcon.hidden,false);
  assert.equal(surface.providerIcon.dataset.provider,'codex');
  assert.equal(surface.providerIcon.children[0].getAttribute('aria-label'),'Codex');
  assert.doesNotMatch(surface.clear.textContent, /×/);
  assert.match(surface.clear.innerHTML, /<svg[^>]*aria-hidden="true"/);
  assert.match(surface.clear.title, /移出当前窗格/);
  assert.match(surface.clear.title,/会话保持打开/);
  assert.equal(surface.clear.getAttribute('aria-label'), surface.clear.title);
  surface.clear.click();
  assert.equal(f.state.terminals.has('b'),true);
  assert.equal(surface.providerIcon.hidden,true);
  assert.equal(surface.clear.disabled, true);
  assert.equal(surface.clear.title, '当前窗格为空');
  f.controller.showSession('b', { paneId: 'pane-0' });
  assert.equal(surface.clear.disabled, false);
  assert.equal(surface.selector.value, 'b');
});

test('header status follows actual waiting state and keeps CLI approval in the terminal', () => {
  const f = makeFixture();
  f.controller.showSession('a', { paneId: 'pane-0' });
  f.state.runningAgents.set('a', { waitingFor: 'approval' });
  f.controller.view.updateStatuses(f.state, () => 'blocked');
  const header = f.controller.view.paneRoot('pane-0').children[0];
  const statusGroup = header.children.find(child => child.className === 'terminal-pane-state');
  const [status, note] = statusGroup.children;
  assert.equal(statusGroup.hidden, false);
  assert.equal(status.textContent, '待审批');
  assert.equal(note.textContent, '在 CLI 中处理审批');
  assert.equal(note.hidden, false);
  assert.match(status.title, /在 CLI 中处理审批/);
  f.controller.view.updateStatuses(f.state, () => 'working');
  assert.equal(status.textContent, '执行中');
  assert.equal(note.hidden, true);
  assert.equal(note.textContent, '', 'the project is already in the identity, not a second status');
  f.state.terminals.get('a').exited = true;
  f.controller.view.updateStatuses(f.state, () => 'blocked');
  assert.equal(status.textContent, '会话已退出');
  assert.doesNotMatch(status.title, /CLI/);
  assert.equal(note.hidden, true);
  f.controller.clearPane('pane-0');
  assert.equal(statusGroup.hidden, true);
});

test('switching a pane clears the old session approval guidance before the new status is applied', () => {
  const f = makeFixture();
  f.controller.showSession('a', {paneId: 'pane-0'});
  f.state.runningAgents.set('a', {waitingFor: 'approval'});
  f.controller.view.updateStatuses(f.state, () => 'blocked');
  const group = f.controller.view.paneRoot('pane-0').children[0].children.find(child => child.className === 'terminal-pane-state');
  const [status, note] = group.children;
  assert.equal(note.textContent, '在 CLI 中处理审批');
  f.controller.showSession('b', {paneId: 'pane-0'});
  assert.equal(note.hidden, true);
  assert.doesNotMatch(status.title, /待审批/);
  f.controller.view.updateStatuses(f.state, () => 'working');
  assert.equal(status.textContent, '执行中');
  assert.equal(note.hidden, true);
});

test('pane shows Antigravity background tasks alongside input and approval waits', () => {
  const f = makeFixture();
  f.controller.showSession('a', { paneId: 'pane-0' });
  const [status, note] = f.controller.view.paneRoot('pane-0').children[0].children.find(child => child.className === 'terminal-pane-state').children;
  f.state.runningAgents.set('a', { provider: 'antigravity', backgroundTasks: 1 });
  f.controller.view.updateStatuses(f.state, () => 'open');
  assert.equal(status.textContent, '等待输入 · 1 个后台任务运行中');
  assert.equal(status.dataset.status, 'open');

  f.state.runningAgents.set('a', { provider: 'antigravity', waitingFor: 'approval', backgroundTasks: 2 });
  f.controller.view.updateStatuses(f.state, () => 'blocked');
  assert.equal(status.textContent, '待审批 · 2 个后台任务运行中');
  assert.equal(status.dataset.status, 'blocked');
  assert.equal(note.textContent, '在 CLI 中处理审批');

  f.state.terminals.get('a').exited = true;
  f.controller.view.updateStatuses(f.state, () => 'blocked');
  assert.equal(status.textContent, '会话已退出');
  f.state.terminals.get('a').exited = false;
  f.state.runningAgents.set('a', { provider: 'antigravity' });
  f.controller.view.updateStatuses(f.state, () => 'open');
  assert.equal(status.textContent, '等待输入');
});

test('pane mutations notify the usage surface after DOM state is synchronized', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();

  assert.ok(fixture.changes.length >= 1);
  const initialChanges = fixture.changes.length;
  fixture.controller.setLayout('split-cols-2');

  assert.ok(fixture.changes.length > initialChanges);
  assert.equal(fixture.changes.at(-1), fixture.state);
});

test('layout controller restores a valid saved mode and normalizes invalid storage', async () => {
  const saved = makeFixture({ layoutMode: 'grid-2x2' });
  await saved.controller.initialize();
  assert.equal(saved.state.layoutMode, 'grid-2x2');
  assert.equal(saved.controller.getVisiblePaneIds().length, 4);

  const invalid = makeFixture({ layoutMode: 'manual-drag' });
  await invalid.controller.initialize();
  assert.equal(invalid.state.layoutMode, 'single');
  assert.equal(invalid.controller.setLayout('split-rows-2'), 'split-rows-2');
  assert.equal(invalid.storageValues.get('terminal-layout-mode'), 'split-rows-2');
});

test('changing layout keeps the selected mode across stop and start', async () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('grid-2x2');
  fixture.controller.stop();
  fixture.controller.start();
  await fixture.controller.initialize();

  assert.equal(fixture.state.layoutMode, 'grid-2x2');
  assert.equal(fixture.controller.getVisiblePaneIds().length, 4);
});

test('reselecting four-pane layout is idempotent and preserves exact pane assignments', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('grid-2x2');
  const first = fixture.state.panes.map((pane) => pane.token);

  fixture.controller.setLayout('grid-2x2');

  assert.deepEqual(first, ['a', 'c', 'b', 'd']);
  assert.deepEqual(fixture.state.panes.map((pane) => pane.token), first);
});

test('layout changes retain sessions in stable order and clear panes removed by the preset', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('grid-2x2');

  assert.deepEqual(fixture.state.panes.map((pane) => pane.token), ['a', 'c', 'b', 'd']);
  fixture.controller.setLayout('split-main-left-3');
  assert.deepEqual(fixture.state.panes.map((pane) => pane.token), ['a', 'b', 'c', null]);
  assert.deepEqual(fixture.unmounts.map(([token]) => token), ['d']);
  fixture.controller.setLayout('split-cols-2');
  assert.deepEqual(fixture.state.panes.map((pane) => pane.token), ['a', 'b', null, null]);
  assert.deepEqual(fixture.unmounts.map(([token]) => token), ['d', 'c']);
  assert.equal(fixture.state.layoutMode, 'split-cols-2');
});

test('layout switching batches one resize after pane geometry settles', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();

  fixture.controller.setLayout('split-cols-2');

  assert.equal(fixture.frames.length, 1);
  assert.deepEqual(fixture.resizes, []);
  fixture.flushFrame();
  assert.deepEqual(fixture.resizes, [['a', 'b']]);
});

test('showing an existing session focuses its original pane and never duplicates it', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('split-cols-2');
  fixture.controller.showSession('a', { paneId: 'pane-0', focus: false });
  fixture.controller.showSession('a', { paneId: 'pane-1' });

  assert.deepEqual(fixture.state.panes.map((pane) => pane.token), ['a', 'b', null, null]);
  assert.equal(fixture.state.panes.filter((pane) => pane.token === 'a').length, 1);
  assert.equal(fixture.state.focusedPaneId, 'pane-0');
  assert.deepEqual(fixture.focuses.at(-1), ['a', { focus: true }]);
});

test('choosing another visible session in a pane selector swaps both panes and keeps focus at the selector', () => {
  for (const mode of ['split-rows-2', 'split-cols-2', 'split-main-left-3', 'grid-2x2']) {
    const fixture = makeFixture();
    fixture.controller.initialize();
    fixture.controller.setLayout(mode);
    fixture.controller.start();
    const ids = fixture.controller.getVisiblePaneIds();
    for (const targetId of ids) {
      for (const sourceId of ids.filter((id) => id !== targetId)) {
        const before = fixture.state.panes.map((pane) => pane.token);
        const target = fixture.state.panes.find((pane) => pane.id === targetId);
        const source = fixture.state.panes.find((pane) => pane.id === sourceId);
        const targetToken = target.token;
        const sourceToken = source.token;
        const sessions = new Map(fixture.state.terminals);
        const selector = fixture.controller.view.paneSelector(targetId);
        const mountStart = fixture.mounts.length;
        selector.value = sourceToken;
        selector.dispatchEvent({ type: 'change', target: selector });

        assert.deepEqual(fixture.state.panes.map((pane) => pane.token), before.map((token) =>
          token === targetToken ? sourceToken : token === sourceToken ? targetToken : token), mode);
        assert.equal(fixture.controller.view.paneSelector(targetId).value, sourceToken);
        assert.equal(fixture.controller.view.paneSelector(sourceId).value, targetToken);
        assert.equal(fixture.state.focusedPaneId, targetId);
        assert.equal(fixture.state.activeToken, sourceToken);
        assert.deepEqual(fixture.focuses.at(-1), [sourceToken, { focus: true }]);
        const mounts = fixture.mounts.slice(mountStart);
        assert.ok(mounts.some(([token, body]) => token === sourceToken && body === fixture.controller.view.paneBody(targetId)));
        assert.ok(mounts.some(([token, body]) => token === targetToken && body === fixture.controller.view.paneBody(sourceId)));
        assert.deepEqual(fixture.state.terminals, sessions);
        assert.equal(fixture.unmounts.length, 0);
        assert.equal(fixture.state.layoutMode, mode);
      }
    }
    fixture.controller.stop();
  }
});

test('clearing a pane collapses a two-pane layout to single and keeps the other session', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('split-cols-2');
  fixture.controller.showSession('a', { paneId: 'pane-0', focus: false });
  fixture.controller.showSession('b', { paneId: 'pane-1' });
  const [first, second] = fixture.controller.view.paneSurfaces();
  assert.equal(second.clear.title, '收起此窗格（会话保持打开）');
  assert.equal(second.clear.getAttribute('aria-label'), second.clear.title);
  second.clear.click();

  assert.equal(fixture.state.layoutMode, 'single');
  assert.equal(first.clear.title, '移出当前窗格（会话保持打开）');
  assert.equal(fixture.state.terminals.get('b').exited, false);
  assert.deepEqual(fixture.state.panes.map((pane) => pane.token), ['a', null, null, null]);
  assert.deepEqual(fixture.unmounts.map(([token]) => token), ['b']);
  assert.deepEqual(fixture.focuses.at(-1), ['a', { focus: true }]);
});

test('clearing the main pane of a three-pane layout keeps the remaining panes stacked', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('split-main-left-3');
  fixture.controller.clearPane('pane-0');

  assert.equal(fixture.state.layoutMode, 'split-rows-2');
  assert.deepEqual(fixture.state.panes.map((pane) => pane.token), ['b', 'c', null, null]);
  assert.deepEqual(fixture.unmounts.map(([token]) => token), ['a']);
});

test('clearing a side pane of a three-pane layout keeps the main and remaining side pane side by side', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('split-main-left-3');
  fixture.controller.clearPane('pane-1');

  assert.equal(fixture.state.layoutMode, 'split-cols-2');
  assert.deepEqual(fixture.state.panes.map((pane) => pane.token), ['a', 'c', null, null]);
  assert.deepEqual(fixture.unmounts.map(([token]) => token), ['b']);
});

test('clearing a non-focused pane keeps focus on the surviving session after reflow', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('split-main-left-3');
  fixture.controller.view.paneBody('pane-2').click();
  fixture.controller.clearPane('pane-1');

  assert.equal(fixture.state.layoutMode, 'split-cols-2');
  assert.equal(fixture.state.focusedPaneId, 'pane-1');
  assert.equal(fixture.state.activeToken, 'c');
  assert.deepEqual(fixture.focuses.at(-1), ['c', { focus: true }]);
});

test('clearing any four-pane slot collapses to three panes without reassigning the cleared session', () => {
  for (const paneId of ['pane-0', 'pane-1', 'pane-2', 'pane-3']) {
    const fixture = makeFixture();
    fixture.controller.initialize();
    fixture.controller.setLayout('grid-2x2');
    const clearedToken = fixture.state.panes.find((pane) => pane.id === paneId).token;
    fixture.controller.clearPane(paneId);

    assert.equal(fixture.state.layoutMode, 'split-main-left-3', paneId);
    const expectedTokens = {
      'pane-0': ['b', 'c', 'd', null],
      'pane-1': ['a', 'b', 'd', null],
      'pane-2': ['a', 'c', 'd', null],
      'pane-3': ['a', 'b', 'c', null],
    }[paneId];
    assert.deepEqual(fixture.state.panes.map((pane) => pane.token), expectedTokens, paneId);
    assert.equal(fixture.state.panes.some((pane) => pane.token === clearedToken), false, paneId);
    assert.equal(fixture.controller.getVisiblePaneIds().length, 3, paneId);
    assert.equal(fixture.storageValues.get('terminal-layout-mode'), 'split-main-left-3', paneId);
    assert.deepEqual(fixture.unmounts.map(([token]) => token), [clearedToken], paneId);
  }
});

test('assigning a session to an occupied pane unmounts the displaced session', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('single');
  fixture.controller.showSession('b', { paneId: 'pane-0', focus: false });

  assert.deepEqual(fixture.state.panes.map((pane) => pane.token), ['b', null, null, null]);
  assert.equal(fixture.unmounts.at(-1)[0], 'a');
});

test('resize observer batches the tokens assigned to visible panes', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('split-cols-2');
  fixture.flushFrame();
  fixture.controller.start();
  const pane0 = fixture.controller.view.paneBody('pane-0');
  const pane1 = fixture.controller.view.paneBody('pane-1');
  fixture.observer().callback([{ target: pane0 }, { target: pane1 }]);
  assert.equal(fixture.frames.length, 1);
  fixture.flushFrame();
  assert.deepEqual(fixture.resizes.at(-1).sort(), ['a', 'b']);
  fixture.controller.stop();
});

test('resize observer batches only visible pane tokens', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('split-cols-2');
  fixture.flushFrame();
  fixture.controller.showSession('a', { paneId: 'pane-0', focus: false });
  fixture.controller.showSession('b', { paneId: 'pane-1', focus: false });
  const pane0Body = fixture.controller.view.paneBody('pane-0');
  const pane1Body = fixture.controller.view.paneBody('pane-1');
  fixture.observer().callback([{ target: pane0Body }, { target: pane1Body }]);
  assert.equal(fixture.frames.length, 1);
  fixture.flushFrame();
  assert.deepEqual(fixture.resizes.at(-1).sort(), ['a', 'b']);
});

test('clicking a pane updates focus without hiding the other visible pane', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('split-cols-2');
  fixture.controller.showSession('a', { paneId: 'pane-0', focus: false });
  fixture.controller.showSession('b', { paneId: 'pane-1', focus: false });
  fixture.controller.view.paneBody('pane-1').click();

  assert.equal(fixture.state.focusedPaneId, 'pane-1');
  assert.equal(fixture.state.activeToken, 'b');
  assert.equal(fixture.terminalRoot.dataset.focusedPaneId, 'pane-1');
  assert.equal(fixture.controller.view.paneRoot('pane-0').hidden, false);
  assert.equal(fixture.controller.view.paneRoot('pane-1').hidden, false);
});

test('clicking a pane selector updates the pane without stealing native select focus', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('split-cols-2');
  fixture.controller.view.paneSelector('pane-0').click();

  assert.equal(fixture.state.focusedPaneId, 'pane-0');
  assert.deepEqual(fixture.focuses.at(-1), ['a', { focus: false }]);
});

test('pane picker groups by project, preserves navigation order and swaps sessions across projects', () => {
  const { controller, state } = makeFixture();
  state.projectFavorites = ['D:/server/api'];
  controller.initialize();
  controller.setLayout('split-cols-2');
  controller.setSessionOptions([
    { token: 'c', label: 'Third', dir: 'C:/client/api', provider: 'antigravity' },
    { token: 'b', label: 'Second', dir: 'd:/server/api/', provider: 'codex' },
    { token: 'a', label: 'First', dir: 'c:\\CLIENT\\api\\', provider: 'codex' },
    { token: 'closed', dir: 'D:/closed', label: 'Not running' },
  ]);
  const selector = controller.view.paneSelector('pane-0');
  const [empty, ...groups] = selector.children;
  assert.equal(empty.value, '');
  assert.equal(empty.textContent, '选择运行中的会话');
  assert.deepEqual(groups.map(group => group.label), ['api · server', 'api · client', '未指定项目']);
  assert.ok(groups.every(group => group.tagName === 'OPTGROUP'));
  assert.deepEqual(groups.map(group => group.children.map(option => option.value)), [['b'], ['c', 'a'], ['d']]);
  assert.equal(groups[1].children[0].textContent, 'Third · Antigravity');
  assert.equal(groups[1].children[0].title, 'Third · Antigravity · C:/client/api');
  assert.equal(selector.value, 'a');
  assert.equal(selector.title, 'First · Codex · c:\\CLIENT\\api\\');
  selector.value = 'b';
  selector.dispatchEvent({ type: 'change' });
  assert.deepEqual(state.panes.slice(0, 2).map(pane => pane.token), ['b', 'a']);
  selector.value = '';
  selector.dispatchEvent({ type: 'change' });
  assert.equal(state.layoutMode, 'split-cols-2');
  assert.equal(selector.value, '');
  assert.equal(controller.view.paneSelector('pane-1').value, 'a');
});

test('shrinking layout to single keeps the focused pane session and empty split panes can collapse directly', () => {
  const f = makeFixture();
  f.controller.setLayout('split-cols-2');
  f.controller.focusPane('pane-1');
  assert.equal(f.state.activeToken, 'b');

  // Triggering layout menu downgrade from right pane preserves 'b' instead of dropping it for 'a'.
  const singleOption = f.statusBar.children[0].children[1].children.find(node => node.dataset.layoutMode === 'single');
  singleOption.click();
  assert.equal(f.state.layoutMode, 'single');
  assert.equal(f.state.panes[0].token, 'b');
  assert.equal(f.state.activeToken, 'b');

  // Removing a split session leaves an empty pane whose collapse button stays enabled.
  f.controller.setLayout('split-cols-2');
  f.controller.removeSession(f.state.panes[1].token);
  const emptySurface = f.controller.view.paneSurfaces()[1];
  assert.equal(emptySurface.clear.disabled, false);
  assert.match(emptySurface.clear.title, /收起空窗格/);
  emptySurface.clear.click();
  assert.equal(f.state.layoutMode, 'single');
});

test('pointerdown on an unfocused pane syncs focusedPaneId immediately without waiting for body click', () => {
  const f = makeFixture();
  f.controller.setLayout('split-cols-2');
  assert.equal(f.state.focusedPaneId, 'pane-0');
  const pane1Root = f.controller.view.paneRoot('pane-1');
  pane1Root.dispatchEvent({ type: 'pointerdown', target: f.controller.view.paneBody('pane-1') });
  assert.equal(f.state.focusedPaneId, 'pane-1');
  assert.equal(pane1Root.classList.contains('is-focused'), true);
});

test('the picker has only its placeholder when no session is open', () => {
  const { controller, state } = makeFixture();
  state.terminals.clear();
  controller.initialize();
  controller.setSessionOptions([]);
  const selector = controller.view.paneSelector('pane-0');
  assert.deepEqual(selector.children.map(option => option.value), ['']);
});

test('an exited assigned session keeps its pane label and disabled selector option', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('single');
  fixture.controller.setSessionOptions([{ token: 'a', label: 'Cached A' }]);
  fixture.state.terminals.get('a').exited = true;
  fixture.controller.handleTerminalExit('a');

  const selector = fixture.controller.view.paneSelector('pane-0');
  const group = selector.children.find(item => item.label === '未指定项目');
  const selected = group.children.find((option) => option.value === 'a');
  assert.equal(selector.value, 'a');
  assert.equal(selected.disabled, true);
  assert.equal(selected.textContent, 'Session a（已退出） · Claude');
  assert.equal(selected.title, 'Session a（已退出） · Claude · 未指定项目');
  const { clear } = fixture.controller.view.paneSurfaces()[0];
  assert.equal(clear.title, '移出当前窗格（会话已退出）');
  assert.equal(clear.getAttribute('aria-label'), clear.title);
});

test('focusing an empty pane moves DOM focus onto that pane slot so keyboard input leaves the previous terminal', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('split-cols-2');
  fixture.controller.removeSession('b');
  const pane1Root = fixture.controller.view.paneRoot('pane-1');
  let focused = 0;
  pane1Root.focus = () => { focused += 1; };
  assert.equal(pane1Root.tabIndex, -1);

  fixture.controller.focusPane('pane-1');
  assert.equal(fixture.state.focusedPaneId, 'pane-1');
  assert.equal(fixture.state.activeToken, null);
  assert.equal(focused, 1);

  fixture.controller.focusPane('pane-1', { focus: false });
  assert.equal(focused, 1, 'focus: false must not steal DOM focus');
});

test('abnormal terminal exit shows exit code in pane header, keeps detailed status, and clearing disposes the exited session', () => {
  const fixture = makeFixture();
  fixture.controller.initialize();
  fixture.controller.setLayout('single');
  fixture.controller.showSession('a', { paneId: 'pane-0' });

  const session = fixture.state.terminals.get('a');
  session.exited = true;
  session.exitInfo = { killed: false, hasCode: true, code: 0xC0000005, abnormal: true };
  fixture.controller.handleTerminalExit('a');
  fixture.controller.view.updateStatuses(fixture.state, () => 'working');

  const header = fixture.controller.view.paneRoot('pane-0').children[0];
  const [status] = header.children.find((child) => child.className === 'terminal-pane-state').children;
  assert.equal(status.textContent, '异常退出 · 0xC0000005（内存访问冲突）');
  assert.equal(status.dataset.status, 'failed');
  assert.match(fixture.statuses.at(-1).message, /Session a 异常退出（退出码 0xC0000005（内存访问冲突））/);

  fixture.controller.clearPane('pane-0');
  assert.deepEqual(fixture.disposes, ['a']);
});

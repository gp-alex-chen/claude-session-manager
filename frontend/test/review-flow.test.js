import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentController } from '../src/agents/controller.js';
import { playReviewReturn, disposeReviewConnections } from '../src/reviews/flow.js';
import { reviewHierarchy } from '../src/reviews/hierarchy.js';
import { renderSessionList, updateNavigationPresentation } from '../src/sessions/view.js';
import { createAppState } from '../src/state/app-state.js';
import { FakeNode, session } from './fixtures/session-ui.js';

const rect = (left, top, width, height) => ({left, top, width, height, right: left + width, bottom: top + height});

// Use the real session renderer and status controller with controllable layout
// and timers. No browser or native CLI is required for the behavior tests.
class LayoutNode extends FakeNode {
  constructor(documentRef, tag) {
    super();
    this.ownerDocument = documentRef;
    this.tag = tag;
    this.rect = rect(0, 0, 0, 0);
    this.offsetWidth = 22;
    this.offsetHeight = 22;
    const values = new Map();
    this.style = {setProperty: (name, value) => values.set(name, String(value)), getPropertyValue: name => values.get(name) || ''};
  }
  set className(value) { this.classList.values = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classList.values].join(' '); }
  setAttribute(name, value) {
    super.setAttribute(name, value);
    if (name === 'class') this.className = value;
  }
  getAttribute(name) { return this.attributes.get(name); }
  querySelectorAll(selector) {
    const match = node => {
      const [, name, id] = /^\.([\w-]+)(?:\[data-id="([^"]+)"\])?$/.exec(selector) || [];
      return node.classList.contains(name) && (id === undefined || node.dataset.id === id);
    };
    return this.children.flatMap(child => [...(match(child) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  getBoundingClientRect() { return this.tag === 'svg' ? this.parentNode.rect : this.rect; }
  remove() {
    if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this);
    this.parentNode = null;
  }
  removeEventListener(name, callback) {
    if (this.listeners.get(name) === callback) this.listeners.delete(name);
  }
}

function fixture(firstProvider = 'codex') {
  let now = 100;
  let nextTimer = 0;
  const timers = new Map();
  const observers = [];
  const windowRef = {
    performance: {now: () => now},
    setTimeout(callback, delay) {
      const id = ++nextTimer;
      timers.set(id, {callback, at: now + delay});
      return id;
    },
    clearTimeout: id => timers.delete(id),
    ResizeObserver: class {
      constructor(callback) {this.callback = callback;this.targets = new Set();observers.push(this);}
      observe(target) {this.targets.add(target);}
      disconnect() {this.targets.clear();}
    },
  };
  const advance = ms => {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      now = next[1].at;
      timers.delete(next[0]);
      next[1].callback();
    }
    now = end;
  };
  const doc = {defaultView: windowRef, createElementNS: (_, tag) => new LayoutNode(doc, tag)};
  const el = (tag, className, text) => {
    const node = new LayoutNode(doc, tag);
    node.className = className || '';
    node.textContent = text || '';
    return node;
  };
  const state = createAppState();
  state.agentProviders.set('codex', {hasStatus: true});
  state.agentProviders.set('antigravity', {hasStatus: true});
  const listRoot = el('div');
  const parent = {...session('codex:parent'), provider: 'codex'};
  const first = {...session(`${firstProvider}:first`), provider: firstProvider};
  const second = {...session('codex:second'), provider: 'codex'};
  const unrelated = {...session('codex:other'), provider: 'codex'};
  state.reviewSessions = [first, second].map((child, i) => ({id: `review-${i}`, parentId: parent.id,
    childId: child.id, runtimeToken: child.id, dir: child.dir, provider: child.provider}));
  for (const row of [parent, first, second, unrelated]) state.terminals.set(row.id, {exited: false});
  const refresh = () => updateNavigationPresentation({listRoot, state, agentController, projectStats: new Map()});
  const beeps = [];
  const agentController = createAgentController({state, listRoot, documentRef: null, GetAgents: async () => [],
    DebugLog() {}, NotifyBeep() {beeps.push('beep');}, setStatus() {}, refreshFoldState: refresh,
    setTimeoutFn: windowRef.setTimeout, clearTimeoutFn: windowRef.clearTimeout,
    setIntervalFn: () => 1, clearIntervalFn() {}});
  agentController.start();
  const layout = (parentHeight = 68) => {
    for (const body of listRoot.querySelectorAll('.group-body')) {
      let top = 20;
      for (const row of body.children.filter(child => child.classList.contains('session-item'))) {
        const left = row.dataset.reviewParentId ? 26 : 0;
        const height = row.classList.contains('fold-hidden') ? 0 : row.dataset.id === parent.id ? parentHeight : 50;
        row.rect = rect(left, top, 240 - left, height);
        row.querySelector('.s-name').rect = rect(left + 10, top + 11, 180, height ? 22 : 0);
        top += height;
      }
      body.rect = rect(0, 20, 240, top - 20);
    }
    for (const observer of observers) if (observer.targets.size) observer.callback();
    refresh();
  };
  const render = (rows = reviewHierarchy([parent, first, second, unrelated], state.reviewSessions, state)) => {
    renderSessionList({listRoot, list: rows, state, agentController, el,
      onStartNew() {}, onToggleGroup() {}, onOpen() {}, onClose() {}, onContextMenu() {}});
    layout();
  };
  const links = () => listRoot.querySelectorAll('.review-connection');
  const link = (index = 0) => links().find(node => node.dataset.reviewId === `review-${index}`);
  const guide = (index = 0) => listRoot.querySelectorAll('.review-connection-line').find(node => node.dataset.reviewId === `review-${index}`)
    || link(index)?.querySelector('.review-connection-line');
  const snapshot = (row, status, turnId = 'one', turnStatus) => ({sessionId: row.id,
    runtimeToken: state.realToNew.get(row.id) || row.id, provider: row.provider, kind: 'interactive',
    state: status, status: status === 'working' ? 'busy' : 'idle', turnId, turnStatus});
  const update = (...agents) => agentController.applyAgents(agents);
  const deliver = (reportId, reviewId = 'review-0') => playReviewReturn(listRoot, {kind: 'review_report', reviewId, reportId});
  return {state, listRoot, parent, first, second, unrelated, render, layout, refresh, links, link, guide,
    update, snapshot, advance, observers, agentController, beeps, deliver};
}

test('review lines connect the rendered parent and its own children, adapting to wrapped titles and folds', () => {
  const f = fixture();
  f.render();
  assert.equal(f.links().length, 2);
  const first = f.link();
  const second = f.link(1);
  assert.equal(first.dataset.flow, 'idle');
  assert.equal(first.parentNode.getAttribute('aria-hidden'), 'true');
  const path = f.guide();
  assert.ok(path, 'each relation has a guide');
  assert.ok(path.parentNode !== first && path.parentNode === first.parentNode.children[0],
    'base lines must not overpaint another review’s moving highlight');
  const original = path.getAttribute('d');
  const parent = f.listRoot.querySelector(`.session-item[data-id="${f.parent.id}"]`);
  const name = parent.querySelector('.s-name');
  const badge = parent.querySelector('.badge');
  const [sourceX, sourceY] = original.match(/^M ([\d.]+) ([\d.]+)/).slice(1).map(Number);
  assert.equal(sourceX, name.rect.left + badge.offsetWidth / 2 - parent.parentNode.rect.left);
  assert.ok(sourceY > name.rect.top + badge.offsetHeight - parent.parentNode.rect.top);
  assert.doesNotMatch(original, / C /, 'connector should be a direct L-shape without an S-curve wiggle');
  assert.match(original, /^M [\d.]+ [\d.]+ V [\d.]+ Q [\d.]+ [\d.]+ [\d.]+ [\d.]+ H [\d.]+$/);
  assert.notEqual(f.guide(1).getAttribute('d'), original);
  f.layout(90);
  assert.notEqual(path.getAttribute('d'), original, 'the elbow follows the actual child, not a fixed row height');
  assert.equal(path.getAttribute('d'), first.querySelector('.review-connection-head').getAttribute('d'));

  const child = f.listRoot.querySelector(`.session-item[data-id="${f.first.id}"]`);
  child.classList.add('fold-hidden');
  f.refresh();
  assert.equal(first.dataset.visible, 'false');
  assert.equal(path.dataset.visible, 'false');
  assert.equal(second.dataset.visible, 'true');
  f.render([{...f.first, reviewId: 'review-0', reviewParentId: f.parent.id}]);
  assert.equal(f.links().length, 0, 'an absent parent must not produce a dangling connection');
});

test('only a working review flows forward and a confirmed report flows back once', () => {
  const f = fixture();
  f.render();
  f.update(f.snapshot(f.parent, 'working'), f.snapshot(f.first, 'working'), f.snapshot(f.second, 'idle'));
  assert.equal(f.link().dataset.flow, 'forward');
  assert.equal(f.link(1).dataset.flow, 'idle');
  for (const kind of ['blocked', 'failed', 'interrupted', 'idle']) {
    f.update(f.snapshot(f.first, kind, 'one', kind === 'idle' ? 'inProgress' : kind));
    assert.equal(f.link().dataset.flow, 'idle', `${kind} must not look like a delivery`);
    f.update(f.snapshot(f.first, 'working', 'one', 'inProgress'));
    assert.equal(f.link().dataset.flow, 'forward');
  }
  const done = f.snapshot(f.first, 'idle', 'one', 'completed');
  f.update(done, f.snapshot(f.parent, 'idle', 'parent-turn', 'completed'));
  assert.equal(f.link().dataset.flow, 'idle', 'a native completion is not a report delivery');
  playReviewReturn(f.listRoot, {kind: 'review_feedback', reviewId: 'review-0', reportId: 'one'});
  playReviewReturn(f.listRoot, {kind: 'file_instruction', reviewId: 'review-0', reportId: 'one'});
  assert.equal(f.link().dataset.flow, 'idle', 'generic invalidations must not resemble delivery');
  f.deliver('unrelated', 'not-a-review');
  assert.equal(f.link().dataset.flow, 'idle');
  f.deliver('report-one');
  assert.equal(f.link().dataset.flow, 'return');
  assert.equal(f.link(1).dataset.flow, 'idle');
  f.advance(1400);
  assert.equal(f.link().dataset.flow, 'return', 'return pulse stays visible through its second pass');
  f.update(done);
  f.deliver('report-one');
  f.advance(1050);
  f.deliver('report-one');
  assert.equal(f.link().dataset.flow, 'idle', 'a repeated receipt cannot extend or replay the pulse');
  f.update(f.snapshot(f.first, 'working', 'two', 'inProgress'));
  assert.equal(f.link().dataset.flow, 'forward');
  f.deliver('report-two');
  assert.equal(f.link().dataset.flow, 'return', 'the report can be delivered while its agent is still replying');
  f.advance(2450);
  assert.equal(f.link().dataset.flow, 'forward', 'working state resumes after the return pulse');
  // Explicit feedback delivery back to the main session uses its own distinct delivery ID.
  f.deliver('feedback:task-1');
  assert.equal(f.link().dataset.flow, 'return');
  f.advance(2450);
  assert.equal(f.link().dataset.flow, 'forward');
});

test('review flow uses the sending provider, retains its pause over rerenders, and delivers immediately', () => {
  for (const provider of ['claude', 'antigravity']) {
    const f = fixture(provider);
    f.render();
    f.update(f.snapshot(f.first, 'working'), f.snapshot(f.second, 'working'));
    assert.equal(f.link().dataset.provider, f.parent.provider, 'forward uses the original agent color');
    assert.equal(f.link(1).dataset.provider, f.parent.provider);
    // A 1.5s pass plus a 3s pause. Rerendering during the pause must not
    // start another visible pass (the old 1.8s modulo would do so).
    f.advance(2200);
    f.render();
    const head = () => f.link().querySelector('.review-connection-head');
    const delay = () => parseFloat(head().style.getPropertyValue('animation-delay'));
    assert.equal(delay(), -2200);
    f.advance(2600);
    f.render();
    assert.equal(delay(), -300, 'the next pass begins after the full 4.5s cycle');
    f.advance(1900);
    f.deliver('brand-report');
    assert.equal(f.link().dataset.flow, 'return', 'confirmed delivery interrupts the quiet interval');
    assert.equal(f.link().dataset.provider, provider, 'return uses the reviewing agent color');
    assert.equal(f.link(1).dataset.flow, 'forward');
    assert.equal(f.link(1).dataset.provider, f.parent.provider);
    f.advance(2450);
    assert.equal(f.link().dataset.flow, 'forward');
    assert.equal(f.link().dataset.provider, f.parent.provider, 'still-working review resumes its original color');
  }
});

test('history rerenders continue rather than replay a return, and filtering or closing removes its motion', () => {
  const f = fixture();
  f.render();
  const working = f.snapshot(f.first, 'working', 'one', 'inProgress');
  const done = f.snapshot(f.first, 'idle', 'one', 'completed');
  f.update(working);
  f.advance(300);
  const observer = f.observers.at(-1);
  f.render();
  assert.equal(observer.targets.size, 0, 'a rerender must release the discarded layout observer');
  assert.equal(f.link().dataset.flow, 'forward');
  assert.ok(parseFloat(f.link().querySelector('.review-connection-head').style.getPropertyValue('animation-delay')) <= -300);
  f.update(done);
  f.deliver('report-one');
  f.advance(300);
  f.render();
  assert.equal(f.link().dataset.flow, 'return');
  assert.ok(parseFloat(f.link().querySelector('.review-connection-head').style.getPropertyValue('animation-delay')) <= -300);
  f.advance(2150);
  assert.equal(f.link().dataset.flow, 'idle');

  f.update(f.snapshot(f.first, 'working', 'two', 'inProgress'));
  f.state.terminals.get(f.first.id).exited = true;
  f.refresh();
  assert.equal(f.link().dataset.flow, 'idle');
  f.update(f.snapshot(f.first, 'idle', 'two', 'completed'));
  assert.equal(f.link().dataset.flow, 'idle');
  f.render([f.parent]);
  f.deliver('hidden-report');
  assert.equal(f.links().length, 0);
  f.state.terminals.set(f.first.id, {exited: false});
  f.render();
  f.deliver('hidden-report');
  assert.equal(f.link().dataset.flow, 'idle', 'reopening a filtered row does not replay a delivery');
  disposeReviewConnections(f.listRoot);
  f.agentController.stop();
  assert.equal(f.links().length, 0);
  assert.ok(f.observers.every(item => item.targets.size === 0));
});

test('an already completed first snapshot is not a new review delivery', () => {
  const f = fixture();
  f.render();
  f.update(f.snapshot(f.first, 'idle', 'old', 'completed'));
  assert.equal(f.link().dataset.flow, 'idle');
});

test('AG report delivery is independent of its status and notification policy', () => {
  const f = fixture('antigravity');
  f.render();
  f.update(f.snapshot(f.first, 'working'));
  assert.equal(f.link().dataset.flow, 'forward');
  f.update(f.snapshot(f.first, 'idle'));
  assert.equal(f.link().dataset.flow, 'idle', 'idle alone is not a completion receipt');
  f.update({...f.snapshot(f.first, 'idle', 'unconfirmed', 'completed'), identityConfirmed: false});
  assert.equal(f.link().dataset.flow, 'idle');
  f.update(f.snapshot(f.first, 'working'));
  f.update({...f.snapshot(f.first, 'idle', 'native-1', 'completed'), identityConfirmed: true});
  assert.equal(f.link().dataset.flow, 'idle', 'native status cannot deliver a report');
  f.deliver('ag-publication');
  assert.equal(f.link().dataset.flow, 'return');
  assert.equal(f.beeps.length, 0, 'review delivery must not enable general notifications');
  f.advance(2450);
  f.deliver('ag-publication');
  assert.equal(f.link().dataset.flow, 'idle');
  f.deliver('ag-next');
  assert.equal(f.link().dataset.flow, 'return');
  f.render([f.parent]);
  f.render();
  f.deliver('ag-next');
  assert.equal(f.link().dataset.flow, 'idle', 'a filtered-out connection cannot replay a delivered report');
});

test('Claude completion notifications are preserved but cannot drive report delivery', () => {
  const f = fixture('claude');
  f.render();
  f.update(f.snapshot(f.first, 'working'));
  assert.equal(f.link().dataset.flow, 'forward');
  f.update(f.snapshot(f.first, 'blocked'));
  assert.equal(f.link().dataset.flow, 'idle');
  f.update(f.snapshot(f.first, 'working'));
  f.update(f.snapshot(f.first, 'done'));
  assert.equal(f.link().dataset.flow, 'idle');
  assert.equal(f.beeps.length, 1);
  f.deliver('claude-report');
  assert.equal(f.link().dataset.flow, 'return');
  assert.equal(f.beeps.length, 1);
});

test('review flow follows a provisional runtime through native identity binding', () => {
  const f = fixture();
  const token = 'new-codex-review-fixture';
  const terminal = f.state.terminals.get(f.first.id);
  f.state.terminals.delete(f.first.id);
  f.state.terminals.set(token, terminal);
  f.state.reviewSessions[0].runtimeToken = token;
  f.state.reviewSessions[0].childId = '';
  const temporary = {...f.first, id: token, temporary: true};
  f.render(reviewHierarchy([f.parent, temporary, f.second], f.state.reviewSessions, f.state));
  f.update({...f.snapshot(f.first, 'working', 'one', 'inProgress'), runtimeToken: token});
  assert.equal(f.link().dataset.flow, 'forward');
  f.advance(300);
  f.state.realToNew.set(f.first.id, token);
  f.state.newToReal.set(token, f.first.id);
  f.state.reviewSessions[0].childId = f.first.id;
  f.render();
  assert.equal(f.link().dataset.flow, 'forward');
  assert.ok(parseFloat(f.link().querySelector('.review-connection-head').style.getPropertyValue('animation-delay')) <= -300);
  f.update(f.snapshot(f.first, 'idle', 'one', 'completed'));
  assert.equal(f.link().dataset.flow, 'idle');
  f.deliver('paired-report');
  assert.equal(f.link().dataset.flow, 'return');
  f.state.newToReal.set(token, 'codex:switched');
  f.refresh();
  f.advance(2450);
  assert.equal(f.link().dataset.flow, 'idle', 'a switched runtime cannot resume forward motion');
});

test('a receipt belongs to its review relationship rather than the live terminal, and pending deletion prevents it', () => {
  const f = fixture();
  f.render();
  f.state.terminals.get(f.first.id).exited = true;
  f.refresh();
  f.deliver('closed-review-report');
  assert.equal(f.link().dataset.flow, 'return', 'a final report may arrive just after its terminal exits');
  f.advance(2450);
  f.state.reviewDeletions.push({reviewId: 'review-0'});
  f.deliver('deleting');
  assert.equal(f.link().dataset.flow, 'idle');
  f.deliver('other-report', 'review-1');
  assert.equal(f.link(1).dataset.flow, 'return');
});

test('hovering a review child lights only its circuit path back to parent, survives re-render while hovered, clears on fold/leave, and cleans up listeners', () => {
  const f = fixture();
  f.render();
  const firstRow = f.listRoot.querySelector(`.session-item[data-id="${f.first.id}"]`);
  const secondRow = f.listRoot.querySelector(`.session-item[data-id="${f.second.id}"]`);
  const firstCircuit = f.link(0).querySelector('.review-connection-circuit');
  const secondCircuit = f.link(1).querySelector('.review-connection-circuit');

  assert.ok(firstCircuit && secondCircuit, 'each connection renders a dedicated hover circuit above sibling guides');
  assert.equal(firstCircuit.getAttribute('d'), f.guide(0).getAttribute('d'));
  assert.equal(secondCircuit.getAttribute('d'), f.guide(1).getAttribute('d'));
  assert.equal(f.link(0).dataset.hovered, undefined);
  assert.equal(f.link(1).dataset.hovered, undefined);

  // Hovering the bottom child lights only its own circuit back to the parent.
  secondRow.dispatchEvent({type: 'mouseenter'});
  assert.equal(f.link(1).dataset.hovered, 'true');
  assert.equal(f.guide(1).dataset.hovered, 'true');
  assert.equal(f.link(0).dataset.hovered, undefined);
  assert.equal(f.link(1).dataset.flow, 'idle', 'hovering must not trigger flow pulse animations');

  // Switching hover to the first sibling transfers the lit circuit cleanly.
  firstRow.dispatchEvent({type: 'mouseenter'});
  assert.equal(f.link(0).dataset.hovered, 'true');
  assert.equal(f.link(1).dataset.hovered, undefined);

  // Folding the hovered child clears the lit circuit immediately.
  firstRow.classList.add('fold-hidden');
  f.refresh();
  assert.equal(f.link(0).dataset.hovered, undefined);

  // Unfolding, re-hovering, and leaving turns the circuit off cleanly.
  firstRow.classList.remove('fold-hidden');
  f.refresh();
  firstRow.dispatchEvent({type: 'mouseenter'});
  assert.equal(f.link(0).dataset.hovered, 'true');
  firstRow.dispatchEvent({type: 'mouseleave'});
  assert.equal(f.link(0).dataset.hovered, undefined);

  // Disposing review connections removes hover listeners from rows and listRoot.
  disposeReviewConnections(f.listRoot);
  assert.equal(firstRow.listeners.has('mouseenter'), false);
  assert.equal(secondRow.listeners.has('mouseenter'), false);
  assert.equal(f.listRoot.listeners.has('mouseleave'), false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppState } from '../src/state/app-state.js';
import { createAgentController } from '../src/agents/controller.js';

function classListOf(initial = []) {
  const classes = new Set(initial);
  return {
    contains: (name) => classes.has(name),
    add: (...names) => names.forEach((name) => classes.add(name)),
    remove: (...names) => names.forEach((name) => classes.delete(name)),
    toggle: (name, force) => {
      const next = force === undefined ? !classes.has(name) : Boolean(force);
      if (next) classes.add(name);
      else classes.delete(name);
      return next;
    },
  };
}

function badgeNode(id, provider) {
  let text = '●';
  let html = '';
  let iconWrites = 0;
  return {
    dataset: { id, provider }, attributes: new Map(), title: '',
    classList: classListOf(['badge', 'idle']),
    setAttribute(name, value) { this.attributes.set(name, String(value)); },
    get textContent() { return text; },
    set textContent(value) { text = value; html = ''; },
    get innerHTML() { return html; },
    set innerHTML(value) { html = value; text = ''; iconWrites++; },
    get iconWrites() { return iconWrites; },
  };
}

function fixture(provider) {
  const state = createAppState();
  const badge = badgeNode('session', provider);
  const status = { classList: classListOf(['s-status']), dataset: {}, title: '', textContent: '' };
  const unread = { classList: classListOf(['s-unread']), hidden: true, textContent: '未读' };
  const item = {
    dataset: { id: 'session' },
    classList: classListOf(['session-item']),
    querySelector: (selector) => selector === '.badge' ? badge : selector === '.s-status' ? status : selector === '.s-unread' ? unread : null,
  };
  const listRoot = {
    querySelector: () => item,
    querySelectorAll: (selector) => selector === '.session-item' ? [item] : [badge],
  };
  state.sessionProviders.set('session', provider);
  state.agentProviders.set(provider, {
    name: provider === 'claude' ? 'Claude' : provider === 'antigravity' ? 'Antigravity' : 'Codex',
    hasStatus: true,
  });
  const timeouts = [];
  const controller = createAgentController({
    state, listRoot, documentRef: null, GetAgents: async () => [], DebugLog() {}, setStatus() {},
    setTimeoutFn: (callback) => { timeouts.push(callback); return timeouts.length; }, clearTimeoutFn() {},
  });
  return { state, item, badge, status, unread, controller, timeouts };
}

test('open and idle states use a provider SVG that inherits the status color', () => {
  for (const provider of ['claude', 'codex', 'antigravity']) {
    const f = fixture(provider);
    f.controller.repaintBadge(f.badge);
    assert.match(f.badge.innerHTML, /<svg/);
    assert.match(f.badge.innerHTML, /fill="currentColor"/);
    assert.doesNotMatch(f.badge.innerHTML, /#D97757/);
    assert.ok(f.badge.classList.contains('idle'));
    assert.ok(f.badge.classList.contains('provider-status-icon'));
    assert.match(f.badge.attributes.get('aria-label'), /未打开/);
    f.state.runningAgents.set('session', { kind: 'interactive', state: 'idle' });
    f.controller.repaintBadge(f.badge);
    assert.match(f.badge.innerHTML, /<svg/);
    assert.ok(f.badge.classList.contains('open'));
    assert.match(f.badge.attributes.get('aria-label'), /已打开/);
  }
});

test('Codex unknown task status keeps its open icon and explicit unknown status', () => {
  const f = fixture('codex');
  f.state.terminals.set('session', { exited: false });
  f.controller.repaintBadge(f.badge);
  assert.match(f.badge.innerHTML, /<svg/);
  assert.ok(f.badge.classList.contains('open'));
  assert.match(f.badge.title, /任务状态未知/);
});

test('working states preserve the matching provider icon without replacing it on refresh', () => {
  const icons = new Map();
  for (const provider of ['claude', 'codex']) {
    const f = fixture(provider);
    for (const agent of [{ state: 'working' }, { state: 'queued' }, { state: 'idle', status: 'busy' }]) {
      f.state.runningAgents.set('session', agent);
      f.controller.repaintBadge(f.badge);
      assert.match(f.badge.innerHTML, /<svg/);
      assert.match(f.badge.innerHTML, /fill="currentColor"/);
      assert.ok(f.badge.classList.contains('working'));
      assert.ok(f.badge.classList.contains('provider-status-icon'));
      assert.match(f.badge.attributes.get('aria-label'), /正在执行任务/);
    }
    assert.equal(f.badge.iconWrites, 1, 'status refresh must preserve the provider SVG');
    icons.set(provider, f.badge.innerHTML);
    for (const agent of [{ state: 'idle', kind: 'interactive' }, null]) {
      if (agent) f.state.runningAgents.set('session', agent);
      else f.state.runningAgents.delete('session');
      f.controller.repaintBadge(f.badge);
      assert.equal(f.badge.classList.contains('working'), false);
      assert.match(f.badge.innerHTML, /<svg/);
    }
  }
  assert.notEqual(icons.get('claude'), icons.get('codex'));
});

test('special agent states preserve brand SVG with open brand color while leaving symbols to the status row', () => {
  const f = fixture('codex');
  f.state.runningAgents.set('session', { kind: 'interactive', state: 'idle' });
  f.controller.repaintBadge(f.badge);
  const brandSvg = f.badge.innerHTML;
  for (const [agent, expectedTitle] of [
    [{ state: 'blocked', waitingFor: 'userInput' }, /等待用户输入/],
    [{ state: 'blocked', waitingFor: 'approval' }, /等待权限批准/],
    [{ state: 'failed' }, /任务失败/],
    [{ state: 'interrupted' }, /任务已中断/],
    [{ state: 'idle', kind: 'background' }, /后台待命/],
  ]) {
    f.state.runningAgents.set('session', { state: 'working' });
    f.controller.repaintBadge(f.badge);
    f.state.runningAgents.set('session', agent);
    f.controller.repaintBadge(f.badge);
    assert.equal(f.badge.innerHTML, brandSvg, 'brand SVG must never be replaced by generic glyphs');
    assert.ok(f.badge.classList.contains('provider-status-icon'));
    assert.ok(f.badge.classList.contains('open'), 'active states keep brand color on the icon');
    assert.equal(f.badge.classList.contains('idle'), false);
    assert.equal(f.badge.classList.contains('working'), false);
    assert.match(f.badge.title, expectedTitle);
  }
  f.state.runningAgents.delete('session');
  f.controller.repaintBadge(f.badge);
  assert.equal(f.badge.innerHTML, brandSvg);
  assert.ok(f.badge.classList.contains('idle'), 'unopened state returns icon to muted gray');
  assert.equal(f.badge.classList.contains('open'), false);
});

test('completion feedback animates the status row and unread tag coexists without overwriting the brand icon', () => {
  const f = fixture('claude');
  f.state.runningAgents.set('session', { kind: 'interactive', state: 'working' });
  f.controller.repaintBadge(f.badge);
  const brandSvg = f.badge.innerHTML;

  f.state.runningAgents.set('session', { kind: 'interactive', state: 'idle' });
  f.controller.markEnded('session', 'Title', true);
  assert.equal(f.badge.innerHTML, brandSvg, 'completion feedback must keep the provider SVG');
  assert.ok(f.badge.classList.contains('provider-status-icon'));
  assert.ok(f.badge.classList.contains('open'));
  assert.equal(f.badge.classList.contains('ended-anim'), false);
  assert.ok(f.status.classList.contains('ended-anim'), 'completion pulse lives on the status row');
  assert.equal(f.unread.hidden, false, 'unread pill displays alongside current status');
  assert.ok(f.item.classList.contains('has-unread'));
  assert.match(f.badge.title, /未读动态/);

  f.timeouts.at(-1)();
  assert.equal(f.status.classList.contains('ended-anim'), false);
  assert.equal(f.badge.innerHTML, brandSvg);
  assert.equal(f.unread.hidden, false);

  f.state.unreadSessions.clear();
  f.controller.renderUnreadMarks();
  assert.equal(f.badge.innerHTML, brandSvg);
  assert.ok(f.badge.classList.contains('open'));
  assert.equal(f.unread.hidden, true);
  assert.equal(f.item.classList.contains('has-unread'), false);
  assert.doesNotMatch(f.badge.title, /未读动态/);
});

test('unread marks keep the working brand icon intact and clearing unread restores non-unread metadata', () => {
  const f = fixture('codex');
  f.state.runningAgents.set('session', { state: 'working' });
  f.controller.repaintBadge(f.badge);
  const brandSvg = f.badge.innerHTML;

  f.state.unreadSessions.add('session');
  f.controller.renderUnreadMarks();
  assert.equal(f.badge.innerHTML, brandSvg);
  assert.ok(f.badge.classList.contains('working'), 'working state stays preserved while unread');
  assert.equal(f.unread.hidden, false);
  assert.match(f.badge.title, /Codex.*正在执行任务.*未读动态/);

  f.state.unreadSessions.clear();
  f.controller.renderUnreadMarks();
  assert.equal(f.badge.innerHTML, brandSvg);
  assert.ok(f.badge.classList.contains('working'));
  assert.equal(f.unread.hidden, true);
  assert.doesNotMatch(f.badge.title, /未读动态/);
});

test('ordinary session end does not describe its unread marker as successful completion', () => {
  const f = fixture('claude');
  f.controller.markEnded('session', 'Title', false);
  f.timeouts.at(-1)();
  assert.match(f.badge.title, /未读动态/);
  assert.doesNotMatch(f.badge.attributes.get('aria-label'), /已完成/);
});

test('custom temporary-session notes control badge wording and allow an explicit empty note', () => {
  const f = fixture('custom');f.badge.dataset.temporary = 'true';
  f.state.agentProviders.set('custom', {name: 'Custom', hasStatus: true, temporarySessionNote: '自定义退出恢复提示'});
  f.controller.repaintBadge(f.badge);assert.match(f.badge.title, /自定义退出恢复提示/);
  f.state.agentProviders.get('custom').temporarySessionNote = '';f.controller.repaintBadge(f.badge);
  assert.doesNotMatch(f.badge.title, /临时终端|重启不自动恢复|自定义退出/);
});

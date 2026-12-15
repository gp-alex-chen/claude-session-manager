import test from 'node:test';
import assert from 'node:assert/strict';
import { createQuotaView, expectedRemainingPercent } from '../src/quota/view.js';

class Node {
  constructor(tag = '') {
    this.tag = tag;
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this.classes = new Set();
    this.classList = { toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name) };
    this.textContent = '';
  }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name); }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  removeEventListener(name, callback) {
    if (this.listeners.get(name) === callback) this.listeners.delete(name);
  }
  contains(target) { return this === target || this.children.some(node => node.contains(target)); }
  dispatch(name, event = {}) { this.listeners.get(name)?.({ target: this, ...event }); }
}

const now = Date.UTC(2026, 0, 1);
const windowAt = (minutes, fraction, usedPercent = 40) => ({
  windowMinutes: minutes, resetsAt: (now + minutes * 60_000 * fraction) / 1000, usedPercent,
  label: minutes === 300 ? '5 小时' : '周',
});
const input = windows => ({ provider: 'codex', snapshot: { status: 'available', windows }, loading: false, error: '' });
const textOf = node => [node.textContent, ...node.children.map(textOf)].join(' ');

function fixture() {
  const root = new Node();
  const documentRef = new Node();
  documentRef.createElement = tag => new Node(tag);
  documentRef.createElementNS = (_, tag) => new Node(tag);
  const timers = new Map();
  const intervals = [];
  let time = now;
  let nextTimer = 0;
  let refreshes = 0; const sources = []; const uses = [];
  const view = createQuotaView({ root, documentRef, nowFn: () => time, onRefresh: () => refreshes++, onSourceChange: value => sources.push(value), onConsume: (token, id) => uses.push([token, id]),
    setIntervalFn: (callback, ms) => { intervals.push(ms); timers.set(++nextTimer, callback); return nextTimer; },
    clearIntervalFn: id => timers.delete(id),
  });
  const button = root.children[0];
  const panel = root.children[1];
  const allCharts = node => [...(node.tag === 'svg' ? [node] : []), ...node.children.flatMap(allCharts)];
  const charts = () => allCharts(panel);
  const chart = () => charts()[0];
  const byClass = name => chart().children.filter(node => node.getAttribute('class') === name);
  return { root, documentRef, view, button, panel, timers, intervals, chart, charts, byClass, sources, uses,
    advance: ms => { time += ms; for (const callback of [...timers.values()]) callback(); },
    refreshes: () => refreshes,
  };
}

function closeTo(actual, expected) { assert.ok(Math.abs(Number(actual) - expected) < 1e-9, `${actual} != ${expected}`); }

test('steady use references remaining time for both five-hour and weekly allowance', () => {
  for (const minutes of [300, 10080]) {
    for (const fraction of [1, 0.75, 0.5, 0.25]) {
      closeTo(expectedRemainingPercent(windowAt(minutes, fraction), now), fraction * 100);
    }
    assert.equal(expectedRemainingPercent(windowAt(minutes, 2), now), 100);
    assert.equal(expectedRemainingPercent(windowAt(minutes, 0), now), null);
    assert.equal(expectedRemainingPercent(windowAt(minutes, -0.25), now), null);
  }
});

test('missing and invalid reset metadata cannot produce a pace marker', () => {
  const valid = windowAt(300, 0.5);
  for (const value of [undefined, null, 0, -1, NaN, Infinity, '300']) {
    assert.equal(expectedRemainingPercent({ ...valid, windowMinutes: value }, now), null);
    assert.equal(expectedRemainingPercent({ ...valid, resetsAt: value }, now), null);
  }
  assert.equal(expectedRemainingPercent(null, now), null);
  assert.equal(expectedRemainingPercent(valid, NaN), null);
});

test('used color grows clockwise from noon while the number shows remaining allowance', () => {
  const f = fixture();
  f.view.render(input([windowAt(300, 0.5, 0)]));
  assert.equal(f.chart().children.filter(node => node.tag === 'circle').length, 1);
  assert.equal(f.byClass('quota-short').find(node => node.tag === 'text').textContent, '100%');
  for (const used of [25, 50, 75, 100]) {
    f.view.render(input([windowAt(300, 0.5, used)]));
    const arc = f.byClass('quota-short').find(node => node.tag === 'circle');
    assert.equal(arc.getAttribute('stroke-dasharray'), `${used} 100`);
    closeTo(arc.getAttribute('stroke-dashoffset') ?? 0, 0);
    assert.equal(arc.getAttribute('transform'), 'rotate(-90 28 28)');
    assert.equal(f.byClass('quota-short').find(node => node.tag === 'text').textContent, `${100 - used}%`);
  }
  f.view.render(input([windowAt(300, 0.5, 100)]));
  assert.equal(f.chart().children.filter(node => node.tag === 'circle').length, 2);
  assert.equal(f.byClass('quota-short').find(node => node.tag === 'text').textContent, '0%');
  assert.equal(f.byClass('quota-pace-marker').length, 1);
});

test('pace tick passes noon, right, bottom and left in clockwise time order', () => {
  const f = fixture();
  for (const [fraction, x, y] of [[1, 28, 3], [0.75, 53, 28], [0.5, 28, 53], [0.25, 3, 28]]) {
    f.view.render(input([windowAt(300, fraction)]));
    const marker = f.byClass('quota-pace-marker')[0];
    closeTo((Number(marker.getAttribute('x1')) + Number(marker.getAttribute('x2'))) / 2, x);
    closeTo((Number(marker.getAttribute('y1')) + Number(marker.getAttribute('y2'))) / 2, y);
    assert.match(f.button.title, new RegExp(`均匀使用应已用 ${(1 - fraction) * 100}%`));
    assert.match(f.button.getAttribute('aria-label'), new RegExp(`均匀使用应已用 ${(1 - fraction) * 100}%`));
    assert.match(textOf(f.panel), new RegExp(`参考刻度：均匀使用应已用 ${(1 - fraction) * 100}%`));
  }
});

test('two rings use independent reset clocks and omit scoped windows from the meter', () => {
  const f = fixture();
  f.view.render(input([{ ...windowAt(10080, 0.1), scope: 'Opus' }, windowAt(10080, 0.25), windowAt(300, 0.75)]));
  const markers = f.byClass('quota-pace-marker');
  assert.equal(markers.length, 2);
  closeTo(markers[0].getAttribute('x1'), 51.7);
  closeTo(markers[0].getAttribute('y1'), 28);
  closeTo(markers[1].getAttribute('x1'), 9.3);
  closeTo(markers[1].getAttribute('y1'), 28);
  assert.equal(f.byClass('quota-short').find(node => node.tag === 'circle').getAttribute('r'), '25');
  assert.equal(f.byClass('quota-week').find(node => node.tag === 'circle').getAttribute('r'), '20');
});

test('invalid or expired windows and unavailable snapshots show no reference', () => {
  const f = fixture();
  f.view.start();
  for (const window of [windowAt(300, 0), { usedPercent: 20 }, { ...windowAt(300, 0.5), resetsAt: null }]) {
    f.view.render(input([window]));
    assert.equal(f.byClass('quota-pace-marker').length, 0);
    assert.doesNotMatch(f.button.title, /均匀使用/);
    assert.equal(f.timers.size, 0);
  }
  f.view.render({ provider: 'codex', snapshot: null, loading: true });
  assert.match(textOf(f.button), /正在查询订阅额度/);
  assert.equal(f.byClass('quota-pace-marker').length, 0);
  f.view.stop();
});

test('local minute ticks update pace without reading quota or changing actual remaining', () => {
  const f = fixture();
  f.view.render(input([windowAt(300, 0.5)]));
  assert.equal(f.timers.size, 0);
  f.view.start(); f.view.start();
  assert.equal(f.timers.size, 1);
  assert.deepEqual(f.intervals, [60_000]);
  const before = f.byClass('quota-pace-marker')[0].getAttribute('x1');
  f.advance(60_000);
  assert.notEqual(f.byClass('quota-pace-marker')[0].getAttribute('x1'), before);
  assert.match(f.button.title, /剩余 60%.*均匀使用应已用 50%/);
  f.advance(60_000);
  assert.match(f.button.title, /均匀使用应已用 51%/);
  assert.equal(f.refreshes(), 0);
  f.button.dispatch('click');
  assert.equal(f.panel.hidden, false);
  f.advance(60_000);
  assert.equal(f.panel.hidden, false);
  f.panel.children.find(node => node.className === 'quota-refresh').dispatch('click');
  assert.equal(f.refreshes(), 1);
  f.advance(147 * 60_000);
  assert.equal(f.byClass('quota-pace-marker').length, 0);
  assert.equal(f.timers.size, 0);
  f.view.stop();
});

test('hiding, API mode and stopping release pace timers across provider changes and restart', () => {
  const f = fixture();
  f.view.start();
  f.view.render(input([windowAt(300, 0.5)]));
  f.view.render(input([windowAt(300, 0.5)]));
  assert.equal(f.timers.size, 1);
  f.view.render({ provider: null });
  assert.equal(f.root.hidden, false);
  assert.equal(f.button.children[0].textContent, '订阅额度 · 跟随会话');
  assert.equal(f.timers.size, 0);
  f.view.render({ ...input([windowAt(10080, 0.25)]), provider: 'claude' });
  assert.match(f.button.title, /^Claude/);
  assert.equal(f.timers.size, 1);
  f.view.render({ provider: 'claude', snapshot: { status: 'unsupported', authMode: 'api', windows: [] } });
  assert.equal(f.timers.size, 0);
  f.view.render(input([windowAt(300, 0.5)]));
  f.view.stop(); f.view.stop();
  assert.equal(f.timers.size, 0);
  assert.equal(f.root.hidden, true);
  assert.equal(f.button.listeners.size, 0);
  assert.equal(f.documentRef.listeners.size, 0);
  f.view.start();
  assert.equal(f.timers.size, 0);
  f.view.render(input([windowAt(300, 0.5)]));
  assert.equal(f.timers.size, 1);
  f.view.stop();
});


test('quota popup exposes persistent source selector independent of refresh and current provider', () => {
  const f = fixture(); f.view.start();
  f.view.render({ ...input([]), source: 'codex' });
  f.button.dispatch('click');
  const field = f.panel.children.find(node => node.className === 'quota-source-field');
  assert.ok(field, 'popup must include a source selector');
  const select = field.children.find(node => node.tag === 'select');
  assert.deepEqual(select.children.map(node => [node.value, node.textContent]), [
    ['auto', '自动跟随会话'], ['codex', 'Codex / ChatGPT'], ['claude', 'Claude'], ['antigravity', 'Antigravity'],
  ]);
  assert.equal(select.value, 'codex');
  select.value = 'claude'; select.dispatch('change');
  assert.deepEqual(f.sources, ['claude']); assert.equal(f.refreshes(), 0);
  f.view.render({ ...input([]), source: 'claude', provider: 'claude', loading: true });
  assert.equal(f.panel.hidden, false);
  assert.equal(select.value, 'claude'); assert.equal(select.disabled, undefined);
  assert.match(textOf(f.button), /Claude/);
  assert.match(textOf(f.panel), /当前登录账户/);
  f.view.stop(); assert.equal(select.listeners.size, 0);
  f.view.start(); f.view.render({ ...input([]), source: 'auto' });
  select.value = 'codex'; select.dispatch('change');
  assert.deepEqual(f.sources, ['claude', 'codex']); f.view.stop();
});


const findNodes = (node, name) => [ ...(node.className === name ? [node] : []), ...node.children.flatMap(child => findNodes(child, name)) ];

test('footer bars show independent remaining windows while rich charts stay in details', () => {
  const f = fixture();
  f.view.render(input([windowAt(300, 0.5, 32), windowAt(10080, 0.6, 18)]));
  assert.equal(findNodes(f.button, 'quota-summary-row').length, 2);
  assert.deepEqual(findNodes(f.button, 'quota-summary-fill').map(n => n.getAttribute('style')), ['width: 68%', 'width: 82%']);
  assert.match(textOf(f.button), /5 小时.*剩余 68%.*周.*剩余 82%/);
  assert.equal(f.charts().length, 1);
  assert.equal(findNodes(f.button, 'quota-meter').length, 0);
  f.view.render({ provider: 'codex', snapshot: null, loading: true });
  assert.equal(findNodes(f.button, 'quota-summary-fill').length, 0);
  assert.match(textOf(f.button), /正在查询/);
  f.view.render({ provider: 'codex', snapshot: { status: 'available', stale: true, windows: [windowAt(300, 0.5, 32)] }, error: '读取失败' });
  assert.match(textOf(f.button), /上次读取.*读取失败/);
});

test('quota popup is constrained to the space above the taller sidebar footer', () => {
  const f = fixture();
  f.root.parentElement = { getBoundingClientRect: () => ({ top: 400 }) };
  f.documentRef.getElementById = id => id === 'sidebar' ? { getBoundingClientRect: () => ({ top: 0 }) } : null;
  f.view.start();
  f.view.render(input([windowAt(300, 0.5)]));
  f.button.dispatch('click');
  assert.equal(f.panel.getAttribute('style'), 'max-height: 392px');
  f.documentRef.getElementById = id => id === 'sidebar' ? { getBoundingClientRect: () => ({ top: 20 }) } : null;
  f.view.render(input([windowAt(300, 0.5)]));
  assert.equal(f.panel.getAttribute('style'), 'max-height: 372px');
  f.view.stop();
});

test('Antigravity renders two adaptive double rings and removes absent groups and layers', () => {
  const f = fixture(); f.view.start();
  const windows = [
    { ...windowAt(10080, 0.25, 60), id: '3p-weekly', label: '第三方 · 周', scope: '第三方' },
    { ...windowAt(300, 0.75, 20), id: 'gemini-5h', label: 'Gemini · 5 小时', scope: 'Gemini' },
    { ...windowAt(300, 0.5, 100), id: '3p-5h', label: '第三方 · 5 小时', scope: '第三方' },
    { ...windowAt(10080, 0.5, 0), id: 'gemini-weekly', label: 'Gemini · 周', scope: 'Gemini' },
  ];
  const render = values => f.view.render({ provider: 'antigravity', source: 'antigravity', snapshot: {
    status: 'available', windows: values, message: '来自最近终端回调', readAt: new Date(now).toISOString(),
  } });
  render(windows);
  assert.equal(f.charts().length, 2);
  for (const chart of f.charts()) {
    assert.deepEqual(chart.children.filter(n => n.getAttribute('class') === 'quota-track').map(n => n.getAttribute('r')), ['25', '20']);
    assert.equal(chart.children.filter(n => n.getAttribute('class') === 'quota-pace-marker').length, 2);
  }
  assert.match(textOf(f.button), /Gemini/); assert.doesNotMatch(textOf(f.button), /第三方/);
  assert.doesNotMatch(f.button.getAttribute('aria-label'), /第三方/);
  assert.equal(findNodes(f.button, 'quota-summary-row').length, 2);
  assert.match(textOf(f.button), /80%/); assert.match(textOf(f.button), /100%/);
  assert.match(textOf(f.panel), /第三方/); assert.match(textOf(f.panel), /0%/);
  assert.equal(findNodes(f.panel, 'quota-bucket-select').length, 0);
  assert.match(textOf(f.panel), /最近.*终端回调/);
  assert.doesNotMatch(textOf(f.panel), /当前登录账户/);
  render(windows.filter(w => w.scope === 'Gemini'));
  assert.equal(f.charts().length, 1); assert.doesNotMatch(textOf(f.button), /第三方/);
  render(windows.filter(w => w.id === 'gemini-weekly'));
  assert.equal(f.charts().length, 1);
  assert.equal(f.byClass('quota-track').length, 1); assert.equal(f.byClass('quota-week').filter(n => n.tag === 'text').length, 1);
  render(windows);
  assert.equal(f.charts().length, 2, 'a returning group should reappear from fresh data');
  f.button.dispatch('click');
  assert.equal(f.refreshes(), 1, 'opening the popup reads the latest local callback');
  assert.equal(findNodes(f.panel, 'quota-credit-view').length, 0);
  f.view.stop();
});

test('third-party-only Antigravity quota stays available in details without footer bars', () => {
  const f = fixture(); f.view.start();
  f.view.render({ provider: 'antigravity', snapshot: { status: 'available', windows: [
    { ...windowAt(300, 0.5, 90), id: '3p-5h', scope: '第三方', label: '第三方 · 5 小时' },
  ] } });
  assert.equal(f.root.hidden, false);
  assert.equal(findNodes(f.button, 'quota-summary-row').length, 0);
  assert.match(textOf(f.button), /暂无主要模型额度.*详情/);
  assert.doesNotMatch(textOf(f.button), /第三方|10%/);
  f.button.dispatch('click');
  assert.equal(f.panel.hidden, false);
  assert.match(textOf(f.panel), /第三方.*10%/);
  assert.equal(f.charts().length, 1);
  f.view.stop();
});

test('quota ring groups preserve unknown buckets and more than two windows without truncation', () => {
  const f = fixture();
  f.view.render({ provider: 'antigravity', snapshot: { status: 'available', windows: [
    { id: 'third', label: 'Third window', scope: 'Future group', usedPercent: 30, windowMinutes: 10080 },
    { id: 'first', label: 'First window', scope: 'Future group', usedPercent: 10, windowMinutes: 60 },
    { id: 'second', label: 'Second window', scope: 'Future group', usedPercent: 20, windowMinutes: 300 },
    { id: 'unknown-one', label: 'Unknown one', scope: 'unknown-one', usedPercent: 0 },
    { id: 'unknown-two', label: 'Unknown two', scope: 'unknown-two', usedPercent: 100 },
  ] } });
  assert.equal(f.charts().length, 3);
  const counts = f.charts().map(chart => chart.children.filter(n => n.getAttribute('class') === 'quota-track').length);
  assert.deepEqual(counts, [3, 1, 1]);
  assert.ok(Number(f.charts()[0].getAttribute('width')) > 36, 'extra layers need additional drawing room');
  assert.match(textOf(f.button), /90%.*80%.*70%/);
  assert.match(textOf(f.button), /100%/); assert.match(textOf(f.button), /0%/);
  assert.match(textOf(f.panel), /Unknown one/); assert.match(textOf(f.panel), /Unknown two/);
  assert.equal(f.charts()[1].children.filter(n => n.getAttribute('class') === 'quota-pace-marker').length, 0);
});
test('reset cards show authoritative count and require explicit confirmation before consuming', () => {
 const f = fixture(); f.view.start();
 const summary = { availableCount: 3, credits: [
  { id: 'card-one', status: 'available', resetType: 'codexRateLimits', grantedAt: now/1000, expiresAt: now/1000 + 3600, title: '<b>Fixture card</b>', description: 'Fixture description' },
  { id: 'unknown', status: 'available', resetType: 'unknown', expiresAt: null },
 ] };
 const value = { ...input([]), resetDetails: { snapshot: { resetCredits: summary }, offerToken: 'fixture-token' } };
 f.view.render(value); f.button.dispatch('click');
 assert.match(textOf(f.panel), /可用 3 张/); assert.match(textOf(f.panel), /部分/); assert.match(textOf(f.panel), /到期/);
 assert.match(textOf(f.panel), /<b>Fixture card<\/b>/);
 const buttons = findNodes(f.panel, 'quota-credit-use'); assert.equal(buttons.length, 1);
 buttons[0].dispatch('click'); assert.deepEqual(f.uses, []);
 findNodes(f.panel, 'quota-credit-cancel')[0].dispatch('click'); assert.deepEqual(f.uses, []);
 findNodes(f.panel, 'quota-credit-use')[0].dispatch('click');
 findNodes(f.panel, 'quota-credit-confirm')[0].dispatch('click');
 assert.deepEqual(f.uses, [['fixture-token', 'card-one']]);
 f.view.render({ ...value, provider: 'claude' }); assert.equal(findNodes(f.panel, 'quota-credit-use').length, 0); f.view.stop();
});
test('reset card unknown metadata stays distinct from no cards and pending uses only reconcile action', () => {
 const f = fixture(); f.view.start();
 f.view.render({ ...input([]), resetDetails: { snapshot: { resetCredits: null }, message: '尚未提供' } });
 assert.match(textOf(f.panel), /尚未提供/); assert.doesNotMatch(textOf(f.panel), /可用 0 张/);
 f.view.render({ ...input([]), resetDetails: { snapshot: { resetCredits: { availableCount: 2, credits: null } }, offerToken: 'count-only' } });
 assert.match(textOf(f.panel), /未提供卡片详情/);
 findNodes(f.panel, 'quota-credit-use')[0].dispatch('click'); assert.match(textOf(f.panel), /服务端选择/);
 f.view.close(); assert.equal(findNodes(f.panel, 'quota-credit-confirm').length, 0);
 f.view.render({ ...input([]), resetDetails: { snapshot: { resetCredits: { availableCount: 0, credits: [] } }, offerToken: 'pending', pending: true, pendingCreditId: 'original' } });
 assert.equal(findNodes(f.panel, 'quota-credit-use').length, 0);
 findNodes(f.panel, 'quota-credit-retry')[0].dispatch('click'); assert.deepEqual(f.uses, [['pending', 'original']]); f.view.stop();
});

test('inline reset credit confirmation renders inside the selected card and low quota bars get warning classes', () => {
  const f = fixture(); f.view.start();
  const summary = {
    availableCount: 1,
    credits: [{ id: 'card-1', status: 'available', resetType: 'codexRateLimits', expiresAt: null, title: '重置卡 A' }],
  };
  f.view.render({
    provider: 'codex',
    snapshot: { status: 'available', windows: [windowAt(300, 0.5, 85), windowAt(10080, 0.5, 97)] },
    resetDetails: { snapshot: { resetCredits: summary }, offerToken: 'tok-1' },
  });
  const allIn = (node) => [node, ...(node.children || []).flatMap(allIn)];
  const fills = allIn(f.button).filter(node => String(node.className || '').split(' ').includes('quota-summary-fill'));
  assert.equal(fills.length, 2);
  assert.match(fills[0].className, /is-warn/);
  assert.match(fills[1].className, /is-danger/);

  f.button.dispatch('click');
  findNodes(f.panel, 'quota-credit-use')[0].dispatch('click');
  const card = findNodes(f.panel, 'quota-credit')[0];
  assert.equal(findNodes(card, 'quota-credit-confirmation').length, 1, 'confirmation should mount inline inside the selected credit card');
  f.view.stop();
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createReviewController, reviewEfforts} from '../src/reviews/controller.js';
import {createAppState} from '../src/state/app-state.js';

function fixture(overrides = {}) {
  let documentRef;
  class Node {
    constructor(tag, cls, text) {this.tag = tag;this.className = cls || '';this.textContent = text || '';this.children = [];this.value = '';this.dataset = {};this.listeners = new Map();}
    set innerHTML(value) {this.children = [];}
    append(...children) {this.children.push(...children);}
    appendChild(node) {this.children.push(node);return node;}
    setAttribute() {}
    addEventListener(name, fn) {this.listeners.set(name, fn);}
    click() {return this.listeners.get('click')?.({target: this});}
    focus() {documentRef.activeElement = this;}
    get options() {return this.children;}
    querySelectorAll(selector) {
      const selectors = selector.split(',').map(v => v.trim());
      const nodes = this.children.flatMap(v => [v, ...v.querySelectorAll('*')]);
      return nodes.filter(v => selectors.some(s => s === '*' || s.startsWith('#') && v.id === s.slice(1) || s.startsWith('.') && v.className.split(' ').includes(s.slice(1)) || v.tag === s));
    }
    querySelector(selector) {return this.querySelectorAll(selector)[0];}
  }
  documentRef = {body: new Node('body')};
  const state = createAppState();state.agentProviders.set('claude', {id: 'claude', name: 'Claude'});state.agentProviders.set('codex', {id: 'codex', name: 'Codex'});
  const rules = [], calls = [], started = [], statuses = [];
  const backend = {
    ListReviewModels: async provider => provider === 'codex'
      ? [{id: 'native-codex', name: 'Native Codex', efforts: ['low', 'high']}]
      : [{id: 'opus', name: 'Claude Opus', efforts: null}, {id: 'sonnet', name: 'Claude Sonnet', efforts: null}],
    LoadReviewState: async () => ({rules: [...rules], sessions: []}),
    SaveReviewRule: async rule => {const saved = {...rule, id: rule.id || 'rule-1'};rules.splice(0, rules.length, saved);return saved;},
    DeleteReviewRule: async () => {rules.length = 0;},
    StartReviewSession: async request => {calls.push(request);return {id: 'review', runtimeToken: 'child', ...request};},
    ...overrides,
  };
  const workspaceRoot = new Node('main');
  const controller = createReviewController({state, backend, documentRef, workspaceRoot, el: (tag,cls,text) => new Node(tag,cls,text), setStatus: (...args) => statuses.push(args), onStarted: rec => started.push(rec)});
  return {controller, state, rules, calls, started, statuses, workspaceRoot, q: s => documentRef.body.querySelector(s)};
}
const parent = {id: 'parent', name: '原会话', dir: 'work', provider: 'claude'};

test('review models are selected from the current Agent catalog and effort follows the selected model', async () => {
  const f = fixture();f.controller.open(parent);await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-model').tag, 'select');
  assert.deepEqual(f.q('#review-model').options.map(option => option.value), ['', 'opus', 'sonnet']);
  f.q('#review-agent').value = 'codex';f.q('#review-agent').listeners.get('change')();await Promise.resolve();await Promise.resolve();
  assert.deepEqual(f.q('#review-model').options.map(option => option.value), ['', 'native-codex']);
  f.q('#review-model').value = 'native-codex';f.q('#review-model').listeners.get('change')();
  assert.deepEqual(f.q('#review-effort').options.map(option => option.value), ['', 'low', 'high']);
});
test('review panel starts blank, saves/applies/edits/deletes reusable requirements below the input', async () => {
  const f = fixture();await f.controller.load();f.controller.open(parent);await Promise.resolve();
  assert.equal(f.q('#review-requirement').value, '');
  assert.equal(f.q('.review-primary').disabled, true);
  assert.ok(f.q('.review-empty'));
  f.q('#review-requirement').value = '检查文档\n只报告问题';
  f.q('#review-requirement').listeners.get('input')();
  await f.q('.review-secondary').click();
  assert.equal(f.rules[0].text, '检查文档\n只报告问题');
  f.q('#review-requirement').value = '临时要求';
  f.q('.review-rule-use').click();
  assert.equal(f.q('#review-requirement').value, f.rules[0].text);
  f.q('.review-rule-edit').click();
  f.q('#review-requirement').value = '修改后的要求';await f.q('.review-secondary').click();
  assert.equal(f.rules.length, 1);assert.equal(f.rules[0].text, '修改后的要求');
  await f.q('.review-rule-delete').click();assert.equal(f.rules.length, 0);assert.ok(f.q('.review-empty'));
});
test('review submit forwards exact free text and selected configuration and stays open on failure', async () => {
  const f = fixture({StartReviewSession: async () => {throw Error('CLI missing');}});
  f.controller.open(parent);await Promise.resolve();
  f.q('#review-requirement').value = '审核 & %PATH%\n中文';
  f.q('#review-agent').value = 'codex';f.q('#review-agent').listeners.get('change')();
  await Promise.resolve();await Promise.resolve();
  f.q('#review-model').value = 'native-codex';f.q('#review-model').listeners.get('change')();
  assert.equal(f.q('#review-effort').options.at(-1).value, 'high');
  f.q('#review-effort').value = 'high';
  await f.q('.review-primary').click();
  assert.match(f.q('.review-error').textContent, /CLI missing/);assert.equal(f.q('#review-overlay').hidden, false);assert.equal(f.started.length, 0);
  const ok = fixture();ok.controller.open(parent);await Promise.resolve();
  ok.q('#review-requirement').value = '审核 & %PATH%\n中文';ok.q('#review-agent').value = 'codex';ok.q('#review-agent').listeners.get('change')();
  await Promise.resolve();await Promise.resolve();
  ok.q('#review-model').value = 'native-codex';ok.q('#review-model').listeners.get('change')();ok.q('#review-effort').value = 'high';
  await ok.q('.review-primary').click();
  assert.deepEqual(ok.calls[0], {parentId: 'parent', parentName: '原会话', dir: 'work', provider: 'codex', model: 'native-codex', effort: 'high', requirement: '审核 & %PATH%\n中文'});
  assert.equal(ok.started.length, 1);assert.equal(ok.q('#review-overlay').hidden, true);assert.equal(ok.workspaceRoot.inert, false);
  assert.ok(reviewEfforts('claude').includes('max'));
});

const deferred = () => {let resolve, reject;const promise = new Promise((yes,no) => {resolve = yes;reject = no;});return {promise,resolve,reject};};
test('late catalogs from Agent switches and a closed panel cannot replace the current model choices', async () => {
  const requests = [];
  const f = fixture({ListReviewModels: provider => {const pending = deferred();requests.push({provider,...pending});return pending.promise;}});
  f.controller.open(parent);
  f.q('#review-agent').value = 'codex';f.q('#review-agent').listeners.get('change')();
  f.q('#review-agent').value = 'claude';f.q('#review-agent').listeners.get('change')();
  requests[2].resolve([{id:'current',name:'Current',efforts:['high']}]);await Promise.resolve();
  f.q('#review-model').value = 'current';
  requests[0].resolve([{id:'old',name:'Old',efforts:[]}]);requests[1].reject(Error('old failure'));await Promise.resolve();
  assert.equal(f.q('#review-model').value, 'current');assert.equal(f.q('.review-model-note').textContent, '');
  f.q('.review-model-retry').click();f.controller.close();f.controller.open(parent);
  requests[4].resolve([{id:'reopened',name:'Reopened',efforts:[]}]);await Promise.resolve();
  requests[3].reject(Error('closed failure'));await Promise.resolve();
  assert.deepEqual(f.q('#review-model').options.map(v=>v.value), ['', 'reopened']);assert.equal(f.q('.review-model-note').textContent, '');
});
test('failed model lookup retains a default select and retry, and never creates a text input', async () => {
  let fail = true;
  const f = fixture({ListReviewModels: async () => {if(fail) throw Error('unavailable');return [{id:'opus',name:'Opus',efforts:['high']}];}});
  f.controller.open(parent);await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-model').tag, 'select');assert.deepEqual(f.q('#review-model').options.map(v=>v.value), ['']);
  assert.equal(f.q('.review-model-retry').hidden, false);
  f.q('#review-requirement').value = '检查';await f.q('.review-primary').click();
  assert.equal(f.calls[0].model, '');assert.equal(f.calls[0].effort, '');
  f.controller.open(parent);await Promise.resolve();fail = false;
  await f.q('.review-model-retry').click();await Promise.resolve();await Promise.resolve();
  assert.deepEqual(f.q('#review-model').options.map(v=>v.value), ['', 'opus']);
});
test('Antigravity selections use only returned native budget variants and reset effort on model changes', async () => {
  const f = fixture({ListReviewModels: async () => [
    {id:'gemini-native-xhigh',name:'Gemini Native',efforts:['low','xhigh'],effortModels:{low:'gemini-native-low',xhigh:'gemini-native-xhigh'}},
    {id:'orchestrator-native',name:'Orchestrator',efforts:[]},
  ]});
  f.state.agentProviders.set('antigravity', {id:'antigravity',name:'Antigravity'});
  f.controller.open({...parent,provider:'antigravity'});await Promise.resolve();await Promise.resolve();
  f.q('#review-model').value = 'gemini-native-xhigh';f.q('#review-model').listeners.get('change')();f.q('#review-effort').value = 'xhigh';
  f.q('#review-model').value = 'orchestrator-native';f.q('#review-model').listeners.get('change')();
  assert.equal(f.q('#review-effort').value, '');assert.equal(f.q('#review-effort').disabled, true);
  f.q('#review-model').value = 'gemini-native-xhigh';f.q('#review-model').listeners.get('change')();f.q('#review-effort').value = 'low';
  f.q('#review-requirement').value = '检查';await f.q('.review-primary').click();
  assert.equal(f.calls[0].model, 'gemini-native-low');assert.equal(f.calls[0].effort, 'low');
});

test('Antigravity group selection shows the exact preset budget before submitting without another effort change', async () => {
  for (const preset of ['xhigh', 'low']) {
    const f = fixture({ListReviewModels: async () => [{id:'gemini-native-'+preset,name:'Gemini Native',efforts:['low','xhigh'],effortModels:{low:'gemini-native-low',xhigh:'gemini-native-xhigh'}}]});
    f.state.agentProviders.set('antigravity',{id:'antigravity',name:'Antigravity'});
    f.controller.open({...parent,provider:'antigravity'});await Promise.resolve();await Promise.resolve();
    f.q('#review-model').value = 'gemini-native-'+preset;f.q('#review-model').listeners.get('change')();
    assert.equal(f.q('#review-effort').value, preset);
    assert.match(f.q('#review-effort').options[0].textContent, new RegExp(preset));
    f.q('#review-requirement').value = '检查';await f.q('.review-primary').click();
    assert.equal(f.calls[0].model, 'gemini-native-'+preset);assert.equal(f.calls[0].effort, preset);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createReviewController, reviewEfforts} from '../src/reviews/controller.js';
import {createAppState} from '../src/state/app-state.js';

function fixture(overrides = {}, actions = {}) {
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
  const rules = [], calls = [], started = [], statuses = [], confirmations = [];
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
  const controller = createReviewController({state, backend, documentRef, workspaceRoot, el: (tag,cls,text) => new Node(tag,cls,text), setStatus: (...args) => statuses.push(args), onStarted: rec => started.push(rec),
    onResumeReview: actions.onResumeReview, onContinueReview: (session, preset) => confirmations.push({session, preset})});
  return {controller, state, rules, calls, started, statuses, confirmations, workspaceRoot, q: s => documentRef.body.querySelector(s)};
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
  assert.deepEqual(ok.calls[0], {parentId: 'parent', parentName: '原会话', dir: 'work', provider: 'codex', model: 'native-codex', effort: 'high', requirement: '审核 & %PATH%\n中文', handoff:''});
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

test('late delivery extraction cannot change the handoff after review submission starts', async()=>{
  let resolveText,resolveLaunch;
  const f=fixture({GetReviewHandoff:()=>new Promise(resolve=>{resolveText=resolve;}),StartReviewSession:request=>{f.calls.push(request);return new Promise(resolve=>{resolveLaunch=resolve;});}});
  f.controller.open(parent);await Promise.resolve();await Promise.resolve();
  f.q('#review-requirement').value='check delivery';
  const launching=f.q('.review-primary').click();
  resolveText({text:'late answer',source:'native'});await Promise.resolve();
  assert.equal(f.calls[0].handoff,'');assert.equal(f.q('#review-handoff').value,'');
  resolveLaunch({id:'review',runtimeToken:'child'});await launching;
});

test('manual recent-result failure shows the actual reason and preserves edits', async()=>{
  const f=fixture({GetReviewHandoff:async()=>{throw Error('Antigravity 会话日志尚未保存');}});
  f.controller.open(parent);await Promise.resolve();await Promise.resolve();
  f.q('#review-handoff').value='用户已写的交付说明';await f.q('.review-handoff-read').click();
  const notes=f.q('#review-overlay').querySelectorAll('.review-note').map(node=>node.textContent);
  assert.ok(notes.some(text=>text.includes('Antigravity 会话日志尚未保存')));
  assert.equal(f.q('#review-handoff').value,'用户已写的交付说明');
});

test('manual recent-result read fills AG text and empty responses remain actionable', async()=>{
  let empty=false;
  const f=fixture({GetReviewHandoff:async()=>empty?{text:''}:{text:'AG 最新结果',source:'Antigravity 最近回复'}});
  f.controller.open(parent);await Promise.resolve();await Promise.resolve();await f.q('.review-handoff-read').click();
  assert.equal(f.q('#review-handoff').value,'AG 最新结果');empty=true;await f.q('.review-handoff-read').click();
  const notes=f.q('#review-overlay').querySelectorAll('.review-note').map(node=>node.textContent);
  assert.ok(notes.some(text=>text.includes('暂无可读取的回复')));
});

const savedReview = {
  id: 'saved-review', parentId: parent.id, parentName: parent.name, dir: parent.dir,
  childId: 'codex:child', runtimeToken: 'original-runtime', provider: 'codex', createdAt: '2026-12-06T06:20:00Z',
};

function savedContinuation(review) {
  return {targetId: review.childId, provider: review.provider, dir: review.dir,
    file: {path: 'work/continue.md', hash: 'fixture-hash', size: 12}, body: '本轮复审材料'};
}

test('the review form reuses only reviews linked to this original session and keeps the same draft on return', async () => {
  const materialRequests = [], handoffSources = [];
  const f = fixture({
    LoadReviewState: async () => ({rules: [], sessions: [
      savedReview,
      {...savedReview, id: 'different-parent', parentId: 'other', childId: 'codex:other'},
      {...savedReview, id: 'different-directory', dir: 'other', childId: 'codex:other'},
      {...savedReview, id: 'unconfirmed', childId: ''},
      {...savedReview, id: 'deleting', childId: 'codex:deleting'},
      {...savedReview, id: 'mismatched-provider', childId: 'antigravity:other'},
    ], deletions: [{reviewId: 'deleting'}]}),
    GetReviewHandoff: async (id, dir) => {
      handoffSources.push({id, dir});return {text: '原会话的修复说明'};
    },
    ChooseReviewArtifact: async () => ({text: '交付文件：work/fixes.md'}),
    SaveReviewContinuationFile: async request => {materialRequests.push(request);return savedContinuation(savedReview);},
  }, {onResumeReview: () => assert.fail('the existing terminal must be reused')});
  f.state.terminals.set(savedReview.childId, {labelText: '首轮审核'});
  await f.controller.load();
  f.controller.open(parent);
  await Promise.resolve();
  f.q('#review-requirement').value = '复核下载重试';
  await f.q('.review-handoff-file').click();
  f.q('#review-mode-reuse').click();
  assert.deepEqual(f.q('#review-existing-session').options.map(item => item.value).filter(Boolean), [savedReview.id]);
  assert.equal(f.q('#review-model-config').hidden, true);
  f.q('#review-mode-new').click();
  assert.equal(f.q('#review-model-config').hidden, false);
  f.q('#review-mode-reuse').click();
  await f.q('.review-primary').click();
  assert.deepEqual(handoffSources, [{id: parent.id, dir: parent.dir}]);
  assert.deepEqual(materialRequests, [{reviewId: savedReview.id, parentId: parent.id,
    requirement: '复核下载重试', handoff: '原会话的修复说明\n\n交付文件：work/fixes.md'}]);
  assert.equal(f.calls.length, 0);
  assert.equal(f.confirmations[0].session.id, savedReview.childId);
  assert.equal(f.confirmations[0].preset.continuation.reviewId, savedReview.id);
  assert.equal(f.q('#review-overlay').hidden, true);
  f.confirmations[0].preset.continuation.onDismiss(true);
  assert.equal(f.q('#review-overlay').hidden, false);
  assert.equal(f.q('#review-existing-session').value, savedReview.id);
  assert.equal(f.q('#review-requirement').value, '复核下载重试');
  assert.equal(f.workspaceRoot.inert, true);
});

test('opening a closed review keeps the draft and waits for a second explicit action to prepare continuation', async () => {
  const resumed = [], prepared = [];
  const f = fixture({
    LoadReviewState: async () => ({rules: [], sessions: [savedReview]}),
    SaveReviewContinuationFile: async request => {prepared.push(request);return savedContinuation(savedReview);},
  }, {onResumeReview: async session => {
    resumed.push(session.id);
    f.state.terminals.set(session.id, {});
    return true;
  }});
  await f.controller.load();
  f.controller.open(parent);
  f.q('#review-mode-reuse').click();
  f.q('#review-requirement').value = '保留本轮草稿';
  await f.q('.review-primary').click();
  assert.deepEqual(resumed, [savedReview.childId]);
  assert.equal(prepared.length, 0);
  assert.equal(f.confirmations.length, 0);
  assert.equal(f.q('#review-requirement').value, '保留本轮草稿');
  await f.q('.review-primary').click();
  assert.equal(prepared.length, 1);
  assert.equal(f.confirmations.length, 1);
});

test('an active Antigravity review waits for confirmation and reuses its observed terminal without another start', async () => {
  const review = {...savedReview, childId: 'antigravity:child', runtimeToken: 'new-antigravity-review-fixture', provider: 'antigravity'};
  const f = fixture({
    LoadReviewState: async () => ({rules: [], sessions: [{...review}]}),
    SaveReviewContinuationFile: async () => savedContinuation(review),
  }, {onResumeReview: () => assert.fail('an active AG review must not start again')});
  const pending = {token: review.runtimeToken, provider: 'antigravity', observedID: review.childId, renameID: ''};
  f.state.pendingNew.push(pending);
  f.state.terminals.set(review.runtimeToken, {});
  await f.controller.load();
  f.controller.open(parent);
  f.q('#review-mode-reuse').click();
  f.q('#review-requirement').value = '复核 AG';
  f.q('#review-requirement').listeners.get('input')();
  assert.equal(f.q('.review-primary').disabled, true);
  await f.q('.review-primary').click();
  assert.equal(f.confirmations.length, 0);
  pending.renameID = review.childId;
  await f.controller.load();
  assert.equal(f.q('.review-primary').disabled, false);
  await f.q('.review-primary').click();
  assert.equal(f.confirmations[0].session.id, review.childId);
  assert.equal(f.confirmations[0].session.runtimeToken, review.runtimeToken);
  pending.renameID = '';
  pending.observedID = '';
  pending.ambiguous = true;
  f.controller.open(parent);
  f.q('#review-mode-reuse').click();
  assert.equal(f.q('.review-primary').disabled, true);
  assert.match(f.q('#review-reuse-status').textContent, /切换/);
});

test('an old review load failure after stop does not report into the new lifecycle', async () => {
  let rejectOld;
  let calls = 0;
  const f = fixture({LoadReviewState: () => ++calls === 1
    ? new Promise((_, reject) => {rejectOld = reject;})
    : Promise.resolve({rules: [], sessions: []})});
  const old = f.controller.load();
  f.controller.stop();
  await f.controller.load();
  rejectOld(Error('retired review read failed'));
  await old;
  assert.deepEqual(f.statuses, []);
});

test('remembers review target agent, model, and effort separately per source agent', async () => {
  const defaults = {
    antigravity: {provider: 'codex', model: 'native-codex', effort: 'high'},
    codex: {provider: 'claude', model: 'opus', effort: ''},
  };
  let failStart = false;
  const f = fixture({
    LoadReviewState: async () => ({rules: [], sessions: [], defaults: {...defaults}}),
    StartReviewSession: async request => {
      if (failStart) throw Error('start failed');
      f.calls.push(request);
      const source = request.parentId.startsWith('antigravity:') ? 'antigravity' : request.parentId.startsWith('codex:') ? 'codex' : 'claude';
      defaults[source] = {provider: request.provider, model: request.model, effort: request.effort};
      return {id: 'review-' + f.calls.length, runtimeToken: 'child-' + f.calls.length, ...request};
    },
  });
  f.state.agentProviders.set('antigravity', {id: 'antigravity', name: 'Antigravity'});
  await f.controller.load();

  // Antigravity parent auto-selects Codex + native-codex + high.
  f.controller.open({...parent, id: 'antigravity:p1', provider: 'antigravity'});
  await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-agent').value, 'codex');
  assert.equal(f.q('#review-model').value, 'native-codex');
  assert.equal(f.q('#review-effort').value, 'high');
  f.controller.close();

  // Codex parent auto-selects Claude + opus independently.
  f.controller.open({...parent, id: 'codex:p2', provider: 'codex'});
  await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-agent').value, 'claude');
  assert.equal(f.q('#review-model').value, 'opus');
  assert.equal(f.q('#review-effort').value, '');

  // Failed submit does not overwrite saved default; successful submit updates only this source agent.
  failStart = true;
  f.q('#review-model').value = 'sonnet';f.q('#review-model').listeners.get('change')();
  f.q('#review-requirement').value = '失败不记忆';
  await f.q('.review-primary').click();
  f.controller.close();
  f.controller.open({...parent, id: 'codex:p2', provider: 'codex'});
  await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-model').value, 'opus');

  failStart = false;
  f.q('#review-model').value = 'sonnet';f.q('#review-model').listeners.get('change')();
  f.q('#review-requirement').value = '记住新版选择';
  await f.q('.review-primary').click();
  f.controller.open({...parent, id: 'codex:p2', provider: 'codex'});
  await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-agent').value, 'claude');
  assert.equal(f.q('#review-model').value, 'sonnet');
  f.controller.close();

  // Antigravity default remains untouched.
  f.controller.open({...parent, id: 'antigravity:p1', provider: 'antigravity'});
  await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-agent').value, 'codex');
  assert.equal(f.q('#review-model').value, 'native-codex');
  assert.equal(f.q('#review-effort').value, 'high');
});

test('restores Antigravity budget variant model and falls back cleanly when saved model disappears', async () => {
  let models = [
    {id: 'gemini-native-xhigh', name: 'Gemini Native', efforts: ['low', 'xhigh'], effortModels: {low: 'gemini-native-low', xhigh: 'gemini-native-xhigh'}},
  ];
  const f = fixture({
    LoadReviewState: async () => ({
      rules: [], sessions: [],
      defaults: {claude: {provider: 'antigravity', model: 'gemini-native-low', effort: 'low'}},
    }),
    ListReviewModels: async () => models,
  });
  f.state.agentProviders.set('antigravity', {id: 'antigravity', name: 'Antigravity'});
  await f.controller.load();

  f.controller.open(parent);
  await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-agent').value, 'antigravity');
  assert.equal(f.q('#review-model').value, 'gemini-native-xhigh');
  assert.equal(f.q('#review-effort').value, 'low');
  f.q('#review-requirement').value = '复查';
  await f.q('.review-primary').click();
  assert.equal(f.calls[0].model, 'gemini-native-low');
  assert.equal(f.calls[0].effort, 'low');

  // If the saved model disappears from the catalog later, fall back to default model cleanly.
  models = [{id: 'other-model', name: 'Other', efforts: ['high']}];
  f.controller.open(parent);
  await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-agent').value, 'antigravity');
  assert.equal(f.q('#review-model').value, '');
  assert.equal(f.q('#review-effort').value, '');
});

test('cold-open LoadReviewState applies saved defaults without overriding user edits', async () => {
  let resolveState;
  let call = 0;
  const f = fixture({
    LoadReviewState: () => ++call === 1
      ? new Promise(resolve => {resolveState = resolve;})
      : Promise.resolve({rules: [], sessions: [], defaults: {claude: {provider: 'codex', model: 'native-codex', effort: 'high'}}}),
  });

  // Cold open: LoadReviewState resolves after open() and auto-applies saved default.
  f.controller.open(parent);
  await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-agent').value, 'claude');
  resolveState({rules: [], sessions: [], defaults: {claude: {provider: 'codex', model: 'native-codex', effort: 'high'}}});
  await Promise.resolve();await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-agent').value, 'codex');
  assert.equal(f.q('#review-model').value, 'native-codex');
  assert.equal(f.q('#review-effort').value, 'high');
  f.controller.close();

  // If the user already edited the agent dropdown before LoadReviewState arrives, keep their manual choice.
  let resolveSecond;
  const f2 = fixture({
    LoadReviewState: () => new Promise(resolve => {resolveSecond = resolve;}),
  });
  f2.controller.open(parent);
  await Promise.resolve();await Promise.resolve();
  f2.q('#review-model').value = 'sonnet';f2.q('#review-model').listeners.get('change')();
  resolveSecond({rules: [], sessions: [], defaults: {claude: {provider: 'codex', model: 'native-codex', effort: 'high'}}});
  await Promise.resolve();await Promise.resolve();await Promise.resolve();
  assert.equal(f2.q('#review-agent').value, 'claude');
  assert.equal(f2.q('#review-model').value, 'sonnet');
});

test('supports getDefault, reusableReviewsFor, open in reuse mode, and Ctrl+Enter quick submit', async () => {
  const f = fixture({
    LoadReviewState: async () => ({
      rules: [],
      sessions: [{
        id: 'rev-1',
        parentId: parent.id,
        parentName: parent.name,
        childId: 'codex:c1',
        dir: parent.dir,
        provider: 'codex',
        createdAt: '2026-04-01T10:00:00Z',
      }],
      defaults: { claude: { provider: 'codex', model: 'native-codex', effort: 'high' } },
    }),
  });
  await f.controller.load();

  assert.deepEqual(f.controller.getDefault('claude'), { provider: 'codex', model: 'native-codex', effort: 'high' });
  assert.equal(f.controller.getDefault('codex'), null);
  assert.equal(f.controller.reusableReviewsFor(parent).length, 1);

  // Open directly in reuse mode auto-selects the single reusable review.
  f.controller.open(parent, { mode: 'reuse' });
  assert.equal(f.q('#review-model-config').hidden, true);
  assert.equal(f.q('.review-reuse-fields').hidden, false);
  assert.equal(f.q('#review-existing-session').value, 'rev-1');
  f.controller.close();

  // Ctrl+Enter submits when requirement is non-empty, ignored when empty.
  f.controller.open(parent);
  await Promise.resolve();await Promise.resolve();
  const req = f.q('#review-requirement');
  const emptyEvt = { key: 'Enter', ctrlKey: true, altKey: false, metaKey: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  req.listeners.get('keydown')(emptyEvt);
  assert.equal(emptyEvt.prevented, undefined);
  assert.equal(f.calls.length, 0);

  req.value = '检查边界条件';
  req.listeners.get('input')();
  // IME composition events must never submit review.
  for (const imeFlags of [{ isComposing: true }, { keyCode: 229 }]) {
    const imeEvt = { key: 'Enter', ctrlKey: true, altKey: false, metaKey: false, ...imeFlags, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
    req.listeners.get('keydown')(imeEvt);
    assert.equal(imeEvt.prevented, undefined);
  }
  assert.equal(f.calls.length, 0);

  const submitEvt = { key: 'Enter', ctrlKey: true, altKey: false, metaKey: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
  req.listeners.get('keydown')(submitEvt);
  await Promise.resolve();await Promise.resolve();
  assert.equal(submitEvt.prevented, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].requirement, '检查边界条件');
});

test('explicit reuse mode never falls back to new review when candidates disappear or enter deletion', async () => {
  let stateDoc = {
    rules: [],
    sessions: [{
      id: 'rev-1',
      parentId: parent.id,
      parentName: parent.name,
      childId: 'codex:c1',
      dir: parent.dir,
      provider: 'codex',
      createdAt: '2026-04-01T10:00:00Z',
    }],
    deletions: [],
  };
  const f = fixture({ LoadReviewState: async () => stateDoc });
  await f.controller.load();
  assert.equal(f.controller.reusableReviewsFor(parent).length, 1);

  // 1. Candidate removed before reuse open.
  stateDoc = { rules: [], sessions: [], deletions: [] };
  await f.controller.load();
  f.controller.open(parent, { mode: 'reuse' });
  await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-model-config').hidden, true);
  assert.equal(f.q('.review-reuse-fields').hidden, false);
  assert.equal(f.q('.review-primary').disabled, true);
  const req = f.q('#review-requirement');
  req.value = '继续审核';
  req.listeners.get('input')();
  req.listeners.get('keydown')({ key: 'Enter', ctrlKey: true, altKey: false, metaKey: false, preventDefault() {}, stopPropagation() {} });
  await Promise.resolve();
  assert.equal(f.calls.length, 0);
  f.controller.close();

  // 2. Candidate marked pending deletion before reuse open.
  stateDoc = {
    rules: [],
    sessions: [{
      id: 'rev-2',
      parentId: parent.id,
      parentName: parent.name,
      childId: 'codex:c2',
      dir: parent.dir,
      provider: 'codex',
    }],
    deletions: [{ reviewId: 'rev-2' }],
  };
  await f.controller.load();
  f.controller.open(parent, { mode: 'reuse' });
  await Promise.resolve();await Promise.resolve();
  assert.equal(f.q('#review-model-config').hidden, true);
  assert.equal(f.q('.review-reuse-fields').hidden, false);
  assert.equal(f.q('.review-primary').disabled, true);
  assert.equal(f.calls.length, 0);
  f.controller.stop();
});

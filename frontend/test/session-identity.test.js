import test from 'node:test';
import assert from 'node:assert/strict';
import {createAppState} from '../src/state/app-state.js';
import {isLiveTerminal, resolveLiveSessionToken, providerForSession} from '../src/sessions/identity.js';
import {createDeliveryRecord, deliveryStageLabel} from '../src/ui/delivery-history.js';
import {createReviewFeedbackController} from '../src/reviews/feedback.js';

test('live terminals require a present, running and unsuppressed runtime token', () => {
  const state = createAppState();
  assert.equal(isLiveTerminal(state, 'missing'), false);
  state.terminals.set('runtime', {});assert.equal(isLiveTerminal(state, 'runtime'), true);
  state.terminals.get('runtime').exited = true;assert.equal(isLiveTerminal(state, 'runtime'), false);
  state.terminals.get('runtime').exited = false;state.closedTokens.add('runtime');
  assert.equal(isLiveTerminal(state, 'runtime'), false);
  assert.equal(isLiveTerminal(state, undefined), false);
});

test('session resolution accepts direct and mapped owners without changing maps', () => {
  const state = createAppState();state.terminals.set('session', {});
  assert.equal(resolveLiveSessionToken(state, 'session'), 'session');
  state.terminals.set('runtime', {});state.realToNew.set('session', 'runtime');state.newToReal.set('runtime', 'session');
  assert.equal(resolveLiveSessionToken(state, 'session'), 'runtime');
  assert.equal(state.realToNew.get('session'), 'runtime');assert.equal(state.newToReal.get('runtime'), 'session');
  state.newToReal.delete('runtime');assert.equal(resolveLiveSessionToken(state, 'session'), 'runtime');
});

test('a preferred runtime must prove ownership and never silently falls back', () => {
  const state = createAppState();state.terminals.set('session', {});state.terminals.set('unrelated', {});
  assert.equal(resolveLiveSessionToken(state, 'session', 'unrelated'), null);
  assert.equal(resolveLiveSessionToken(state, 'session', 'missing'), null);
  assert.equal(resolveLiveSessionToken(state, 'session', ''), null);
  assert.equal(resolveLiveSessionToken(state, 'session', null), null);
  state.newToReal.set('unrelated', 'session');
  assert.equal(resolveLiveSessionToken(state, 'session', 'unrelated'), 'unrelated');
  state.closedTokens.add('unrelated');assert.equal(resolveLiveSessionToken(state, 'session', 'unrelated'), null);
  state.closedTokens.delete('unrelated');state.terminals.get('unrelated').exited = true;
  assert.equal(resolveLiveSessionToken(state, 'session', 'unrelated'), null);
  state.terminals.get('unrelated').exited = false;
  state.newToReal.set('unrelated', 'other');assert.equal(resolveLiveSessionToken(state, 'session', 'unrelated'), null);
});

test('a dead mapped terminal requires explicit fallback to a direct terminal', () => {
  const state = createAppState();state.terminals.set('session', {});state.terminals.set('runtime', {exited: true});
  state.realToNew.set('session', 'runtime');
  assert.equal(resolveLiveSessionToken(state, 'session'), null);
  assert.equal(resolveLiveSessionToken(state, 'session', 'session'), 'session');
});

test('closing the canonical session suppresses a still live mapped runtime', () => {
  const state = createAppState();state.terminals.set('runtime', {});
  state.realToNew.set('session', 'runtime');state.newToReal.set('runtime', 'session');state.closedTokens.add('session');
  assert.equal(isLiveTerminal(state, 'runtime'), true);
  assert.equal(resolveLiveSessionToken(state, 'session'), null);
  assert.equal(resolveLiveSessionToken(state, 'session', 'runtime'), null);
});

test('a restored runtime switched by /new cannot resolve as its old session', () => {
  const state = createAppState();state.terminals.set('codex:old', {});
  state.newToReal.set('codex:old', 'codex:new');state.realToNew.set('codex:new', 'codex:old');
  assert.equal(resolveLiveSessionToken(state, 'codex:old'), null);
  assert.equal(resolveLiveSessionToken(state, 'codex:new'), 'codex:old');
  state.newToReal.delete('codex:old');state.realToNew.delete('codex:new');
  state.pendingNew.push({token: 'codex:old', provider: 'codex', identityKnown: true});
  assert.equal(resolveLiveSessionToken(state, 'codex:old'), null);
});

test('confirmed AG pending identities resolve while observations alone stay unconfirmed', () => {
  const state = createAppState();state.terminals.set('runtime', {});
  const pending = {token: 'runtime', provider: 'antigravity', observedID: 'antigravity:session'};
  state.pendingNew.push(pending);
  assert.equal(resolveLiveSessionToken(state, pending.observedID, pending.token), null);
  pending.renameID = pending.observedID;
  assert.equal(resolveLiveSessionToken(state, pending.renameID, pending.token), pending.token);
  pending.observedID = 'antigravity:other';
  assert.equal(resolveLiveSessionToken(state, pending.renameID, pending.token), null);
  state.newToReal.set('runtime', pending.renameID);state.realToNew.set(pending.renameID, 'runtime');
  assert.equal(resolveLiveSessionToken(state, pending.renameID), null, 'a stale map must not override a newer observation');
  state.newToReal.delete('runtime');state.realToNew.delete(pending.renameID);
  pending.observedID = pending.renameID;pending.ambiguous = true;
  assert.equal(resolveLiveSessionToken(state, pending.renameID, pending.token), null, 'an ambiguous AG runtime cannot resolve as its old session');
});

test('provider resolution prefers shared structured state, then an explicit provider', () => {
  const state = createAppState();state.sessionProviders.set('codex:legacy', 'antigravity');
  assert.equal(providerForSession(state, 'codex:legacy', {explicitProvider: 'claude'}), 'antigravity');
  assert.equal(providerForSession(state, 'codex:explicit', {explicitProvider: 'custom-provider'}), 'custom-provider');
  assert.equal(providerForSession(state, 'opaque', {explicitProvider: 'codex'}), 'codex');
});

test('provider compatibility for legacy keys is centralized and defaults to Claude', () => {
  const state = createAppState();
  assert.equal(providerForSession(state, 'codex:legacy'), 'codex');
  assert.equal(providerForSession(state, 'antigravity:legacy'), 'antigravity');
  assert.equal(providerForSession(state, 'legacy-claude'), 'claude');
  assert.equal(providerForSession(undefined, 'codex:legacy'), 'codex');
  assert.equal(providerForSession(state, 'codex:legacy', {explicitProvider: 'claude'}), 'claude');
  assert.equal(providerForSession(state, 'antigravity:legacy', {explicitProvider: ''}), 'antigravity');
});

test('history and restore can retain a fixed Claude default without legacy key inference', () => {
  const state = createAppState();
  const options = {inferLegacyKey: false};
  assert.equal(providerForSession(state, 'codex:unknown', options), 'claude');
  assert.equal(providerForSession(state, 'antigravity:unknown', options), 'claude');
  state.sessionProviders.set('codex:known', 'codex');
  assert.equal(providerForSession(state, 'codex:known', options), 'codex');
  assert.equal(providerForSession(state, 'opaque', {...options, explicitProvider: 'antigravity'}), 'antigravity');
});

test('delivery stages retain feedback and file wording and unknown stages', () => {
  const labels = {prepared: '待确认', dispatching: '发送中', submitted: '接收待核验', accepted: '已接收', unknown: '结果未知'};
  for (const [stage, label] of Object.entries(labels)) {
    assert.equal(deliveryStageLabel(stage), label);assert.equal(deliveryStageLabel(stage, 'file'), label);
  }
  assert.equal(deliveryStageLabel('queued'), '旧队列待发送');assert.equal(deliveryStageLabel('queued', 'file'), 'queued');
  assert.equal(deliveryStageLabel('canceled'), '已取消');assert.equal(deliveryStageLabel('canceled', 'file'), '未发送');
  assert.equal(deliveryStageLabel('future'), 'future');
});

test('delivery rows preserve class, identity dataset, title, safe text and optional action position', () => {
  const el = (tag, className, textContent) => ({tag, className, textContent, dataset: {}, children: [], append(...nodes) {this.children.push(...nodes);}});
  const item = {id: 'delivery', stage: 'accepted', message: '<img src=x>', path: 'synthetic/report.md'};
  const feedback = createDeliveryRecord({el, item});
  assert.equal(feedback.className, 'review-feedback-record');assert.deepEqual(feedback.dataset, {feedbackId: item.id});
  assert.deepEqual(feedback.children.map(node => [node.tag, node.textContent]), [['strong', '已接收'], ['span', item.message]]);
  assert.equal(feedback.title, undefined);
  const file = createDeliveryRecord({el, item, kind: 'file'});assert.deepEqual(file.dataset, {taskId: item.id});assert.equal(file.title, item.path);
  const action = el('button', '', '取消发送');feedback.append(action);assert.equal(feedback.children[2], action);
  const empty = createDeliveryRecord({el, item: {id: 'empty', stage: 'unknown'}});assert.equal(empty.children[1].textContent, '');
});

test('feedback navigation and file handoff consume structured providers before legacy key compatibility', async () => {
  const documentRef = {}, state = createAppState();
  const el = (tag, className = '', textContent = '') => ({
    tag, className, textContent, children: [], value: '', dataset: {}, listeners: new Map(),
    append(...nodes) {this.children.push(...nodes);}, appendChild(node) {this.children.push(node);return node;},
    set innerHTML(value) {this.children = [];}, setAttribute() {},
    addEventListener(type, callback) {this.listeners.set(type, callback);},
    click() {return this.listeners.get('click')?.({target: this});}, focus() {documentRef.activeElement = this;},
    querySelectorAll(selector) {
      const nodes = this.children.flatMap(node => [node, ...node.querySelectorAll('*')]);
      return nodes.filter(node => selector === '*' || selector === node.tag || selector === '#' + node.id);
    },
    querySelector(selector) {return this.querySelectorAll(selector)[0];},
  });
  documentRef.body = el('body');
  const review = {id: 'review', parentId: 'codex:legacy', parentName: '原会话', parentProvider: 'antigravity', dir: 'work'};
  const opened = [], files = [];
  const controller = createReviewFeedbackController({state, documentRef, el, workspaceRoot: {}, setStatus() {},
    backend: {
      GetReviewFeedbackView: async () => ({review: {...review}, report: {id: 'report', hash: 'hash', body: '审核报告'}, feedback: [], canSendFile: true}),
      SaveReviewFeedbackFile: async () => ({path: 'work/report.md', hash: 'hash'}),
    }, onOpenParent: session => opened.push(session), onFileFeedback: handoff => files.push(handoff),
    setIntervalFn: () => 1, clearIntervalFn() {}});
  const q = selector => documentRef.body.querySelector(selector);
  state.sessionProviders.set(review.parentId, 'claude');
  await controller.open({reviewId: review.id});await q('#review-feedback-send').click();
  assert.equal(files.at(-1).session.provider, 'claude');
  state.sessionProviders.delete(review.parentId);
  await controller.open({reviewId: review.id});await q('#review-feedback-send').click();
  assert.equal(files.at(-1).session.provider, 'antigravity');
  delete review.parentProvider;
  await controller.open({reviewId: review.id});await q('#review-feedback-parent').click();
  assert.equal(opened.at(-1).provider, 'codex');controller.stop();
});

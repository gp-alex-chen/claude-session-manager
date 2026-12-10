import test from 'node:test';
import assert from 'node:assert/strict';
import {attachModalBehavior, createButton, createField} from '../src/ui/modal.js';
import {createReviewController} from '../src/reviews/controller.js';
import {createFileInstructionController} from '../src/sessions/file-instructions.js';
import {createAppState} from '../src/state/app-state.js';

function fixture() {
  const documentRef = {};
  function el(tag, className = '', textContent = '') {
    const listeners = new Map();
    return {
      tag, className, textContent, children: [], hidden: false, disabled: false, value: '', dataset: {},
      append(...nodes) {this.children.push(...nodes);},
      appendChild(node) {this.children.push(node);return node;},
      set innerHTML(value) {this.children = [];},
      get options() {return this.children;},
      setAttribute() {},
      click() {return [...(listeners.get('click') || [])][0]?.({target: this});},
      focus() {documentRef.activeElement = this;},
      addEventListener(type, listener) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(listener);
      },
      removeEventListener(type, listener) {listeners.get(type)?.delete(listener);},
      dispatch(type, values = {}) {
        const event = {target: this, prevented: false, stopped: false,
          preventDefault() {this.prevented = true;}, stopPropagation() {this.stopped = true;}, ...values};
        for (const listener of listeners.get(type) || []) listener(event);
        return event;
      },
      querySelectorAll(selector) {
        const nodes = this.children.flatMap(node => [node, ...node.querySelectorAll('*')]);
        return nodes.filter(node => selector.split(',').some(value => {
          const s = value.trim();
          return s === '*' || s === node.tag || s.startsWith('#') && node.id === s.slice(1)
            || s.startsWith('.') && node.className.split(' ').includes(s.slice(1));
        }));
      },
      querySelector(selector) {return this.querySelectorAll(selector)[0];},
      listenerCount(type) {return listeners.get(type)?.size || 0;},
    };
  }
  const workspaceRoot = {inert: false};
  documentRef.body = el('body');
  const trigger = el('button');trigger.focus();
  function view(options = {}) {
    const overlay = el('div'), dialog = el('section');
    overlay.hidden = true;
    const first = el('button'), middle = el('input'), last = el('button');
    dialog.append(first, middle, last);overlay.append(dialog);
    let busy = false, requests = 0;
    const modal = attachModalBehavior({overlay, dialog, documentRef, workspaceRoot,
      onRequestClose() {requests++;if (!busy) modal.close();}, ...options});
    return {modal, overlay, dialog, first, middle, last, setBusy(value) {busy = value;}, get requests() {return requests;}};
  }
  return {el, view, trigger, documentRef, workspaceRoot};
}

test('shared controls preserve button and labeled field structure', () => {
  const f = fixture();let clicks = 0;
  const button = createButton(f.el, '确认', 'review-primary', () => clicks++);
  assert.equal(button.type, 'button');assert.equal(button.className, 'review-primary');assert.equal(button.textContent, '确认');
  button.dispatch('click');assert.equal(clicks, 1);
  const field = createField(f.el, '操作要求', button);
  assert.equal(field.tag, 'label');assert.equal(field.className, 'review-field');
  assert.equal(field.children[0].tag, 'span');assert.equal(field.children[0].className, 'review-field-label');
  assert.equal(field.children[0].textContent, '操作要求');assert.equal(field.children[1], button);
});

test('static and newly created overlays share opening, inert and focus restoration', () => {
  const f = fixture();
  for (let index = 0; index < 2; index++) {
    const v = f.view();
    assert.equal(v.modal.isOpen(), false);
    v.modal.open(v.middle);
    assert.equal(v.overlay.hidden, false);assert.equal(v.modal.isOpen(), true);
    assert.equal(f.workspaceRoot.inert, true);assert.equal(f.documentRef.activeElement, v.middle);
    v.modal.open(v.last);
    v.modal.close();v.modal.close();
    assert.equal(v.overlay.hidden, true);assert.equal(f.workspaceRoot.inert, false);
    assert.equal(f.documentRef.activeElement, f.trigger, 'reopening must retain the original return focus');
  }
});

test('backdrop and Escape request closure while the controller can reject busy dismissal', () => {
  const f = fixture(), v = f.view();v.modal.open(v.first);v.setBusy(true);
  v.overlay.dispatch('click', {target: v.dialog});assert.equal(v.requests, 0);
  v.overlay.dispatch('click');assert.equal(v.requests, 1);assert.equal(v.modal.isOpen(), true);
  const escape = v.overlay.dispatch('keydown', {key: 'Escape'});
  assert.equal(escape.prevented, true);assert.equal(escape.stopped, true);assert.equal(v.modal.isOpen(), true);
  v.setBusy(false);v.overlay.dispatch('keydown', {key: 'Escape'});
  assert.equal(v.modal.isOpen(), false);assert.equal(f.documentRef.activeElement, f.trigger);
  v.overlay.dispatch('keydown', {key: 'Escape'});assert.equal(v.requests, 3);
});

test('Tab wraps enabled visible controls in both directions and preserves interior navigation', () => {
  const f = fixture(), v = f.view();v.modal.open(v.first);
  assert.equal(v.overlay.dispatch('keydown', {key: 'Tab'}).prevented, false);
  v.first.hidden = true;v.last.disabled = true;
  v.middle.focus();
  assert.equal(v.overlay.dispatch('keydown', {key: 'Tab', shiftKey: true}).prevented, true);
  assert.equal(f.documentRef.activeElement, v.middle);
  v.first.hidden = false;v.last.disabled = false;v.first.focus();
  v.overlay.dispatch('keydown', {key: 'Tab', shiftKey: true});assert.equal(f.documentRef.activeElement, v.last);
  v.overlay.dispatch('keydown', {key: 'Tab'});assert.equal(f.documentRef.activeElement, v.first);
  v.first.hidden = v.middle.hidden = v.last.hidden = true;
  assert.equal(v.overlay.dispatch('keydown', {key: 'Tab'}).prevented, false);
});

test('custom selectors and keyboard target preserve the archive dialog contract', () => {
  const f = fixture(), keyboardTarget = f.el('document');
  const v = f.view({keyboardTarget, focusableSelector: 'input'});
  v.modal.open(v.middle);
  assert.equal(keyboardTarget.dispatch('keydown', {key: 'Tab'}).prevented, true);
  assert.equal(f.documentRef.activeElement, v.middle);
  v.modal.close({restoreFocus: false});assert.equal(f.documentRef.activeElement, v.middle);
  v.modal.open(v.first);v.modal.close({restoreFocus: f.trigger});
  assert.equal(f.documentRef.activeElement, f.trigger);
  v.modal.destroy();assert.equal(keyboardTarget.listenerCount('keydown'), 0);
});

test('a hidden parent keeps workspace ownership while child confirmation returns or finishes', () => {
  const f = fixture(), parent = f.view(), child = f.view();
  parent.modal.open(parent.first);parent.last.focus();parent.overlay.hidden = true;
  child.modal.open(child.first);child.modal.close({restoreFocus: false});
  assert.equal(f.workspaceRoot.inert, true);
  parent.modal.open(parent.last);assert.equal(f.documentRef.activeElement, parent.last);
  parent.overlay.hidden = true;child.modal.open(child.first);child.modal.close({restoreFocus: false});
  parent.modal.close();
  assert.equal(f.workspaceRoot.inert, false);assert.equal(f.documentRef.activeElement, f.trigger);
});

test('destroy releases owned inert state and listeners and prevents reopening', () => {
  const f = fixture(), v = f.view();v.modal.open(v.first);
  v.modal.destroy();v.modal.destroy();
  assert.equal(v.modal.isOpen(), false);assert.equal(f.workspaceRoot.inert, false);
  assert.equal(f.documentRef.activeElement, f.trigger);
  assert.equal(v.overlay.listenerCount('click'), 0);assert.equal(v.overlay.listenerCount('keydown'), 0);
  v.modal.open(v.first);v.overlay.dispatch('click');assert.equal(v.modal.isOpen(), false);assert.equal(v.requests, 0);
});

test('session activation runs before showing and locking the overlay and retains caller return focus', () => {
  const f = fixture();let v;
  v = f.view({onBeforeOpen() {
    assert.equal(v.overlay.hidden, true);assert.equal(f.workspaceRoot.inert, false);
    v.last.focus();
  }});
  v.modal.open(v.middle);assert.equal(f.documentRef.activeElement, v.middle);
  v.modal.close();assert.equal(f.documentRef.activeElement, f.trigger);
});

test('a modal releases only its own workspace lock and preserves an existing inert state', () => {
  const f = fixture();f.workspaceRoot.inert = true;
  const v = f.view();v.modal.open(v.first);v.modal.close();
  assert.equal(f.workspaceRoot.inert, true);
});

test('review and file controllers retain the draft, inert state and focus across confirmation return and completion', async () => {
  const f = fixture(), state = createAppState();
  const parent = {id: 'parent', name: '原会话', dir: 'work', provider: 'claude'};
  const review = {id: 'review', parentId: parent.id, parentName: parent.name, dir: parent.dir,
    provider: 'codex', childId: 'codex:review'};
  state.agentProviders.set('claude', {id: 'claude', name: 'Claude'});
  state.agentProviders.set('codex', {id: 'codex', name: 'Codex'});
  state.terminals.set(review.childId, {});
  const sent = [];let finishSend;
  const backend = {
    LoadReviewState: async () => ({rules: [], sessions: [review]}),
    ListReviewModels: async () => [],
    SaveReviewContinuationFile: async () => ({targetId: review.childId, dir: review.dir, provider: review.provider,
      file: {path: 'work/continuation.md', hash: 'digest'}, body: '复审材料'}),
    ListFileInstructions: async () => [],
    PrepareFileInstruction: async request => {sent.push(request);return {id: 'task'};},
    SendFileInstruction: () => new Promise(resolve => {finishSend = resolve;}),
  };
  const deps = {...f, state, backend, setStatus() {}, setIntervalFn: () => 1, clearIntervalFn() {}};
  const child = createFileInstructionController(deps);
  const controller = createReviewController({...deps, onContinueReview: child.open});
  const q = selector => f.documentRef.body.querySelector(selector);
  await controller.load();controller.open(parent);await Promise.resolve();
  q('#review-requirement').value = '保留本轮草稿';q('#review-mode-reuse').click();
  const start = q('#review-overlay').querySelector('.review-primary');start.focus();await start.click();
  assert.equal(q('#review-overlay').hidden, true);assert.equal(q('#file-instruction-overlay').hidden, false);
  assert.equal(f.workspaceRoot.inert, true);assert.equal(f.documentRef.activeElement, q('#file-instruction-close'));
  q('#file-instruction-close').click();
  assert.equal(q('#review-overlay').hidden, false);assert.equal(q('#file-instruction-overlay').hidden, true);
  assert.equal(q('#review-requirement').value, '保留本轮草稿');assert.equal(f.workspaceRoot.inert, true);
  assert.equal(f.documentRef.activeElement, start);
  await start.click();
  const sending = q('#file-instruction-send').click();await Promise.resolve();
  q('#file-instruction-overlay').dispatch('keydown', {key: 'Escape'});
  q('#file-instruction-overlay').dispatch('click');
  assert.equal(q('#file-instruction-overlay').hidden, false, 'busy confirmation must reject both dismissals');
  assert.equal(f.workspaceRoot.inert, true);
  finishSend({stage: 'accepted'});await sending;q('#file-instruction-close').click();
  assert.equal(sent.length, 1);assert.equal(sent[0].reviewId, review.id);
  assert.equal(q('#review-overlay').hidden, true);assert.equal(f.workspaceRoot.inert, false);
  assert.equal(f.documentRef.activeElement, f.trigger);
  controller.stop();child.stop();
});

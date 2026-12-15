import test from 'node:test';
import assert from 'node:assert/strict';
import {attachModalBehavior, createButton, createField, registerModalDismissal} from '../src/ui/modal.js';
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
      contains(target) {return target === this || this.children.some(child => child.contains?.(target));},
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

test('document-level keyboard listening handles Escape and Tab even when focus drops to body or hidden details exist', () => {
  const f = fixture();
  const docTarget = f.el('document');
  f.documentRef.addEventListener = docTarget.addEventListener.bind(docTarget);
  f.documentRef.removeEventListener = docTarget.removeEventListener.bind(docTarget);
  const v = f.view();
  const hiddenDetails = f.el('details');
  hiddenDetails.open = false;
  const hiddenBtn = f.el('button');
  hiddenBtn.closest = (sel) => sel.includes('details:not([open])') ? hiddenDetails : null;
  hiddenDetails.append(hiddenBtn);
  v.dialog.append(hiddenDetails);

  v.modal.open(v.first);
  // Clicking static dialog text drops focus onto body.
  f.documentRef.activeElement = f.documentRef.body;
  const tabEvent = docTarget.dispatch('keydown', {key: 'Tab'});
  assert.equal(tabEvent.prevented, true);
  assert.equal(f.documentRef.activeElement, v.first);
  // Hidden button inside closed <details> must not be the last focusable node.
  v.last.focus();
  const wrapEvent = docTarget.dispatch('keydown', {key: 'Tab'});
  assert.equal(wrapEvent.prevented, true);
  assert.equal(f.documentRef.activeElement, v.first);
  // Escape from body still dismisses the open modal.
  f.documentRef.activeElement = f.documentRef.body;
  const escEvent = docTarget.dispatch('keydown', {key: 'Escape'});
  assert.equal(escEvent.prevented, true);
  assert.equal(v.modal.isOpen(), false);
  v.modal.destroy();
  assert.equal(docTarget.listenerCount('keydown'), 0);
});

test('interior details summary retains native Tab traversal while outside focus is pulled into dialog', () => {
  const f = fixture();
  const docTarget = f.el('document');
  f.documentRef.addEventListener = docTarget.addEventListener.bind(docTarget);
  f.documentRef.removeEventListener = docTarget.removeEventListener.bind(docTarget);
  const v = f.view({focusableSelector: 'button, input, textarea, select, summary'});
  const details = f.el('details');
  const summary = f.el('summary', '', '高级选项');
  details.append(summary);
  v.dialog.children.splice(1, 0, details);

  v.modal.open(v.first);
  summary.focus();
  assert.equal(docTarget.dispatch('keydown', {key: 'Tab'}).prevented, false, 'Tab on summary inside dialog must keep native traversal');
  assert.equal(f.documentRef.activeElement, summary);
  assert.equal(docTarget.dispatch('keydown', {key: 'Tab', shiftKey: true}).prevented, false);
  assert.equal(f.documentRef.activeElement, summary);

  // Focus outside dialog is still captured back into dialog bounds.
  f.documentRef.activeElement = f.documentRef.body;
  assert.equal(docTarget.dispatch('keydown', {key: 'Tab'}).prevented, true);
  assert.equal(f.documentRef.activeElement, v.first);
  f.documentRef.activeElement = f.documentRef.body;
  assert.equal(docTarget.dispatch('keydown', {key: 'Tab', shiftKey: true}).prevented, true);
  assert.equal(f.documentRef.activeElement, v.last);
  v.modal.destroy();
});

test('opening any modal invokes registered transient-menu dismissers and reverse-order stacked modals close one per Escape', () => {
  const f = fixture();
  const docTarget = f.el('document');
  f.documentRef.addEventListener = docTarget.addEventListener.bind(docTarget);
  f.documentRef.removeEventListener = docTarget.removeEventListener.bind(docTarget);
  let dismissed = 0;
  const unregister = registerModalDismissal(f.workspaceRoot, () => { dismissed += 1; });

  // Register modalA first, modalB second, then open B first and A second (reverse registration order).
  const modalA = f.view();
  const modalB = f.view();
  modalB.modal.open(modalB.first);
  assert.equal(dismissed, 1);
  modalA.modal.open(modalA.first);
  assert.equal(dismissed, 2);
  assert.equal(modalB.modal.isOpen(), true);
  assert.equal(modalA.modal.isOpen(), true);

  // One Escape event must close ONLY the topmost modalA, keeping modalB open and workspace inert.
  const firstEsc = docTarget.dispatch('keydown', {key: 'Escape'});
  assert.equal(firstEsc.prevented, true);
  assert.equal(modalA.modal.isOpen(), false);
  assert.equal(modalB.modal.isOpen(), true);
  assert.equal(f.workspaceRoot.inert, true);

  // Second Escape closes modalB and releases workspace inert lock.
  const secondEsc = docTarget.dispatch('keydown', {key: 'Escape'});
  assert.equal(secondEsc.prevented, true);
  assert.equal(modalB.modal.isOpen(), false);
  assert.equal(f.workspaceRoot.inert, false);

  unregister();
  modalA.modal.open(modalA.first);
  assert.equal(dismissed, 2, 'unregistered dismisser must not fire again');
  modalA.modal.destroy();
  modalB.modal.destroy();
});

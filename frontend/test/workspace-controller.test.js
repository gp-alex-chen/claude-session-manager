import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceController } from '../src/workspace/controller.js';
import { createPreferenceStorage } from '../src/settings/storage.js';
import { createAppState } from '../src/state/app-state.js';

function node() {
  const listeners = new Map();
  const classes = new Set();
  const attributes = new Map();
  const styles = new Map();
  return { listeners, attributes, styles, hidden: false, textContent: '',
    style: { setProperty: (key, value) => styles.set(key, value) },
    classList: { add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      toggle: (name, value) => value ? classes.add(name) : classes.delete(name) },
    setAttribute: (key, value) => attributes.set(key, String(value)),
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: (name, callback) => { if (listeners.get(name) === callback) listeners.delete(name); },
    emit: (name, values = {}) => listeners.get(name)?.({ preventDefault() {}, ...values }),
  };
}

function fixture(storage, runtime = {}, flags) {
  const nodes = Object.fromEntries(['app','sidebar','sidebar-divider','btn-sidebar-toggle',
    'workspace-toolbar','window-controls','btn-window-minimize','btn-window-maximize','btn-window-close',
    'workspace-project','workspace-directory','workspace-summary','status-message'].map(key=>[key,node()]));
  const documentRef = node();
  documentRef.defaultView = { wails: { flags } };
  documentRef.documentElement = node();
  const state = createAppState();
  const timers = new Map();
  let resizes = 0;
  let timerId = 0;
  const controller = createWorkspaceController({ state, nodes, documentRef, storage, runtime,
    onResize: () => { resizes++; }, setTimeoutFn: cb => { timers.set(++timerId,cb); return timerId; },
    clearTimeoutFn: id => timers.delete(id) });
  controller.initialize();controller.start();
  return {controller,state,nodes,documentRef,timers,get resizes(){return resizes;}};
}

test('window controls use native actions and toolbar double clicks ignore interactive targets', () => {
  const actions = [];
  const { controller, nodes } = fixture(undefined, {
    WindowMinimise: () => actions.push('minimize'),
    WindowToggleMaximise: () => actions.push('toggle'),
    Quit: () => actions.push('quit'),
  });
  const toolbar = nodes['workspace-toolbar'];
  nodes['btn-window-minimize'].emit('click');
  nodes['btn-window-maximize'].emit('click');
  toolbar.emit('dblclick', { button: 0, target: { closest: () => null } });
  toolbar.emit('dblclick', { button: 0, target: { closest: () => nodes['btn-sidebar-toggle'] } });
  toolbar.emit('dblclick', { button: 2, target: toolbar });
  nodes['btn-window-close'].emit('click');
  assert.deepEqual(actions, ['minimize', 'toggle', 'toggle', 'quit']);
  controller.stop();
  nodes['btn-window-close'].emit('click');
  assert.equal(actions.length, 4);
  assert.equal(toolbar.listeners.size, 0);
});

test('window state follows system resize, ignores late replies and survives unavailable status', async () => {
  const requests = [];
  const flags = { enableResize: true, defaultCursor: '', resizeEdge: 'n-resize' };
  const { controller, nodes, timers, documentRef } = fixture(undefined, {
    WindowIsMaximised: () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
  }, flags);
  const style = documentRef.documentElement.style;
  style.cursor = 'n-resize';
  const button = nodes['btn-window-maximize'];
  function finishResize() {
    assert.equal(timers.size, 1);
    const [id, run] = timers.entries().next().value;
    timers.delete(id);
    return run();
  }
  controller.onWindowResize();
  assert.equal(requests.length, 2, 'first resize checks immediately to avoid a stale cursor');
  requests[1].resolve(true);
  requests[0].resolve(false);
  await Promise.resolve();
  assert.equal(button.title, '还原');
  assert.equal(button.attributes.get('aria-label'), '还原');
  assert.equal(button.attributes.get('data-maximized'), 'true');
  assert.equal(flags.enableResize, false);
  assert.equal(flags.resizeEdge, undefined, 'mousedown must not attempt an old resize');
  assert.equal(style.cursor, '');
  controller.onWindowResize();
  controller.onWindowResize();
  assert.equal(requests.length, 2, 'coalesce intermediate sizes');
  const failed = finishResize();
  requests[2].reject(new Error('Window unavailable'));
  await failed;
  assert.equal(button.title, '还原');
  assert.equal(flags.enableResize, false);
  controller.onWindowResize();
  requests[3].resolve(false);
  await Promise.resolve();
  assert.equal(button.title, '最大化');
  assert.equal(button.attributes.get('data-maximized'), 'false');
  assert.equal(flags.enableResize, true);
  await finishResize();
  assert.equal(requests.length, 4, 'a single resize needs no trailing query');
  controller.onWindowResize();
  controller.stop();
  assert.equal(timers.size, 0);
});

test('window toggles suspend edge detection before the native resize and recheck even without a resize event', async () => {
  let maximized = false;
  const flags = { enableResize: true };
  const { controller, nodes, timers } = fixture(undefined, {
    WindowToggleMaximise: () => {},
    WindowIsMaximised: async () => maximized,
  }, flags);
  const button = nodes['btn-window-maximize'];
  async function settle() {
    assert.equal(timers.size, 1);
    const [id, run] = timers.entries().next().value;
    timers.delete(id);
    await run();
  }
  button.emit('click');
  assert.equal(flags.enableResize, false);
  await Promise.resolve();
  assert.equal(flags.enableResize, false, 'pending initial response cannot undo the toggle');
  await settle();
  assert.equal(flags.enableResize, true, 're-enable resizing if the native window did not maximize');
  const toolbar = nodes['workspace-toolbar'];
  toolbar.emit('dblclick', { button: 0, target: toolbar });
  assert.equal(flags.enableResize, false);
  maximized = true;
  controller.onWindowResize();
  await settle();
  assert.equal(button.title, '还原');
  assert.equal(flags.enableResize, false);
  controller.stop();
});

test('maximized startup clears stale corners without overriding another cursor or disabled resizing', async () => {
  for (const [enabled, cursor, expected] of [
    [true, 'nw-resize', 'auto'],
    [true, 'text', 'text'],
    [false, 'nw-resize', 'auto'],
  ]) {
    const flags = { enableResize: enabled, defaultCursor: 'auto', resizeEdge: 'nw-resize' };
    const { controller, documentRef } = fixture(undefined, { WindowIsMaximised: async () => true }, flags);
    const style = documentRef.documentElement.style;
    style.cursor = cursor;
    await Promise.resolve();
    assert.equal(flags.enableResize, false);
    assert.equal(flags.resizeEdge, undefined);
    assert.equal(style.cursor, expected);
    controller.stop();
    assert.equal(flags.enableResize, enabled, 'only undo resize suppression owned by this controller');
  }
});

test('maximized startup guards the first edge move even if Wails enables resizing after startup', async () => {
  const flags = { enableResize: false, defaultCursor: '' };
  let maximized = true;
  const { documentRef, controller } = fixture(undefined, { WindowIsMaximised: async () => maximized }, flags);
  await Promise.resolve();
  flags.enableResize = true;
  documentRef.emit('mousemove', { clientY: 1 });
  assert.equal(flags.enableResize, false);
  maximized = false;
  controller.onWindowResize();
  await Promise.resolve();
  documentRef.emit('mousemove', { clientY: 1 });
  assert.equal(flags.enableResize, true);
  controller.stop();
  assert.equal(documentRef.listeners.size, 0);
});

test('window buttons keep edge moves and presses out of native resize without disabling the other edges', () => {
  const flags = { enableResize: true, defaultCursor: 'auto', resizeEdge: 'ne-resize' };
  const { documentRef, nodes, controller } = fixture(undefined, {}, flags);
  const style = documentRef.documentElement.style;
  style.cursor = flags.resizeEdge;
  const controls = nodes['window-controls'];
  for (const event of ['mousemove', 'mousedown']) {
    let bubbles = true;
    controls.emit(event, { clientY: 1, stopPropagation: () => { bubbles = false; } });
    assert.equal(bubbles, false, event + ' must not reach the Wails window handler');
    assert.equal(flags.resizeEdge, undefined);
    assert.equal(style.cursor, 'auto');
    assert.equal(flags.enableResize, true);
    style.cursor = flags.resizeEdge = 'e-resize';
  }
  controller.stop();
  assert.equal(controls.listeners.size, 0);
});

test('sidebar geometry survives shutdown, preference persistence and a fresh renderer', async () => {
  const saved = {};
  const backend = { LoadPreferences: async () => ({...saved}), SetPreference: async (k,v) => { saved[k]=v; } };
  const firstStorage = createPreferenceStorage({backend});await firstStorage.initialize();
  const first = fixture(firstStorage);
  first.state.terminals.set('one',{dir:'C:/work/project',exited:false});
  first.controller.setWidth(310);first.controller.toggleSidebar();
  assert.equal(first.state.terminals.size,1);
  first.controller.stop();await firstStorage.flush();
  const secondStorage = createPreferenceStorage({backend});await secondStorage.initialize();
  const second = fixture(secondStorage);
  assert.equal(second.nodes.app.styles.get('--sidebar-width'),'310px');
  assert.equal(second.nodes.sidebar.hidden,true);
  second.nodes['btn-sidebar-toggle'].emit('click');
  assert.equal(second.nodes.sidebar.hidden,false);
  assert.equal(second.nodes['sidebar-divider'].hidden,false);
});

test('sidebar drag clamps dimensions and persists once when the owning pointer releases', () => {
  const writes=[];
  const f=fixture({getItem:()=>null,setItem:(k,v)=>writes.push([k,v])});
  const divider=f.nodes['sidebar-divider'];
  assert.equal(divider.attributes.get('aria-valuenow'),'242');
  divider.emit('pointerdown',{button:0,pointerId:7,clientX:280});
  f.documentRef.emit('pointermove',{pointerId:8,clientX:900});
  assert.equal(f.nodes.app.styles.get('--sidebar-width'),'242px');
  f.documentRef.emit('pointermove',{pointerId:7,clientX:900});
  assert.equal(f.nodes.app.styles.get('--sidebar-width'),'360px');
  assert.deepEqual(writes,[]);
  f.documentRef.emit('pointerup',{pointerId:8});
  assert.deepEqual(writes,[]);
  f.documentRef.emit('pointerup',{pointerId:7});
  assert.deepEqual(writes,[['sidebar-width','360']]);
  assert.equal(f.documentRef.listeners.size,0);
  divider.emit('keydown',{key:'Home'});
  assert.equal(divider.attributes.get('aria-valuenow'),'220');
  assert.ok(f.resizes>=2);
});

test('toolbar follows focused session paths and counts only live terminals', () => {
  const f=fixture();
  f.state.terminals.set('one',{dir:'C:/work/alpha',exited:false});
  f.state.terminals.set('two',{dir:'C:/work/beta',exited:false});
  f.state.terminals.set('gone',{exited:true});
  f.state.activeToken='two';f.controller.refreshContext();
  assert.equal(f.nodes['workspace-project'].textContent,'beta');
  assert.equal(f.nodes['workspace-directory'].textContent,'C:/work/beta');
  assert.equal(f.nodes['workspace-summary'].textContent,'全部项目 · 2 已打开');
  assert.match(f.nodes['workspace-summary'].title,/全部项目 · 2 已打开/, 'truncation must retain the real counts in the tooltip');
});

test('success timeout cannot clear a later warning and stop releases timers and drag listeners', () => {
  const f=fixture();
  f.controller.setStatus('Saved','ok');
  assert.equal(f.timers.size,1);
  f.controller.setStatus('Cannot save','warn');
  assert.equal(f.timers.size,0);
  assert.equal(f.nodes['status-message'].textContent,'Cannot save');
  f.nodes['sidebar-divider'].emit('pointerdown',{pointerId:1,clientX:250});
  f.controller.setStatus('Done','ok');f.controller.stop();
  assert.equal(f.documentRef.listeners.size,0);
  assert.equal(f.timers.size,0);
  assert.equal(f.nodes['btn-sidebar-toggle'].listeners.size,0);
  f.controller.start();f.nodes['btn-sidebar-toggle'].emit('click');
  assert.equal(f.nodes.sidebar.hidden,true);
});

test('clicking a persistent warning status clears it immediately', () => {
  const f = fixture();
  f.controller.setStatus('归档失败', 'warn');
  assert.equal(f.nodes['status-message'].textContent, '归档失败');
  assert.match(f.nodes['status-message'].title, /点击关闭/);
  f.nodes['status-message'].emit('click');
  assert.equal(f.nodes['status-message'].textContent, '');
  assert.equal(f.nodes['status-message'].className, '');
});

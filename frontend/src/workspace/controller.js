import { leafOf } from '../utils.js';
import { terminalForSession } from '../sessions/pairing.js';

const WIDTH_KEY = 'sidebar-width';
const COLLAPSED_KEY = 'sidebar-collapsed';
export function sidebarWidth(value) {
  const number = Number(value);
  return Number.isFinite(number) && value !== null && value !== ''
    ? Math.round(Math.max(220, Math.min(360, number))) : 242;
}

export function createWorkspaceController({ state, nodes, storage, documentRef, runtime,
  onResize, classifyAgent = () => 'idle', setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout }) {
  let width = 242;
  let collapsed = false;
  let started = false;
  let drag = null;
  let statusTimer = null;
  let resizeTimer = null;
  let windowQuery = 0;
  let suspendedResize = null;
  let windowMaximized = false;
  const bindings = [];
  const bind = (node, event, callback) => {
    node.addEventListener?.(event, callback);
    bindings.push([node, event, callback]);
  };

  function render() {
    nodes.app.style.setProperty?.('--sidebar-width', width + 'px');
    nodes.app.classList.toggle('sidebar-collapsed', collapsed);
    nodes.sidebar.hidden = collapsed;
    nodes['sidebar-divider'].hidden = collapsed;
    nodes['sidebar-divider'].setAttribute('aria-valuenow', String(width));
    const label = collapsed ? '展开侧栏' : '收起侧栏';
    nodes['btn-sidebar-toggle'].title = label + ' (Ctrl+Shift+B)';
    nodes['btn-sidebar-toggle'].setAttribute('aria-label', label);
    nodes['btn-sidebar-toggle'].setAttribute('aria-expanded', String(!collapsed));
  }

  function refreshContext() {
    const terminal = state.terminals.get(state.activeToken);
    const dir = terminal?.dir || state.sessionDirs.get(state.newToReal.get(state.activeToken) || state.activeToken) || '';
    nodes['workspace-project'].textContent = dir ? leafOf(dir) : '终端工作区';
    nodes['workspace-project'].title = dir || '选择会话或新建终端';
    nodes['workspace-directory'].textContent = dir;
    nodes['workspace-directory'].title = dir;
    const opened = [...state.terminals.values()].filter((item) => item && !item.exited).length;
    const waiting = new Set();
    for (const [id, agent] of state.runningAgents) {
      const terminal = terminalForSession(state, id);
      const token = agent.runtimeToken || state.realToNew.get(id) || id;
      if (state.closedTokens.has(id) || state.closedTokens.has(token) || terminal?.exited || (agent.runtimeToken && !terminal)) continue;
      if (classifyAgent(id) === 'blocked') waiting.add(token);
    }
    const summary = ['全部项目 · ' + opened + ' 已打开'];
    if (waiting.size) summary.push(waiting.size + ' 待处理');
    if (state.unreadSessions.size) summary.push(state.unreadSessions.size + ' 未读动态');
    const summaryText = summary.join(' · ');
    nodes['workspace-summary'].textContent = summaryText;
    nodes['workspace-summary'].title = summaryText + '；全部项目中仍存活的终端，以及当前待处理和未读动态；不随导航筛选变化';
  }

  function setWidth(value, persist = true) {
    width = sidebarWidth(value);
    render();
    if (persist) storage?.setItem(WIDTH_KEY, String(width));
    onResize?.();
  }

  function finishDrag(event) {
    if (!drag || (event?.pointerId !== undefined && event.pointerId !== drag.id)) return;
    drag = null;
    nodes.app.classList.remove('sidebar-resizing');
    nodes['sidebar-divider'].classList.remove('is-dragging');
    documentRef.removeEventListener?.('pointermove', moveDrag);
    documentRef.removeEventListener?.('pointerup', finishDrag);
    documentRef.removeEventListener?.('pointercancel', finishDrag);
    storage?.setItem(WIDTH_KEY, String(width));
    onResize?.();
  }

  function moveDrag(event) {
    if (!drag || event.pointerId !== drag.id || !Number.isFinite(event.clientX)) return;
    setWidth(drag.width + event.clientX - drag.x, false);
    event.preventDefault?.();
  }

  function startDrag(event) {
    if (collapsed || (event.button !== undefined && event.button !== 0) || !Number.isFinite(event.clientX)) return;
    finishDrag();
    drag = { id: event.pointerId, x: event.clientX, width };
    nodes.app.classList.add('sidebar-resizing');
    nodes['sidebar-divider'].classList.add('is-dragging');
    documentRef.addEventListener?.('pointermove', moveDrag);
    documentRef.addEventListener?.('pointerup', finishDrag);
    documentRef.addEventListener?.('pointercancel', finishDrag);
    event.preventDefault?.();
  }

  function setSidebarCollapsed(next) {
    const target = Boolean(next);
    if (collapsed === target) return;
    finishDrag();
    collapsed = target;
    storage?.setItem(COLLAPSED_KEY, String(collapsed));
    render();
    onResize?.();
  }

  function toggleSidebar() {
    setSidebarCollapsed(!collapsed);
  }

  function clearStatus() {
    if (statusTimer !== null) clearTimeoutFn(statusTimer);
    statusTimer = null;
    nodes['status-message'].textContent = '';
    nodes['status-message'].title = '';
    nodes['status-message'].className = '';
  }

  function setStatus(message, kind) {
    if (statusTimer !== null) clearTimeoutFn(statusTimer);
    statusTimer = null;
    const text = String(message);
    nodes['status-message'].textContent = text;
    nodes['status-message'].className = kind || '';
    nodes['status-message'].title = kind === 'warn' && text ? text + '（点击关闭）' : text;
    if (kind === 'ok' && started) statusTimer = setTimeoutFn(clearStatus, 5000);
  }

  function initialize() {
    width = sidebarWidth(storage?.getItem(WIDTH_KEY));
    collapsed = storage?.getItem(COLLAPSED_KEY) === 'true';
    render();
    refreshContext();
  }

  function clearResizeEdge(flags) {
    if (!flags?.resizeEdge) return;
    const style = documentRef.documentElement.style;
    if (style.cursor === flags.resizeEdge) style.cursor = flags.defaultCursor ?? '';
    flags.resizeEdge = undefined;
  }

  function disableWindowResize() {
    const flags = documentRef.defaultView?.wails?.flags;
    if (flags?.enableResize) {
      suspendedResize = flags;
      flags.enableResize = false;
    }
    clearResizeEdge(flags);
  }

  function suspendWindowEdges(suspend) {
    if (suspend) {
      disableWindowResize();
      // Wails may enable resizing after startup. Guard before its window listener.
      documentRef.addEventListener?.('mousemove', disableWindowResize);
    } else {
      documentRef.removeEventListener?.('mousemove', disableWindowResize);
      if (suspendedResize) suspendedResize.enableResize = true;
      suspendedResize = null;
    }
  }

  function guardWindowControls(event) {
    // Keep native button clicks, but bypass Wails' window-level resize handlers.
    clearResizeEdge(documentRef.defaultView?.wails?.flags);
    event.stopPropagation();
  }

  async function refreshWindowState() {
    if (!runtime?.WindowIsMaximised) return;
    const query = ++windowQuery;
    let maximized;
    try {
      maximized = await runtime.WindowIsMaximised();
    } catch {
      if (started && query === windowQuery) suspendWindowEdges(windowMaximized);
      return;
    }
    if (!started || query !== windowQuery) return;
    windowMaximized = maximized;
    suspendWindowEdges(maximized);
    const button = nodes['btn-window-maximize'];
    button.title = maximized ? '还原' : '最大化';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('data-maximized', String(maximized));
  }

  function scheduleWindowCheck(recheck) {
    if (resizeTimer !== null) clearTimeoutFn(resizeTimer);
    resizeTimer = setTimeoutFn(() => {
      resizeTimer = null;
      if (recheck) return refreshWindowState();
    }, 80);
  }

  function onWindowResize() {
    if (!started || !runtime?.WindowIsMaximised) return;
    // Check the first system resize immediately and coalesce continuous resizing.
    const first = resizeTimer === null;
    if (first) void refreshWindowState();
    scheduleWindowCheck(!first);
  }

  function toggleMaximize() {
    runtime.WindowToggleMaximise();
    if (!runtime.WindowIsMaximised) return;
    // Windows can maximize before WebView2 receives its first resize event.
    windowQuery++;
    suspendWindowEdges(true);
    scheduleWindowCheck(true);
  }

  function start() {
    if (started) return;
    started = true;
    bind(nodes['window-controls'], 'mousemove', guardWindowControls);
    bind(nodes['window-controls'], 'mousedown', event => {
      guardWindowControls(event);
      event.preventDefault();
    });
    bind(nodes['btn-window-minimize'], 'click', () => runtime.WindowMinimise());
    bind(nodes['btn-window-maximize'], 'click', toggleMaximize);
    bind(nodes['btn-window-close'], 'click', () => runtime.Quit());
    bind(nodes['workspace-toolbar'], 'dblclick', event => {
      if (event.button !== 0 || event.target.closest?.('button, .terminal-layout-control')) return;
      toggleMaximize();
    });
    void refreshWindowState();
    bind(nodes['btn-sidebar-toggle'], 'click', toggleSidebar);
    bind(nodes['status-message'], 'click', () => {
      if (nodes['status-message'].className === 'warn') clearStatus();
    });
    bind(nodes['sidebar-divider'], 'pointerdown', startDrag);
    bind(nodes['sidebar-divider'], 'keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault?.();
      setWidth(event.key === 'Home' ? 220 : event.key === 'End' ? 360
        : width + (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 30 : 10));
    });
  }

  function stop() {
    if (!started) return;
    finishDrag();
    started = false;
    if (resizeTimer !== null) clearTimeoutFn(resizeTimer);
    resizeTimer = null;
    suspendWindowEdges(false);
    for (const [node, event, callback] of bindings.splice(0)) node.removeEventListener?.(event, callback);
    if (statusTimer !== null) clearTimeoutFn(statusTimer);
    statusTimer = null;
  }

  return {
    initialize,
    isSidebarCollapsed: () => collapsed,
    start,
    stop,
    refreshContext,
    onWindowResize,
    setStatus,
    setWidth,
    setSidebarCollapsed,
    toggleSidebar,
  };
}

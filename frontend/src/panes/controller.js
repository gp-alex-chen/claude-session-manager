import { createPaneView } from './view.js';
import { formatGlobalExitStatus } from '../terminal/exit-status.js';
import {
  LAYOUT_MODES,
  dividerVisibility,
  layoutAfterPaneClear,
  normalizeLayoutMode,
  paneFillOrder,
  visiblePaneIds,
} from './presets.js';

const LAYOUT_STORAGE_KEY = 'terminal-layout-mode';
const SPLIT_STORAGE_KEY = 'terminal-layout-split-ratios';
const SPLIT_MIN_RATIO = 0.16;
const SPLIT_MAX_RATIO = 0.84;
const SPLIT_DIVIDER_TRACK_SIZE = 8;

function readStorage(storage, key) {
  try { return storage?.getItem(key) || null; } catch (error) { return null; }
}

function writeStorage(storage, key, value) {
  try { storage?.setItem(key, value); } catch (error) { /* optional storage */ }
}

function clampSplitRatio(value, fallback = 0.5) {
  const numeric = Number(value);
  const ratio = Number.isFinite(numeric) ? numeric : fallback;
  return Math.min(SPLIT_MAX_RATIO, Math.max(SPLIT_MIN_RATIO, ratio));
}

function splitPair(value) {
  const first = clampSplitRatio(value?.first);
  return { first, second: 1 - first };
}

function defaultSplitRatios() {
  return Object.fromEntries(LAYOUT_MODES.map((mode) => [mode, {
    vertical: splitPair(),
    horizontal: splitPair(),
  }]));
}

function readSplitRatios(storage) {
  const defaults = defaultSplitRatios();
  const raw = readStorage(storage, SPLIT_STORAGE_KEY);
  if (!raw) return defaults;
  try {
    const parsed = JSON.parse(raw);
    for (const mode of LAYOUT_MODES) {
      if (!parsed?.[mode] || typeof parsed[mode] !== 'object') continue;
      defaults[mode] = {
        vertical: splitPair(parsed[mode].vertical),
        horizontal: splitPair(parsed[mode].horizontal),
      };
    }
  } catch (error) {
    return defaults;
  }
  return defaults;
}

function persistedSplitRatios(ratios) {
  return Object.fromEntries(LAYOUT_MODES.map((mode) => [mode, {
    vertical: { first: ratios[mode].vertical.first },
    horizontal: { first: ratios[mode].horizontal.first },
  }]));
}

function paneById(state, id) {
  return state.panes.find((pane) => pane.id === id) || null;
}

function uniqueTokens(tokens) {
  const seen = new Set();
  return tokens.filter((token) => {
    if (!token || seen.has(token)) return false;
    seen.add(token);
    return true;
  });
}

function assignedTokensInFillOrder(state) {
  const panesById = new Map(state.panes.map((pane) => [pane.id, pane]));
  return uniqueTokens([
    ...paneFillOrder(state.layoutMode).map((id) => panesById.get(id)?.token),
    ...state.panes.map((pane) => pane.token),
  ]);
}

export function createPaneController(deps) {
  const {
    state,
    terminalController,
    terminalRoot,
    statusBar,
    documentRef = typeof document === 'undefined' ? null : document,
    storageRef = null,
    el,
    setStatus,
    onFocus,
    onChange,
  } = deps;
  const requestFrame = deps.requestFrame || ((callback) => {
    if (typeof globalThis.requestAnimationFrame === 'function') return globalThis.requestAnimationFrame(callback);
    return globalThis.setTimeout(callback, 0);
  });
  const ResizeObserverCtor = deps.ResizeObserverCtor || globalThis.ResizeObserver;

  const sessionOptions = new Map();
  let started = false;
  let currentMode = normalizeLayoutMode(readStorage(storageRef, LAYOUT_STORAGE_KEY));
  const splitRatios = readSplitRatios(storageRef);
  let layoutSwitching = false;
  let layoutFramePending = false;
  let resizeFramePending = false;
  let geometryFramePending = false;
  let dividerDrag = null;
  let sessionDrag = null;
  const resizeTargets = new Set();

  const view = createPaneView({
    documentRef,
    terminalRoot,
    statusBar,
    el,
    onLayout: (mode) => setLayout(mode, { focusOptions: { focus: true, resize: false } }),
    onPaneFocus: (paneId, options) => focusPane(paneId, options),
    onSessionChange: (paneId, token) => {
      if (!token) {
        clearPane(paneId, { collapse: false });
        return;
      }
      showSession(token, { paneId, focus: true, swap: true });
    },
    onClearPane: (paneId) => clearPane(paneId),
    onDividerPointerDown: (axis, event) => startDividerDrag(axis, event),
    onDividerKeydown: (axis, event) => handleDividerKeydown(axis, event),
    onSessionDragStart: startSessionDrag,
    onSessionDragOver: sessionDragOver,
    onSessionDrop: dropSession,
    onSessionDragEnd: finishSessionDrag,
  });

  const resizeObserver = typeof ResizeObserverCtor === 'function'
    ? new ResizeObserverCtor((entries) => {
      if (layoutSwitching) return;
      for (const entry of entries) {
        const paneId = entry.target?.dataset?.paneId;
        const pane = paneById(state, paneId);
        if (pane?.token && isVisiblePane(paneId)) resizeTargets.add(pane.token);
      }
      if (resizeFramePending || !resizeTargets.size) return;
      resizeFramePending = true;
      requestFrame(() => {
        resizeFramePending = false;
        const tokens = [...resizeTargets];
        resizeTargets.clear();
        terminalController.resizeVisible?.(tokens);
      });
    })
    : null;

  function visibleIds() {
    return visiblePaneIds(state.layoutMode);
  }

  function isVisiblePane(paneId) {
    return visibleIds().includes(paneId);
  }

  function findPaneByToken(token) {
    return state.panes.find((pane) => pane.token === token) || null;
  }

  function firstEmptyPane(ids = paneFillOrder(state.layoutMode)) {
    return ids.map((id) => paneById(state, id)).find((pane) => pane && !pane.token) || null;
  }

  function runningUnassignedTokens(excludedTokens = new Set()) {
    const assigned = new Set(state.panes.map((pane) => pane.token).filter(Boolean));
    return [...state.terminals.values()]
      .filter((session) => session && !session.exited
        && !assigned.has(session.token) && !excludedTokens.has(session.token))
      .map((session) => session.token);
  }

  function isRetainedExitedTemp(session) {
    return Boolean(session?.exited && session.exitInfo?.abnormal && !session.reopenId);
  }

  function sessionOptionList() {
    const options = [];
    const assigned = new Set(state.panes.map((pane) => pane.token).filter(Boolean));
    // Claude has no navigation row until its first saved turn. Keep new terminals
    // newest first, then let the shared navigation order take over on pairing.
    const pendingClaude = state.pendingNew
      .filter(item => (item.provider || 'claude') === 'claude' && !sessionOptions.has(item.token))
      .map(item => item.token).reverse();
    for (const token of new Set([...pendingClaude, ...sessionOptions.keys(), ...state.terminals.keys()])) {
      const session = state.terminals.get(token);
      if (!session) continue;
      const keepExitedPickable = isRetainedExitedTemp(session);
      if (session.exited && !assigned.has(token) && !keepExitedPickable) continue;
      const item = sessionOptions.get(token);
      const label = (!session.exited && item?.label) || session.labelText || session.name || token;
      const pickableUnassigned = keepExitedPickable && !assigned.has(token);
      options.push({
        token,
        label: session.exited ? label + (pickableUnassigned ? '（异常退出）' : '（已退出）') : label,
        disabled: Boolean(session.exited && !pickableUnassigned),
        provider: item?.provider || session.provider || state.sessionProviders.get(token) || 'claude',
        dir: session.dir || item?.dir || state.sessionDirs.get(state.newToReal.get(token) || token) || '',
      });
    }
    return options;
  }

  function persistSplitRatios() {
    writeStorage(storageRef, SPLIT_STORAGE_KEY, JSON.stringify(persistedSplitRatios(splitRatios)));
  }

  function scheduleGeometryResize() {
    if (geometryFramePending) return;
    geometryFramePending = true;
    requestFrame(() => {
      geometryFramePending = false;
      resizeVisible();
    });
  }

  function setSplitRatio(axis, value, options = {}) {
    const mode = normalizeLayoutMode(state.layoutMode);
    const pair = splitRatios[mode]?.[axis];
    if (!pair) return null;
    const first = clampSplitRatio(value);
    splitRatios[mode][axis] = splitPair({ first });
    view.setSplitRatios(splitRatios[mode]);
    if (options.persist !== false) persistSplitRatios();
    if (options.resize !== false) scheduleGeometryResize();
    return first;
  }

  function startDividerDrag(axis, event = {}) {
    const mode = normalizeLayoutMode(state.layoutMode);
    if (!dividerVisibility(mode)[axis]) return;
    if (event.button !== undefined && event.button !== 0) return;

    const rect = terminalRoot.getBoundingClientRect?.();
    const style = documentRef.defaultView?.getComputedStyle?.(terminalRoot);
    const padding = (value) => Number.parseFloat(value) || 0;
    const inset = axis === 'vertical'
      ? padding(style?.paddingLeft) + padding(style?.paddingRight)
      : padding(style?.paddingTop) + padding(style?.paddingBottom);
    const dimension = (axis === 'vertical' ? rect?.width : rect?.height) - inset;
    const point = axis === 'vertical' ? event.clientX : event.clientY;
    if (!Number.isFinite(dimension) || dimension <= SPLIT_DIVIDER_TRACK_SIZE
      || !Number.isFinite(point)) return;

    const divider = view.divider(axis);
    dividerDrag = {
      axis,
      mode,
      pointerId: event.pointerId,
      startPoint: point,
      startRatio: splitRatios[mode][axis].first,
      availableSize: dimension - SPLIT_DIVIDER_TRACK_SIZE,
      target: event.currentTarget || divider,
    };
    event.preventDefault?.();
    event.currentTarget?.setPointerCapture?.(event.pointerId);
    view.setDividerDragging?.(axis, true);
    documentRef.addEventListener?.('pointermove', onDividerPointerMove);
    documentRef.addEventListener?.('pointerup', finishDividerDrag);
    documentRef.addEventListener?.('pointercancel', finishDividerDrag);
  }

  function pointerBelongsToDividerDrag(event) {
    if (!dividerDrag) return false;
    if (dividerDrag.pointerId === undefined || event.pointerId === undefined) return true;
    return dividerDrag.pointerId === event.pointerId;
  }

  function onDividerPointerMove(event = {}) {
    if (!pointerBelongsToDividerDrag(event)) return;
    const point = dividerDrag.axis === 'vertical' ? event.clientX : event.clientY;
    if (!Number.isFinite(point)) return;
    const next = dividerDrag.startRatio
      + (point - dividerDrag.startPoint) / dividerDrag.availableSize;
    setSplitRatio(dividerDrag.axis, next, { persist: false });
    event.preventDefault?.();
  }

  function finishDividerDrag(event = {}) {
    if (!dividerDrag || (event.type && !pointerBelongsToDividerDrag(event))) return;
    const current = dividerDrag;
    current.target?.releasePointerCapture?.(current.pointerId);
    view.setDividerDragging?.(current.axis, false);
    documentRef.removeEventListener?.('pointermove', onDividerPointerMove);
    documentRef.removeEventListener?.('pointerup', finishDividerDrag);
    documentRef.removeEventListener?.('pointercancel', finishDividerDrag);
    persistSplitRatios();
    dividerDrag = null;
  }

  function handleDividerKeydown(axis, event = {}) {
    const mode = normalizeLayoutMode(state.layoutMode);
    if (!dividerVisibility(mode)[axis]) return;
    const key = event.key;
    const step = event.shiftKey ? 0.05 : 0.02;
    const current = splitRatios[mode][axis].first;
    let next = null;
    if (key === 'Home') next = SPLIT_MIN_RATIO;
    else if (key === 'End') next = SPLIT_MAX_RATIO;
    else if (axis === 'vertical' && key === 'ArrowLeft') next = current - step;
    else if (axis === 'vertical' && key === 'ArrowRight') next = current + step;
    else if (axis === 'horizontal' && key === 'ArrowUp') next = current - step;
    else if (axis === 'horizontal' && key === 'ArrowDown') next = current + step;
    if (next === null) return;
    event.preventDefault?.();
    setSplitRatio(axis, next);
  }

  function syncView() {
    if (sessionDrag && !validSessionDrag()) finishSessionDrag();
    const mode = normalizeLayoutMode(state.layoutMode);
    view.setLayout(mode);
    view.setSplitRatios(splitRatios[mode]);
    view.updatePanes(state.panes, sessionOptionList(), state.projectFavorites);
    view.setFocusedPane(state.focusedPaneId);
    onChange?.(state);
  }

  function validSessionDrag() {
    if (!sessionDrag || !isVisiblePane(sessionDrag.paneId)) return false;
    const session = state.terminals.get(sessionDrag.token);
    return Boolean(session && !session.exited
      && paneById(state, sessionDrag.paneId)?.token === sessionDrag.token);
  }

  function startSessionDrag(paneId, event) {
    finishSessionDrag();
    const token = paneById(state, paneId)?.token;
    const session = state.terminals.get(token);
    if (!isVisiblePane(paneId) || !session || session.exited || !event.dataTransfer) {
      event.preventDefault?.();
      return;
    }
    sessionDrag = { paneId, token };
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-theone-pane', paneId);
    view.setSessionDragging(paneId);
  }

  function sessionDragOver(paneId, event) {
    if (!validSessionDrag()) { finishSessionDrag(); return; }
    const target = isVisiblePane(paneId) && paneId !== sessionDrag.paneId ? paneId : null;
    view.setSessionDragging(sessionDrag.paneId, target);
    if (!target) return;
    event.preventDefault?.();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
  }

  function finishSessionDrag() {
    sessionDrag = null;
    view.setSessionDragging(null);
  }

  function dropSession(paneId, event) {
    const token = validSessionDrag() && isVisiblePane(paneId)
      && paneId !== sessionDrag.paneId ? sessionDrag.token : null;
    finishSessionDrag();
    if (!token) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    showSession(token, { paneId, focus: true, swap: true });
    resizeVisible();
  }

  function mountVisibleSessions(options = {}) {
    const visible = new Set(visibleIds());
    for (const pane of state.panes) {
      if (!pane.token) continue;
      if (visible.has(pane.id)) {
        terminalController.mountSession?.(pane.token, view.paneBody(pane.id), options);
      } else {
        terminalController.unmountSession?.(pane.token, view.hostPool);
      }
    }
  }

  function focusPane(paneId, options = {}) {
    const ids = visibleIds();
    const selectedId = isVisiblePane(paneId) ? paneId : ids[0];
    if (!selectedId) return null;
    const pane = paneById(state, selectedId);
    if (!pane) return null;
    state.focusedPaneId = selectedId;
    state.activeToken = pane.token || null;
    view.setFocusedPane(selectedId);
    if (pane.token) {
      const focusOptions = { focus: options.focus !== false };
      if (options.resize !== undefined) focusOptions.resize = options.resize;
      terminalController.focusSession?.(pane.token, focusOptions);
    } else {
      onFocus?.(null);
      if (options.focus !== false) view.paneRoot(selectedId)?.focus?.({ preventScroll: true });
      setStatus?.('空窗格 — 从左侧选择会话', '');
    }
    return pane.token || null;
  }

  function focusFirstAssigned(options = {}) {
    const ids = visibleIds();
    const current = paneById(state, state.focusedPaneId);
    const preferred = current && ids.includes(current.id) && current.token
      ? current
      : ids.map((id) => paneById(state, id)).find((pane) => pane?.token);
    focusPane(preferred?.id || ids[0], options);
    syncView();
  }

  function targetPaneId(requestedPaneId) {
    if (requestedPaneId && isVisiblePane(requestedPaneId)) return requestedPaneId;
    if (isVisiblePane(state.focusedPaneId) && !paneById(state, state.focusedPaneId)?.token) {
      return state.focusedPaneId;
    }
    return firstEmptyPane()?.id || (isVisiblePane(state.focusedPaneId) ? state.focusedPaneId : visibleIds()[0]);
  }

  function showSession(token, options = {}) {
    const session = state.terminals.get(token);
    if (!session) return false;
    const existingPane = findPaneByToken(token);
    if (existingPane) {
      const requestedPane = options.swap && isVisiblePane(options.paneId)
        ? paneById(state, options.paneId)
        : null;
      if (requestedPane && requestedPane !== existingPane) {
        existingPane.token = requestedPane.token;
        requestedPane.token = token;
        mountVisibleSessions();
      }
      if (options.focus !== false) focusPane(requestedPane?.id || existingPane.id, options);
      syncView();
      return true;
    }
    const pane = paneById(state, targetPaneId(options.paneId));
    if (!pane) return false;
    const prevToken = pane.token;
    if (prevToken && prevToken !== token) {
      terminalController.unmountSession?.(prevToken, view.hostPool);
      const prevSession = state.terminals.get(prevToken);
      if (prevSession?.exited && !isRetainedExitedTemp(prevSession)) {
        pane.token = null;
        terminalController.disposeSession?.(prevToken);
      }
    }
    for (const other of state.panes) {
      if (other.token === token) other.token = null;
    }
    pane.token = token;
    mountVisibleSessions();
    syncView();
    if (options.focus !== false) focusPane(pane.id, options);
    return true;
  }

  function clearPane(paneId, options = {}) {
    const pane = paneById(state, paneId);
    if (!pane) return false;
    const focusedToken = paneById(state, state.focusedPaneId)?.token || null;
    const token = pane.token;
    const exited = Boolean(token && state.terminals.get(token)?.exited);
    pane.token = null;
    if (token) {
      terminalController.unmountSession?.(token, view.hostPool);
      if (exited) terminalController.disposeSession?.(token);
    }

    const nextMode = layoutAfterPaneClear(state.layoutMode, paneId);
    const canCollapse = Boolean(token || state.layoutMode !== 'single');
    if (canCollapse && options.collapse !== false && nextMode !== state.layoutMode) {
      setLayout(nextMode, {
        excludeTokens: token ? [token] : [],
        focusOptions: options.focus === false ? { focus: false, resize: false } : {},
        focusedToken: token && focusedToken === token ? null : focusedToken,
      });
      return true;
    }

    syncView();
    if (options.focus !== false && state.focusedPaneId === paneId) focusFirstAssigned();
    return Boolean(token);
  }

  function removeSession(token) {
    let removed = false;
    for (const pane of state.panes) {
      if (pane.token !== token) continue;
      pane.token = null;
      removed = true;
    }
    if (!removed) return false;
    syncView();
    if (state.activeToken === token) focusFirstAssigned();
    return true;
  }

  function setLayout(mode, options = {}) {
    finishSessionDrag();
    const normalized = normalizeLayoutMode(mode);
    const excludedTokens = new Set(
      options.excludeTokens instanceof Set
        ? options.excludeTokens
        : (options.excludeTokens || []),
    );
    const oldTokens = assignedTokensInFillOrder(state);
    const preferredToken = options.focusedToken !== undefined
      ? options.focusedToken
      : (paneById(state, state.focusedPaneId)?.token || null);
    let candidates = uniqueTokens([
      ...oldTokens,
      ...runningUnassignedTokens(excludedTokens),
    ]).filter((token) => !excludedTokens.has(token));
    const ids = visiblePaneIds(normalized);
    if (
      preferredToken
      && !excludedTokens.has(preferredToken)
      && ids.length < visibleIds().length
      && candidates.includes(preferredToken)
      && !candidates.slice(0, ids.length).includes(preferredToken)
    ) {
      candidates = [preferredToken, ...candidates.filter((token) => token !== preferredToken)];
    }
    const fillOrder = paneFillOrder(normalized);
    const nextTokens = fillOrder.map((id, index) => ({ id, token: candidates[index] || null }));
    const nextAssigned = new Set(nextTokens.map(({ token }) => token).filter(Boolean));
    layoutSwitching = true;
    const exitedToDispose = [];
    for (const token of oldTokens) {
      if (!nextAssigned.has(token)) {
        terminalController.unmountSession?.(token, view.hostPool);
        const session = state.terminals.get(token);
        if (session?.exited && !isRetainedExitedTemp(session)) {
          exitedToDispose.push(token);
        }
      }
    }
    for (const pane of state.panes) pane.token = null;
    nextTokens.forEach(({ id, token }) => {
      const pane = paneById(state, id);
      if (pane) pane.token = token;
    });
    for (const token of exitedToDispose) {
      terminalController.disposeSession?.(token);
    }
    state.layoutMode = normalized;
    currentMode = normalized;
    const focusedPane = preferredToken
      ? state.panes.find((pane) => pane.token === preferredToken && ids.includes(pane.id))
      : null;
    if (focusedPane) state.focusedPaneId = focusedPane.id;
    else if (!ids.includes(state.focusedPaneId)) state.focusedPaneId = ids[0];
    mountVisibleSessions({ fit: false });
    syncView();
    writeStorage(storageRef, LAYOUT_STORAGE_KEY, normalized);
    focusFirstAssigned(options.focusOptions || { focus: false, resize: false });
    if (!layoutFramePending) {
      layoutFramePending = true;
      requestFrame(() => {
        layoutFramePending = false;
        layoutSwitching = false;
        resizeVisible();
      });
    }
    return normalized;
  }

  function setSessionOptions(options) {
    sessionOptions.clear();
    if (Array.isArray(options)) {
      for (const item of options) {
        const token = item.token || state.realToNew.get(item.id) || item.id;
        if (!item.temporary && state.newToReal.has(token) && state.newToReal.get(token) !== item.id) continue;
        if (!token || !state.terminals.has(token)) continue;
        sessionOptions.set(token, {
          label: item.label || item.name || item.id,
          provider: item.provider,
          dir: item.dir || state.sessionDirs.get(item.id || token),
        });
      }
    }
    syncView();
  }

  function resizeVisible() {
    terminalController.resizeVisible?.(visibleIds().map((id) => paneById(state, id)?.token).filter(Boolean));
  }

  function handleTerminalExit(token) {
    const session = state.terminals.get(token);
    if (session?.exited && !findPaneByToken(token) && !isRetainedExitedTemp(session)) {
      terminalController.disposeSession?.(token);
      syncView();
      return;
    }
    syncView();
    if (state.activeToken === token && session?.exited) {
      setStatus?.(formatGlobalExitStatus(session), 'warn');
    }
  }

  function refresh() {
    syncView();
  }

  function initialize() {
    currentMode = normalizeLayoutMode(readStorage(storageRef, LAYOUT_STORAGE_KEY));
    Object.assign(splitRatios, readSplitRatios(storageRef));
    state.layoutMode = currentMode;
    if (!visibleIds().includes(state.focusedPaneId)) state.focusedPaneId = visibleIds()[0];
    syncView();
    return Promise.resolve();
  }

  function start() {
    if (started) return;
    started = true;
    view.start();
    for (const { body } of view.paneBodies()) resizeObserver?.observe(body);
  }

  function stop() {
    finishSessionDrag();
    if (!started) return;
    started = false;
    finishDividerDrag();
    view.stop();
    resizeObserver?.disconnect?.();
    resizeTargets.clear();
    resizeFramePending = false;
    geometryFramePending = false;
  }

  syncView();

  return {
    clearPane,
    findPaneByToken,
    focusFirstAssigned,
    focusPane,
    getVisiblePaneIds: visibleIds,
    getPaneFillOrder: () => paneFillOrder(state.layoutMode),
    handleTerminalExit,
    initialize,
    removeSession,
    refresh,
    resizeVisible,
    setLayout,
    setSessionOptions,
    showSession,
    start,
    stop,
    getTargetPaneId: targetPaneId,
    view,
  };
}

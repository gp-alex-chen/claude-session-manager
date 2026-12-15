import { b64ToBytes, bytesToB64 } from '../utils.js';
import {
  DEFAULT_TERMINAL_FONT_SIZE,
  TERMINAL_FONT_SIZE_STEP,
  normalizeTerminalFontSize,
} from './options.js';
import { peekReferenceDrag, takeReferenceDrag, referenceText } from '../sessions/reference-drag.js';
import { createPathLinkProvider, createTerminalLinkHandler } from './path-links.js';
import { createPathMenu } from './path-menu.js';
import {
  formatExitBannerText,
  formatGlobalExitStatus,
  normalizeExitInfo,
} from './exit-status.js';

export function createTerminalController(deps) {
  const {
    state,
    backend,
    TerminalCtor,
    FitAddonCtor,
    termOptions,
    setStatus,
    appendHost,
    hostFactory,
    documentRef = typeof document === 'undefined' ? null : document,
    navigatorRef = typeof navigator === 'undefined' ? null : navigator,
    storageRef = null,
    onActivate,
    onBeforeClose,
    onExit,
    onReopen,
    onDispose,
    onShortcut,
    workspaceRoot = null,
  } = deps;

  const requestFrame = deps.requestFrame || ((callback) => {
    if (typeof globalThis.requestAnimationFrame === 'function') {
      return globalThis.requestAnimationFrame(callback);
    }
    return globalThis.setTimeout(callback, 0);
  });
  let fontFitPending = false;
  const fontFitTargets = new Set();
  const launching = new Map();
  const earlyExits = new Map();
  const legacyVisibility = deps.layoutManaged !== true;
  const pathMenu = documentRef?.body && typeof backend.OpenTerminalPath === 'function'
    ? createPathMenu(documentRef, backend.OpenTerminalPath, setStatus, (text) => clipboardWriter(text), workspaceRoot)
    : null;
  let warnedInvalidDrag = null;

  const clipboardReader = deps.readClipboard || (() => {
    if (!navigatorRef?.clipboard?.readText) return Promise.reject(new Error('剪贴板不可用'));
    return navigatorRef.clipboard.readText();
  });
  const clipboardWriter = deps.writeClipboard || ((text) => {
    if (!navigatorRef?.clipboard?.writeText) return Promise.reject(new Error('剪贴板不可用'));
    return navigatorRef.clipboard.writeText(text);
  });

  function writeTerm(session, data) {
    if (!session || session.exited || state.terminals.get(session.token) !== session) return;
    backend.TermWrite(session.token, bytesToB64(new TextEncoder().encode(data)));
  }

  function hideNativeScrollbar(term) {
    const viewport = term?._core?.viewport;
    if (viewport && typeof viewport.scrollBarWidth === 'number') viewport.scrollBarWidth = 0;
  }

  function preserveShiftImeInput(term) {
    // A Shift keydown can be followed by Sogou's composed input event without
    // a compositionend. Keep xterm's input fallback guard as it was before Shift.
    const core = term?._core;
    if (!core || typeof core._keyDown !== 'function') return;
    const originalKeyDown = core._keyDown.bind(core);
    core._keyDown = (event) => {
      const isShift = event?.key === 'Shift' || event?.keyCode === 16;
      if (!isShift) return originalKeyDown(event);
      const keyDownSeen = core._keyDownSeen;
      try {
        return originalKeyDown(event);
      } finally {
        core._keyDownSeen = keyDownSeen;
      }
    };
  }

  async function pasteIntoTerm(session) {
    if (!session || session.exited || state.terminals.get(session.token) !== session) return;
    try {
      const text = await clipboardReader();
      if (text && session.term && !session.exited && state.terminals.get(session.token) === session) {
        session.term.paste(text);
      }
    } catch (error) {
      setStatus?.('粘贴失败: ' + error, 'warn');
    }
  }

  async function copySelectionFromTerm(session) {
    const selection = session.term?.getSelection?.() || '';
    if (!selection) return false;
    try {
      await clipboardWriter(selection);
      setStatus?.('已复制选中内容', 'ok');
      return true;
    } catch (error) {
      setStatus?.('复制失败: ' + error, 'warn');
      return false;
    }
  }

  function stepFontSize(delta) {
    return applyFontSize(delta === 0 ? DEFAULT_TERMINAL_FONT_SIZE : getFontSize() + delta);
  }

  function attachScrollOverlay(session) {
    const term = session.term;
    if (!term?.buffer?.active || typeof documentRef?.createElement !== 'function') return;
    const track = documentRef.createElement('div');
    track.className = 'term-scrollbar';
    track.setAttribute?.('aria-hidden', 'true');
    const thumb = documentRef.createElement('div');
    thumb.className = 'term-scrollbar-thumb';
    track.appendChild(thumb);
    const backButton = documentRef.createElement('button');
    backButton.type = 'button';
    backButton.className = 'term-scroll-bottom';
    backButton.textContent = '↓ 回到底部';
    backButton.title = '滚回最新输出';
    backButton.hidden = true;
    session.host.appendChild(track);
    session.host.appendChild(backButton);

    let hideTimer = null;
    let dragging = false;
    let dragStartY = 0;
    let dragStartLine = 0;
    let hasNewOutput = false;
    let pendingOutput = false;
    const hasAsyncWriteHooks = typeof term.onWriteParsed === 'function';
    const subscriptions = [];

    const readMetrics = () => {
      const active = term.buffer?.active;
      const alternate = active?.type === 'alternate';
      const baseY = alternate ? 0 : Number(active?.baseY || 0);
      const viewportY = alternate ? 0 : Number(active?.viewportY || 0);
      const rows = Math.max(1, Number(term.rows || 24));
      return { alternate, baseY, viewportY, rows, atBottom: alternate || baseY <= 0 || viewportY >= baseY };
    };

    const thumbMetrics = (trackHeight, ratio) => {
      const measured = thumb.getBoundingClientRect?.().height;
      const thumbHeight = Number.isFinite(measured) && measured > 0
        ? Math.min(trackHeight, measured)
        : Math.min(trackHeight, Math.max(24, trackHeight * ratio));
      return { thumbHeight, travel: Math.max(0, trackHeight - thumbHeight) };
    };

    const flashTrack = () => {
      const { baseY } = readMetrics();
      if (baseY <= 0) {
        track.classList?.toggle('is-visible', false);
        return;
      }
      track.classList?.toggle('is-visible', true);
      if (hideTimer !== null) clearTimeout(hideTimer);
      if (!dragging) {
        hideTimer = setTimeout(() => {
          hideTimer = null;
          if (!dragging) track.classList?.toggle('is-visible', false);
        }, 1200);
      }
    };

    const sync = ({ reveal = false } = {}) => {
      const { baseY, viewportY, rows, atBottom } = readMetrics();
      if (atBottom) hasNewOutput = false;
      backButton.hidden = atBottom;
      backButton.classList?.toggle('has-new', !atBottom && hasNewOutput);
      backButton.textContent = !atBottom && hasNewOutput ? '↓ 有新输出' : '↓ 回到底部';
      if (baseY <= 0) {
        track.hidden = true;
        track.classList?.toggle('is-visible', false);
        return;
      }
      track.hidden = false;
      const total = baseY + rows;
      const ratio = Math.max(0.08, Math.min(1, rows / total));
      if (thumb.style) {
        const trackHeight = Number(track.getBoundingClientRect?.().height || 0);
        if (trackHeight > 0) {
          const thumbHeight = Math.min(trackHeight, Math.max(24, trackHeight * ratio));
          const travel = Math.max(0, trackHeight - thumbHeight);
          thumb.style.height = thumbHeight.toFixed(1) + 'px';
          thumb.style.top = (travel * (viewportY / baseY)).toFixed(1) + 'px';
        } else {
          const topRatio = (viewportY / baseY) * (1 - ratio);
          thumb.style.height = (ratio * 100).toFixed(2) + '%';
          thumb.style.top = (topRatio * 100).toFixed(2) + '%';
        }
      }
      if (reveal) flashTrack();
    };

    const markOutput = () => {
      if (hasAsyncWriteHooks) {
        pendingOutput = true;
        return;
      }
      const { atBottom } = readMetrics();
      if (!atBottom) hasNewOutput = true;
      sync();
    };

    backButton.addEventListener?.('click', (event) => {
      event?.stopPropagation?.();
      hasNewOutput = false;
      pendingOutput = false;
      term.scrollToBottom?.();
      sync();
      term.focus?.();
    });

    const onPointerMove = (event) => {
      if (!dragging) return;
      const rect = track.getBoundingClientRect?.();
      const { baseY, rows } = readMetrics();
      if (!rect || rect.height <= 0 || baseY <= 0) return;
      const ratio = Math.max(0.08, Math.min(1, rows / (baseY + rows)));
      const { travel } = thumbMetrics(rect.height, ratio);
      if (travel <= 0) return;
      const deltaRatio = (event.clientY - dragStartY) / travel;
      const targetLine = Math.round(Math.max(0, Math.min(baseY, dragStartLine + deltaRatio * baseY)));
      term.scrollToLine?.(targetLine);
      sync({ reveal: true });
    };
    const onPointerUp = () => {
      if (!dragging) return;
      dragging = false;
      track.classList?.toggle('is-dragging', false);
      documentRef.removeEventListener?.('pointermove', onPointerMove);
      documentRef.removeEventListener?.('pointerup', onPointerUp);
      documentRef.removeEventListener?.('pointercancel', onPointerUp);
      flashTrack();
    };
    track.addEventListener?.('pointerdown', (event) => {
      const rect = track.getBoundingClientRect?.();
      const { baseY, viewportY, rows } = readMetrics();
      if (!rect || rect.height <= 0 || baseY <= 0) return;
      event.preventDefault?.();
      event.stopPropagation?.();
      const ratio = Math.max(0.08, Math.min(1, rows / (baseY + rows)));
      const { thumbHeight, travel } = thumbMetrics(rect.height, ratio);
      if (event.target === thumb) {
        dragging = true;
        dragStartY = event.clientY;
        dragStartLine = viewportY;
      } else {
        const clickRatio = travel > 0
          ? Math.max(0, Math.min(1, (event.clientY - rect.top - thumbHeight / 2) / travel))
          : 0;
        const targetLine = Math.round(clickRatio * baseY);
        term.scrollToLine?.(targetLine);
        dragging = true;
        dragStartY = event.clientY;
        dragStartLine = targetLine;
      }
      track.classList?.toggle('is-dragging', true);
      documentRef.addEventListener?.('pointermove', onPointerMove);
      documentRef.addEventListener?.('pointerup', onPointerUp);
      documentRef.addEventListener?.('pointercancel', onPointerUp);
      sync({ reveal: true });
    });

    const subscribe = (disposable) => {
      if (disposable && typeof disposable.dispose === 'function') subscriptions.push(disposable);
    };
    subscribe(term.onScroll?.(() => sync({ reveal: true })));
    subscribe(term.buffer?.onBufferChange?.(() => {
      pendingOutput = false;
      hasNewOutput = false;
      sync();
    }));
    subscribe(term.onWriteParsed?.(() => {
      const { atBottom } = readMetrics();
      if (pendingOutput && !atBottom) hasNewOutput = true;
      pendingOutput = false;
      sync();
    }));
    session.scrollOverlay = {
      sync,
      markOutput,
      dispose() {
        if (hideTimer !== null) clearTimeout(hideTimer);
        hideTimer = null;
        if (dragging) onPointerUp();
        while (subscriptions.length) {
          try { subscriptions.pop()?.dispose?.(); } catch { /* ignore */ }
        }
      },
    };
    sync();
  }

  async function handleContextMenu(session, event) {
    event.preventDefault();
    event.stopPropagation();
    const selection = session.term?.getSelection?.() || '';
    if (selection) {
      try {
        await clipboardWriter(selection);
        session.term.clearSelection();
      } catch (error) {
        setStatus?.('复制失败: ' + error, 'warn');
      }
      return;
    }
  }

  function attachExitBanner(session) {
    session.exitBanner?.remove?.();
    session.exitBanner = null;
    if (typeof documentRef?.createElement !== 'function' || typeof session.host?.appendChild !== 'function') return;

    const banner = documentRef.createElement('div');
    banner.className = 'term-exit-banner';
    banner.setAttribute?.('role', 'status');
    const abnormal = Boolean(session.exitInfo?.abnormal);
    if (abnormal) banner.classList?.add?.('is-abnormal');
    const stopBannerEvent = (event) => event?.stopPropagation?.();
    banner.addEventListener?.('pointerdown', stopBannerEvent);
    banner.addEventListener?.('click', stopBannerEvent);

    const message = documentRef.createElement('span');
    message.className = 'term-exit-message';
    const baseText = formatExitBannerText(session.exitInfo);
    const text = session.reviewRetryBlocked
      ? baseText + ' · 请从原会话重新发起审核'
      : baseText;
    message.textContent = text;
    message.title = text;
    banner.appendChild(message);

    const actions = documentRef.createElement('div');
    actions.className = 'term-exit-actions';
    if (typeof onReopen === 'function' && !session.reviewRetryBlocked && (session.reopenId || session.reopenNew?.dir)) {
      const reopen = documentRef.createElement('button');
      reopen.type = 'button';
      reopen.className = 'term-exit-reopen';
      const idleLabel = session.reopenId ? '重新打开' : '重新启动';
      reopen.textContent = idleLabel;
      reopen.addEventListener?.('click', async (event) => {
        event?.stopPropagation?.();
        if (reopen.disabled) return;
        reopen.disabled = true;
        reopen.textContent = session.reopenId ? '正在重新打开…' : '正在启动…';
        try {
          const ok = await onReopen(session);
          if (ok === false && state.terminals.get(session.token) === session) {
            reopen.disabled = false;
            reopen.textContent = idleLabel;
          }
        } catch {
          if (state.terminals.get(session.token) === session) {
            reopen.disabled = false;
            reopen.textContent = idleLabel;
          }
        }
      });
      actions.appendChild(reopen);
    }

    const dismiss = documentRef.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'term-exit-dismiss';
    dismiss.textContent = '关闭';
    dismiss.addEventListener?.('click', (event) => {
      event?.stopPropagation?.();
      closeTab(session.token);
    });
    actions.appendChild(dismiss);

    banner.appendChild(actions);
    session.host.classList?.toggle?.('is-exited', true);
    session.host.appendChild(banner);
    session.exitBanner = banner;
    if (session.visible && session.term && session.fit) {
      scheduleFontFit([session.token]);
    }
  }

  function refreshExitBanner(token) {
    const session = state.terminals.get(token);
    if (!session?.exited) return false;
    attachExitBanner(session);
    return true;
  }

  function notifyCommittedExit(token) {
    const session = state.terminals.get(token);
    if (!session?.exited) return;
    setStatus?.(formatGlobalExitStatus(session), 'warn');
    onExit?.(token);
  }

  function disposeDetachedSession(session) {
    if (!session) return;
    pathMenu?.close(session);
    session.scrollOverlay?.dispose?.();
    session.exitBanner?.remove?.();
    session.exitBanner = null;
    session.host.classList?.toggle?.('is-exited', false);
    if (session.term) {
      try { session.term.dispose(); } catch (error) { /* ignore */ }
    }
    session.host.remove();
  }

  function createSessionRecord(token, name) {
    const session = {
      token,
      name,
      labelText: name,
      exited: false,
      visible: false,
      term: null,
      fit: null,
      host: hostFactory(),
    };
    session.host.classList.add('term-host');
    const referenceDropRejection = (drag) => {
      if (session.exited || !session.visible) return '请将引用拖入已打开且运行中的终端';
      const targetIdentity = state.newToReal.get(token) || token;
      if (drag.id === targetIdentity) return '不能将当前会话引用到自身终端';
      return '';
    };
    session.host.addEventListener('dragover', (event) => {
      const drag = peekReferenceDrag();
      if (!drag) return;
      const reason = referenceDropRejection(drag);
      if (reason) {
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
        session.host.classList.toggle('is-reference-drop-target', false);
        if (warnedInvalidDrag !== drag) {
          warnedInvalidDrag = drag;
          setStatus?.(reason, 'warn');
        }
        return;
      }
      event.preventDefault?.();
      event.stopPropagation?.();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      session.host.classList.toggle('is-reference-drop-target', true);
    });
    session.host.addEventListener('dragleave', (event) => {
      if (!session.host.contains?.(event?.relatedTarget)) {
        session.host.classList.toggle('is-reference-drop-target', false);
      }
    });
    session.host.addEventListener('drop', async (event) => {
      const drag = peekReferenceDrag();
      if (!drag) return;
      event.preventDefault?.();
      event.stopPropagation?.();
      session.host.classList.toggle('is-reference-drop-target', false);
      const reference = takeReferenceDrag(event);
      if (!reference) return;
      const reason = referenceDropRejection(reference) || (!session.term ? '请将引用拖入已打开且运行中的终端' : '');
      if (reason) {
        if (warnedInvalidDrag !== drag) {
          warnedInvalidDrag = drag;
          setStatus?.(reason, 'warn');
        }
        return;
      }
      const identity = state.newToReal.get(token) || token;
      const parent = session.host.parentNode;
      setStatus?.('正在导出会话快照…');
      try {
        const ref = await backend.ExportSessionReference(token, reference.id, reference.dir || '', reference.name || '');
        if (state.terminals.get(token) !== session || session.exited || !session.visible
          || session.host.parentNode !== parent || (state.newToReal.get(token) || token) !== identity) return;
        session.term.paste(referenceText(ref));
        session.term.focus();
        setStatus?.(ref?.truncated
          ? '会话引用已插入草稿（长会话已保留首尾核心轮次）；补充指令后发送即可'
          : '会话引用已插入草稿；补充指令后发送即可', 'ok');
      } catch (error) { setStatus?.('引用会话失败：' + error, 'warn'); }
    });
    session.host.addEventListener('contextmenu', (event) => {
      void handleContextMenu(session, event);
    });
    appendHost(session.host);
    return session;
  }

  function openTab(token, name) {
    state.closedTokens.delete(token);
    const existing = state.terminals.get(token);
    if (existing) return existing;
    const session = createSessionRecord(token, name);
    state.terminals.set(token, session);
    return session;
  }

  function beginLaunch(token, name, metadata = {}) {
    state.closedTokens.delete(token);
    earlyExits.delete(token);
    const previous = launching.get(token);
    if (previous) {
      launching.delete(token);
      disposeDetachedSession(previous);
    }
    const staged = createSessionRecord(token, name);
    if (metadata.dir) staged.dir = metadata.dir;
    if (metadata.provider) staged.provider = metadata.provider;
    launching.set(token, staged);
    return staged;
  }

  function isLaunchActive(token, staged) {
    return Boolean(staged) && launching.get(token) === staged;
  }

  function abortLaunch(token, staged) {
    if (!staged) return;
    if (launching.get(token) === staged) launching.delete(token);
    disposeDetachedSession(staged);
  }

  function commitLaunch(token, staged) {
    if (!staged || launching.get(token) !== staged) return null;
    launching.delete(token);
    if (state.terminals.has(token)) disposeSession(token);
    state.terminals.set(token, staged);
    if (staged.exited) {
      if (!staged.reopenId && !token.startsWith('new-')) staged.reopenId = token;
      attachExitBanner(staged);
    }
    return staged;
  }

  function consumeEarlyExit(token) {
    if (!earlyExits.has(token)) return null;
    const info = earlyExits.get(token);
    earlyExits.delete(token);
    return info;
  }

  function mountSession(token, body, options = {}) {
    const session = state.terminals.get(token);
    if (!session) return null;
    if (body?.appendChild) body.appendChild(session.host);
    session.host.classList.toggle('is-mounted', true);
    session.visible = true;
    if (!session.term) makeTerminal(session);
    if (options.fit !== false) scheduleFontFit([token]);
    return session;
  }

  function unmountSession(token, hostPool) {
    const session = state.terminals.get(token);
    if (!session) return;
    pathMenu?.close(session);
    session.visible = false;
    session.host.classList.toggle('is-mounted', false);
    if (hostPool?.appendChild) hostPool.appendChild(session.host);
  }

  function makeTerminal(session) {
    const term = new TerminalCtor(termOptions);
    const fit = new FitAddonCtor();
    term.loadAddon(fit);
    if (pathMenu) {
      const activatePath = (event, target) => pathMenu.show(session, event, target);
      term.options.linkHandler = createTerminalLinkHandler(activatePath, documentRef.defaultView, term);
      term.registerLinkProvider(createPathLinkProvider(term, activatePath));
    }
    term.open(session.host);
    hideNativeScrollbar(term);
    preserveShiftImeInput(term);
    session.term = term;
    session.fit = fit;
    if (!session.visible) term.resize(120, 32);

    term.onData((data) => {
      if (!session.exited) writeTerm(session, data);
    });
    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      if (onShortcut?.(event) === true) return false;
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && key === 'c') {
        event.preventDefault();
        event.stopPropagation?.();
        void copySelectionFromTerm(session);
        return false;
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === 'Insert') {
        event.preventDefault();
        event.stopPropagation?.();
        void copySelectionFromTerm(session);
        return false;
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.key === '=' || event.key === '+' || event.key === '-' || event.key === '0')) {
        event.preventDefault();
        event.stopPropagation?.();
        stepFontSize(event.key === '0' ? 0 : event.key === '-' ? -TERMINAL_FONT_SIZE_STEP : TERMINAL_FONT_SIZE_STEP);
        return false;
      }
      if ((event.ctrlKey || event.metaKey) && key === 'v') {
        event.preventDefault();
        pasteIntoTerm(session);
        return false;
      }
      if (event.shiftKey && event.key === 'Insert') {
        event.preventDefault();
        pasteIntoTerm(session);
        return false;
      }
      if (event.ctrlKey && key === 'enter') {
        event.preventDefault();
        writeTerm(session, '\n');
        return false;
      }
      return true;
    });
    term.onResize(() => {
      if (session.visible && !session.resizeSuppressed) syncResize(session);
      session.scrollOverlay?.sync();
    });
    attachScrollOverlay(session);
    return term;
  }

  function syncResize(session) {
    if (!session?.term || !session.visible || session.exited) return;
    const size = { cols: session.term.cols, rows: session.term.rows };
    if (session.lastResize
      && session.lastResize.cols === size.cols
      && session.lastResize.rows === size.rows) return;
    session.lastResize = size;
    backend.TermResize(session.token, size.cols, size.rows);
  }

  function fitAndSync(session) {
    try {
      if (!session?.term || !session.visible) return;
      session.resizeSuppressed = true;
      session.fit.fit();
    } catch (error) {
      // A hidden or disposed host can fail measurement during a resize.
      return;
    } finally {
      if (session) session.resizeSuppressed = false;
    }
    syncResize(session);
  }

  function activate(token) {
    const session = state.terminals.get(token);
    if (!session) return;
    if (!legacyVisibility) {
      focusSession(token);
      return;
    }
    state.activeToken = token;
    if (legacyVisibility) {
      for (const [currentToken, current] of state.terminals) {
        const visible = currentToken === token;
        if (!visible) pathMenu?.close(current);
        current.host.classList.toggle('active', visible);
        current.visible = visible;
      }
    }
    state.unreadSessions.delete(token);
    onActivate?.(token);
    if (!session.term) makeTerminal(session);
    fitAndSync(session);
    session.term.focus();
  }

  function focusSession(token, options = {}) {
    const session = state.terminals.get(token);
    if (!session) return false;
    state.activeToken = token;
    state.unreadSessions.delete(token);
    onActivate?.(token);
    if (!session.term) makeTerminal(session);
    if (session.visible && options.resize !== false) fitAndSync(session);
    if (options.focus !== false) session.term.focus();
    return true;
  }

  function disposeSession(token) {
    earlyExits.delete(token);
    const session = state.terminals.get(token);
    if (!session) return;
    state.terminals.delete(token);
    onDispose?.(token);
    disposeDetachedSession(session);
  }

  function pickNextAfter(token) {
    const remaining = [...state.terminals.keys()];
    if (state.activeToken !== token) return;
    if (remaining.length) {
      activate(remaining[remaining.length - 1]);
    } else {
      state.activeToken = null;
      onActivate?.(null);
      setStatus?.('未运行 — 点击左侧会话恢复，或点分组行的新建会话按钮', '');
    }
  }

  function clearNewMapping(token) {
    const real = state.newToReal.get(token);
    if (real) {
      state.newToReal.delete(token);
      state.realToNew.delete(real);
    }
    const pendingIndex = state.pendingNew.findIndex((item) => item.token === token);
    if (pendingIndex >= 0) state.pendingNew.splice(pendingIndex, 1);
  }

  function closeTab(token) {
    state.closedTokens.add(token);
    earlyExits.delete(token);
    const staged = launching.get(token);
    if (staged) abortLaunch(token, staged);
    onBeforeClose?.(token);
    const session = state.terminals.get(token);
    if (backend.TermKill) Promise.resolve(backend.TermKill(token)).catch(() => {});
    clearNewMapping(token);
    if (!session) return;
    disposeSession(token);
    if (legacyVisibility) pickNextAfter(token);
  }

  function resizeVisible(tokens = null) {
    const wanted = tokens || [...state.terminals.keys()];
    for (const token of wanted) {
      const session = state.terminals.get(token);
      if (session?.visible && session.term) fitAndSync(session);
    }
  }

  function resizeActive() {
    resizeVisible();
  }

  function scheduleFontFit(tokens = null) {
    const wanted = tokens || [...state.terminals.keys()];
    for (const token of wanted) {
      const session = state.terminals.get(token);
      if (session?.visible && session.term && session.fit) fontFitTargets.add(token);
    }
    if (!fontFitTargets.size) return;
    if (fontFitPending) return;

    fontFitPending = true;
    requestFrame(() => {
      fontFitPending = false;
      const pending = [...fontFitTargets];
      fontFitTargets.clear();
      for (const token of pending) {
        const session = state.terminals.get(token);
        if (session?.visible && session.term && session.fit) fitAndSync(session);
      }
    });
  }

  function handleData(token, b64) {
    if (state.closedTokens.has(token)) return;
    let session = launching.get(token) || state.terminals.get(token);
    if (!session) session = openTab(token, state.sessionNames.get(token) || '正在连接…');
    if (!session.term) makeTerminal(session);
    session.term.write(b64ToBytes(b64));
    session.scrollOverlay?.markOutput();
  }

  function rememberEarlyExit(token, exitInfo) {
    if (earlyExits.size >= 64) {
      const oldest = earlyExits.keys().next().value;
      if (oldest !== undefined) earlyExits.delete(oldest);
    }
    earlyExits.set(token, exitInfo);
  }

  function configureExitedNewSession(token, session, pending, reviewRec) {
    const dir = session.dir || reviewRec?.dir || pending?.dir || state.sessionDirs.get(token) || '';
    const provider = session.provider || reviewRec?.provider || pending?.provider || state.sessionProviders.get(token) || 'claude';
    if (dir) session.dir = dir;
    session.provider = provider;
    if (reviewRec) {
      const reviewChildId = !pending?.ambiguous ? (reviewRec.childId || pending?.renameID || '') : '';
      if (reviewChildId) {
        session.reopenId = reviewChildId;
        delete session.reopenNew;
        session.reviewRetryBlocked = false;
      } else {
        delete session.reopenId;
        delete session.reopenNew;
        session.reviewRetryBlocked = true;
        session.reviewParentName = reviewRec.parentName || '';
      }
      return;
    }
    session.reviewRetryBlocked = false;
    if (dir) session.reopenNew = { dir, provider };
  }

  function handleExit(token, detail) {
    if (state.closedTokens.has(token)) {
      earlyExits.delete(token);
      onExit?.(token);
      return;
    }
    const exitInfo = normalizeExitInfo(detail);
    const staged = launching.get(token);
    if (staged) {
      staged.exited = true;
      staged.exitInfo = exitInfo;
      staged.exitedAtMs = Date.now();
      if (!staged.reopenId && !token.startsWith('new-')) staged.reopenId = token;
      return;
    }
    const real = state.newToReal.get(token);
    const session = state.terminals.get(token);
    if (real) {
      state.newToReal.delete(token);
      state.realToNew.delete(real);
      if (!exitInfo.abnormal || !session) {
        disposeSession(token);
        if (legacyVisibility) pickNextAfter(token);
        onExit?.(token);
        return;
      }
      session.reopenId = real;
      delete session.reopenNew;
      session.reviewRetryBlocked = false;
    } else if (token.startsWith('new-')) {
      const pending = state.pendingNew.find((item) => item.token === token) || null;
      const reviewRec = state.reviewSessions?.find((rec) => rec.runtimeToken === token) || null;
      clearNewMapping(token);
      if (!session) {
        rememberEarlyExit(token, exitInfo);
        onExit?.(token);
        return;
      }
      if (!exitInfo.abnormal) {
        disposeSession(token);
        if (legacyVisibility) pickNextAfter(token);
        onExit?.(token);
        return;
      }
      configureExitedNewSession(token, session, pending, reviewRec);
    }
    if (!session) {
      rememberEarlyExit(token, exitInfo);
      onExit?.(token);
      return;
    }
    if (!session.reopenId && !token.startsWith('new-')) session.reopenId = token;
    session.exited = true;
    session.exitInfo = exitInfo;
    session.exitedAtMs = Date.now();
    attachExitBanner(session);
    setStatus?.(formatGlobalExitStatus(session), 'warn');
    onExit?.(token);
  }

  function applyTheme(name, notify = true) {
    const themes = deps.themes;
    const theme = themes[name] || themes.claude;
    state.currentTheme = themes[name] ? name : 'claude';
    try { storageRef?.setItem('term-theme', state.currentTheme); } catch (error) { /* ignore */ }
    termOptions.theme = theme;
    if (documentRef) documentRef.documentElement.style.setProperty('--term-bg', theme.background);
    for (const [, session] of state.terminals) {
      if (session.term) session.term.options.theme = theme;
    }
    if (notify) setStatus?.('终端配色已切换: ' + theme.name, 'ok');
  }

  function applyFontSize(value, notify = true) {
    const fontSize = normalizeTerminalFontSize(value);
    state.terminalFontSize = fontSize;
    termOptions.fontSize = fontSize;
    try { storageRef?.setItem('term-font-size', String(fontSize)); } catch (error) { /* ignore */ }
    for (const [, session] of state.terminals) {
      if (session.term) session.term.options.fontSize = fontSize;
    }
    scheduleFontFit();
    if (notify) setStatus?.('终端字号已调整: ' + fontSize + 'px', 'ok');
    return fontSize;
  }

  function getFontSize() {
    return normalizeTerminalFontSize(state.terminalFontSize);
  }

  return {
    abortLaunch,
    applyFontSize,
    applyTheme,
    activate,
    beginLaunch,
    closePathMenu: pathMenu?.close,
    closeTab,
    commitLaunch,
    consumeEarlyExit,
    disposeSession,
    fitAndSync,
    getFontSize,
    handleData,
    handleExit,
    isLaunchActive,
    makeTerminal,
    mountSession,
    notifyCommittedExit,
    openTab,
    pasteIntoTerm,
    focusSession,
    refreshExitBanner,
    resizeActive,
    resizeVisible,
    unmountSession,
    writeTerm,
  };
}

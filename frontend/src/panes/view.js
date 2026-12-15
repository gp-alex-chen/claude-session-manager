import {
  allPresets,
  dividerVisibility,
  normalizeLayoutMode,
  PANE_IDS,
} from './presets.js';
import { renderProviderBadge } from '../sessions/provider-icons.js';
import { groupSessionsByProject } from '../sessions/view.js';
import { sessionPresentation } from '../sessions/presentation.js';
import { formatPaneExitStatus } from '../terminal/exit-status.js';

function defaultElement(documentRef, tag, className, text) {
  const element = documentRef.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function setHidden(element, hidden) {
  element.hidden = hidden;
  element.setAttribute?.('aria-hidden', String(hidden));
}

export function createPaneView(deps) {
  const {
    documentRef,
    terminalRoot,
    statusBar,
    el = (tag, className, text) => defaultElement(documentRef, tag, className, text),
    onLayout,
    onPaneFocus,
    onSessionChange,
    onClearPane,
    onDividerPointerDown,
    onDividerKeydown,
    onSessionDragStart,
    onSessionDragOver,
    onSessionDrop,
    onSessionDragEnd,
  } = deps;

  terminalRoot.classList?.add('terminal-layout');
  const hostPool = el('div', 'terminal-host-pool');
  hostPool.setAttribute?.('aria-hidden', 'true');
  terminalRoot.appendChild(hostPool);

  const panes = new Map();
  for (const paneId of PANE_IDS) {
    const paneNumber = Number(paneId.slice(-1)) + 1;
    const root = el('section', 'terminal-pane-slot');
    root.dataset.paneId = paneId;
    root.tabIndex = -1;
    root.setAttribute?.('aria-label', '终端窗格 ' + paneNumber);

    const header = el('div', 'terminal-pane-header');
    const providerIcon = el('span', 'terminal-pane-provider');
    providerIcon.setAttribute?.('aria-hidden', 'true');
    const selector = el('select', 'terminal-pane-session');
    const identity = el('div', 'terminal-pane-identity');
    const title = el('span', 'terminal-pane-title');
    const context = el('span', 'terminal-pane-context');
    const caret = el('span', 'terminal-pane-caret', '▾');
    title.setAttribute?.('aria-hidden', 'true');
    context.setAttribute?.('aria-hidden', 'true');
    caret.setAttribute?.('aria-hidden', 'true');
    identity.append(title, context, caret, selector);
    selector.dataset.paneId = paneId;
    selector.setAttribute?.('aria-label', '终端窗格 ' + paneNumber + '会话');
    const stateGroup = el('div', 'terminal-pane-state');
    const status = el('span', 'terminal-pane-status');
    const note = el('span', 'terminal-pane-note');
    stateGroup.append(status, note);
    setHidden(stateGroup, true);
    setHidden(status, true);
    setHidden(note, true);
    const usageSummary = el('button', 'terminal-pane-usage-summary', '用量 —');
    usageSummary.type = 'button';
    usageSummary.disabled = true;
    usageSummary.setAttribute?.('aria-expanded', 'false');
    usageSummary.setAttribute?.('aria-controls', `terminal-pane-usage-details-${paneId}`);
    usageSummary.setAttribute?.('aria-label', '查看窗格 ' + paneNumber + ' token 用量');
    const usageDetails = el('div', 'terminal-pane-usage-details');
    usageDetails.id = `terminal-pane-usage-details-${paneId}`;
    usageDetails.setAttribute?.('role', 'dialog');
    usageDetails.setAttribute?.('aria-label', '窗格 ' + paneNumber + ' token 用量详情');
    setHidden(usageDetails, true);
    const clear = el('button', 'terminal-pane-clear');
    clear.type = 'button';
    clear.dataset.paneId = paneId;
    clear.innerHTML = '<svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">'
      + '<rect x="1.5" y="2" width="13" height="12" rx="2"/><path d="M1.5 5.5h13M5.5 9.75h5"/></svg>';
    header.append(providerIcon, identity, stateGroup, usageSummary, clear);

    const body = el('div', 'terminal-pane-body');
    body.dataset.paneId = paneId;
    const empty = el('div', 'terminal-pane-empty');
    empty.append(el('strong', '', '终端工作区'), el('span', '', '选择左侧会话，或从项目行的 + 新建。'));
    body.appendChild(empty);
    root.append(header, body);
    terminalRoot.appendChild(root);
    terminalRoot.appendChild(usageDetails);
    panes.set(paneId, {
      id: paneId,
      root,
      header,
      providerIcon,
      selector,
      title,
      context,
      usageSummary,
      usageDetails,
      clear,
      body,
      empty,
      stateGroup,
      status,
      note,
    });

    const syncPaneSelection = (event) => {
      if (event?.target === clear || clear.contains?.(event?.target)
        || event?.target === usageSummary || usageSummary.contains?.(event?.target)) return;
      onPaneFocus?.(paneId, { focus: false, resize: false });
    };
    root.addEventListener?.('pointerdown', syncPaneSelection);
    root.addEventListener?.('focusin', syncPaneSelection);
    body.addEventListener?.('click', () => onPaneFocus?.(paneId));
    providerIcon.title = '按住拖到其他窗格：交换会话，空窗格则移入';
    providerIcon.addEventListener?.('dragstart', (event) => onSessionDragStart?.(paneId, event));
    providerIcon.addEventListener?.('dragend', () => onSessionDragEnd?.());
    root.addEventListener?.('dragover', (event) => onSessionDragOver?.(paneId, event));
    root.addEventListener?.('drop', (event) => onSessionDrop?.(paneId, event));
    root.addEventListener?.('dragleave', (event) => {
      if (!root.contains?.(event.relatedTarget)) root.classList?.remove('is-drop-target');
    });
    selector.addEventListener?.('click', () => onPaneFocus?.(paneId, { focus: false }));
    selector.addEventListener?.('change', () => onSessionChange?.(paneId, selector.value));
    clear.addEventListener?.('click', (event) => {
      event.stopPropagation?.();
      onClearPane?.(paneId);
    });
  }

  const dividers = new Map();
  for (const axis of ['vertical', 'horizontal']) {
    const divider = el('div', `terminal-pane-divider terminal-pane-divider-${axis}`);
    divider.dataset.dividerAxis = axis;
    divider.tabIndex = 0;
    divider.setAttribute?.('role', 'separator');
    divider.setAttribute?.('aria-orientation', axis);
    divider.setAttribute?.(
      'aria-label',
      axis === 'vertical' ? '调整左右窗格宽度' : '调整上下窗格高度',
    );
    divider.setAttribute?.('aria-valuemin', '16');
    divider.setAttribute?.('aria-valuemax', '84');
    divider.setAttribute?.('aria-valuenow', '50');
    setHidden(divider, true);
    divider.addEventListener?.('pointerdown', (event) => onDividerPointerDown?.(axis, event));
    divider.addEventListener?.('keydown', (event) => onDividerKeydown?.(axis, event));
    terminalRoot.appendChild(divider);
    dividers.set(axis, divider);
  }

  const layoutControl = el('div', 'terminal-layout-control');
  const layoutButton = el('button', 'terminal-layout-button', '布局');
  layoutButton.type = 'button';
  layoutButton.setAttribute?.('aria-haspopup', 'menu');
  layoutButton.setAttribute?.('aria-expanded', 'false');
  layoutButton.title = '选择终端布局';
  const layoutMenu = el('div', 'terminal-layout-menu');
  layoutMenu.setAttribute?.('role', 'menu');
  setHidden(layoutMenu, true);
  const layoutButtons = new Map();
  for (const preset of allPresets()) {
    const item = el('button', 'terminal-layout-option', preset.label);
    item.type = 'button';
    item.dataset.layoutMode = preset.mode;
    item.setAttribute?.('role', 'menuitemradio');
    item.setAttribute?.('aria-checked', 'false');
    item.addEventListener?.('click', (event) => {
      event.stopPropagation?.();
      onLayout?.(preset.mode);
      setHidden(layoutMenu, true);
      layoutButton.setAttribute?.('aria-expanded', 'false');
    });
    layoutButtons.set(preset.mode, item);
    layoutMenu.appendChild(item);
  }
  layoutControl.append(layoutButton, layoutMenu);
  statusBar.appendChild(layoutControl);

  let documentClickBound = false;
  const onDocumentClick = (event) => {
    if (event.target === layoutButton || layoutControl.contains?.(event.target)) return;
    setHidden(layoutMenu, true);
    layoutButton.setAttribute?.('aria-expanded', 'false');
  };
  const onDocumentKeydown = (event) => {
    if (event.key !== 'Escape') return;
    setHidden(layoutMenu, true);
    layoutButton.setAttribute?.('aria-expanded', 'false');
  };
  const toggleMenu = (event) => {
    event.stopPropagation?.();
    const next = layoutMenu.hidden;
    setHidden(layoutMenu, !next);
    layoutButton.setAttribute?.('aria-expanded', String(next));
  };
  layoutButton.addEventListener?.('click', toggleMenu);

  function start() {
    if (documentClickBound) return;
    documentClickBound = true;
    documentRef.addEventListener?.('click', onDocumentClick);
    documentRef.addEventListener?.('keydown', onDocumentKeydown);
  }

  function stop() {
    if (!documentClickBound) return;
    documentClickBound = false;
    documentRef.removeEventListener?.('click', onDocumentClick);
    documentRef.removeEventListener?.('keydown', onDocumentKeydown);
  }

  function setLayout(mode) {
    const normalized = normalizeLayoutMode(mode);
    const preset = allPresets().find((item) => item.mode === normalized);
    layoutButton.textContent = '布局 · ' + preset.label;
    layoutButton.title = '选择终端布局，当前为' + preset.label;
    terminalRoot.dataset.layoutMode = normalized;
    terminalRoot.classList?.forEach?.((name) => {
      if (name.startsWith('layout-mode-')) terminalRoot.classList.remove(name);
    });
    terminalRoot.classList?.add('layout-mode-' + normalized);
    const visible = new Set(allPresets().find((item) => item.mode === normalized).visiblePaneIds);
    for (const [paneId, pane] of panes) {
      const isVisible = visible.has(paneId);
      pane.root.classList?.toggle('is-visible', isVisible);
      setHidden(pane.root, !isVisible);
    }
    const visibility = dividerVisibility(normalized);
    for (const [axis, divider] of dividers) {
      setHidden(divider, !visibility[axis]);
    }
    for (const [itemMode, button] of layoutButtons) {
      const selected = itemMode === normalized;
      button.classList?.toggle('is-selected', selected);
      button.setAttribute?.('aria-checked', String(selected));
    }
  }

  function setSplitRatios(ratios = {}) {
    const properties = {
      vertical: ['--terminal-split-columns-first', '--terminal-split-columns-second'],
      horizontal: ['--terminal-split-rows-first', '--terminal-split-rows-second'],
    };
    for (const [axis, [firstProperty, secondProperty]] of Object.entries(properties)) {
      const values = ratios[axis] || {};
      for (const [property, value] of [[firstProperty, values.first], [secondProperty, values.second]]) {
        if (!Number.isFinite(value) || value <= 0) continue;
        terminalRoot.style?.setProperty?.(property, `${value}fr`);
      }
      const divider = dividers.get(axis);
      if (divider && Number.isFinite(values.first)) {
        divider.setAttribute?.('aria-valuenow', String(Math.round(values.first * 100)));
      }
    }
  }

  function setDividerDragging(axis, dragging) {
    dividers.get(axis)?.classList?.toggle('is-dragging', dragging);
    terminalRoot.classList?.toggle('is-resizing', dragging);
  }

  function setSessionDragging(sourceId, targetId = null) {
    terminalRoot.classList?.toggle('is-session-dragging', Boolean(sourceId));
    for (const [id, pane] of panes) {
      pane.providerIcon.classList?.toggle('is-dragging', id === sourceId);
      pane.root.classList?.toggle('is-drop-target', id === targetId);
    }
  }

  function updatePanes(paneState, sessionOptions = [], favoriteProjects = []) {
    const { orderedGroups, labels } = groupSessionsByProject(sessionOptions, { favoriteProjects });
    const placeholder = '选择运行中的会话';
    const clearAction = terminalRoot.dataset.layoutMode === 'single' ? '移出当前窗格' : '收起此窗格';
    for (const paneStateItem of paneState) {
      const pane = panes.get(paneStateItem.id);
      if (!pane) continue;
      const previousToken = pane.selector.value;
      const empty = el('option', '', placeholder);
      empty.value = '';
      pane.selector.replaceChildren(empty);
      let selected;
      for (const { identity, dir, items } of orderedGroups) {
        const group = el('optgroup');
        group.label = labels.get(identity);
        group.title = identity ? dir : group.label;
        for (const item of items) {
          const provider = item.provider || 'claude';
          const agent = provider[0].toUpperCase() + provider.slice(1);
          const option = el('option', '', item.label + ' · ' + agent);
          option.value = item.token;
          option.title = option.textContent + ' · ' + (identity ? item.dir : group.label);
          option.disabled = Boolean(item.disabled);
          group.appendChild(option);
          if (item.token === paneStateItem.token) {
            selected = { ...item, context: agent + ' · ' + group.label, title: option.title };
          }
        }
        pane.selector.appendChild(group);
      }
      pane.selector.value = paneStateItem.token || '';
      pane.title.textContent = selected?.label || placeholder;
      pane.context.textContent = selected?.context || '从左侧选择会话或通过项目 + 新建';
      pane.context.title = selected?.dir || '';
      setHidden(pane.empty, Boolean(paneStateItem.token));
      setHidden(pane.stateGroup, !paneStateItem.token);
      // Do not briefly display a displaced session's approval or task status
      // while the new assignment's status projection is being refreshed.
      if (previousToken !== pane.selector.value) {
        pane.status.textContent = '';
        pane.status.title = '';
        delete pane.status.dataset.status;
        pane.note.textContent = '';
        pane.note.title = '';
        setHidden(pane.status, true);
        setHidden(pane.note, true);
      }
      pane.providerIcon.draggable = Boolean(selected && !selected.disabled);
      pane.providerIcon.replaceChildren?.();
      setHidden(pane.providerIcon, !selected);
      if (selected) {
        pane.providerIcon.dataset.provider = selected.provider || 'claude';
        pane.root.dataset.provider = pane.providerIcon.dataset.provider;
        pane.providerIcon.appendChild(renderProviderBadge({ provider: selected.provider || 'claude', el }));
      } else delete pane.root.dataset.provider;
      pane.selector.title = selected?.title || placeholder;
      pane.usageSummary.disabled = true;
      pane.usageSummary.setAttribute?.(
        'aria-label',
        selected
          ? '查看 ' + selected.label + ' token 用量'
          : '查看窗格 ' + (Number(pane.id.slice(-1)) + 1) + ' token 用量',
      );
      const isSingle = terminalRoot.dataset.layoutMode === 'single';
      pane.clear.disabled = !paneStateItem.token && isSingle;
      pane.clear.title = pane.clear.disabled ? '当前窗格为空'
        : !paneStateItem.token ? '收起空窗格'
          : clearAction + (selected?.disabled ? '（会话已退出）' : '（会话保持打开）');
      pane.clear.setAttribute('aria-label', pane.clear.title);
    }
  }

  function setFocusedPane(paneId) {
    if (paneId) terminalRoot.dataset.focusedPaneId = paneId;
    else delete terminalRoot.dataset.focusedPaneId;
    for (const [id, pane] of panes) {
      const focused = id === paneId;
      pane.root.classList?.toggle('is-focused', focused);
      pane.root.setAttribute?.('aria-label', '终端窗格 ' + (Number(id.slice(-1)) + 1) + (focused ? '（当前焦点）' : ''));
    }
  }

  function updateStatuses(state, classify = () => 'idle') {
    for (const pane of panes.values()) {
      const token = pane.selector.value;
      if (!token) continue;
      const id = state.newToReal.get(token) || token;
      const current = sessionPresentation(state, id, classify(id));
      const terminal = state.terminals.get(token);
      const exitedAbnormal = Boolean(terminal?.exited && terminal?.exitInfo?.abnormal);
      pane.status.textContent = terminal?.exited ? formatPaneExitStatus(terminal.exitInfo) : current.statusText;
      pane.status.dataset.status = terminal?.exited ? (exitedAbnormal ? 'failed' : 'idle') : current.kind;
      const guidance = !terminal?.exited && current.kind === 'blocked'
        ? current.label === '待审批' ? '在 CLI 中处理审批' : '在 CLI 中处理输入'
        : '';
      // Project/path remains in the identity; only attention guidance needs
      // its own inline note. Preserve the full meaning when text is truncated.
      pane.status.title = [pane.status.textContent, guidance].filter(Boolean).join(' · ');
      pane.note.textContent = guidance;
      pane.note.title = guidance;
      setHidden(pane.status, false);
      setHidden(pane.note, !guidance);
    }
  }

  function paneBody(paneId) {
    return panes.get(paneId)?.body || null;
  }

  function paneRoot(paneId) {
    return panes.get(paneId)?.root || null;
  }

  function paneSelector(paneId) {
    return panes.get(paneId)?.selector || null;
  }

  function paneUsageSummary(paneId) {
    return panes.get(paneId)?.usageSummary || null;
  }

  function paneUsageDetails(paneId) {
    return panes.get(paneId)?.usageDetails || null;
  }

  function divider(axis) {
    return dividers.get(axis) || null;
  }

  function paneBodies() {
    return [...panes.values()].map((pane) => ({ id: pane.id, body: pane.body }));
  }

  function paneSurfaces() {
    return [...panes.values()].map(({ id, providerIcon, selector, usageSummary, usageDetails, clear, body, header, root }) => ({
      id,
      providerIcon,
      selector,
      usageSummary,
      usageDetails,
      clear,
      body,
      header,
      root,
    }));
  }

  function closeLayoutMenu() {
    setHidden(layoutMenu, true);
    layoutButton.setAttribute?.('aria-expanded', 'false');
  }

  return {
    closeLayoutMenu,
    hostPool,
    divider,
    layoutButton,
    layoutMenu,
    paneBody,
    paneBodies,
    paneRoot,
    paneSelector,
    paneSurfaces,
    paneUsageDetails,
    paneUsageSummary,
    setDividerDragging,
    setSessionDragging,
    setSplitRatios,
    setFocusedPane,
    setLayout,
    start,
    stop,
    updatePanes,
    updateStatuses,
  };
}

import { leafOf } from '../utils.js';
import { formatProjectUsage, formatProjectUsageTitle } from '../usage/format.js';
import { paintProviderStatusIcon, renderProviderBadge } from './provider-icons.js';
import { beginReferenceDrag, endReferenceDrag, isDraggableReferenceProvider } from './reference-drag.js';
import {
  sessionPresentation,
  sidebarIndicator,
  paintSessionIndicator,
  syncSessionRowTitle,
  projectNavigationStats,
  shouldFoldSession,
} from './presentation.js';
import { orderProjectGroups } from './order.js';
import { mountReviewConnections, updateReviewConnections } from '../reviews/flow.js';
import { syncSessionInlineMetadata } from './inline-meta.js';

export function dirIdentity(dir) {
  if (typeof dir !== 'string') return '';
  let normalized = dir.trim().replaceAll('\\', '/');
  if (!normalized) return '';

  const unc = normalized.startsWith('//');
  normalized = unc
    ? '//' + normalized.slice(2).replace(/\/+/g, '/')
    : normalized.replace(/\/+/g, '/');
  if (normalized === '/') return normalized;
  if (/^[A-Za-z]:\/$/.test(normalized)) return normalized.toLowerCase();
  normalized = normalized.replace(/\/+$/, '');
  if (!normalized) return '/';
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//')) {
    return normalized.toLowerCase();
  }
  return normalized;
}

function projectUsage(usageByProject, dir, identity = dirIdentity(dir)) {
  if (!usageByProject || typeof usageByProject.get !== 'function') return undefined;
  if (usageByProject.has(dir)) return usageByProject.get(dir);
  for (const [projectDir, summary] of usageByProject) {
    if (dirIdentity(projectDir) === identity) return summary;
  }
  return undefined;
}

function projectLabels(groups) {
  const labels = new Map();
  const byName = new Map();
  for (const group of groups) {
    if (!group.identity) {
      labels.set(group.identity, '未指定项目');
      continue;
    }
    const dir = group.projectDir || group.dir;
    const parts = dir.trim().replaceAll('\\', '/').split('/').filter(Boolean);
    const leaf = /^[A-Za-z]:\/$/.test(dir.trim().replaceAll('\\', '/')) ? dir : parts.at(-1) || dir;
    const entry = { identity: group.identity, dir, leaf, parents: parts.slice(0, -1) };
    const key = leaf.toLowerCase();
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(entry);
  }
  for (const entries of byName.values()) {
    for (const entry of entries) {
      let label = entry.leaf;
      if (entries.length > 1) {
        // Use the shortest parent suffix that distinguishes this directory.
        let qualifier = entry.dir;
        for (let depth = 1; depth <= entry.parents.length; depth++) {
          const suffix = entry.parents.slice(-depth).join('/');
          if (entries.every(other => other === entry
            || other.parents.slice(-depth).join('/').toLowerCase() !== suffix.toLowerCase())) {
            qualifier = suffix;
            break;
          }
        }
        label += ' · ' + qualifier;
      }
      labels.set(entry.identity, label);
    }
  }
  return labels;
}

export function groupSessionsByProject(list, { projects = [], favoriteProjects = [] } = {}) {
  const groups = new Map();
  for (const session of list) {
    const identity = dirIdentity(session.dir);
    if (!groups.has(identity)) {
      groups.set(identity, {
        identity,
        dir: session.dir,
        projectDir: null,
        items: [],
      });
    }
    groups.get(identity).items.push(session);
  }
  for (const projectDir of Array.isArray(projects) ? projects : []) {
    const identity = dirIdentity(projectDir);
    const existing = groups.get(identity);
    if (existing) {
      if (!existing.projectDir) existing.projectDir = projectDir;
      continue;
    }
    groups.set(identity, {
      identity,
      dir: projectDir,
      projectDir,
      items: [],
    });
  }

  const orderedGroups = orderProjectGroups(groups.values(), favoriteProjects, { identify: dirIdentity });
  return { orderedGroups, labels: projectLabels(orderedGroups) };
}

export function renderSessionList({
  listRoot,
  list = [],
  projects = [],
  favoriteProjects = [],
  state,
  agentController,
  el,
  onStartNew,
  onToggleGroup,
  onOpen,
  onClose,
  onContextMenu,
  usageByProject = new Map(),
  forceExpanded = false,
  projectStats = projectNavigationStats(list, state, { identify: dirIdentity, classify: id => agentController.classifyAgent(id) }),
}) {
  for (const session of list) {
    state.sessionNames.set(session.id, session.name);
    state.sessionProviders?.set(session.id, session.provider || 'claude');
  }
  const { orderedGroups, labels } = groupSessionsByProject(list, { projects, favoriteProjects });
  listRoot.innerHTML = '';
  for (const { identity, dir, projectDir, items, favorite: isFavorite } of orderedGroups) {
    const startDir = projectDir || dir;
    const isProject = Boolean(projectDir);
    const group = el('div', 'group');
    if (!forceExpanded && state.collapsedDirs.has(identity)) group.classList.add('collapsed');
    const head = el('div', 'group-head');
    head.dataset.dir = identity;
    head.dataset.collapseLocked = String(Boolean(forceExpanded));
    head.tabIndex = 0;
    head.setAttribute('role', 'button');
    head.setAttribute('aria-expanded', String(!group.classList.contains('collapsed')));
    const folder = el('span', 'folder-icon');
    folder.classList.toggle('favorite', isFavorite);
    folder.title = isFavorite ? '已收藏项目' : (isProject ? '项目文件夹' : '会话目录');
    folder.setAttribute('aria-hidden', 'true');
    folder.innerHTML = [
      '<svg class="folder-open" xmlns="http://www.w3.org/2000/svg" width="16" height="16"',
      ' viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"',
      ' stroke-linecap="round" stroke-linejoin="round"><path d="m6 14 1.5-2.9',
      'A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95',
      ' 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81',
      ' 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></svg>',
      '<svg class="folder-closed" xmlns="http://www.w3.org/2000/svg" width="16" height="16"',
      ' viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"',
      ' stroke-linecap="round" stroke-linejoin="round"><path d="M20 20a2 2 0 0 0 2-2',
      'V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4',
      'a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/><path d="M2 10h20"/></svg>',
    ].join('');
    const name = el('span', 'group-name', labels.get(identity));
    name.title = startDir;
    head.dataset.favorite = String(isFavorite);
    const summary = projectUsage(usageByProject, dir, identity);
    const usageText = formatProjectUsage(summary);
    const usage = el('span', 'group-usage', usageText);
    usage.hidden = !usageText;
    usage.title = formatProjectUsageTitle(summary);
    const plus = el('button', 'plus');
    plus.type = 'button';
    plus.title = '在 ' + startDir + ' 新建会话';
    plus.setAttribute('aria-label', '在「' + (labels.get(identity) || '项目') + '」中新建会话');
    plus.setAttribute('aria-haspopup', 'menu');
    plus.setAttribute('aria-expanded', 'false');
    plus.innerHTML = [
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24"',
      ' fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"',
      ' stroke-linejoin="round"><path d="M5 12h14M12 5v14"/></svg>',
    ].join('');
    plus.addEventListener('click', (event) => {
      event.stopPropagation();
      return onStartNew(startDir, event);
    });
    head.addEventListener('click', () => onToggleGroup(identity, group, folder));
    head.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      onContextMenu(event.clientX, event.clientY, {
        type: 'directory', dir: startDir, favorite: isFavorite,
      });
    });
    const count = el('span', 'group-count');
    const navigation = projectStats.get(identity) || { total: 0, opened: 0, attention: 0, unread: 0 };
    count.textContent = navigation.opened + '/' + navigation.total;
    head.append(folder, name, count, usage, plus);
    group.appendChild(head);

    const body = el('div', 'group-body');
    for (const session of items) {
      body.appendChild(renderSessionRow({
        session,
        state,
        agentController,
        el,
        onOpen,
        onClose,
        onContextMenu,
        forceVisible: forceExpanded,
      }));
    }
    group.appendChild(body);
    const attention = el('div', 'group-attention');
    attention.textContent = [navigation.attention ? navigation.attention + ' 待处理' : '', navigation.unread ? navigation.unread + ' 未读' : ''].filter(Boolean).join(' · ');
    attention.hidden = !group.classList.contains('collapsed') || (!navigation.attention && !navigation.unread);
    group.appendChild(attention);
    head.addEventListener('keydown', event => {
      if (event.target !== head) return;
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        const rect = head.getBoundingClientRect?.();
        onContextMenu(rect ? rect.left + 20 : 40, rect ? rect.bottom + 2 : 40, {
          type: 'directory', dir: startDir, favorite: isFavorite,
        });
        return;
      }
      if (!['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      onToggleGroup(identity, group, folder);
    });
    listRoot.appendChild(group);
  }
  mountReviewConnections({ listRoot, state, agentController });
  syncSessionInlineMetadata(listRoot, { onLayoutChange: updateReviewConnections, remount: true });
  updateNavigationPresentation({ listRoot, state, agentController, projectStats });
}

export function updateNavigationPresentation({ listRoot, state, agentController, projectStats, historyIncomplete = false }) {
  for (const item of listRoot.querySelectorAll('.session-item')) {
    const info = sessionPresentation(state, item.dataset.id, agentController.classifyAgent(item.dataset.id));
    const deletionPending = item.dataset.deletionPending === 'true';
    paintSessionIndicator(item.querySelector('.s-indicator'), sidebarIndicator(info, { deletionPending }));
    syncSessionRowTitle(item, info, deletionPending);
    const badge = item.querySelector('.badge');
    if (badge) {
      if (badge.dataset) badge.dataset.deletionPending = String(deletionPending);
      agentController.repaintBadge?.(badge);
    }
    const meta = item.querySelector('.s-time');
    const showBackgroundRow = info.backgroundTasks > 0;
    if (meta) meta.hidden = !showBackgroundRow;
    const status = item.querySelector('.s-status');
    if (status) {
      status.textContent = deletionPending ? '删除待核验' : (info.compactStatusText || info.statusText);
      status.title = deletionPending ? '删除待核验' : info.statusText;
      status.dataset.status = deletionPending ? 'pending' : info.kind;
    }
    item.classList.toggle('has-unread', info.unread);
    const folded = item.classList.contains('fold-hidden');
    const reviewContext = item.classList.contains('review-context');
    item.tabIndex = folded || reviewContext ? -1 : 0;
    item.inert = folded;
    const more = item.querySelector('.s-more');
    if (more) more.tabIndex = folded || more.hidden ? -1 : 0;
    const close = item.querySelector('.s-close');
    const exitedTemporary = item.dataset.exitedTemporary === 'true';
    const showClose = Boolean((info.live || exitedTemporary) && !reviewContext && !deletionPending);
    if (close) {
      close.hidden = !showClose;
      close.tabIndex = folded || !showClose ? -1 : 0;
    }
    const actions = item.querySelector('.s-actions');
    if (actions) actions.hidden = (!more || more.hidden) && (!close || close.hidden);
    item.setAttribute('aria-hidden', String(folded));
    item.setAttribute('aria-current', String(item.classList.contains('active')));
  }
  for (const head of listRoot.querySelectorAll('.group-head')) {
    const group = head.parentNode;
    const info = projectStats.get(dirIdentity(head.dataset.dir)) || { total: 0, opened: 0, attention: 0, unread: 0 };
    const count = head.querySelector('.group-count');
    if (count) {
      count.textContent = historyIncomplete ? info.opened + ' 开' : info.opened + '/' + info.total;
      count.title = historyIncomplete ? '历史未完整载入；当前已打开 ' + info.opened + ' 个会话'
        : '已打开 ' + info.opened + ' / 已知会话 ' + info.total + '（当前来源及保留的已打开会话，不含归档；不随搜索变化）';
    }
    const collapsed = group.classList.contains('collapsed');
    head.setAttribute('aria-expanded', String(!collapsed));
    const attention = group.querySelector('.group-attention');
    if (attention) {
      attention.textContent = [info.attention ? info.attention + ' 待处理' : '', info.unread ? info.unread + ' 未读' : ''].filter(Boolean).join(' · ');
      attention.hidden = !collapsed || (!info.attention && !info.unread);
    }
  }
  syncSessionInlineMetadata(listRoot, { onLayoutChange: updateReviewConnections });
  updateReviewConnections(listRoot);
}

export function updateProjectUsageLabels({ listRoot, usageByProject }) {
  for (const head of listRoot.querySelectorAll('.group-head')) {
    const identity = dirIdentity(head.dataset.dir || '');
    const usage = head.querySelector?.('.group-usage');
    const summary = projectUsage(usageByProject, head.dataset.dir || '', identity);
    if (!usage) continue;
    const usageText = formatProjectUsage(summary);
    usage.textContent = usageText;
    usage.hidden = !usageText;
    usage.title = formatProjectUsageTitle(summary);
  }
}

function renderSessionRow({
  session,
  state,
  agentController,
  el,
  onOpen,
  onClose,
  onContextMenu,
  forceVisible = false,
}) {
  const item = el('div', 'session-item');
  const provider = session.provider || 'claude';
  const providerName = state.agentProviders?.get(provider)?.name || provider[0].toUpperCase() + provider.slice(1);
  item.dataset.id = session.id;
  item.dataset.provider = provider;
  item.dataset.name = session.name || '';
  item.dataset.providerName = providerName;
  item.dataset.time = session.time || '';
  item.dataset.rawDir = session.dir || '';
  item.dataset.temporary = String(Boolean(session.temporary));
  item.dataset.exitedTemporary = String(Boolean(session.exitedTemporary));
  item.dataset.deletionPending = String(Boolean(session.deletionPending));
  if (session.reviewParentId) {
    item.classList.add('review-session');
    item.dataset.reviewParentId = session.reviewParentId;
    if (session.reviewId) item.dataset.reviewId = session.reviewId;
  }
  if (session.reviewContext) {
    item.classList.add('review-context');
    item.tabIndex = -1;
  } else {
    item.tabIndex = 0;
    item.setAttribute('role', 'button');
  }
  item.dataset.dir = dirIdentity(session.dir);
  if (shouldFoldSession({
    state,
    id: session.id,
    dir: dirIdentity(session.dir),
    classification: agentController.classifyAgent(session.id),
    forceExpanded: forceVisible,
  })) {
    item.classList.add('fold-hidden');
  }

  const info = sessionPresentation(state, session.id, agentController.classifyAgent(session.id));
  const nameRow = el('div', 's-name');
  const badge = el('span', 'badge idle', '●');
  badge.dataset.id = session.id;
  badge.dataset.deletionPending = String(Boolean(session.deletionPending));
  item.draggable = isDraggableReferenceProvider(provider) && !session.reviewContext && !session.temporary && !session.deletionPending;
  if (item.draggable) {
    item.addEventListener('dragstart', event => beginReferenceDrag(session, event));
    item.addEventListener('dragend', endReferenceDrag);
  }
  syncSessionRowTitle(item, info, Boolean(session.deletionPending));
  badge.dataset.provider = provider;
  badge.dataset.temporary = String(Boolean(session.temporary));
  badge.title = providerName + ' · ' + (session.deletionPending ? '删除待核验' : info.statusText) + (session.temporary
    ? provider === 'antigravity' ? ' · 退出时确认保存后恢复' : ' · 临时终端，重启不自动恢复' : '');
  badge.setAttribute('role', 'img');
  badge.setAttribute('aria-label', badge.title);
  paintProviderStatusIcon(badge, provider);
  agentController.repaintBadge?.(badge);
  nameRow.append(badge, el('span', 's-name-text', session.name));

  const canOpenMenu = !session.reviewContext && (!session.temporary || provider === 'antigravity' || Boolean(session.reviewId));
  const menuTarget = () => ({
    type: 'session', id: session.id, dir: session.dir, name: session.name, provider,
    ...(session.reviewParentId ? {reviewParentId: session.reviewParentId} : {}),
    ...(session.reviewId ? {reviewId: session.reviewId} : {}),
    ...(session.deletionPending ? {deletionPending: true} : {}),
    ...(session.temporary ? { temporary: true } : {}),
  });
  const moreButton = el('button', 's-more', '⋯');
  moreButton.type = 'button';
  moreButton.hidden = !canOpenMenu;
  moreButton.tabIndex = canOpenMenu ? 0 : -1;
  moreButton.setAttribute('aria-label', '更多操作 ' + session.name);
  moreButton.title = '更多操作（审核 / 重命名 / 归档）';
  moreButton.addEventListener('click', (event) => {
    event.stopPropagation();
    if (!canOpenMenu) return;
    const rect = moreButton.getBoundingClientRect?.();
    onContextMenu(rect ? rect.left : event.clientX ?? 40, rect ? rect.bottom + 2 : event.clientY ?? 40, menuTarget());
  });

  const indicator = el('span', 's-indicator');
  indicator.setAttribute('aria-hidden', 'true');
  paintSessionIndicator(indicator, sidebarIndicator(info, { deletionPending: Boolean(session.deletionPending) }));
  const showClose = Boolean(info.live && !session.reviewContext && !session.deletionPending);
  const closeButton = el('button', 's-close', '×');
  closeButton.type = 'button';
  closeButton.hidden = !showClose;
  closeButton.tabIndex = showClose ? 0 : -1;
  closeButton.setAttribute('aria-label', '关闭会话 ' + session.name);
  closeButton.title = '关闭此终端连接';
  closeButton.addEventListener('click', (event) => {
    event.stopPropagation();
    onClose(session.id);
  });
  const actions = el('span', 's-actions');
  actions.hidden = !canOpenMenu && !showClose;
  actions.append(moreButton, closeButton);
  nameRow.append(indicator, actions);
  item.appendChild(nameRow);
  const metadata = el('div', 's-time');
  metadata.hidden = !(info.backgroundTasks > 0);
  const status = el('span', 's-status', info.compactStatusText || info.statusText);
  status.dataset.status = session.deletionPending ? 'pending' : info.kind;
  status.title = info.statusText;
  metadata.appendChild(status);
  item.appendChild(metadata);
  item.addEventListener('click', () => { if (!session.reviewContext) onOpen(session); });
  item.addEventListener('keydown', event => {
    if (event.target !== item) return;
    if (canOpenMenu && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
      event.preventDefault();
      const rect = item.getBoundingClientRect?.();
      onContextMenu(rect ? rect.left + 20 : 40, rect ? rect.bottom + 2 : 40, menuTarget());
      return;
    }
    if (!['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    if (!session.reviewContext) onOpen(session);
  });
  item.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    if (!canOpenMenu) return;
    onContextMenu(event.clientX, event.clientY, menuTarget());
  });
  return item;
}

export function renderHiddenSessions({
  hiddenPanel,
  list,
  el,
  onRestore,
  emptyMessage = '（无归档会话）',
}) {
  hiddenPanel.innerHTML = '';
  if (!list.length) {
    hiddenPanel.appendChild(el('div', 'hidden-item', emptyMessage));
    return;
  }
  for (const session of list) {
    const row = el('div', 'hidden-item');
    const name = el('span', 'h-name', session.name);
    name.title = session.dir;
    row.append(name, renderProviderBadge({ provider: session.provider || 'claude', el }),
      el('span', 'h-dir', leafOf(session.dir)));
    const restore = el('button', '', '恢复');
    restore.title = '在列表中重新显示此会话';
    restore.addEventListener('click', () => onRestore(session));
    row.appendChild(restore);
    hiddenPanel.appendChild(row);
  }
}

import { leafOf } from '../utils.js';
import { formatProjectUsage, formatProjectUsageTitle } from '../usage/format.js';
import { paintProviderStatusIcon, renderProviderBadge } from './provider-icons.js';
import { beginReferenceDrag, endReferenceDrag } from './reference-drag.js';
import { sessionPresentation, projectNavigationStats } from './presentation.js';
import { mountReviewConnections, updateReviewConnections } from '../reviews/flow.js';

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
  const groups = new Map();
  for (const session of list) {
    state.sessionNames.set(session.id, session.name);
    state.sessionProviders?.set(session.id, session.provider || 'claude');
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

  const favoriteOrder = new Map();
  for (const projectDir of Array.isArray(favoriteProjects) ? favoriteProjects : []) {
    const identity = dirIdentity(projectDir);
    if (identity && !favoriteOrder.has(identity)) favoriteOrder.set(identity, favoriteOrder.size);
  }
  const orderedGroups = [...groups.values()];
  orderedGroups.forEach((group, index) => { group.order = index; });
  orderedGroups.sort((left, right) => {
    const leftRank = favoriteOrder.get(left.identity);
    const rightRank = favoriteOrder.get(right.identity);
    if (leftRank !== undefined || rightRank !== undefined) {
      if (leftRank === undefined) return 1;
      if (rightRank === undefined) return -1;
      return leftRank - rightRank;
    }
    return left.order - right.order;
  });

  const labels = projectLabels(orderedGroups);
  listRoot.innerHTML = '';
  for (const { identity, dir, projectDir, items } of orderedGroups) {
    const startDir = projectDir || dir;
    const isProject = Boolean(projectDir);
    const isFavorite = favoriteOrder.has(identity);
    const group = el('div', 'group');
    if (!forceExpanded && state.collapsedDirs.has(identity)) group.classList.add('collapsed');
    const head = el('div', 'group-head');
    head.dataset.dir = identity;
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
    const usage = el('span', 'group-usage', formatProjectUsage(summary));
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
    count.textContent = navigation.opened + '/' + navigation.total + ' 打开';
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
      if (event.target !== head || !['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      onToggleGroup(identity, group, folder);
    });
    listRoot.appendChild(group);
  }
  mountReviewConnections({ listRoot, state, agentController });
  updateNavigationPresentation({ listRoot, state, agentController, projectStats });
}

export function updateNavigationPresentation({ listRoot, state, agentController, projectStats, historyIncomplete = false }) {
  for (const item of listRoot.querySelectorAll('.session-item')) {
    const info = sessionPresentation(state, item.dataset.id, agentController.classifyAgent(item.dataset.id));
    const status = item.querySelector('.s-status');
    if (status) {
      const deletionPending = item.dataset.deletionPending === 'true';
      status.textContent = deletionPending ? '删除待核验' : info.statusText;
      status.dataset.status = deletionPending ? 'pending' : info.kind;
    }
    const unread = item.querySelector('.s-unread');
    if (unread) unread.hidden = !info.unread;
    const time = item.querySelector('.s-time-value');
    if (time) time.hidden = info.hideTime && item.dataset.temporary !== 'true';
    item.classList.toggle('has-unread', info.unread);
    const folded = item.classList.contains('fold-hidden');
    item.tabIndex = folded ? -1 : 0;
    item.inert = folded;
    const close = item.querySelector('.s-close');
    if (close) close.tabIndex = folded ? -1 : 0;
    item.setAttribute('aria-hidden', String(folded));
    item.setAttribute('aria-current', String(item.classList.contains('active')));
  }
  for (const head of listRoot.querySelectorAll('.group-head')) {
    const group = head.parentNode;
    const info = projectStats.get(dirIdentity(head.dataset.dir)) || { total: 0, opened: 0, attention: 0, unread: 0 };
    const count = head.querySelector('.group-count');
    if (count) {
      count.textContent = historyIncomplete ? info.opened + ' 打开' : info.opened + '/' + info.total + ' 打开';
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
  updateReviewConnections(listRoot);
  }
}

export function updateProjectUsageLabels({ listRoot, usageByProject }) {
  for (const head of listRoot.querySelectorAll('.group-head')) {
    const identity = dirIdentity(head.dataset.dir || '');
    const usage = head.querySelector?.('.group-usage');
    const summary = projectUsage(usageByProject, head.dataset.dir || '', identity);
    if (!usage) continue;
    usage.textContent = formatProjectUsage(summary);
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
  item.dataset.id = session.id;
  item.dataset.provider = session.provider || 'claude';
  item.dataset.temporary = String(Boolean(session.temporary));
  item.dataset.deletionPending = String(Boolean(session.deletionPending));
  if (session.reviewParentId) {
    item.classList.add('review-session');
    item.dataset.reviewParentId = session.reviewParentId;
    if (session.reviewId) item.dataset.reviewId = session.reviewId;
  }
  if (session.reviewContext) item.classList.add('review-context');
  item.tabIndex = 0;
  item.setAttribute('role', 'button');
  item.dataset.dir = dirIdentity(session.dir);
  item.title = session.name + '\n' + session.dir + '\n' + session.time;
  if (!forceVisible && state.collapsedDirs.has(dirIdentity(session.dir))
    && (state.eyeGlobalOff || agentController.classifyAgent(session.id) === 'idle')) {
    item.classList.add('fold-hidden');
  }

  const nameRow = el('div', 's-name');
  const badge = el('span', 'badge idle', '●');
  badge.dataset.id = session.id;
  const provider = session.provider || 'claude';
  item.draggable = provider === 'codex' && !session.temporary && !session.deletionPending;
  if (item.draggable) {
    item.title += '\n拖到另一个 Codex 终端：引用此会话，允许读取并按指令发送消息';
    item.addEventListener('dragstart', event => beginReferenceDrag(session, event));
    item.addEventListener('dragend', endReferenceDrag);
  }
  badge.dataset.provider = provider;
  badge.dataset.temporary = String(Boolean(session.temporary));
  const providerName = state.agentProviders?.get(provider)?.name || provider[0].toUpperCase() + provider.slice(1);
  badge.title = providerName + ' · 未打开' + (session.temporary
    ? provider === 'antigravity' ? ' · 退出时确认保存后恢复' : ' · 临时终端，重启不自动恢复' : '');
  badge.setAttribute('role', 'img');
  badge.setAttribute('aria-label', badge.title);
  paintProviderStatusIcon(badge, provider);
  agentController.repaintBadge?.(badge);
  nameRow.append(badge, el('span', 's-name-text', session.name));

  const closeButton = el('button', 's-close', '×');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', '关闭会话 ' + session.name);
  closeButton.title = '关闭此终端连接';
  closeButton.addEventListener('click', (event) => {
    event.stopPropagation();
    onClose(session.id);
  });
  nameRow.appendChild(closeButton);
  item.appendChild(nameRow);
  const info = sessionPresentation(state, session.id, agentController.classifyAgent(session.id));
  const metadata = el('div', 's-time');
  const status = el('span', 's-status', info.statusText);
  status.dataset.status = info.kind;
  const unread = el('span', 's-unread', '未读');
  unread.hidden = !info.unread;
  unread.title = '有未读动态（任务完成或会话结束），点击查看';
  const time = el('span', 's-time-value', session.time);
  time.hidden = info.hideTime && !session.temporary;
  time.title = session.temporary ? session.time : '历史最近活动：' + session.time;
  metadata.append(el('span', 's-provider-name', providerName), status, unread, time);
  if (session.reviewParentId) metadata.prepend?.(el('span', 's-review-tag', '审核'));
  item.appendChild(metadata);
  item.addEventListener('click', () => { if (!session.reviewContext) onOpen(session); });
  item.addEventListener('keydown', event => {
    if (event.target !== item || !['Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    if (!session.reviewContext) onOpen(session);
  });
  item.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    if (session.reviewContext) return;
    if (session.temporary && provider !== 'antigravity') return;
    onContextMenu(event.clientX, event.clientY, {
      type: 'session', id: session.id, dir: session.dir, name: session.name, provider,
      ...(session.reviewParentId ? {reviewParentId: session.reviewParentId} : {}),
      ...(session.reviewId ? {reviewId: session.reviewId} : {}),
      ...(session.deletionPending ? {deletionPending: true} : {}),
      ...(session.temporary ? { temporary: true } : {}),
    });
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

import { terminalForSession } from './pairing.js';
import { formatPaneExitStatus } from '../terminal/exit-status.js';

function retainedAbnormalTerminal(state, id) {
  if (!id || !state?.terminals) return null;
  for (const candidate of state.terminals.values()) {
    if (!candidate?.exited || !candidate.exitInfo?.abnormal) continue;
    if (state.closedTokens?.has(candidate.token)) continue;
    if (candidate.reopenId === id) return candidate;
  }
  return null;
}

// Presentation only: the agent controller remains the owner of classification.
export function sessionPresentation(state, id, classification = 'idle') {
  const direct = terminalForSession(state, id);
  const token = state.realToNew.get(id) || id;
  const agent = state.runningAgents.get(id) || state.runningAgents.get(token);
  const live = Boolean(direct && !direct.exited);
  const exitedAbnormal = !live && (
    (direct?.exited && direct.exitInfo?.abnormal && !state.closedTokens?.has(direct.token) ? direct : null)
    || retainedAbnormalTerminal(state, id)
  );
  if (exitedAbnormal) {
    const text = formatPaneExitStatus(exitedAbnormal.exitInfo) || '异常退出';
    return {
      kind: 'failed', label: '异常退出', statusText: text, compactStatusText: '异常退出', live: false,
      backgroundTasks: 0, unread: state.unreadSessions.has(id), hideTime: false,
    };
  }
  const kind = classification === 'idle' && live ? 'unknown-open' : classification;
  const labels = {
    working: '执行中', open: '等待输入', 'unknown-open': '状态未知',
    failed: '任务失败', interrupted: '已中断', bg: '后台待命', idle: '未打开',
  };
  const label = kind === 'blocked'
    ? agent?.waitingFor === 'userInput' ? '等待回答' : agent?.waitingFor === 'approval' ? '待审批' : '等待处理'
    : labels[kind] || '状态未知';
  const backgroundTasks = live ? agent?.backgroundTasks ?? 0 : 0;
  const statusText = backgroundTasks > 0 ? `${label} · ${backgroundTasks} 个后台任务运行中` : label;
  const compactStatusText = backgroundTasks > 0 ? `${label} · 后台 ${backgroundTasks}` : label;
  return {
    kind, label, statusText, compactStatusText, live, backgroundTasks, unread: state.unreadSessions.has(id),
    hideTime: ['working', 'open', 'unknown-open', 'blocked', 'bg'].includes(kind),
  };
}

export function formatSessionTitle({
  name = '',
  providerName = '',
  isReview = false,
  statusText = '',
  time = '',
  dir = '',
  draggable = false,
  reviewContext = false,
  deletionPending = false,
  unread = false,
} = {}) {
  if (reviewContext) {
    return name + '\n原会话已被当前来源筛选隐藏或已归档，仅作审核上下文展示';
  }
  const metaTitle = isReview ? '审核会话 · ' + providerName : providerName;
  const effectiveStatus = deletionPending ? '删除待核验' : statusText;
  const parts = [metaTitle, effectiveStatus, unread ? '有未读动态' : '', time].filter(Boolean);
  let title = name + '\n' + parts.join(' · ') + (dir ? '\n' + dir : '');
  if (draggable) title += '\n拖到任意已打开的终端：导出会话记录并插入引用到输入框';
  return title;
}

export function syncSessionRowTitle(item, info, deletionPending = false) {
  if (!item?.dataset || !('name' in item.dataset)) return;
  item.title = formatSessionTitle({
    name: item.dataset.name || '',
    providerName: item.dataset.providerName || '',
    isReview: Boolean(item.dataset.reviewParentId),
    statusText: info?.statusText || '',
    time: item.dataset.time || '',
    dir: item.dataset.rawDir || '',
    draggable: Boolean(item.draggable),
    reviewContext: Boolean(item.classList?.contains?.('review-context')),
    deletionPending,
    unread: Boolean(info?.unread),
  });
}

const ALERT_INDICATOR_SVG = [
  '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor"',
  ' stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">',
  '<path d="M8 2.2 14.2 13.2a.7.7 0 0 1-.61 1.05H2.41a.7.7 0 0 1-.61-1.05L8 2.2Z"/>',
  '<path d="M8 6.2v3.4"/><circle cx="8" cy="11.8" r=".7" fill="currentColor" stroke="none"/></svg>',
].join('');

export function sidebarIndicator(info, { deletionPending = false } = {}) {
  if (info?.kind === 'failed' || info?.kind === 'interrupted') {
    return { kind: 'error', title: info.statusText || info.label || '任务异常' };
  }
  if (deletionPending) {
    return { kind: 'attention', title: '删除待核验' };
  }
  if (info?.kind === 'blocked') {
    return { kind: 'attention', title: info.statusText || info.label || '等待处理' };
  }
  if (info?.kind === 'working') {
    return { kind: 'working', title: info.statusText || '执行中' };
  }
  if (info?.unread) {
    return { kind: 'unread', title: '有未读动态，点击查看' };
  }
  return { kind: 'none', title: '' };
}

export function paintSessionIndicator(node, indicator) {
  if (!node) return;
  const kind = indicator?.kind || 'none';
  const prevKind = node.dataset?.indicator || '';
  if (node.dataset) node.dataset.indicator = kind;
  node.hidden = kind === 'none';
  node.title = indicator?.title || '';
  const needsAlert = kind === 'attention' || kind === 'error';
  const prevAlert = prevKind === 'attention' || prevKind === 'error';
  if (needsAlert) {
    if (!prevAlert || !node.innerHTML) node.innerHTML = ALERT_INDICATOR_SVG;
  } else if (prevAlert || node.innerHTML) {
    node.innerHTML = '';
  }
}

export function shouldFoldSession({ state, id, dir, classification = 'idle', forceExpanded = false }) {
  if (forceExpanded || !state.collapsedDirs.has(dir)) return false;
  if (state.eyeGlobalOff) return true;
  const info = sessionPresentation(state, id, classification);
  return !info.live && info.kind === 'idle';
}

export function projectNavigationStats(list, state, { identify = dir => dir, classify = () => 'idle' } = {}) {
  const stats = new Map();
  const seen = new Set();
  for (const session of list) {
    if (seen.has(session.id)) continue;
    seen.add(session.id);
    const identity = identify(session.dir);
    if (!stats.has(identity)) stats.set(identity, { total: 0, opened: 0, attention: 0, unread: 0 });
    const row = stats.get(identity);
    const terminal = terminalForSession(state, session.id);
    row.total++;
    if (terminal && !terminal.exited) row.opened++;
    if (classify(session.id) === 'blocked') row.attention++;
    if (state.unreadSessions.has(session.id)) row.unread++;
  }
  return stats;
}

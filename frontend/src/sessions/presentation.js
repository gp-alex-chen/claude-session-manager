import { terminalForSession } from './pairing.js';

// Presentation only: the agent controller remains the owner of classification.
export function sessionPresentation(state, id, classification = 'idle') {
  const terminal = terminalForSession(state, id);
  const token = state.realToNew.get(id) || id;
  const agent = state.runningAgents.get(id) || state.runningAgents.get(token);
  const live = Boolean(terminal && !terminal.exited);
  const exitedTempAbnormal = Boolean(
    terminal?.exited && terminal.exitInfo?.abnormal && terminal.token?.startsWith?.('new-') && !terminal.reopenId,
  );
  if (exitedTempAbnormal) {
    return {
      kind: 'failed', label: '异常退出', statusText: '异常退出', compactStatusText: '异常退出', live: false,
      unread: state.unreadSessions.has(id), hideTime: false,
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
    kind, label, statusText, compactStatusText, live, unread: state.unreadSessions.has(id),
    hideTime: ['working', 'open', 'unknown-open', 'blocked', 'bg'].includes(kind),
  };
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

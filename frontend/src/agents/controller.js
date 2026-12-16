import { paintProviderStatusIcon } from '../sessions/provider-icons.js';
import { terminalForSession } from '../sessions/pairing.js';
import { syncSessionInlineMetadata } from '../sessions/inline-meta.js';
import { sessionPresentation, sidebarIndicator, paintSessionIndicator, syncSessionRowTitle } from '../sessions/presentation.js';
import { updateReviewConnections } from '../reviews/flow.js';
import {providerCapabilities} from './capabilities.js';

const BUSY_STATES = new Set(['working', 'queued']);

function isBusy(agent) {
  return agent && (agent.status === 'busy' || BUSY_STATES.has(agent.state));
}

export function createAgentController(deps) {
  const {
    state,
    GetAgents,
    DebugLog,
    NotifyBeep,
    setStatus,
    listRoot,
    documentRef = typeof document === 'undefined' ? null : document,
    refreshFoldState,
    onAgents,
    onTaskCompleted,
    onUnreadChange,
    onToastSelect,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = deps;

  let refreshTimer = null;
  let started = false;
  let generation = 0, statusRevision = 0;
  let baselineReady = false;
  const completedNativeTurns = new Map();

  function classifyAgent(id) {
    const provider = state.sessionProviders?.get(id) || 'claude';
    const {hasStatus, statusMode} = providerCapabilities(state, provider);
    if (!hasStatus) {
      const terminal = terminalForSession(state, id);
      return terminal && !terminal.exited ? 'unknown-open' : 'idle';
    }
    const agent = state.runningAgents.get(id) || state.runningAgents.get(state.realToNew.get(id));
    if (statusMode === 'runtime') {
      const owner = state.newToReal.get(id);
      if (owner && owner !== id) return 'idle';
      if (!isBusy(agent) && agent?.state !== 'blocked' && ['failed', 'interrupted'].includes(agent?.turnStatus)) return agent.turnStatus;
      if (agent?.state === 'failed' || agent?.state === 'interrupted') return agent.state;
      if (!agent || agent.state === 'unknown') {
        const terminal = terminalForSession(state, id);
        return terminal && !terminal.exited ? 'unknown-open' : 'idle';
      }
    }
    if (!agent || agent.state === 'done') return 'idle';
    if (isBusy(agent)) return 'working';
    if (agent.state === 'blocked' || agent.status === 'waiting') return 'blocked';
    if (agent.kind === 'interactive') return 'open';
    return 'bg';
  }

  function showToast(text, options = {}) {
    if (!documentRef?.body) return;
    let stack = documentRef.getElementById?.('toast-stack');
    if (!stack) {
      stack = documentRef.createElement('div');
      stack.id = 'toast-stack';
      stack.className = 'toast-stack';
      stack.setAttribute?.('role', 'region');
      stack.setAttribute?.('aria-label', '通知提示');
      documentRef.body.appendChild(stack);
    }
    const item = documentRef.createElement('div');
    item.className = 'toast-item';
    item.setAttribute?.('role', 'status');
    item.setAttribute?.('aria-live', 'polite');

    const body = documentRef.createElement(options.sessionId && onToastSelect ? 'button' : 'span');
    body.className = 'toast-body';
    if (body.tagName === 'BUTTON' || options.sessionId && onToastSelect) body.type = 'button';
    body.textContent = text;
    body.title = options.sessionId && onToastSelect ? text + '（点击跳转到会话）' : text;

    const dismissButton = documentRef.createElement('button');
    dismissButton.type = 'button';
    dismissButton.className = 'toast-close';
    dismissButton.textContent = '×';
    dismissButton.setAttribute?.('aria-label', '关闭提示');

    let timer = null;
    let removed = false;
    const dismiss = () => {
      if (removed) return;
      removed = true;
      if (timer !== null) clearTimeoutFn(timer);
      timer = null;
      item.classList?.remove('show');
      item.remove?.();
    };
    const arm = () => {
      if (removed) return;
      if (timer !== null) clearTimeoutFn(timer);
      timer = setTimeoutFn(dismiss, 3600);
    };
    const pause = () => {
      if (timer !== null) clearTimeoutFn(timer);
      timer = null;
    };

    if (options.sessionId && onToastSelect) {
      item.classList?.add('is-actionable');
      body.addEventListener?.('click', () => {
        dismiss();
        onToastSelect(options.sessionId);
      });
    }
    dismissButton.addEventListener?.('click', (event) => {
      event?.stopPropagation?.();
      dismiss();
    });
    item.addEventListener?.('pointerenter', pause);
    item.addEventListener?.('pointerleave', arm);
    item.appendChild(body);
    item.appendChild(dismissButton);
    stack.appendChild(item);
    while ((stack.children?.length || 0) > 3) {
      stack.children[0]?.remove?.();
    }
    item.classList?.add('show');
    arm();
  }

  function hasTaskbarAttention() {
    for (const [id, agent] of state.runningAgents) {
      const token = agent.runtimeToken || state.realToNew.get(id) || id;
      if (state.closedTokens.has(id) || state.closedTokens.has(token)) continue;
      const terminal = state.terminals.get(token) || terminalForSession(state, id);
      if (terminal?.exited || (agent.runtimeToken && !terminal)) continue;
      if (classifyAgent(id) === 'blocked') return true;
    }
    return false;
  }

  function repaintBadge(badge) {
    const id = badge.dataset.id;
    const kind = classifyAgent(id);
    const provider = badge.dataset.provider || state.sessionProviders.get(id) || 'claude';
    const deletionPending = badge.dataset.deletionPending === 'true';
    badge.dataset.provider = provider;
    badge.classList.remove('open', 'running', 'blocked', 'idle', 'ended-anim', 'unread');
    // Keep a working badge's class and identity SVG stable across status samples.
    if (kind !== 'working') badge.classList.remove('working');
    paintProviderStatusIcon(badge, provider);
    if (deletionPending) {
      badge.classList.add(kind === 'idle' ? 'idle' : 'open');
      badge.title = '删除待核验';
    } else if (kind === 'working') {
      badge.classList.add('working');
      badge.title = '正在执行任务';
    } else if (kind === 'open') {
      badge.classList.add('open');
      badge.title = '已打开（交互会话，空闲等待输入）';
    } else if (kind === 'unknown-open') {
      badge.classList.add('open');
      badge.title = '终端已打开 · 任务状态未知';
    } else if (kind === 'blocked') {
      badge.classList.add('open');
      badge.title = state.runningAgents.get(id)?.waitingFor === 'userInput' ? '等待用户输入' : '等待权限批准';
    } else if (kind === 'failed' || kind === 'interrupted') {
      badge.classList.add('open');
      badge.title = kind === 'failed' ? '任务失败' : '任务已中断';
    } else if (kind === 'bg') {
      badge.classList.add('open');
      badge.title = '后台待命/排队';
    } else {
      badge.classList.add('idle');
      const presentation = sessionPresentation(state, id, kind);
      badge.title = presentation.kind === 'failed' ? presentation.statusText : '未打开';
    }
    if (state.unreadSessions.has(id)) {
      badge.classList.add('unread');
      describeBadge(badge, badge.title + ' · 有未读动态（点击查看）');
      return;
    }
    describeBadge(badge, badge.title);
  }

  function describeBadge(badge, description) {
    const provider = badge.dataset.provider || state.sessionProviders.get(badge.dataset.id) || 'claude';
    const name = state.agentProviders.get(provider)?.name || provider[0].toUpperCase() + provider.slice(1);
    const note = providerCapabilities(state, provider).temporarySessionNote;
    badge.title = name + ' · ' + description + (badge.dataset.temporary === 'true' && note ? ' · ' + note : '');
    badge.setAttribute('role', 'img');
    badge.setAttribute('aria-label', badge.title);
  }

  function renderUnreadMarks() {
    onUnreadChange?.();
    if (!listRoot) return;
    for (const item of listRoot.querySelectorAll('.session-item')) {
      const id = item.dataset.id;
      const hasUnread = state.unreadSessions.has(id);
      item.classList?.toggle?.('has-unread', hasUnread);
      const info = sessionPresentation(state, id, classifyAgent(id));
      const deletionPending = item.dataset?.deletionPending === 'true';
      const indicator = item.querySelector?.('.s-indicator');
      if (indicator) {
        paintSessionIndicator(indicator, sidebarIndicator(info, { deletionPending }));
      }
      syncSessionRowTitle(item, info, deletionPending);
      const badge = item.querySelector?.('.badge');
      if (badge) {
        if (badge.dataset) badge.dataset.deletionPending = String(deletionPending);
        repaintBadge(badge);
      }
    }
    syncSessionInlineMetadata(listRoot, { onLayoutChange: updateReviewConnections });
  }

  function markEnded(id, name, wasWorking, nativeID) {
    const activeToken = state.realToNew.get(id) || id;
    const foreground = documentRef?.visibilityState !== 'hidden' && (documentRef?.hasFocus?.() ?? true);
    if (state.activeToken !== activeToken || !foreground) state.unreadSessions.add(id);
    if (wasWorking) onTaskCompleted?.(id, nativeID);

    const item = listRoot?.querySelector(`.session-item[data-id="${id}"]`);
    const badge = item?.querySelector?.('.badge');
    if (badge) repaintBadge(badge);
    const pulseTarget = item?.querySelector?.('.s-indicator') || item?.querySelector?.('.s-status') || null;
    if (pulseTarget && !pulseTarget.classList?.contains?.('ended-anim')) {
      pulseTarget.classList?.add?.('ended-anim');
      setTimeoutFn(() => {
        pulseTarget.classList?.remove?.('ended-anim');
        renderUnreadMarks();
      }, 900);
    }

    const label = wasWorking ? '任务完成' : '会话结束';
    showToast('✅ ' + label + '：' + name, { sessionId: id });
    setStatus(label + ': ' + name, 'ok');
    Promise.resolve(NotifyBeep?.()).catch(() => {});
    renderUnreadMarks();
  }

  function applyAgents(list) {
    // A pushed snapshot supersedes any older in-flight fallback read.
    statusRevision += 1;
    const safeList = Array.isArray(list) ? list : [];
    onAgents?.(safeList);
    const next = new Map();
    for (const agent of safeList) {
      const provider = agent?.provider || state.sessionProviders?.get(agent?.sessionId) || 'claude';
      const {statusKeyMode} = providerCapabilities(state, provider);
      const id = statusKeyMode === 'runtime' && agent?.runtimeToken
        ? (state.newToReal.get(agent.runtimeToken) === agent.sessionId ? agent.sessionId : agent.runtimeToken)
        : agent?.sessionId;
      if (id) next.set(id, agent);
    }
    DebugLog('应用 agents=' + safeList.length + ' 条, 可识别' + next.size + ' 个');

    const endedTriggers = [];
    if (baselineReady) {
      for (const [id, previous] of state.previousRunningAgents) {
        if (providerCapabilities(state, previous.provider || state.sessionProviders?.get(id) || 'claude').completionMode !== 'state_diff') continue;
        const current = next.get(id);
        const previousBusy = isBusy(previous);
        const currentBusy = isBusy(current);
        const previousDone = previous.state === 'done';
        const disappeared = !current;
        const unsuccessful = current && (['blocked', 'failed', 'interrupted', 'unknown'].includes(current.state)
          || current.status === 'waiting');
        const ended = !previousDone && !unsuccessful && (current?.state === 'done'
          || (previousBusy && (!current || !currentBusy))
          || (!previousBusy && previous.kind === 'interactive' && disappeared));
        const skip = state.closedTokens.has(id);
        if (ended && !state.endedAgents.has(id) && !skip) {
          state.endedAgents.add(id);
          DebugLog(`>>> 触发提示 ${id} 类型=${previousBusy ? '任务完成' : '会话结束'}`);
          endedTriggers.push([id, state.sessionNames.get(id) || id, previousBusy, undefined]);
        }
      }
    }

    for (const [id, current] of next) {
      if (providerCapabilities(state, current.provider || state.sessionProviders?.get(id) || 'claude').completionMode !== 'native_turn'
        || !current.turnId || current.turnStatus !== 'completed') continue;
      const turnKey = current.runtimeToken || id;
      if (completedNativeTurns.get(turnKey) === current.turnId) continue;
      completedNativeTurns.set(turnKey, current.turnId);
      if (baselineReady && !state.closedTokens.has(id)) {
        state.endedAgents.add(id);
        endedTriggers.push([id, state.sessionNames.get(id) || id, true, current.sessionId]);
      }
    }

    baselineReady = true;
    state.previousRunningAgents = new Map(next);
    state.runningAgents.clear();
    for (const [id, agent] of next) state.runningAgents.set(id, agent);

    for (const id of state.endedAgents) {
      if (isBusy(state.runningAgents.get(id))) state.endedAgents.delete(id);
    }

    for (const trigger of endedTriggers) markEnded(...trigger);

    renderUnreadMarks();
    refreshFoldState?.();
    repaintAllBadges();
  }

  function repaintAllBadges() {
    if (!listRoot) return;
    for (const badge of listRoot.querySelectorAll('.badge')) {
      repaintBadge(badge);
    }
  }

  async function refreshAgents() {
    // Standalone callers may read before first start; a retired lifecycle
    // must not issue a read or apply an old completion/status snapshot.
    if (!started && generation !== 0) return;
    const epoch = generation, request = ++statusRevision;
    let list;
    try {
      list = await GetAgents();
    } catch (error) {
      return;
    }
    if (generation !== epoch || statusRevision !== request) return;
    applyAgents(list);
    return list;
  }

  function start() {
    if (started) return;
    started = true;
    const epoch = ++generation;
    refreshTimer = setIntervalFn(() => {
      if (started && generation === epoch) void refreshAgents();
    }, 30000);
  }

  function stop() {
    if (!started) return;
    started = false;
    generation += 1;
    statusRevision += 1;
    baselineReady = false;
    completedNativeTurns.clear();
    clearIntervalFn(refreshTimer);
    refreshTimer = null;
  }

  return {
    applyAgents,
    classifyAgent,
    hasTaskbarAttention,
    markEnded,
    refreshAgents,
    renderUnreadMarks,
    repaintBadge,
    showToast,
    start,
    stop,
  };
}

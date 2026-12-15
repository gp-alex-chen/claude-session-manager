import {
  formatPercent,
  formatTokenCount,
  usageNumbers,
  usageTotal,
} from './format.js';

function addText(documentRef, parent, tag, className, text) {
  const element = documentRef.createElement(tag);
  if (className) element.className = className;
  element.textContent = text;
  parent.appendChild(element);
  return element;
}

function valueOrDash(value) {
  return value == null ? '—' : formatTokenCount(value);
}

function addMetric(documentRef, parent, label, value, className = '') {
  const metric = documentRef.createElement('div');
  metric.className = className ? `usage-metric ${className}` : 'usage-metric';
  addText(documentRef, metric, 'span', 'usage-metric-label', label);
  addText(documentRef, metric, 'strong', 'usage-metric-value', value);
  parent.appendChild(metric);
  return metric;
}

function renderDetails(documentRef, details, summary, stale, error) {
  details.replaceChildren();
  if (!summary) {
    addText(documentRef, details, 'p', 'usage-details-empty', error ? '用量暂不可用' : '当前会话暂无用量');
    return;
  }
  const project = usageTotal(summary, 'project');
  const session = usageTotal(summary, 'session');
  const latest = summary.session_found && summary.latest ? usageNumbers(summary.latest) : null;
  const ag = summary.provider === 'antigravity';
  const sessionRequests = summary.session_found && summary.request_counts_known !== false ? String(summary.session_request_count ?? 0) : '—';

  const title = documentRef.createElement('div');
  title.className = 'usage-details-title';
  addText(documentRef, title, 'span', 'usage-details-title-text', 'Token 用量');
  if (stale) addText(documentRef, title, 'span', 'usage-details-stale', '数据较旧');
  if (error && !stale) addText(documentRef, title, 'span', 'usage-details-stale', '更新失败');
  details.appendChild(title);

  const hero = documentRef.createElement('div');
  hero.className = 'usage-hero-grid';
  if (!ag) addMetric(documentRef, hero, '项目总量', project ? formatTokenCount(project.total) : '—', 'usage-hero-metric');
  addMetric(documentRef, hero, '当前会话', session ? formatTokenCount(session.total) : '—', 'usage-hero-metric');
  if (ag) addMetric(documentRef, hero, '请求数', sessionRequests, 'usage-hero-metric');
  const hitRate = ag ? session?.cacheHitRate : project?.cacheHitRate;
  addMetric(documentRef, hero, '缓存命中', hitRate == null ? '—' : formatPercent(hitRate), 'usage-hero-metric');
  details.appendChild(hero);

  const compare = documentRef.createElement('table');
  compare.className = 'usage-compare-table';
  const head = documentRef.createElement('thead');
  const headRow = documentRef.createElement('tr');
  addText(documentRef, headRow, 'th', 'usage-compare-label', ag ? '指标' : '累计指标');
  addText(documentRef, headRow, 'th', '', ag ? '会话累计' : '项目');
  addText(documentRef, headRow, 'th', '', ag ? '最近请求' : '会话');
  head.appendChild(headRow);
  compare.appendChild(head);
  const body = documentRef.createElement('tbody');
  const projectRequests = summary.project_found && summary.request_counts_known !== false ? String(summary.project_request_count ?? 0) : '—';
  const left = ag ? session : project;
  const right = ag ? latest : session;
  const rows = [
    ag ? ['总量', valueOrDash(left?.total), valueOrDash(right?.total)] : ['请求数', projectRequests, sessionRequests],
    ['新输入', valueOrDash(left?.input), valueOrDash(right?.input)],
    ['输出', valueOrDash(left?.output), valueOrDash(right?.output)],
    ['缓存读取', valueOrDash(left?.cacheRead), valueOrDash(right?.cacheRead)],
    ['缓存写入', ag ? '—' : valueOrDash(left?.cacheCreation), ag ? '—' : valueOrDash(right?.cacheCreation)],
    ['思考 Token', ag ? '—' : valueOrDash(left?.thinking), ag ? '—' : valueOrDash(right?.thinking)],
  ];
  for (const [label, leftValue, rightValue] of rows) {
    const row = documentRef.createElement('tr');
    addText(documentRef, row, 'th', 'usage-compare-label', label);
    addText(documentRef, row, 'td', 'usage-compare-value', leftValue);
    addText(documentRef, row, 'td', 'usage-compare-value', rightValue);
    body.appendChild(row);
  }
  compare.appendChild(body);
  details.appendChild(compare);
  if (!ag) addText(documentRef, details, 'p', 'usage-details-note', '思考 Token 已包含在输出中');
  if (summary.note) addText(documentRef, details, 'p', 'usage-details-note', summary.note);
  if (ag) return;

  const requestSection = documentRef.createElement('section');
  requestSection.className = 'usage-request-section';
  addText(documentRef, requestSection, 'h3', 'usage-details-heading', summary.provider === 'codex' ? '最近请求' : '本轮请求');
  const requestGrid = documentRef.createElement('div');
  requestGrid.className = 'usage-request-grid';
  for (const [label, value] of [
    ['总量', valueOrDash(latest?.total)],
    ['新输入', valueOrDash(latest?.input)],
    ['输出', valueOrDash(latest?.output)],
    ['缓存读取', valueOrDash(latest?.cacheRead)],
    ['缓存写入', valueOrDash(latest?.cacheCreation)],
    ['思考 Token', valueOrDash(latest?.thinking)],
  ]) addMetric(documentRef, requestGrid, label, value);
  requestSection.appendChild(requestGrid);
  const tiers = summary.cache_tiers_known === false ? '缓存层级 · 暂无细分数据'
    : `缓存层级 · 5m ${valueOrDash(latest?.cache5m)} · 1h ${valueOrDash(latest?.cache1h)}`;
  addText(documentRef, requestSection, 'p', 'usage-request-tiers', tiers);
  details.appendChild(requestSection);
}

function renderSummary(documentRef, button, token, entry) {
  button.replaceChildren();
  const summary = entry?.summary;
  const session = usageTotal(summary, 'session');
  let label = '—';
  let description = token ? '当前会话暂无 Token 用量' : '当前没有会话';
  let disabled = true;
  if (token && entry?.waiting) {
    label = '待统计';
    description = '等待新会话身份与 Token 用量统计';
  } else if (token && entry?.loading && !summary) {
    label = '…';
    description = '正在加载 Token 用量';
  } else if (token && entry?.error && !summary) {
    description = 'Token 用量查询失败：' + entry.error;
  } else if (token && summary?.provider === 'antigravity' && !session) {
    description = '尚无可统计的 Antigravity 会话记录';
  } else if (token && summary) {
    label = session ? formatTokenCount(session.total) : '—';
    description = '会话累计 ' + label + ' Token，点击查看用量明细';
    if (entry.stale) { label = '~' + label; description += '（数据较旧）'; }
    disabled = false;
  } else if (token) {
    description = '当前会话暂无 Token 用量';
  }
  addText(documentRef, button, 'span', 'usage-pane-label', label);
  if (token) addText(documentRef, button, 'span', 'usage-pane-scope', '会话累计');
  button.disabled = disabled;
  button.title = description;
  button.setAttribute?.('aria-busy', String(Boolean(entry?.loading)));
  return { summary, disabled };
}

export function createUsageView({
  surfaces = [],
  documentRef = typeof document === 'undefined' ? null : document,
  windowRef = typeof window === 'undefined' ? null : window,
}) {
  const surfaceList = typeof surfaces === 'function' ? surfaces() : surfaces;
  const surfaceById = new Map(surfaceList.map((surface) => [surface.id, surface]));
  let openPaneId = null;
  let openToken = null;
  const tokenByPane = new Map();
  let started = false;
  const clickHandlers = new Map();

  function positionDetails(surface) {
    const details = surface?.usageDetails;
    const summary = surface?.usageSummary;
    if (!details?.style || typeof summary?.getBoundingClientRect !== 'function') return;
    const rect = summary.getBoundingClientRect();
    const viewportW = Number(windowRef?.innerWidth) || 1200;
    const viewportH = Number(windowRef?.innerHeight) || 800;
    const margin = 8;
    const width = Math.min(390, Math.max(220, viewportW - margin * 2));
    const left = Math.max(margin, Math.min(viewportW - width - margin, rect.right - width));
    const spaceBelow = viewportH - rect.bottom - margin - 4;
    const spaceAbove = rect.top - margin - 4;
    const placeAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(140, Math.min(viewportH - margin * 2, placeAbove ? spaceAbove : spaceBelow));
    details.style.left = Math.round(left) + 'px';
    details.style.right = 'auto';
    details.style.maxHeight = Math.round(maxHeight) + 'px';
    if (placeAbove) {
      details.style.top = 'auto';
      details.style.bottom = Math.round(viewportH - rect.top + 4) + 'px';
    } else {
      details.style.top = Math.round(rect.bottom + 4) + 'px';
      details.style.bottom = 'auto';
    }
  }

  function setOpen(paneId, next, { restoreFocus = false } = {}) {
    const surface = surfaceById.get(paneId);
    if (!surface) return;
    if (next && surface.usageSummary.disabled) return;
    if (openPaneId && openPaneId !== paneId) {
      const previous = surfaceById.get(openPaneId);
      if (previous) {
        previous.usageDetails.hidden = true;
        previous.usageDetails.setAttribute?.('aria-hidden', 'true');
        previous.usageSummary.setAttribute?.('aria-expanded', 'false');
      }
    }
    const open = Boolean(next);
    if (open) positionDetails(surface);
    surface.usageDetails.hidden = !open;
    surface.usageDetails.setAttribute?.('aria-hidden', String(!open));
    surface.usageSummary.setAttribute?.('aria-expanded', String(open));
    openPaneId = open ? paneId : null;
    openToken = open ? tokenByPane.get(paneId) || null : null;
    if (!open && restoreFocus) surface.usageSummary.focus?.();
  }

  function toggle(paneId, event) {
    event?.stopPropagation?.();
    setOpen(paneId, openPaneId !== paneId);
  }

  function onKeyDown(event) {
    if (event.key === 'Escape' && openPaneId) {
      event.stopPropagation?.();
      setOpen(openPaneId, false, { restoreFocus: true });
    }
  }

  function onResize() {
    if (openPaneId) positionDetails(surfaceById.get(openPaneId));
  }

  function onDocumentClick(event) {
    if (!openPaneId) return;
    const surface = surfaceById.get(openPaneId);
    if (!surface) return;
    if (
      event.target === surface.usageSummary
      || surface.usageSummary.contains?.(event.target)
      || surface.usageDetails.contains?.(event.target)
    ) return;
    setOpen(openPaneId, false);
  }

  function render(state) {
    const panes = new Map((state.panes || []).map((pane) => [pane.id, pane]));
    for (const surface of surfaceList) {
      const pane = panes.get(surface.id);
      const token = pane?.token || null;
      tokenByPane.set(surface.id, token);
      const entry = token ? state.usageByToken?.get(token) : null;
      const result = renderSummary(documentRef, surface.usageSummary, token, entry);
      surface.usageSummary.setAttribute?.('aria-controls', surface.usageDetails.id);
      const paneNumber = Number(surface.id.slice(-1)) + 1;
      surface.usageSummary.setAttribute?.('aria-label', token
        ? '窗格 ' + paneNumber + '：' + surface.usageSummary.title
        : '窗格 ' + paneNumber + ' 当前没有会话');
      if (openPaneId === surface.id && (result.disabled || openToken !== token)) {
        setOpen(surface.id, false);
      }
      renderDetails(documentRef, surface.usageDetails, result.summary, entry?.stale, entry?.error);
      if (openPaneId !== surface.id) {
        surface.usageDetails.hidden = true;
        surface.usageDetails.setAttribute?.('aria-hidden', 'true');
      }
    }
  }

  function start() {
    if (started) return;
    started = true;
    for (const surface of surfaceList) {
      const handler = (event) => toggle(surface.id, event);
      clickHandlers.set(surface.id, handler);
      surface.usageSummary.addEventListener?.('click', handler);
    }
    windowRef?.addEventListener?.('keydown', onKeyDown);
    windowRef?.addEventListener?.('resize', onResize);
    documentRef?.addEventListener?.('click', onDocumentClick);
  }

  function stop() {
    if (!started) return;
    started = false;
    for (const surface of surfaceList) {
      surface.usageSummary.removeEventListener?.('click', clickHandlers.get(surface.id));
    }
    clickHandlers.clear();
    windowRef?.removeEventListener?.('keydown', onKeyDown);
    windowRef?.removeEventListener?.('resize', onResize);
    documentRef?.removeEventListener?.('click', onDocumentClick);
    if (openPaneId) setOpen(openPaneId, false);
  }

  for (const surface of surfaceList) {
    surface.usageSummary.setAttribute?.('aria-expanded', 'false');
    surface.usageDetails.hidden = true;
    surface.usageDetails.setAttribute?.('aria-hidden', 'true');
  }
  function close() {
    if (openPaneId) setOpen(openPaneId, false);
  }
  return { close, render, start, stop };
}

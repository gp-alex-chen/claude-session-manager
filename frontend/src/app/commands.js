import { leafOf } from '../utils.js';
import { DEFAULT_TERMINAL_FONT_SIZE, TERMINAL_FONT_SIZE_STEP } from '../terminal/options.js';

const PROVIDER_LABELS = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
};

const LAYOUT_COMMANDS = [
  { mode: 'single', title: '切换为单屏布局', english: 'Single Pane', keywords: ['layout', 'single', 'pane', 'buju', '单屏', '单栏'] },
  { mode: 'split-cols-2', title: '切换为左右双分屏', english: 'Split Columns', keywords: ['layout', 'split', 'cols', 'vertical', 'fenping', '左右分屏', '双栏'] },
  { mode: 'split-rows-2', title: '切换为上下双分屏', english: 'Split Rows', keywords: ['layout', 'split', 'rows', 'horizontal', 'fenping', '上下分屏'] },
  { mode: 'split-main-left-3', title: '切换为左主右双三分屏', english: 'Split Three Panes', keywords: ['layout', 'split', 'three', '3', 'fenping', '三分屏'] },
  { mode: 'grid-2x2', title: '切换为四宫格分屏', english: 'Split Grid 2x2', keywords: ['layout', 'grid', '2x2', '4', 'fenping', '四分屏', '四宫格'] },
];

function formatReviewDefault(pref) {
  if (!pref?.provider) return '';
  const parts = [PROVIDER_LABELS[pref.provider] || pref.provider];
  if (pref.model) parts.push(pref.model);
  if (pref.effort) parts.push(pref.effort);
  return '默认: ' + parts.join(' · ');
}

export function buildWorkspaceCommands({
  state,
  sessionController,
  reviewController,
  reviewFeedbackController,
  reviewDeletionController,
  paneController,
  workspaceController,
  terminalController,
  settingsController,
  updateController,
  quotaController,
  searchInput,
}) {
  const commands = [];
  const ctx = sessionController?.getActiveSessionContext?.() || null;
  const activeSession = ctx?.session || null;
  const activeDir = activeSession?.dir || '';

  if (ctx && activeSession) {
    const name = activeSession.name || activeSession.id;
    const withVerifiedSession = (action) => () => {
      if (typeof sessionController?.verifySessionContext === 'function' && !sessionController.verifySessionContext(ctx)) {
        return;
      }
      return action();
    };
    if (ctx.canReview) {
      const saved = reviewController?.getDefault?.(activeSession.provider);
      const defaultSummary = formatReviewDefault(saved);
      commands.push({
        id: 'session.review',
        group: '当前会话',
        title: '发起审核…',
        english: 'Start Review',
        detail: [name, defaultSummary].filter(Boolean).join(' — '),
        keywords: ['review', 'audit', 'sh', 'shenhe', '审核', '审查', activeSession.provider || ''],
        run: withVerifiedSession(() => reviewController?.open?.(activeSession)),
      });

      const reusable = reviewController?.reusableReviewsFor?.(activeSession) || [];
      if (reusable.length > 0) {
        commands.push({
          id: 'session.review-continue',
          group: '当前会话',
          title: '继续已有审核…',
          english: 'Continue Review',
          detail: `${name} · ${reusable.length} 个可复用审核会话`,
          keywords: ['review', 'continue', 'reuse', 'fushen', '复审', '继续审核', '复用审核'],
          run: withVerifiedSession(() => reviewController?.open?.(activeSession, { mode: 'reuse' })),
        });
      }
    }

    if (ctx.canReviewFeedback) {
      commands.push({
        id: 'session.review-feedback',
        group: '当前会话',
        title: '审核结果与反馈…',
        english: 'Review Feedback',
        detail: name,
        keywords: ['review', 'feedback', 'report', 'fankui', '审核报告', '反馈', '回传'],
        run: withVerifiedSession(() => reviewFeedbackController?.open?.(activeSession)),
      });
    }

    if (ctx.parentSession) {
      commands.push({
        id: 'session.review-parent',
        group: '当前会话',
        title: '回到原会话',
        english: 'Jump to Parent',
        detail: ctx.parentSession.name || ctx.parentSession.id,
        keywords: ['parent', 'origin', 'source', '原会话', '返回', '跳转'],
        run: withVerifiedSession(() => sessionController?.openFromList?.(ctx.parentSession)),
      });
    }

    if (ctx.canSyncAntigravity) {
      commands.push({
        id: 'session.sync-ag',
        group: '当前会话',
        title: '同步 Antigravity 原生会话',
        english: 'Sync Antigravity',
        detail: name,
        keywords: ['sync', 'antigravity', 'ag', 'tongbu', '同步'],
        run: withVerifiedSession(() => sessionController?.syncAntigravitySession?.(activeSession)),
      });
    }

    if (ctx.canRename) {
      commands.push({
        id: 'session.rename',
        group: '当前会话',
        title: '重命名当前会话…',
        english: 'Rename Session',
        detail: name,
        keywords: ['rename', 'title', 'chongmingming', '改名', '重命名'],
        run: withVerifiedSession(() => sessionController?.renameSession?.(activeSession)),
      });
    }

    if (ctx.exited && ctx.terminal) {
      commands.push({
        id: 'session.reopen',
        group: '当前会话',
        title: '重新打开当前终端',
        english: 'Reopen Terminal',
        detail: name,
        keywords: ['reopen', 'restart', 'resume', '重启', '恢复'],
        run: withVerifiedSession(() => sessionController?.reopenSession?.(ctx.terminal)),
      });
    } else if (ctx.terminal) {
      commands.push({
        id: 'session.close',
        group: '当前会话',
        title: '关闭当前终端',
        english: 'Close Terminal',
        detail: name,
        keywords: ['close', 'kill', 'exit', 'guanbi', '关闭终端'],
        run: withVerifiedSession(() => sessionController?.closeRealSession?.(activeSession.id)),
      });
    }

    if (ctx.canArchive) {
      commands.push({
        id: 'session.archive',
        group: '当前会话',
        title: '归档当前会话…',
        english: 'Archive Session',
        detail: name,
        danger: true,
        keywords: ['archive', 'hide', 'guidang', '归档', '隐藏'],
        run: withVerifiedSession(() => sessionController?.archiveSession?.(activeSession)),
      });
    }

    if (ctx.canDeleteReview) {
      commands.push({
        id: 'session.delete-review',
        group: '当前会话',
        title: '原生删除审核会话…',
        english: 'Delete Review',
        detail: name,
        danger: true,
        keywords: ['delete', 'remove', 'review', 'shanchu', '删除审核'],
        run: withVerifiedSession(() => reviewDeletionController?.open?.(activeSession)),
      });
    }
  }

  if (activeDir) {
    const dirLabel = leafOf(activeDir);
    const providers = sessionController?.getProviders?.() || [];
    for (const provider of providers) {
      if (!provider?.id || !provider?.name) continue;
      commands.push({
        id: 'project.new.' + provider.id,
        group: '当前项目',
        title: `新建 ${provider.name} 会话`,
        english: `New ${provider.name} Session`,
        detail: `${dirLabel} · ${activeDir}`,
        keywords: ['new', 'session', 'start', provider.id, provider.name, 'xinjian', '新建', '开会话'],
        run: () => sessionController?.startNew?.(activeDir, provider.id),
      });
    }
    commands.push({
      id: 'project.open-folder',
      group: '当前项目',
      title: '打开当前项目文件夹',
      english: 'Open Project Folder',
      detail: activeDir,
      keywords: ['folder', 'explorer', 'dir', 'open', '目录', '文件夹', '资源管理器'],
      run: () => sessionController?.openFolder?.({ dir: activeDir }),
    });
  }

  const sidebarCollapsed = workspaceController?.isSidebarCollapsed?.() ?? Boolean(state?.sidebarCollapsed);
  commands.push(
    {
      id: 'nav.search',
      group: '导航',
      title: '搜索会话与项目',
      english: 'Search Sessions',
      shortcut: 'Ctrl+Shift+K',
      keywords: ['search', 'find', 'filter', 'sousuo', '搜索', '查找'],
      run: () => {
        workspaceController?.setSidebarCollapsed?.(false);
        searchInput?.focus?.();
        searchInput?.select?.();
      },
    },
    {
      id: 'view.toggle-sidebar',
      group: '视图',
      title: sidebarCollapsed ? '展开侧栏' : '收起侧栏',
      english: sidebarCollapsed ? 'Show Sidebar' : 'Hide Sidebar',
      detail: sidebarCollapsed ? '当前侧栏已收起' : '当前侧栏已展开',
      shortcut: 'Ctrl+Shift+B',
      keywords: ['sidebar', 'panel', 'toggle', 'celan', '侧栏', '折叠', '展开'],
      run: () => workspaceController?.toggleSidebar?.(),
    },
    {
      id: 'nav.refresh',
      group: '导航',
      title: '刷新会话列表',
      english: 'Refresh Sessions',
      keywords: ['refresh', 'reload', 'sessions', 'shuaxin', '刷新', '重新加载'],
      run: () => sessionController?.loadSessions?.({ fresh: true }),
    },
    {
      id: 'nav.archive',
      group: '导航',
      title: '打开归档会话…',
      english: 'Open Archive',
      keywords: ['archive', 'hidden', 'restore', 'guidang', '归档', '恢复'],
      run: () => sessionController?.openArchive?.({ returnFocus: true }),
    },
    {
      id: 'project.add',
      group: '导航',
      title: '导入项目文件夹…',
      english: 'Add Project',
      keywords: ['import', 'add', 'project', 'folder', 'daoru', '添加项目', '导入'],
      run: () => sessionController?.addProject?.(),
    },
  );

  for (const item of LAYOUT_COMMANDS) {
    commands.push({
      id: 'layout.' + item.mode,
      group: '分屏布局',
      title: item.title,
      english: item.english,
      detail: state?.layoutMode === item.mode ? '当前布局' : '',
      keywords: item.keywords,
      run: () => paneController?.setLayout?.(item.mode),
    });
  }

  const visiblePanes = paneController?.getVisiblePaneIds?.() || [];
  if (visiblePanes.length > 1) {
    visiblePanes.forEach((paneId, index) => {
      const pane = state?.panes?.find((entry) => entry.id === paneId);
      const terminal = pane?.token ? state?.terminals?.get?.(pane.token) : null;
      commands.push({
        id: 'pane.focus.' + (index + 1),
        group: '分屏布局',
        title: `聚焦窗格 ${index + 1}`,
        english: `Focus Pane ${index + 1}`,
        detail: terminal ? (terminal.labelText || terminal.name || pane.token) : '空窗格',
        shortcut: 'Alt+' + (index + 1),
        keywords: ['pane', 'focus', 'window', String(index + 1), '窗格', '聚焦', '切屏'],
        run: () => paneController?.focusPane?.(paneId, { focus: true }),
      });
    });
  }

  const focusedPane = state?.panes?.find((entry) => entry.id === state?.focusedPaneId);
  if (focusedPane?.token) {
    commands.push({
      id: 'pane.clear',
      group: '分屏布局',
      title: '从当前窗格移出会话',
      english: 'Clear Pane',
      detail: '终端保持打开，仅移出当前分屏槽位',
      keywords: ['pane', 'clear', 'remove', 'unmount', '移出', '清屏', '窗格'],
      run: () => paneController?.clearPane?.(focusedPane.id),
    });
  }

  const currentFontSize = terminalController?.getFontSize?.() ?? DEFAULT_TERMINAL_FONT_SIZE;
  commands.push(
    {
      id: 'ui.toggle-theme',
      group: '界面',
      title: state?.uiTheme === 'dark' ? '切换为浅色主题' : '切换为深色主题',
      english: state?.uiTheme === 'dark' ? 'Light Theme' : 'Dark Theme',
      detail: state?.uiTheme === 'dark' ? '当前深色主题' : '当前浅色主题',
      keywords: ['theme', 'dark', 'light', 'toggle', 'zhuti', '主题', '深色', '浅色', '日间', '夜间'],
      run: () => settingsController?.toggleTheme?.(),
    },
    {
      id: 'quota.refresh',
      group: '工具',
      title: '刷新账户额度',
      english: 'Refresh Quota',
      keywords: ['quota', 'limit', 'usage', 'edu', '额度', '用量', '配额'],
      run: () => quotaController?.refresh?.(true),
    },
    {
      id: 'terminal.font-increase',
      group: '终端',
      title: '放大终端字号',
      english: 'Increase Font Size',
      detail: `当前 ${currentFontSize} px`,
      shortcut: 'Ctrl+=',
      keywords: ['font', 'zoom', 'bigger', 'size', 'zihao', '放大', '字号'],
      run: () => terminalController?.applyFontSize?.(currentFontSize + TERMINAL_FONT_SIZE_STEP),
    },
    {
      id: 'terminal.font-decrease',
      group: '终端',
      title: '缩小终端字号',
      english: 'Decrease Font Size',
      detail: `当前 ${currentFontSize} px`,
      shortcut: 'Ctrl+-',
      keywords: ['font', 'zoom', 'smaller', 'size', 'zihao', '缩小', '字号'],
      run: () => terminalController?.applyFontSize?.(currentFontSize - TERMINAL_FONT_SIZE_STEP),
    },
    {
      id: 'terminal.font-reset',
      group: '终端',
      title: '恢复默认终端字号',
      english: 'Reset Font Size',
      detail: `默认 ${DEFAULT_TERMINAL_FONT_SIZE} px`,
      shortcut: 'Ctrl+0',
      keywords: ['font', 'reset', 'default', 'size', 'zihao', '重置', '默认字号'],
      run: () => terminalController?.applyFontSize?.(DEFAULT_TERMINAL_FONT_SIZE),
    },
    {
      id: 'app.settings',
      group: '应用',
      title: '打开设置…',
      english: 'Open Settings',
      shortcut: 'Ctrl+,',
      keywords: ['settings', 'preferences', 'config', 'shezhi', '设置', '偏好'],
      run: () => settingsController?.open?.(),
    },
    {
      id: 'app.check-update',
      group: '应用',
      title: '检查应用更新…',
      english: 'Check for Updates',
      keywords: ['update', 'upgrade', 'version', 'gengxin', '检查更新', '升级'],
      run: () => {
        settingsController?.open?.('update');
        return updateController?.check?.();
      },
    },
  );

  return commands;
}

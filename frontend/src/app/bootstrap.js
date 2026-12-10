import { resolveLiveSessionToken } from '../sessions/identity.js';
import { createAppState } from '../state/app-state.js';
import { createTermOptions, THEMES } from '../themes/catalog.js';
import { createAgentController } from '../agents/controller.js';
import { createTerminalController } from '../terminal/controller.js';
import { createSessionController } from '../sessions/controller.js';
import { createSettingsController } from '../settings/controller.js';
import { createPreferenceStorage } from '../settings/storage.js';
import { createUpdateController } from '../updates/controller.js';
import { createUsageController } from '../usage/controller.js';
import { createUsageView } from '../usage/view.js';
import { clampProgress } from '../utils.js';
import { createPaneController } from '../panes/controller.js';
import { createWorkspaceController } from '../workspace/controller.js';
import { createQuotaController } from '../quota/controller.js';
import { createQuotaView } from '../quota/view.js';
import { createCompletionController } from '../notifications/controller.js';
import { createReviewController } from '../reviews/controller.js';
import { createReviewDeletionController } from '../reviews/deletion.js';
import { createReviewFeedbackController } from '../reviews/feedback.js';
import { createFileInstructionController } from '../sessions/file-instructions.js';

const REQUIRED_IDS = [
  'terminal', 'status-bar', 'status-message', 'project-bar', 'btn-add-project',
  'session-list', 'hidden-panel', 'hidden-count', 'provider-filters',
  'btn-hidden', 'btn-eye', 'btn-settings', 'update-notice', 'settings-menu', 'settings-dialog',
  'settings-close', 'settings-nav', 'settings-tab-appearance',
  'settings-tab-terminal', 'settings-tab-notifications', 'settings-tab-update', 'settings-content',
  'settings-panel-appearance', 'settings-panel-terminal', 'settings-panel-notifications', 'settings-panel-update',
  'settings-version',
  'app', 'sidebar', 'sidebar-divider', 'workspace-toolbar', 'workspace-project',
  'workspace-directory', 'workspace-summary', 'btn-sidebar-toggle', 'account-quota',
  'session-search', 'btn-opened-only', 'archive-overlay', 'archive-dialog', 'archive-search', 'btn-close-archive',
];

function requiredElement(documentRef, id) {
  const element = documentRef.getElementById(id);
  if (!element) throw new Error('Missing required DOM element: #' + id);
  return element;
}

export function createApplication(deps) {
  const {
    documentRef,
    windowRef,
    runtime,
    backend,
    TerminalCtor,
    FitAddonCtor,
    themes = THEMES,
    createState = createAppState,
    createTermOptionsFn = createTermOptions,
    controllerFactories = {},
    onError,
  } = deps;
  const createAgent = controllerFactories.agent || createAgentController;
  const createTerminal = controllerFactories.terminal || createTerminalController;
  const createSession = controllerFactories.session || createSessionController;
  const createSettings = controllerFactories.settings || createSettingsController;
  const createPanes = controllerFactories.panes || createPaneController;
  const createUpdate = controllerFactories.update || createUpdateController;
  const createUsage = controllerFactories.usage || createUsageController;
  const nodes = Object.fromEntries(REQUIRED_IDS.map((id) => [id, requiredElement(documentRef, id)]));
  const state = createState();
  let agentController;
  const completionController = createCompletionController({ state, documentRef, windowRef,
    SetTaskbarStatus: backend.SetTaskbarStatus,
    SetNotificationAttention: backend.SetNotificationAttention,
    getAttention: () => agentController?.hasTaskbarAttention?.() ?? false,
    onRead: () => agentController.renderUnreadMarks() });
  const termOptions = createTermOptionsFn();
  let workspaceController;
  const setStatus = (message, className) => {
    if (workspaceController) return workspaceController.setStatus(message, className);
    nodes['status-message'].textContent = String(message);
    nodes['status-message'].className = className || '';
  };
  const el = (tag, className, text) => {
    const element = documentRef.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const preferences = createPreferenceStorage({
    backend,
    onError: (error) => setStatus('保存或读取应用设置失败: ' + error, 'warn'),
  });
  let sessionController;
  let paneController;
  let usageController;
  let usageView;
  let quotaController;
  const reviewController = createReviewController({state, backend, documentRef, el, setStatus,
    workspaceRoot: nodes.app,
    onStarted: rec => sessionController.openReviewSession(rec),
    onResumeReview: session => sessionController.openFromList(session, {show: false, focus: false}),
    onContinueReview: (session, preset) => fileInstructionController.open(session, preset),
    onChange: () => sessionController?.refreshSessionVisibility?.()});
  const reviewDeletionController = createReviewDeletionController({state,backend,documentRef,el,setStatus,workspaceRoot:nodes.app,
    onDeleted: result => sessionController?.forgetDeletedReview?.(result),
    onChange: async () => {await reviewController.load();await sessionController?.loadSessions?.({quiet:true});}});
  const reviewFeedbackController = createReviewFeedbackController({state,backend,documentRef,el,setStatus,workspaceRoot:nodes.app,
    onFileFeedback: ({session,file,instruction,message}) => fileInstructionController.open(session,{file,instruction,message}),
    onFocusParent: id => {
      const token = resolveLiveSessionToken(state, id);
      if (token) paneController?.showSession(token);
    },
    onOpenParent: session => sessionController.openFromList(session)});
  const fileInstructionController = createFileInstructionController({state,backend,documentRef,el,setStatus,workspaceRoot:nodes.app,
    writeClipboard: text => runtime.ClipboardSetText(text),
    onFocusTarget: (id, runtimeToken) => {
      const token = resolveLiveSessionToken(state, id, runtimeToken);
      if (token) paneController?.showSession(token);
    }});
  workspaceController = createWorkspaceController({ state, nodes, storage: preferences, documentRef,
    classifyAgent: id => agentController?.classifyAgent(id) || 'idle',
    onResize: () => paneController?.resizeVisible?.() });
  agentController = createAgent({
    state,
    GetAgents: backend.GetAgents,
    DebugLog: backend.DebugLog,
    NotifyBeep: backend.NotifyBeep,
    setStatus,
    listRoot: nodes['session-list'],
    documentRef,
    refreshFoldState: () => sessionController?.refreshFoldState(),
    onAgents: (list) => {
      sessionController?.handleAgentIdentities?.(list);
      reviewController.refreshReuse();
    },
    onTaskCompleted: completionController.complete,
    onUnreadChange: () => {
      completionController.sync();
      sessionController?.refreshFoldState();
      workspaceController.refreshContext();
      paneController?.view?.updateStatuses?.(state, id => agentController.classifyAgent?.(id) || 'idle');
    },
  });
  function syncActiveSession(token) {
    completionController.activate(token);
    usageController?.onActivate(token);
    sessionController?.syncActiveHighlight();
    agentController.renderUnreadMarks();
    workspaceController.refreshContext();
    quotaController?.sync();
  }
  const terminalController = createTerminal({
    state,
    backend: { TermWrite: backend.TermWrite, TermResize: backend.TermResize, TermKill: backend.TermKill,
      ReferenceCodexSession: backend.ReferenceCodexSession, OpenTerminalPath: backend.OpenTerminalPath },
    TerminalCtor,
    FitAddonCtor,
    termOptions,
    themes,
    setStatus,
    layoutManaged: true,
    hostFactory: () => documentRef.createElement('div'),
    appendHost: (host) => nodes.terminal.appendChild(host),
    documentRef,
    readClipboard: () => runtime.ClipboardGetText(),
    writeClipboard: (text) => runtime.ClipboardSetText(text),
    requestFrame: typeof windowRef?.requestAnimationFrame === 'function'
      ? (callback) => windowRef.requestAnimationFrame(callback)
      : undefined,
    storageRef: preferences,
    onActivate: token => syncActiveSession(token ?? state.activeToken),
    onBeforeClose: completionController.dismiss,
    onExit: (token) => {
      completionController.sync();
      sessionController?.handleTerminalExit(token);
      reviewController.refreshReuse();
      paneController?.handleTerminalExit(token);
      sessionController?.refreshSessionVisibility?.();
      workspaceController.refreshContext();
      quotaController?.sync();
    },
    onDispose: (token) => {
      completionController.dismiss(token);
      paneController?.removeSession(token);
      usageController?.removeToken?.(token);
      sessionController?.refreshSessionVisibility?.();
      workspaceController.refreshContext();
      quotaController?.sync();
    },
  });
  paneController = createPanes({
    state,
    terminalController,
    terminalRoot: nodes.terminal,
    statusBar: nodes['workspace-toolbar'],
    documentRef,
    storageRef: preferences,
    el,
    setStatus,
    onFocus: syncActiveSession,
    onChange: () => {
      paneController?.view?.updateStatuses?.(state, id => agentController.classifyAgent?.(id) || 'idle');
      usageView?.render(state);
      void usageController?.refreshVisible?.({ force: false });
      workspaceController.refreshContext();
      quotaController?.sync();
    },
  });
  usageView = createUsageView({
    surfaces: paneController.view.paneSurfaces(),
    documentRef,
    windowRef,
  });
  usageController = createUsage({
    state,
    GetUsageSummary: backend.GetUsageSummary,
    view: usageView,
    surfaces: paneController.view.paneSurfaces(),
    getVisibleAssignments: () => {
      const visible = new Set(paneController?.getVisiblePaneIds?.() || []);
      return state.panes.filter((pane) => visible.has(pane.id) && pane.token);
    },
    render: (nextState) => {
      usageView.render(nextState);
      sessionController?.refreshUsageLabels();
    },
  });
  usageView.render(state);
  const quotaView = createQuotaView({ root: nodes['account-quota'], documentRef,
    onRefresh: () => quotaController?.refresh(true),
    onSourceChange: (source) => quotaController?.setSource(source),
    onViewResetCredits: () => quotaController?.viewResetCredits(),
    onConsume: (token, creditId) => quotaController?.consumeResetCredit(token, creditId) });
  quotaController = createQuotaController({ state, view: quotaView, storage: preferences, GetAccountQuota: backend.GetAccountQuota,
    GetCodexResetCredits: backend.GetCodexResetCredits, ConsumeCodexResetCredit: backend.ConsumeCodexResetCredit });
  sessionController = createSession({
    state,
    backend: {
      ListSessions: backend.ListSessions,
      ListHiddenSessions: backend.ListHiddenSessions,
      ListSessionsForProviders: backend.ListSessionsForProviders,
      RefreshSessionsForProviders: backend.RefreshSessionsForProviders,
      ListHiddenSessionsForProviders: backend.ListHiddenSessionsForProviders,
      RenameSession: backend.RenameSession,
      DeleteSession: backend.DeleteSession,
      UnhideSession: backend.UnhideSession,
      AdoptSession: backend.AdoptSession,
      StartSession: backend.StartSession,
      StartNew: backend.StartNew,
      StartNewAgent: backend.StartNewAgent,
      ListAgentProviders: backend.ListAgentProviders,
      OpenFolder: backend.OpenFolder,
      GetOpenSessions: backend.GetOpenSessions,
      GetOpenSessionRefs: backend.GetOpenSessionRefs,
      BeginSessionRestore: backend.BeginSessionRestore,
      RestoreSession: backend.RestoreSession,
      EndSessionRestore: backend.EndSessionRestore,
      ListProjects: backend.ListProjects,
      ListProjectFavorites: backend.ListProjectFavorites,
      SetProjectFavorite: backend.SetProjectFavorite,
      ChooseProjectDir: backend.ChooseProjectDir,
      AddProject: backend.AddProject,
      DeleteProject: backend.DeleteProject,
    },
    terminalController,
    paneController,
    agentController,
    listRoot: nodes['session-list'],
    filterRoot: nodes['provider-filters'],
    historyNotice: documentRef.getElementById('history-notice'),
    storageRef: preferences,
    addProjectButton: nodes['btn-add-project'],
    hiddenPanel: nodes['hidden-panel'],
    hiddenCount: nodes['hidden-count'],
    hiddenButton: nodes['btn-hidden'],
    searchInput: nodes['session-search'],
    openedButton: nodes['btn-opened-only'],
    archiveOverlay: nodes['archive-overlay'],
    archiveDialog: nodes['archive-dialog'],
    archiveSearch: nodes['archive-search'],
    archiveClose: nodes['btn-close-archive'],
    workspaceRoot: nodes.app,
    eyeButton: nodes['btn-eye'],
    documentRef,
    windowRef,
    el,
    setStatus,
    onProjects: usageController.prefetchProjects,
    onVisibilityChange: workspaceController.refreshContext,
    onReview: reviewController.open,
    onReviewFeedback: reviewFeedbackController.open,
    onDeleteReview: reviewDeletionController.open,
    loadReviews: reviewController.load,
    onPair: (pendingItem) => {
      completionController.activate(pendingItem.token);
      usageController.refreshToken?.(pendingItem.token, { force: true });
      quotaController.sync();
      if (state.reviewSessions.some(rec => rec.runtimeToken === pendingItem.token)) void reviewController.load();
    },
  });
  const updateController = createUpdate({
    backend: { CheckForUpdate: backend.CheckForUpdate, UpdateToLatest: backend.UpdateToLatest },
    el,
    setStatus,
    showToast: (message) => agentController.showToast(message),
    clampProgress,
    noticeNode: nodes['update-notice'],
    storage: preferences,
  });
  const settingsController = createSettings({
    state,
    backend: {
      GetShell: backend.GetShell,
      ShellInstalled: backend.ShellInstalled,
      SetShell: backend.SetShell,
      GetVersion: backend.GetVersion,
      GetNotificationConfig: backend.GetNotificationConfig,
      SetNotificationConfig: backend.SetNotificationConfig,
      GetNotificationStatus: backend.GetNotificationStatus,
      TestNotification: backend.TestNotification,
    },
    terminalController,
    onNotificationSaved: () => completionController.sync(true),
    themes,
    settingsButton: nodes['btn-settings'],
    themeButton: documentRef.getElementById('btn-theme-toggle'),
    settingsMenu: nodes['settings-menu'],
    settingsDialog: nodes['settings-dialog'],
    settingsClose: nodes['settings-close'],
    settingsNav: nodes['settings-nav'],
    settingsVersion: nodes['settings-version'],
    categoryButtons: [
      nodes['settings-tab-appearance'],
      nodes['settings-tab-terminal'],
      nodes['settings-tab-notifications'],
      nodes['settings-tab-update'],
    ],
    panels: {
      appearance: nodes['settings-panel-appearance'],
      terminal: nodes['settings-panel-terminal'],
      notifications: nodes['settings-panel-notifications'],
      update: nodes['settings-panel-update'],
    },
    documentRef,
    windowRef,
    storage: preferences,
    el,
    setStatus,
    updateController,
  });

  const controllers = { agent: agentController, terminal: terminalController, panes: paneController, session: sessionController,
    settings: settingsController, update: updateController, usage: usageController, workspace: workspaceController, quota: quotaController,
    completion: completionController, review: reviewController, reviewDeletion: reviewDeletionController, reviewFeedback: reviewFeedbackController, fileInstruction: fileInstructionController };
  const subscriptions = [];
  let resizeHandler = null;
  let started = false;
  let generation = 0;
  let readyPromise = null;

  function reportError(error) {
    onError?.(error);
    if (!onError) setStatus('初始化失败: ' + ((error && error.message) || error), 'warn');
  }

  function initialize(controller) {
    try {
      return Promise.resolve(controller.initialize()).catch((error) => {
        reportError(error);
        return null;
      });
    } catch (error) {
      reportError(error);
      return Promise.resolve(null);
    }
  }

  function subscribe(name, handler) {
    const cancel = runtime.EventsOn(name, handler);
    subscriptions.push({ name, cancel });
  }

  function start() {
    if (started) return readyPromise;
    started = true;
    const startupGeneration = ++generation;
    const current = () => started && generation === startupGeneration;
    nodes.terminal.inert = true;
    resizeHandler = () => {
      if (typeof paneController.resizeVisible === 'function') paneController.resizeVisible();
      else terminalController.resizeActive();
    };
    windowRef.addEventListener('resize', resizeHandler);
    subscribe('agents:update', list => {
      if (current()) agentController.applyAgents(list);
    });
    subscribe('quota:changed', event => {
      if (current()) quotaController.observeQuotaEvent(event);
    });
    subscribe('usage:changed', events => {
      if (current() && Array.isArray(events)) return usageController.observeUsageChanged(events);
    });
    subscribe('delivery:changed', event => {
      if (current() && event && typeof event === 'object' && !Array.isArray(event)) {
        return Promise.all([reviewFeedbackController.observeDeliveryChanged(event), fileInstructionController.observeDeliveryChanged(event)]);
      }
    });
    subscribe('sessions:history-changed', ids => {
      if (current() && Array.isArray(ids)) return sessionController.requestHistoryRefresh(ids).catch(() => {});
    });
    subscribe('term:data', (token, b64) => terminalController.handleData(token, b64));
    subscribe('term:exit', (token) => terminalController.handleExit(token));
    subscribe('update:state', (phase) => updateController.handleState(phase));
    subscribe('update:progress', (progress) => updateController.handleProgress(progress));
    readyPromise = preferences.initialize().then(async () => {
      if (!current()) return;
      workspaceController.initialize();
      workspaceController.start();
      completionController.start();
      agentController.start();
      paneController.start();
      usageController.start();
      quotaController.start();
      sessionController.start();
      settingsController.start();
      updateController.start?.();
      await initialize(paneController);
      if (!current()) return;
      await initialize(settingsController);
      if (!current()) return;
      // Local layout and themes are ready. Native history may take seconds;
      // keep the workspace usable while restoration continues in background.
      nodes.terminal.inert = false;
      await initialize(sessionController);
    });
    return readyPromise;
  }

  function stop() {
    if (!started) return;
    started = false;
    generation += 1;
    nodes.terminal.inert = false;
    if (resizeHandler) windowRef.removeEventListener?.('resize', resizeHandler);
    resizeHandler = null;
    while (subscriptions.length) {
      const { name, cancel } = subscriptions.pop();
      if (typeof cancel === 'function') cancel();
      else runtime.EventsOff?.(name);
    }
    settingsController.stop();
    reviewController.stop();
    reviewDeletionController.stop();
    reviewFeedbackController.stop();
    fileInstructionController.stop();
    completionController.stop();
    quotaController.stop();
    workspaceController.stop();
    updateController.stop?.();
    terminalController.closePathMenu?.();
    sessionController.stop();
    paneController.stop();
    usageController.stop();
    agentController.stop();
    readyPromise = null;
  }

  return {
    controllers,
    flushPreferences: preferences.flush,
    get ready() { return readyPromise; },
    start,
    state,
    stop,
  };
}

import {createEventBus} from './events.js';
import { buildWorkspaceCommands } from './commands.js';
import { createDevCssReloader } from './dev-css-reload.js';
import { registerModalDismissal } from '../ui/modal.js';
import { createCommandPalette } from '../ui/command-palette.js';
import { resolveLiveSessionToken } from '../sessions/identity.js';
import { createAppState } from '../state/app-state.js';
import { createTermOptions, THEMES } from '../themes/catalog.js';
import { createAgentController } from '../agents/controller.js';
import { playReviewReturn, updateReviewConnections, disposeReviewConnections } from '../reviews/flow.js';
import { syncSessionInlineMetadata, disposeSessionInlineMetadata } from '../sessions/inline-meta.js';
import { DEFAULT_TERMINAL_FONT_SIZE, TERMINAL_FONT_SIZE_STEP } from '../terminal/options.js';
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
  'window-controls', 'btn-window-minimize', 'btn-window-maximize', 'btn-window-close',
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
  const bus = createEventBus({onError: reportError});
  let constructed = false, busSubscribed = false, started = false, generation = 0;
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
  let quotaController;
  const reviewController = createReviewController({state, backend, documentRef, el, setStatus,
    workspaceRoot: nodes.app,
    onStarted: rec => sessionController.openReviewSession(rec),
    onResumeReview: session => sessionController.openFromList(session, {show: false, focus: false}),
    onContinueReview: (session, preset) => fileInstructionController.open(session, preset),
    onChange: () => emitChange('reviews:changed')});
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
  workspaceController = createWorkspaceController({ state, nodes, storage: preferences, documentRef, runtime,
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
    onAgents: list => emitChange('agents:updated', list),
    onTaskCompleted: completionController.complete,
    onUnreadChange: () => emitChange('unread:changed'),
    onToastSelect: (id) => {
      if (nodes.app.inert || settingsController?.isOpen?.()) return;
      const token = resolveLiveSessionToken(state, id);
      if (token) paneController?.showSession?.(token, { focus: true });
    },
  });
  const terminalController = createTerminal({
    state,
    backend: { TermWrite: backend.TermWrite, TermResize: backend.TermResize, TermKill: backend.TermKill,
      ExportSessionReference: backend.ExportSessionReference, OpenTerminalPath: backend.OpenTerminalPath },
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
    onActivate: token => emitChange('terminal:activated', token ?? state.activeToken),
    onBeforeClose: completionController.dismiss,
    onExit: token => emitChange('terminal:exited', token),
    onReopen: session => sessionController?.reopenSession?.(session),
    onDispose: token => emitChange('terminal:disposed', token),
    onShortcut: event => handleWorkspaceShortcut(event),
    workspaceRoot: nodes.app,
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
    onFocus: token => emitChange('terminal:activated', token),
    onChange: () => emitChange('pane:changed'),
  });
  const usageView = createUsageView({
    surfaces: paneController.view.paneSurfaces(),
    documentRef,
    windowRef,
  });
  const usageController = createUsage({
    state,
    GetUsageSummary: backend.GetUsageSummary,
    view: usageView,
    surfaces: paneController.view.paneSurfaces(),
    getVisibleAssignments: () => {
      const visible = new Set(paneController?.getVisiblePaneIds?.() || []);
      return state.panes.filter((pane) => visible.has(pane.id) && pane.token);
    },
    render: nextState => emitChange('usage:rendered', nextState),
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
    onPair: pendingItem => emitChange('session:paired', pendingItem),
  });
  const updateController = createUpdate({
    backend: { CheckForUpdate: backend.CheckForUpdate, UpdateToLatest: backend.UpdateToLatest },
    el,
    setStatus,
    showToast: (message) => agentController.showToast(message),
    clampProgress,
    noticeNode: nodes['update-notice'],
    onNoticeClick: () => settingsController?.open?.('update'),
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
    workspaceRoot: nodes.app,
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

  const commandPalette = createCommandPalette({
    documentRef,
    el,
    workspaceRoot: nodes.app,
    setStatus,
    getCommands: () => buildWorkspaceCommands({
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
      searchInput: nodes['session-search'],
    }),
  });
  const devCssReloader = createDevCssReloader({
    documentRef,
    onApplied: () => {
      if (!started) return;
      syncSessionInlineMetadata(nodes['session-list'], {
        onLayoutChange: () => updateReviewConnections(nodes['session-list']),
      });
      updateReviewConnections(nodes['session-list']);
      workspaceController.onWindowResize?.();
      if (typeof paneController.resizeVisible === 'function') paneController.resizeVisible();
      else terminalController.resizeActive?.();
    },
  });

  const controllers = { agent: agentController, terminal: terminalController, panes: paneController, session: sessionController,
    settings: settingsController, update: updateController, usage: usageController, workspace: workspaceController, quota: quotaController,
    completion: completionController, review: reviewController, reviewDeletion: reviewDeletionController, reviewFeedback: reviewFeedbackController,
    fileInstruction: fileInstructionController, commandPalette };
  const subscriptions = [];
  let resizeHandler = null;
  let keydownHandler = null;
  let unregisterModalDismissal = null;
  let readyPromise = null;
  let devReloading = false;
  constructed = true;

  async function handleDevReload() {
    if (!started || devReloading) return;
    devReloading = true;
    const reloadGeneration = generation;
    devCssReloader.stop();
    try {
      await preferences.flush?.();
    } catch {
      // Preference flush failure must not block a requested dev reload.
    }
    if (!started || generation !== reloadGeneration) {
      devReloading = false;
      return;
    }
    windowRef?.location?.reload?.();
  }

  function dismissTransientMenus() {
    sessionController?.dismissTransientMenus?.();
    terminalController?.closePathMenu?.();
    paneController?.view?.closeLayoutMenu?.();
    usageView?.close?.();
    quotaView?.close?.();
  }

  function handleWorkspaceShortcut(event) {
    if (!started || event?.defaultPrevented) return false;
    const mod = Boolean(event.ctrlKey || event.metaKey);
    const key = String(event.key || '').toLowerCase();
    const code = String(event.code || '');
    const isPaletteShortcut = (event.altKey && !mod && !event.shiftKey && (key === 'x' || code === 'KeyX'))
      || (mod && event.shiftKey && !event.altKey && (key === 'p' || code === 'KeyP'));
    if (isPaletteShortcut) {
      if (nodes.app.inert && !commandPalette.isOpen()) return false;
      event.preventDefault?.();
      event.stopPropagation?.();
      if (event.repeat) return true;
      if (!commandPalette.isOpen()) dismissTransientMenus();
      commandPalette.toggle();
      return true;
    }
    if (mod && !event.altKey && !event.shiftKey && key === ',') {
      if (nodes.app.inert && !settingsController.isOpen?.()) return false;
      event.preventDefault?.();
      event.stopPropagation?.();
      if (!settingsController.isOpen?.()) dismissTransientMenus();
      settingsController.toggle?.();
      return true;
    }
    if (nodes.app.inert || settingsController.isOpen?.() || commandPalette.isOpen()) return false;
    if (mod && event.shiftKey && !event.altKey && key === 'b') {
      event.preventDefault?.();
      event.stopPropagation?.();
      workspaceController.toggleSidebar?.();
      return true;
    }
    if (mod && event.shiftKey && !event.altKey && key === 'k') {
      event.preventDefault?.();
      event.stopPropagation?.();
      workspaceController.setSidebarCollapsed?.(false);
      nodes['session-search'].focus?.();
      nodes['session-search'].select?.();
      return true;
    }
    if (event.altKey && !mod && !event.shiftKey && ['1', '2', '3', '4'].includes(key)) {
      const paneId = 'pane-' + (Number(key) - 1);
      const visible = paneController.getVisiblePaneIds?.() || [];
      if (visible.includes(paneId)) {
        event.preventDefault?.();
        event.stopPropagation?.();
        paneController.focusPane?.(paneId, { focus: true });
        return true;
      }
      return false;
    }
    if (mod && !event.altKey && (event.key === '=' || event.key === '+' || event.key === '-' || event.key === '0')) {
      event.preventDefault?.();
      event.stopPropagation?.();
      const currentSize = terminalController.getFontSize?.() ?? DEFAULT_TERMINAL_FONT_SIZE;
      terminalController.applyFontSize?.(
        event.key === '0' ? DEFAULT_TERMINAL_FONT_SIZE : currentSize + (event.key === '-' ? -TERMINAL_FONT_SIZE_STEP : TERMINAL_FONT_SIZE_STEP),
      );
      return true;
    }
    return false;
  }

  function emitChange(topic, payload) {
    // Existing standalone callers may use callbacks before the first start.
    // Construction and stopped lifecycles must never broadcast into controllers.
    if (!constructed || (!started && generation !== 0)) return;
    registerBusSubscriptions();
    return bus.emit(topic, payload);
  }

  function registerBusSubscriptions() {
    if (busSubscribed) return;
    busSubscribed = true;
    const updateStatuses = () => paneController.view?.updateStatuses?.(state, id => agentController.classifyAgent?.(id) || 'idle');
    // Identity reconciliation must finish synchronously before applyAgents builds
    // its next state map. Keep it first, including any nested pairing broadcast.
    bus.on('agents:updated', list => sessionController.handleAgentIdentities?.(list));
    // applyAgents installs runningAgents after the synchronous pairing callbacks.
    bus.on('agents:updated', () => Promise.resolve().then(() => usageController.syncUsageIdentities?.()));
    bus.on('agents:updated', () => reviewController.refreshReuse());

    bus.on('terminal:activated', token => completionController.activate(token));
    bus.on('terminal:activated', token => usageController.onActivate(token));
    bus.on('terminal:activated', () => sessionController.syncActiveHighlight());
    bus.on('terminal:activated', () => agentController.renderUnreadMarks());
    bus.on('terminal:activated', () => workspaceController.refreshContext());
    bus.on('terminal:activated', () => quotaController.sync());

    bus.on('terminal:exited', () => completionController.sync());
    bus.on('terminal:exited', token => sessionController.handleTerminalExit(token));
    bus.on('terminal:exited', () => reviewController.refreshReuse());
    bus.on('terminal:exited', token => paneController.handleTerminalExit(token));
    bus.on('terminal:exited', () => sessionController.refreshSessionVisibility?.());
    bus.on('terminal:exited', () => workspaceController.refreshContext());
    bus.on('terminal:exited', () => quotaController.sync());

    bus.on('terminal:disposed', token => completionController.dismiss(token));
    bus.on('terminal:disposed', token => paneController.removeSession(token));
    bus.on('terminal:disposed', token => usageController.removeToken?.(token));
    bus.on('terminal:disposed', () => sessionController.refreshSessionVisibility?.());
    bus.on('terminal:disposed', () => workspaceController.refreshContext());
    bus.on('terminal:disposed', () => quotaController.sync());

    bus.on('session:paired', item => completionController.activate(item.token));
    bus.on('session:paired', item => usageController.refreshToken?.(item.token, {force: true}));
    bus.on('session:paired', () => quotaController.sync());
    bus.on('session:paired', item => {
      if (state.reviewSessions.some(rec => rec.runtimeToken === item.token)) return reviewController.load();
    });

    bus.on('unread:changed', () => completionController.sync());
    bus.on('unread:changed', () => sessionController.refreshFoldState());
    bus.on('unread:changed', () => workspaceController.refreshContext());
    bus.on('unread:changed', updateStatuses);
    bus.on('pane:changed', updateStatuses);
    bus.on('pane:changed', () => usageView.render(state));
    bus.on('pane:changed', () => usageController.refreshVisible?.({force: false}));
    bus.on('pane:changed', () => workspaceController.refreshContext());
    bus.on('pane:changed', () => quotaController.sync());
    bus.on('reviews:changed', () => sessionController.refreshSessionVisibility?.());
    bus.on('usage:rendered', nextState => usageView.render(nextState));
    bus.on('usage:rendered', () => sessionController.refreshUsageLabels());
    bus.on('usage:changed', events => usageController.observeUsageChanged(events));
    bus.on('quota:changed', event => quotaController.observeQuotaEvent(event));
    bus.on('delivery:changed', event => reviewFeedbackController.observeDeliveryChanged(event));
    bus.on('delivery:changed', event => fileInstructionController.observeDeliveryChanged(event));
    bus.on('delivery:changed', event => {
      if (playReviewReturn(nodes['session-list'], event)) return reviewController.load();
    });
  }

  function reportError(error) {
    onError?.(error);
    if (!onError) setStatus('初始化失败: ' + ((error && error.message) || error), 'warn');
  }

  function initialize(controller, current) {
    try {
      return Promise.resolve(controller.initialize()).catch((error) => {
        if (current()) reportError(error);
        return null;
      });
    } catch (error) {
      if (current()) reportError(error);
      return Promise.resolve(null);
    }
  }

  function subscribe(name, handler) {
    const epoch = generation;
    const cancel = runtime.EventsOn(name, (...args) => {
      if (started && generation === epoch) return handler(...args);
    });
    subscriptions.push({ name, cancel });
  }

  function start() {
    if (started) return readyPromise;
    started = true;
    const startupGeneration = ++generation;
    registerBusSubscriptions();
    const current = () => started && generation === startupGeneration;
    nodes.terminal.inert = true;
    workspaceController.start();
    resizeHandler = () => {
      if (!current()) return;
      workspaceController.onWindowResize();
      if (typeof paneController.resizeVisible === 'function') paneController.resizeVisible();
      else terminalController.resizeActive();
    };
    windowRef.addEventListener('resize', resizeHandler);
    unregisterModalDismissal = registerModalDismissal(nodes.app, dismissTransientMenus);
    keydownHandler = (event) => {
      if (!current()) return;
      handleWorkspaceShortcut(event);
    };
    documentRef.addEventListener?.('keydown', keydownHandler);
    subscribe('agents:update', list => agentController.applyAgents(list));
    subscribe('quota:changed', event => emitChange('quota:changed', event));
    subscribe('usage:changed', events => {
      if (Array.isArray(events)) return emitChange('usage:changed', events);
    });
    subscribe('delivery:changed', event => {
      if (event && typeof event === 'object' && !Array.isArray(event)) return emitChange('delivery:changed', event);
    });
    subscribe('sessions:history-changed', ids => {
      if (Array.isArray(ids)) return sessionController.requestHistoryRefresh(ids).catch(() => {});
    });
    subscribe('term:data', (token, b64) => terminalController.handleData(token, b64));
    subscribe('term:exit', (...args) => terminalController.handleExit(...args));
    subscribe('update:state', (phase) => updateController.handleState(phase));
    subscribe('update:progress', (progress) => updateController.handleProgress(progress));
    subscribe('dev:css-updated', (payload) => {
      if (!devReloading) devCssReloader.reload(payload);
    });
    subscribe('dev:reload', () => {
      void handleDevReload();
    });
    readyPromise = preferences.initialize().then(async () => {
      if (!current()) return;
      workspaceController.initialize();
      completionController.start();
      agentController.start();
      paneController.start();
      usageController.start();
      quotaController.start();
      sessionController.start();
      settingsController.start();
      updateController.start?.();
      await initialize(paneController, current);
      if (!current()) return;
      await initialize(settingsController, current);
      if (!current()) return;
      // Local layout and themes are ready. Native history may take seconds;
      // keep the workspace usable while restoration continues in background.
      nodes.terminal.inert = false;
      await initialize(sessionController, current);
    });
    return readyPromise;
  }

  function stop() {
    bus.clear();
    busSubscribed = false;
    if (!started) {
      if (generation === 0) generation = 1;
      return;
    }
    started = false;
    devReloading = false;
    generation += 1;
    nodes.terminal.inert = false;
    if (resizeHandler) windowRef.removeEventListener?.('resize', resizeHandler);
    resizeHandler = null;
    if (keydownHandler) documentRef.removeEventListener?.('keydown', keydownHandler);
    keydownHandler = null;
    unregisterModalDismissal?.();
    unregisterModalDismissal = null;
    while (subscriptions.length) {
      const { name, cancel } = subscriptions.pop();
      if (typeof cancel === 'function') cancel();
      else runtime.EventsOff?.(name);
    }
    commandPalette.stop();
    devCssReloader.stop();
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
    disposeReviewConnections(nodes['session-list']);
    disposeSessionInlineMetadata(nodes['session-list']);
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

// Single boundary for Wails-generated bindings. Keeping this import isolated
// lets the rest of the UI remain usable with a mock backend in tests.
export {
  ChooseInstructionFile, PrepareFileInstruction, SendFileInstruction, ListFileInstructions,
  SaveReviewFeedbackFile,
  LoadReviewState, ListReviewModels, SaveReviewRule, DeleteReviewRule, StartReviewSession, SaveReviewContinuationFile,
  GetReviewHandoff, ChooseReviewArtifact, GetReviewFeedbackView, CaptureReviewReport, QueueReviewFeedback, CancelReviewFeedback,
  GetReviewDeleteInfo, DeleteNativeReview, CheckReviewDeletion,
  ReferenceCodexSession, ExportSessionReference,
  GetAgents, GetOpenSessions, GetOpenSessionRefs, GetShell, ShellInstalled, SetShell, NotifyBeep, SetCompletionBadge, SetTaskbarStatus, SetNotificationAttention,
  DebugLog, ListSessions, ListHiddenSessions, ListSessionsForProviders, ListHiddenSessionsForProviders, RefreshSessionsForProviders, RenameSession, DeleteSession,
  UnhideSession, AdoptSession, BeginSessionRestore, RestoreSession, EndSessionRestore, StartSession, StartNew, StartNewAgent, ListAgentProviders, OpenFolder, OpenTerminalPath, TermWrite, TermResize, TermKill,
  GetVersion, GetUsageSummary, GetAccountQuota, GetCodexResetCredits, ConsumeCodexResetCredit, CheckForUpdate, UpdateToLatest,
  LoadPreferences, SetPreference,
  GetNotificationConfig, SetNotificationConfig, GetNotificationStatus, TestNotification,
  ListProjects, ListProjectFavorites, SetProjectFavorite, ChooseProjectDir, AddProject, DeleteProject,
} from '../../wailsjs/go/app/App';

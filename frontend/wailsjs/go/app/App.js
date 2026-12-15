// Wails-compatible wrapper for internal/app.App. It is committed so ordinary
// builds do not require the Wails CLI. If the CLI regenerates this file,
// review the method set and keep it aligned with src/api/backend.js.
export function GetAgents() { return window['go']['app']['App']['GetAgents'](); }
export function LoadReviewState() { return window['go']['app']['App']['LoadReviewState'](); }
export function GetReviewDeleteInfo(id) { return window['go']['app']['App']['GetReviewDeleteInfo'](id); }
export function DeleteNativeReview(id) { return window['go']['app']['App']['DeleteNativeReview'](id); }
export function CheckReviewDeletion(id) { return window['go']['app']['App']['CheckReviewDeletion'](id); }
export function ListReviewModels(provider) { return window['go']['app']['App']['ListReviewModels'](provider); }
export function SaveReviewRule(rule) { return window['go']['app']['App']['SaveReviewRule'](rule); }
export function DeleteReviewRule(id) { return window['go']['app']['App']['DeleteReviewRule'](id); }
export function StartReviewSession(request) { return window['go']['app']['App']['StartReviewSession'](request); }
export function SaveReviewContinuationFile(request) { return window['go']['app']['App']['SaveReviewContinuationFile'](request); }
export function GetReviewHandoff(key, dir) { return window['go']['app']['App']['GetReviewHandoff'](key, dir); }
export function ChooseReviewArtifact() { return window['go']['app']['App']['ChooseReviewArtifact'](); }
export function GetReviewFeedbackView(id) { return window['go']['app']['App']['GetReviewFeedbackView'](id); }
export function CaptureReviewReport(id) { return window['go']['app']['App']['CaptureReviewReport'](id); }
export function QueueReviewFeedback(request) { return window['go']['app']['App']['QueueReviewFeedback'](request); }
export function CancelReviewFeedback(id) { return window['go']['app']['App']['CancelReviewFeedback'](id); }
export function GetNotificationConfig() { return window['go']['app']['App']['GetNotificationConfig'](); }
export function SetNotificationConfig(config) { return window['go']['app']['App']['SetNotificationConfig'](config); }
export function GetNotificationStatus() { return window['go']['app']['App']['GetNotificationStatus'](); }
export function TestNotification(event) { return window['go']['app']['App']['TestNotification'](event); }
export function GetOpenSessions() { return window['go']['app']['App']['GetOpenSessions'](); }
export function GetOpenSessionRefs() { return window['go']['app']['App']['GetOpenSessionRefs'](); }
export function GetShell() { return window['go']['app']['App']['GetShell'](); }
export function ShellInstalled(name) { return window['go']['app']['App']['ShellInstalled'](name); }
export function SetShell(name) { return window['go']['app']['App']['SetShell'](name); }
export function NotifyBeep() { return window['go']['app']['App']['NotifyBeep'](); }
export function DebugLog(msg) { return window['go']['app']['App']['DebugLog'](msg); }
export function ListSessions() { return window['go']['app']['App']['ListSessions'](); }
export function ListHiddenSessions() { return window['go']['app']['App']['ListHiddenSessions'](); }
export function ListSessionsForProviders(providers) { return window['go']['app']['App']['ListSessionsForProviders'](providers); }
export function RefreshSessionsForProviders(providers) { return window['go']['app']['App']['RefreshSessionsForProviders'](providers); }
export function ListHiddenSessionsForProviders(providers) { return window['go']['app']['App']['ListHiddenSessionsForProviders'](providers); }
export function RenameSession(id, name) { return window['go']['app']['App']['RenameSession'](id, name); }
export function DeleteSession(id) { return window['go']['app']['App']['DeleteSession'](id); }
export function UnhideSession(id) { return window['go']['app']['App']['UnhideSession'](id); }
export function AdoptSession(runtimeToken, sessionID) { return window['go']['app']['App']['AdoptSession'](runtimeToken, sessionID); }
export function StartNew(dir) { return window['go']['app']['App']['StartNew'](dir); }
export function StartNewAgent(provider, dir) { return window['go']['app']['App']['StartNewAgent'](provider, dir); }
export function ListAgentProviders() { return window['go']['app']['App']['ListAgentProviders'](); }
export function BeginSessionRestore(provider) { return window['go']['app']['App']['BeginSessionRestore'](provider); }
export function RestoreSession(token, id) { return window['go']['app']['App']['RestoreSession'](token, id); }
export function EndSessionRestore(token) { return window['go']['app']['App']['EndSessionRestore'](token); }
export function StartSession(id, dir) { return window['go']['app']['App']['StartSession'](id, dir); }
export function OpenFolder(dir) { return window['go']['app']['App']['OpenFolder'](dir); }
export function OpenTerminalPath(dir, target, action) { return window['go']['app']['App']['OpenTerminalPath'](dir, target, action); }
export function TermKill(token) { return window['go']['app']['App']['TermKill'](token); }
export function TermResize(token, cols, rows) { return window['go']['app']['App']['TermResize'](token, cols, rows); }
export function TermWrite(token, b64) { return window['go']['app']['App']['TermWrite'](token, b64); }
export function GetVersion() { return window['go']['app']['App']['GetVersion'](); }
export function LoadPreferences() { return window['go']['app']['App']['LoadPreferences'](); }
export function SetPreference(key, value) { return window['go']['app']['App']['SetPreference'](key, value); }
export function GetUsageSummary(sessionID, projectDir) { return window['go']['app']['App']['GetUsageSummary'](sessionID, projectDir); }
export function GetAccountQuota(provider, force) { return window['go']['app']['App']['GetAccountQuota'](provider, force); }
export function CheckForUpdate() { return window['go']['app']['App']['CheckForUpdate'](); }
export function UpdateToLatest() { return window['go']['app']['App']['UpdateToLatest'](); }
export function ListProjects() { return window['go']['app']['App']['ListProjects'](); }
export function ListProjectFavorites() { return window['go']['app']['App']['ListProjectFavorites'](); }
export function SetProjectFavorite(dir, favorite) { return window['go']['app']['App']['SetProjectFavorite'](dir, favorite); }
export function ChooseProjectDir() { return window['go']['app']['App']['ChooseProjectDir'](); }
export function AddProject(dir) { return window['go']['app']['App']['AddProject'](dir); }
export function DeleteProject(dir) { return window['go']['app']['App']['DeleteProject'](dir); }
export function SetCompletionBadge(count, force) { return window['go']['app']['App']['SetCompletionBadge'](count, force); }
export function SetTaskbarStatus(count, attention, force) { return window['go']['app']['App']['SetTaskbarStatus'](count, attention, force); }
export function SetNotificationAttention(count, waiting, force) { return window['go']['app']['App']['SetNotificationAttention'](count, waiting, force); }
export function ReferenceCodexSession(token, key) { return window['go']['app']['App']['ReferenceCodexSession'](token, key); }
export function ExportSessionReference(token, key, sourceDir, sourceName) { return window['go']['app']['App']['ExportSessionReference'](token, key, sourceDir, sourceName); }
export function GetCodexResetCredits() { return window['go']['app']['App']['GetCodexResetCredits'](); }
export function ConsumeCodexResetCredit(offerToken, creditId) { return window['go']['app']['App']['ConsumeCodexResetCredit'](offerToken, creditId); }
export function ChooseInstructionFile() { return window['go']['app']['App']['ChooseInstructionFile'](); }
export function PrepareFileInstruction(request) { return window['go']['app']['App']['PrepareFileInstruction'](request); }
export function SendFileInstruction(id, inputReady) { return window['go']['app']['App']['SendFileInstruction'](id, inputReady); }
export function ListFileInstructions(key) { return window['go']['app']['App']['ListFileInstructions'](key); }
export function SaveReviewFeedbackFile(request) { return window['go']['app']['App']['SaveReviewFeedbackFile'](request); }

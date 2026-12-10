// Sparse descriptors are still used by older callers and test fixtures. Keep
// their compatibility defaults here; an explicit capability always wins.
const DEFAULTS = {
  hasStatus: false, hasUsage: false, hasQuota: false,
  usagePush: false, quotaPush: false, hasProjectUsage: false,
  hasCompletionSignal: false, completionMode: 'none', fileSendMode: 'manual',
  statusKeyMode: 'session', statusMode: 'basic', shortName: '',
  temporarySessionNote: '临时终端，重启不自动恢复',
};
const LEGACY = {
  claude: {hasStatus: true, hasUsage: true, hasQuota: true, hasProjectUsage: true,
    hasCompletionSignal: true, completionMode: 'state_diff', name: 'Claude'},
  codex: {hasQuota: true, usagePush: true, hasCompletionSignal: true,
    completionMode: 'native_turn', fileSendMode: 'rpc', statusKeyMode: 'runtime', statusMode: 'runtime', name: 'Codex'},
  antigravity: {hasQuota: true, quotaPush: true, fileSendMode: 'terminal_guarded',
    temporarySessionNote: '退出时确认保存后恢复', statusKeyMode: 'runtime', statusMode: 'runtime', name: 'AG', shortName: 'AG'},
};

export function providerCapabilities(state, provider) {
  const descriptor = state?.agentProviders?.get(provider);
  const fallback = {...DEFAULTS, ...LEGACY[provider]};
  const result = {};
  for (const [key, value] of Object.entries(fallback)) result[key] = descriptor?.[key] ?? value;
  result.name = descriptor?.name || fallback.name || provider || '';
  result.shortName = result.shortName || result.name;
  if (!result.hasCompletionSignal || !['state_diff', 'native_turn'].includes(result.completionMode)) result.completionMode = 'none';
  if (!['rpc', 'terminal_guarded', 'manual'].includes(result.fileSendMode)) result.fileSendMode = 'manual';
  if (!['session', 'runtime'].includes(result.statusKeyMode)) result.statusKeyMode = 'session';
  if (!['basic', 'runtime'].includes(result.statusMode)) result.statusMode = 'basic';
  return result;
}

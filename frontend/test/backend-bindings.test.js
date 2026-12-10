import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binding = fs.readFileSync(path.join(frontendDir, 'wailsjs/go/app/App.js'), 'utf8');
const backend = fs.readFileSync(path.join(frontendDir, 'src/api/backend.js'), 'utf8');
const expected = [
  'ChooseInstructionFile', 'PrepareFileInstruction', 'SendFileInstruction', 'ListFileInstructions',
  'SaveReviewFeedbackFile',
  'LoadReviewState', 'ListReviewModels', 'SaveReviewRule', 'DeleteReviewRule', 'StartReviewSession', 'SaveReviewContinuationFile',
  'GetReviewHandoff', 'ChooseReviewArtifact', 'GetReviewFeedbackView', 'CaptureReviewReport', 'QueueReviewFeedback', 'CancelReviewFeedback',
  'GetReviewDeleteInfo', 'DeleteNativeReview', 'CheckReviewDeletion',
  'GetAgents', 'GetOpenSessions', 'GetShell', 'ShellInstalled', 'SetShell',
  'NotifyBeep', 'SetCompletionBadge', 'SetTaskbarStatus', 'SetNotificationAttention', 'ReferenceCodexSession', 'DebugLog', 'ListSessions', 'ListHiddenSessions', 'RenameSession',
  'DeleteSession', 'UnhideSession', 'AdoptSession', 'StartSession', 'StartNew', 'StartNewAgent', 'ListAgentProviders', 'OpenFolder', 'OpenTerminalPath', 'TermWrite',
  'TermResize', 'TermKill', 'GetVersion', 'GetUsageSummary', 'CheckForUpdate', 'UpdateToLatest',
  'ListProjects', 'ChooseProjectDir', 'AddProject', 'DeleteProject', 'ListProjectFavorites', 'SetProjectFavorite',
  'LoadPreferences', 'SetPreference',
  'GetNotificationConfig', 'SetNotificationConfig', 'GetNotificationStatus', 'TestNotification',
  'ListSessionsForProviders', 'ListHiddenSessionsForProviders', 'RefreshSessionsForProviders',
  'BeginSessionRestore', 'RestoreSession', 'EndSessionRestore', 'GetOpenSessionRefs', 'GetAccountQuota', 'GetCodexResetCredits', 'ConsumeCodexResetCredit',
];

const wrapperNames = [...binding.matchAll(/export function (\w+)\s*\(/g)].map((match) => match[1]);

function extractBackendExports(source) {
  const block = source.match(/export\s*\{([\s\S]*?)\}\s*from/);
  assert.ok(block, 'backend export block must exist');
  return block[1]
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.split(/\s+as\s+/).at(-1));
}

const backendNames = extractBackendExports(backend);

test('Wails wrapper and backend boundary expose the same methods', () => {
  assert.equal(new Set(backendNames).size, backendNames.length);
  assert.deepEqual(new Set(wrapperNames), new Set(expected));
  assert.deepEqual(new Set(backendNames), new Set(expected));
  assert.equal(wrapperNames.length, expected.length);
});

test('binding export parser does not discard unexpected names', () => {
  const fake = backend.replace('GetAgents,', 'GetAgents, Unexpected,');
  assert.ok(extractBackendExports(fake).includes('Unexpected'));
});

test('every wrapper forwards to the matching Wails App method', () => {
  for (const name of expected) {
    const pattern = new RegExp(
      `export function ${name}\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?window\\['go'\\]\\['app'\\]\\['App'\\]\\['${name}'\\]\\(`,
    );
    assert.match(binding, pattern, name);
  }
});

test('usage wrapper forwards both arguments unchanged', () => {
  assert.match(
    binding,
    /export function GetUsageSummary\(sessionID, projectDir\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['GetUsageSummary'\]\(sessionID, projectDir\);\s*\}/,
  );
});

test('quota wrapper forwards provider and refresh intent unchanged', () => {
  assert.match(binding,
    /export function GetAccountQuota\(provider, force\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['GetAccountQuota'\]\(provider, force\);\s*\}/);
});

test('taskbar wrapper forwards count, attention and force as one snapshot', () => {
  assert.match(binding,
    /export function SetTaskbarStatus\(count, attention, force\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['SetTaskbarStatus'\]\(count, attention, force\);\s*\}/);
});

test('notification wrapper forwards the complete unread and waiting snapshot', () => {
  assert.match(binding,
    /export function SetNotificationAttention\(count, waiting, force\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['SetNotificationAttention'\]\(count, waiting, force\);\s*\}/);
});

test('notification wrappers forward complete config and selected event without shell parsing', () => {
  for (const [name, arg] of [['SetNotificationConfig', 'config'], ['TestNotification', 'event']]) {
    assert.match(binding, new RegExp(`export function ${name}\\(${arg}\\)\\s*\\{\\s*return window\\['go'\\]\\['app'\\]\\['App'\\]\\['${name}'\\]\\(${arg}\\);\\s*\\}`));
  }
});

test('agent creation wrapper forwards provider and directory unchanged', () => {
  assert.match(binding,
    /export function StartNewAgent\(provider, dir\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['StartNewAgent'\]\(provider, dir\);\s*\}/);
});

test('provider filtered wrappers forward the source array unchanged', () => {
  for (const name of ['ListSessionsForProviders', 'ListHiddenSessionsForProviders', 'RefreshSessionsForProviders']) {
    assert.match(binding, new RegExp(`export function ${name}\\(providers\\)\\s*\\{\\s*return window\\['go'\\]\\['app'\\]\\['App'\\]\\['${name}'\\]\\(providers\\);\\s*\\}`));
  }
  assert.match(binding, /export function GetOpenSessionRefs\(\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['GetOpenSessionRefs'\]\(\);\s*\}/);
});

test('preference wrapper forwards key and value unchanged', () => {
  assert.match(binding,
    /export function SetPreference\(key, value\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['SetPreference'\]\(key, value\);\s*\}/);
  assert.match(binding,
    /export function LoadPreferences\(\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['LoadPreferences'\]\(\);\s*\}/);
});

test('directory project wrappers forward arguments unchanged', () => {
  assert.match(
    binding,
    /export function ChooseProjectDir\(\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['ChooseProjectDir'\]\(\);\s*\}/,
  );
  assert.match(
    binding,
    /export function AddProject\(dir\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['AddProject'\]\(dir\);\s*}/,
  );
  assert.match(
    binding,
    /export function DeleteProject\(dir\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['DeleteProject'\]\(dir\);\s*\}/,
  );
  assert.match(
    binding,
    /export function ListProjectFavorites\(\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['ListProjectFavorites'\]\(\);\s*\}/,
  );
  assert.match(
    binding,
    /export function SetProjectFavorite\(dir, favorite\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['SetProjectFavorite'\]\(dir, favorite\);\s*\}/,
  );
});

test('terminal path wrapper forwards the session directory, path and chosen action', () => {
  assert.match(binding, /export function OpenTerminalPath\(dir, target, action\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['OpenTerminalPath'\]\(dir, target, action\);\s*\}/);
});


test('reset credit binding forwards offer and selected card unchanged', () => {
 assert.match(binding, /export function ConsumeCodexResetCredit\(offerToken, creditId\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['ConsumeCodexResetCredit'\]\(offerToken, creditId\);\s*\}/);
 assert.match(binding, /export function GetCodexResetCredits\(\)\s*\{\s*return window\['go'\]\['app'\]\['App'\]\['GetCodexResetCredits'\]\(\);\s*\}/);
});


test('startup restore wrappers forward only provider or opaque token and exact ID', () => {
  for (const [name,args] of [['BeginSessionRestore','provider'],['RestoreSession','token, id'],['EndSessionRestore','token']]) {
    assert.ok(binding.includes(`export function ${name}(${args}) { return window['go']['app']['App']['${name}'](${args}); }`));
  }
});

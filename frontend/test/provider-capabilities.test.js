import test from 'node:test';
import assert from 'node:assert/strict';
import {providerCapabilities} from '../src/agents/capabilities.js';

test('sparse legacy descriptors keep protocol defaults and explicit false or empty values win', () => {
  assert.equal(providerCapabilities(null, 'claude').completionMode, 'state_diff');
  assert.equal(providerCapabilities(null, 'codex').completionMode, 'native_turn');
  assert.equal(providerCapabilities(null, 'antigravity').completionMode, 'none');
  const state = {agentProviders: new Map([
    ['codex', {usagePush: false, hasCompletionSignal: false, completionMode: 'native_turn'}],
    ['claude', {hasProjectUsage: false, temporarySessionNote: ''}],
    ['custom', {hasCompletionSignal: true, hasStatus: true, usagePush: true, fileSendMode: 'invalid'}],
  ])};
  assert.equal(providerCapabilities(state, 'codex').usagePush, false);
  assert.equal(providerCapabilities(state, 'codex').completionMode, 'none');
  assert.equal(providerCapabilities(state, 'claude').hasProjectUsage, false);
  assert.equal(providerCapabilities(state, 'claude').temporarySessionNote, '');
  assert.equal(providerCapabilities(state, 'custom').completionMode, 'none');
  assert.equal(providerCapabilities(state, 'custom').fileSendMode, 'manual');
  assert.equal(providerCapabilities(state, 'unregistered').hasQuota, false);
});

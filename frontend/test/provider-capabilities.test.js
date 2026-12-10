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

test('status modes and short display names are explicit capabilities with sparse legacy defaults', () => {
  assert.equal(providerCapabilities(null, 'claude').statusKeyMode, 'session');
  assert.equal(providerCapabilities(null, 'claude').statusMode, 'basic');
  for (const id of ['codex', 'antigravity']) {
    assert.equal(providerCapabilities(null, id).statusKeyMode, 'runtime');
    assert.equal(providerCapabilities(null, id).statusMode, 'runtime');
  }
  const state = {agentProviders: new Map([
    ['codex', {statusKeyMode: 'session', statusMode: 'basic', name: 'Long Name', shortName: 'CX'}],
    ['antigravity', {name: 'Antigravity'}],
    ['custom', {statusKeyMode: 'runtime', statusMode: 'basic', name: 'Custom CLI', shortName: 'CC'}],
    ['invalid', {statusKeyMode: 'other', statusMode: 'other', name: 'Invalid'}],
  ])};
  assert.equal(providerCapabilities(state, 'codex').statusKeyMode, 'session');
  assert.equal(providerCapabilities(state, 'codex').statusMode, 'basic');
  assert.equal(providerCapabilities(state, 'codex').shortName, 'CX');
  assert.equal(providerCapabilities(state, 'antigravity').shortName, 'AG');
  state.agentProviders.get('antigravity').shortName = '';
  assert.equal(providerCapabilities(state, 'antigravity').shortName, 'Antigravity');
  assert.equal(providerCapabilities(state, 'custom').statusKeyMode, 'runtime');
  assert.equal(providerCapabilities(state, 'custom').statusMode, 'basic');
  assert.equal(providerCapabilities(state, 'custom').shortName, 'CC');
  assert.equal(providerCapabilities(state, 'invalid').statusKeyMode, 'session');
  assert.equal(providerCapabilities(state, 'invalid').statusMode, 'basic');
  assert.equal(providerCapabilities(state, 'invalid').shortName, 'Invalid');
  assert.equal(providerCapabilities(state, 'unregistered').statusKeyMode, 'session');
});

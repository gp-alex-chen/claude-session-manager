import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppState } from '../src/state/app-state.js';
import { sessionPresentation, projectNavigationStats } from '../src/sessions/presentation.js';

test('session labels preserve unknown status and distinguish waits, errors and interruptions', () => {
  const state = createAppState();
  state.terminals.set('runtime', { exited: false });
  state.realToNew.set('codex:session', 'runtime');
  state.newToReal.set('runtime', 'codex:session');
  state.runningAgents.set('runtime', { waitingFor: 'userInput' });
  assert.equal(sessionPresentation(state, 'codex:session', 'blocked').label, '等待回答');
  state.runningAgents.set('runtime', { waitingFor: 'approval' });
  assert.equal(sessionPresentation(state, 'codex:session', 'blocked').label, '待审批');
  assert.equal(sessionPresentation(state, 'codex:session', 'unknown-open').label, '状态未知');
  assert.equal(sessionPresentation(state, 'codex:session', 'idle').label, '状态未知');
  assert.equal(sessionPresentation(state, 'codex:session', 'failed').label, '任务失败');
  assert.equal(sessionPresentation(state, 'codex:session', 'interrupted').label, '已中断');
  state.newToReal.set('runtime', 'codex:other');
  assert.equal(sessionPresentation(state, 'codex:session', 'idle').label, '未打开');
});

test('unread is an independent hint and never implies a successful task', () => {
  const state = createAppState();
  state.unreadSessions.add('session');
  const working = sessionPresentation(state, 'session', 'working');
  assert.equal(working.label, '执行中');
  assert.equal(working.unread, true);
  assert.equal(working.hideTime, true);
  assert.equal(sessionPresentation(state, 'session', 'idle').label, '未打开');
  assert.doesNotMatch(JSON.stringify(working), /任务完成|已完成/);
});

test('project statistics use the full snapshot, deduplicate IDs and respect terminal ownership', () => {
  const state = createAppState();
  state.terminals.set('runtime', { exited: false });
  state.realToNew.set('old', 'runtime');
  state.newToReal.set('runtime', 'current');
  state.terminals.set('current', { exited: false });
  state.unreadSessions.add('old');
  const all = [{ id: 'old', dir: 'D:/Project' }, { id: 'current', dir: 'd:/project' }, { id: 'current', dir: 'd:/project' }];
  const counts = projectNavigationStats(all, state, {
    identify: dir => dir.toLowerCase(), classify: id => id === 'current' ? 'blocked' : 'idle',
  });
  assert.deepEqual(counts.get('d:/project'), { total: 2, opened: 1, attention: 1, unread: 1 });
  // Passing a search result is deliberately different: production must use all.
  assert.equal(projectNavigationStats(all.slice(0, 1), state).get('D:/Project').total, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { beginReferenceDrag, endReferenceDrag, peekReferenceDrag, takeReferenceDrag, referenceText } from '../src/sessions/reference-drag.js';

const uuid = '01900000-0000-7000-8000-000000000001';
function transfer() {
  const data = new Map();
  return { setData: (key, value) => data.set(key, value), getData: key => data.get(key) || '' };
}

test('persisted Claude, Codex and Antigravity drags create consumable references while temporary or invalid rows are blocked', () => {
  const dataTransfer = transfer();
  endReferenceDrag();
  assert.equal(takeReferenceDrag({ dataTransfer }), null);

  for (const invalid of [
    { id: uuid, provider: 'claude', temporary: true },
    { id: 'codex:' + uuid, provider: 'codex', reviewContext: true },
    { id: 'antigravity:' + uuid, provider: 'antigravity', deletionPending: true },
    { id: 'codex:not-a-uuid', provider: 'codex' },
    { id: 'unknown:' + uuid, provider: 'unknown' },
  ]) {
    let prevented = false;
    beginReferenceDrag(invalid, { dataTransfer, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(peekReferenceDrag(), null);
  }

  for (const valid of [
    { id: uuid, provider: 'claude', dir: 'D:/work/audio', name: '音频排查' },
    { id: 'codex:' + uuid, provider: 'codex', dir: 'D:/work/audio', name: 'FFT 调优' },
    { id: 'antigravity:' + uuid, provider: 'antigravity', dir: 'D:/work/audio', name: '降噪踩坑' },
  ]) {
    beginReferenceDrag(valid, { dataTransfer });
    assert.equal(dataTransfer.effectAllowed, 'copy');
    assert.deepEqual(peekReferenceDrag(), valid);
    assert.deepEqual(takeReferenceDrag({ dataTransfer }), valid);
    assert.equal(peekReferenceDrag(), null);
  }
});

test('reference text formats Agent, Name, ID and Markdown path without terminal control sequences', () => {
  const path = 'D:\\work\\[docs]\\.theone\\refs\\antigravity-' + uuid + '.md';
  const text = referenceText({
    provider: 'antigravity',
    agentName: 'Antigravity',
    sessionId: uuid,
    name: 'name\r\n\x1b[31m\tbad「title」',
    path,
  });
  assert.doesNotMatch(text, /[\x00-\x1f\x7f-\x9f\u2028\u2029]/);
  assert.equal(text, `[引用 Antigravity「name 31m bad title」(${uuid}) → ${path}] `);
  assert.throws(() => referenceText({ sessionId: uuid, path: 'D:\\bad.txt' }), /无效引用快照路径/);
  assert.throws(() => referenceText({ sessionId: uuid, path: 'D:\\bad\n.md' }), /无效引用快照路径/);
  assert.throws(() => referenceText({ sessionId: 'bad id', path }), /无效会话 ID/);
});

test('long conversation titles remain compact without losing Agent, ID or snapshot path', () => {
  const path = 'D:\\work\\docs\\.theone\\refs\\codex-' + uuid + '.md';
  const text = referenceText({ provider: 'codex', agentName: 'Codex', sessionId: uuid, name: '会'.repeat(120), path });
  assert.ok(new TextEncoder().encode(text).length < 280);
  assert.ok(text.startsWith('[引用 Codex「' + '会'.repeat(36) + '…'));
  assert.ok(text.endsWith(`(${uuid}) → ${path}] `));
});

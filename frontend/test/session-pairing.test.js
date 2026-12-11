import test from 'node:test';
import assert from 'node:assert/strict';
import { listSig, pairPendingSessions } from '../src/sessions/pairing.js';
import { session } from './fixtures/session-ui.js';

test('listSig tracks time as well as id, directory, and name', () => {
  const first = [session('a', 'work', 'A', 'one')];
  assert.notEqual(listSig(first), listSig([session('a', 'work', 'A', 'two')]));
  assert.notEqual(listSig(first), listSig([session('b', 'work', 'A')]));
  assert.notEqual(listSig(first), listSig([session('a', 'other', 'A')]));
  assert.notEqual(listSig(first), listSig([session('a', 'work', 'B')]));
});

test('Claude pending sessions never pair with Codex history in the same directory', () => {
  const pending = [{ token: 'new-1', dir: 'C:/work' }];
  const newToReal = new Map();
  const remaining = pairPendingSessions({ pending, lastLoaded: [], list: [
    { id: 'codex:existing', provider: 'codex', dir: 'C:/work' },
  ], newToReal, realToNew: new Map() });
  assert.deepEqual(remaining, pending);
  assert.equal(newToReal.size, 0);
});

test('pairPendingSessions maps same-directory pending entries FIFO', () => {
  const realToNew = new Map([['existing', 'new-existing']]);
  const newToReal = new Map();
  const paired = [];
  const remaining = pairPendingSessions({
    pending: [
      { token: 'new-1', dir: 'work' },
      { token: 'new-2', dir: 'work' },
      { token: 'new-3', dir: 'other' },
    ],
    lastLoaded: [session('old', 'work')],
    list: [session('real-1', 'work', 'One'), session('real-2', 'work', 'Two'), session('existing', 'work')],
    realToNew,
    newToReal,
    onPair: (pending, real) => paired.push([pending.token, real]),
  });
  assert.deepEqual(paired, [['new-1', 'real-1'], ['new-2', 'real-2']]);
  assert.deepEqual(remaining, [{ token: 'new-3', dir: 'other' }]);
  assert.equal(newToReal.get('new-1'), 'real-1');
});

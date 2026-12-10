import test from 'node:test';
import assert from 'node:assert/strict';
import {createEventBus} from '../src/app/events.js';

test('listeners run synchronously in registration order and unsubscribe is independent and idempotent', async () => {
  const bus = createEventBus(), seen = [];
  const handler = value => seen.push(value);
  const off = bus.on('change', handler);bus.on('change', handler);
  bus.on('other', () => seen.push('other'));
  const done = bus.emit('change', 'first');assert.deepEqual(seen, ['first', 'first']);await done;
  off();off();await bus.emit('change', 'second');assert.deepEqual(seen, ['first', 'first', 'second']);
  bus.clear();await bus.emit('change', 'ignored');await bus.emit('other');
  assert.deepEqual(seen, ['first', 'first', 'second']);
});

test('reentrant emission sees current registrations and removals stop pending listeners', async () => {
  const bus = createEventBus(), seen = [];let removeSecond;
  bus.on('change', value => {
    seen.push('first:' + value);
    if (value === 'outer') {
      removeSecond();bus.on('change', next => seen.push('new:' + next));bus.emit('change', 'inner');
    }
  });
  removeSecond = bus.on('change', value => seen.push('second:' + value));
  await bus.emit('change', 'outer');
  assert.deepEqual(seen, ['first:outer', 'first:inner', 'new:inner']);
  bus.on('clear', () => bus.clear());bus.on('clear', () => assert.fail('cleared listener ran'));
  await bus.emit('clear');await bus.emit('change', 'gone');assert.equal(seen.length, 3);
});

test('sync exceptions and async rejections are isolated and async work remains awaitable', async () => {
  const errors = [], seen = [];let finish;
  const bus = createEventBus({onError: error => {errors.push(error.message);throw Error('report failed');}});
  bus.on('change', () => {throw Error('sync');});
  bus.on('change', () => Promise.reject(Error('async')));
  bus.on('change', () => new Promise(resolve => {finish = () => {seen.push('finished');resolve();};}));
  bus.on('change', () => seen.push('last'));
  const done = bus.emit('change');assert.deepEqual(seen, ['last']);finish();await assert.doesNotReject(done);
  assert.deepEqual(seen, ['last', 'finished']);assert.deepEqual(errors, ['sync', 'async']);
  const quiet = createEventBus();quiet.on('change', async () => {throw Error('no error callback');});
  await assert.doesNotReject(quiet.emit('change'));
});

test('clear and unsubscribe suppress late errors from retired listeners after new subscriptions', async () => {
  const errors = [];const bus = createEventBus({onError: error => errors.push(error.message)});
  let rejectOld, rejectRemoved;
  bus.on('change', () => new Promise((resolve, reject) => {rejectOld = reject;}));
  const old = bus.emit('change');bus.clear();
  const remove = bus.on('change', () => new Promise((resolve, reject) => {rejectRemoved = reject;}));
  const removed = bus.emit('change');remove();
  bus.on('change', () => {throw Error('current');});
  rejectOld(Error('stopped lifecycle'));rejectRemoved(Error('removed listener'));
  await Promise.all([old, removed, bus.emit('change')]);assert.deepEqual(errors, ['current']);
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compareSessionOrder,
  mergeProviderRows,
  orderNavigationSessions,
  orderProjectGroups,
  sessionTimestamp,
} from '../src/sessions/order.js';

test('sessionTimestamp accepts positive finite timestamps and treats missing or invalid values as zero', () => {
  assert.equal(sessionTimestamp({ updatedAtMs: 1700000000123 }), 1700000000123);
  assert.equal(sessionTimestamp({ updatedAtMs: 0 }), 0);
  assert.equal(sessionTimestamp({ updatedAtMs: -5 }), 0);
  assert.equal(sessionTimestamp({ updatedAtMs: Number.NaN }), 0);
  assert.equal(sessionTimestamp({}), 0);
  assert.equal(sessionTimestamp(null), 0);
});

test('mergeProviderRows merges across providers by descending timestamp instead of provider registration order', () => {
  const providers = [{ id: 'claude' }, { id: 'codex' }, { id: 'antigravity' }];
  const cache = new Map([
    ['claude', [
      { id: 'c1', provider: 'claude', updatedAtMs: 2000 },
      { id: 'c2', provider: 'claude', updatedAtMs: 0 },
    ]],
    ['codex', [
      { id: 'x1', provider: 'codex', updatedAtMs: 3000 },
      { id: 'x2', provider: 'codex', updatedAtMs: 1000 },
    ]],
    ['antigravity', [
      { id: 'a1', provider: 'antigravity', updatedAtMs: 4000 },
      { id: 'a2', provider: 'antigravity' },
    ]],
  ]);

  const merged = mergeProviderRows(providers, cache, row => ({ ...row, mapped: true }));

  assert.deepEqual(merged.map(row => row.id), ['a1', 'x1', 'c1', 'x2', 'c2', 'a2']);
  assert.equal(merged.every(row => row.mapped === true), true);
});

test('mergeProviderRows preserves original order stably when rows omit updatedAtMs', () => {
  const providers = [{ id: 'claude' }, { id: 'codex' }, { id: 'antigravity' }];
  const cache = new Map([
    ['claude', [{ id: 'c1', provider: 'claude' }]],
    ['codex', [{ id: 'x1', provider: 'codex' }]],
    ['antigravity', [{ id: 'a1', provider: 'antigravity' }]],
  ]);

  assert.deepEqual(mergeProviderRows(providers, cache).map(row => row.id), ['c1', 'x1', 'a1']);
});

test('orderNavigationSessions places opened sessions before unopened ones across all providers and keeps review groups atomic', () => {
  const rows = [
    { id: 'codex:recent-closed', provider: 'codex', updatedAtMs: 9000 },
    { id: 'claude:older-closed', provider: 'claude', updatedAtMs: 7000 },
    { id: 'parent-with-open-review', provider: 'claude', updatedAtMs: 3000 },
    { id: 'codex:review-closed', provider: 'codex', reviewParentId: 'parent-with-open-review', updatedAtMs: 6000 },
    { id: 'antigravity:review-open', provider: 'antigravity', reviewParentId: 'parent-with-open-review', updatedAtMs: 5000 },
    { id: 'antigravity:open-older', provider: 'antigravity', updatedAtMs: 2000 },
    { id: 'new-antigravity-1', provider: 'antigravity', temporary: true, updatedAtMs: 8000 },
  ];
  const opened = new Set(['antigravity:open-older', 'new-antigravity-1', 'antigravity:review-open']);

  const ordered = orderNavigationSessions(rows, { isOpened: row => opened.has(row.id) });

  assert.deepEqual(ordered.map(row => row.id), [
    'new-antigravity-1',
    'parent-with-open-review',
    'antigravity:review-open',
    'codex:review-closed',
    'antigravity:open-older',
    'codex:recent-closed',
    'claude:older-closed',
  ]);
});

test('compareSessionOrder ranks opened ahead of closed and newer timestamps ahead of older or unknown ones', () => {
  assert.ok(compareSessionOrder({ opened: true, updatedAtMs: 10 }, { opened: false, updatedAtMs: 99999 }) < 0);
  assert.ok(compareSessionOrder({ opened: false, updatedAtMs: 500 }, { opened: false, updatedAtMs: 200 }) < 0);
  assert.ok(compareSessionOrder({ opened: false, updatedAtMs: 1 }, { opened: false, updatedAtMs: 0 }) < 0);
  assert.equal(compareSessionOrder({ opened: false, updatedAtMs: 0 }, { opened: false, updatedAtMs: 0 }), 0);
});

test('orderProjectGroups pins favorites in favorite order and keeps non-favorites in first-seen order', () => {
  const groups = [
    { identity: 'c:/work/open-agy', dir: 'C:\\work\\open-agy' },
    { identity: 'c:/work/fav-second', dir: 'C:\\work\\fav-second' },
    { identity: 'c:/work/closed-codex', dir: 'C:\\work\\closed-codex' },
    { identity: 'c:/work/fav-first', dir: 'C:\\work\\fav-first' },
  ];

  const ordered = orderProjectGroups(groups, ['C:\\work\\fav-first', 'C:\\work\\fav-second'], {
    identify: dir => dir.toLowerCase().replaceAll('\\', '/'),
  });

  assert.deepEqual(ordered.map(group => group.identity), [
    'c:/work/fav-first',
    'c:/work/fav-second',
    'c:/work/open-agy',
    'c:/work/closed-codex',
  ]);
});

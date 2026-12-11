import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import * as wrappers from '../wailsjs/go/app/App.js';

// A shared, explicit contract is also checked against Go App reflection. Never
// infer the expected argument count/order from the implementation under test.
const contract = JSON.parse(readFileSync(new URL('./fixtures/wails-contract.json', import.meta.url), 'utf8'));
const expected = Object.keys(contract).sort();
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/api/backend.js', import.meta.url))],
  bundle: true, format: 'esm', platform: 'browser', write: false, logLevel: 'silent',
});
const api = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

test('actual Wails wrapper and bundled backend expose exactly the shared Go binding contract', () => {
  assert.deepEqual(Object.keys(wrappers).sort(), expected, 'Wails wrapper exports');
  assert.deepEqual(Object.keys(api).sort(), expected, 'frontend API exports');
});

test('every wrapper and backend binding forward exact argument count, order, identity and result', () => {
  const calls = [];
  const results = new Map(expected.map(name => [name, Promise.resolve({method: name})]));
  const native = Object.fromEntries(expected.map(name => [name, (...args) => {
    calls.push({name, args});
    return results.get(name);
  }]));
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {configurable: true, writable: true, value: {go: {app: {App: native}}}});
  try {
    for (const [boundary, methods] of [['wrapper', wrappers], ['backend', api]]) {
      for (const [name, args] of Object.entries(contract)) {
        const label = `${boundary}.${name}`;
        deepFreeze(args);
        calls.length = 0;
        assert.equal(methods[name](...args), results.get(name), `${label}: result was not returned unchanged`);
        assert.equal(calls.length, 1, `${label}: expected exactly one native call`);
        assert.equal(calls[0].name, name, `${label}: wrong native method`);
        assert.equal(calls[0].args.length, args.length, `${label}: wrong argument count`);
        for (let i = 0; i < args.length; i++) {
          assert.equal(calls[0].args[i], args[i], `${label}: argument ${i} was reordered or changed`);
        }
      }
    }
  } finally {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else delete globalThis.window;
  }
});

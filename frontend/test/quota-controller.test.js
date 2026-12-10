import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppState } from '../src/state/app-state.js';
import { createQuotaController, activeQuotaProvider } from '../src/quota/controller.js';
import { ringWindows, remainingPercent } from '../src/quota/view.js';

function fixture(nowFn, storage, extra = {}) {
  const state = createAppState();
  state.terminals.set('new-codex-1', { provider: 'codex' });
  state.terminals.set('claude-1', { provider: 'claude' });
  let tick; let timers=0; let stopped=0; const intervals=[];
  const requests=[];const rendered=[];
  const view={render:(value)=>rendered.push(value), close:()=>{}, start:()=>{}, stop:()=>{}};
  const controller=createQuotaController({state,view,nowFn,storage,GetAccountQuota:(provider,force)=>new Promise(resolve=>requests.push({provider,force,resolve})),
    setIntervalFn:(callback,ms)=>{tick=callback;intervals.push(ms);timers++;return timers;},clearIntervalFn:()=>{stopped++;}, ...extra});
  return {state,controller,requests,rendered,intervals,tick:()=>tick?.(),timers:()=>timers,stopped:()=>stopped,activeTimers:()=>timers-stopped};
}
test('quota follows focused provider, deduplicates and ignores another provider late result',async()=>{
  const f=fixture();f.controller.start();assert.equal(f.requests.length,0);assert.equal(f.timers(),0);
  f.state.activeToken='new-codex-1';f.controller.sync();f.controller.sync();
  assert.equal(f.requests.length,1);assert.equal(f.requests[0].provider,'codex');
  f.state.activeToken='claude-1';f.controller.sync();
  assert.equal(f.requests[1].provider,'claude');
  f.requests[0].resolve({provider:'codex',status:'available',windows:[]});await Promise.resolve();await Promise.resolve();
  assert.equal(f.rendered.at(-1).provider,'claude');
  f.requests[1].resolve({provider:'claude',status:'available',windows:[]});await Promise.resolve();await Promise.resolve();
  f.state.activeToken=null;f.controller.sync();assert.equal(f.rendered.at(-1).provider,null);assert.equal(f.activeTimers(),0);
  const count=f.requests.length;f.tick();assert.equal(f.requests.length,count);
});
test('a failed quota read also waits fifteen minutes before automatic retry',async()=>{
  let now=0;const f=fixture(()=>now);f.state.activeToken='claude-1';f.controller.start();
  f.requests[0].resolve({provider:'claude',status:'error',windows:[]});await Promise.resolve();await Promise.resolve();
  now=20_000;f.controller.sync();assert.equal(f.requests.length,1);
  now=899_999;f.controller.sync();assert.equal(f.requests.length,1);
  now=900_000;f.controller.sync();assert.equal(f.requests.length,2);f.controller.stop();
});
test('stopped controller rejects late results even across restart',async()=>{
  const f=fixture();f.state.activeToken='claude-1';f.controller.start();f.controller.stop();f.controller.start();
  f.requests[0].resolve({provider:'claude',plan:'old',windows:[]});await Promise.resolve();await Promise.resolve();
  assert.notEqual(f.rendered.at(-1).snapshot?.plan,'old');f.controller.stop();
});
test('active terminal provider wins over filters and stale session identity',()=>{
  const s=createAppState();s.activeToken='new-codex-1';s.terminals.set(s.activeToken,{provider:'codex'});
  s.sessionProviders.set(s.activeToken,'claude');s.selectedProviders=new Set(['claude']);
  assert.equal(activeQuotaProvider(s),'codex');s.terminals.get(s.activeToken).exited=true;assert.equal(activeQuotaProvider(s),null);
});
test('ring chooses aggregate windows by duration and treats zero as a valid remaining value',()=>{
  const windows=[{id:'opus',scope:'Opus',windowMinutes:10080,usedPercent:5},{id:'week',windowMinutes:10080,usedPercent:100},{id:'session',windowMinutes:300,usedPercent:0}];
  assert.deepEqual(ringWindows(windows).map(w=>w.id),['session','week']);
  assert.equal(remainingPercent(windows[2]),100);assert.equal(remainingPercent(windows[1]),0);
  assert.equal(remainingPercent({usedPercent:null}),null);assert.equal(remainingPercent({usedPercent:NaN}),null);
  assert.deepEqual(ringWindows([{id:'other',windowMinutes:15,usedPercent:20}]).map(w=>w.id),['other']);
});

test('confirmed API mode stops polling and repeated focus; manual subscription refresh resumes it',async()=>{
  let now=0;const f=fixture(()=>now);f.state.activeToken='new-codex-1';f.controller.start();
  f.requests[0].resolve({provider:'codex',status:'unsupported',authMode:'api',windows:[]});await Promise.resolve();await Promise.resolve();
  assert.equal(f.stopped(),1,'API mode must stop its timer');
  now=600_000;f.tick();f.controller.sync();await f.controller.refresh();
  assert.equal(f.requests.length,1,'automatic refresh must stay stopped after cache TTL');
  f.state.activeToken='claude-1';f.controller.sync();assert.equal(f.requests.length,2);
  f.requests[1].resolve({provider:'claude',status:'available',windows:[]});await Promise.resolve();await Promise.resolve();
  f.state.activeToken='new-codex-1';f.controller.sync();assert.equal(f.requests.length,2);
  const manual=f.controller.refresh(true);assert.equal(f.requests[2].force,true);
  f.requests[2].resolve({provider:'codex',status:'available',authMode:'subscription',windows:[]});await manual;
  const count=f.timers();now+=900_000;f.tick();assert.equal(f.requests.length,4);assert.ok(count>=3);
  f.controller.stop();
});

test('unavailable allowance without confirmed API auth keeps automatic retry enabled',async()=>{
  let now=0;const f=fixture(()=>now);f.state.activeToken='claude-1';f.controller.start();
  f.requests[0].resolve({provider:'claude',status:'unsupported',windows:[]});await Promise.resolve();await Promise.resolve();
  assert.equal(f.activeTimers(),1);now=900_000;f.tick();assert.equal(f.requests.length,2);f.controller.stop();
});

test('both providers poll fifteen minutes after a completed read and still allow manual refresh',async()=>{
  for (const token of ['claude-1','new-codex-1']) {
    let now=0;const f=fixture(()=>now);f.state.activeToken=token;f.controller.start();
    assert.equal(f.requests.length,1);
    now=5_000;f.requests[0].resolve({provider:f.requests[0].provider,status:'available',windows:[]});await Promise.resolve();await Promise.resolve();
    assert.ok(f.intervals.every(ms=>ms===900_000),'all quota polling intervals must be fifteen minutes');
    now=904_999;f.tick();assert.equal(f.requests.length,1);
    now=905_000;f.tick();assert.equal(f.requests.length,2,'response delay must not defer auto refresh to thirty minutes');
    f.requests[1].resolve({provider:f.requests[1].provider,status:'available',windows:[]});await Promise.resolve();await Promise.resolve();
    now+=31_000;const manual=f.controller.refresh(true);assert.equal(f.requests.length,3);assert.equal(f.requests[2].force,true);
    f.requests[2].resolve({provider:f.requests[2].provider,status:'available',windows:[]});await manual;f.controller.stop();
  }
});


test('fixed quota source survives persistence and restart without a terminal', async () => {
  const { createPreferenceStorage } = await import('../src/settings/storage.js');
  const saved = { 'ui-theme': 'dark' };
  const backend = { LoadPreferences: async () => ({ ...saved }), SetPreference: async (key, value) => { saved[key] = value; } };
  const storage = createPreferenceStorage({ backend });
  await storage.initialize();
  const f = fixture(undefined, storage);
  f.state.activeToken = 'claude-1'; f.controller.start();
  f.controller.setSource('codex');
  assert.equal(f.rendered.at(-1).source, 'codex');
  assert.equal(f.rendered.at(-1).provider, 'codex');
  f.state.activeToken = null; f.controller.sync();
  assert.equal(f.rendered.at(-1).provider, 'codex');
  f.controller.stop(); await storage.flush();
  const restored = createPreferenceStorage({ backend }); await restored.initialize();
  const next = fixture(undefined, restored); next.controller.start();
  assert.equal(next.requests[0].provider, 'codex');
  assert.equal(next.rendered.at(-1).source, 'codex');
  assert.equal(saved['ui-theme'], 'dark');
  next.controller.setSource('claude');
  assert.equal(next.requests[1].provider, 'claude');
  next.controller.setSource('auto');
  assert.equal(next.rendered.at(-1).provider, null);
  next.state.activeToken = 'new-codex-1'; next.controller.sync();
  assert.equal(next.rendered.at(-1).provider, 'codex');
  next.controller.stop(); await restored.flush();
  assert.equal(saved['quota-source'], 'auto');
});

test('Antigravity quota source persists and auto follows its terminal', async () => {
  const saved = new Map();
  const storage = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  const f = fixture(undefined, storage); f.controller.start();
  f.controller.setSource('antigravity');
  assert.equal(f.requests.at(-1).provider, 'antigravity');
  assert.equal(saved.get('quota-source'), 'antigravity');
  f.controller.stop();
  const restored = fixture(undefined, storage); restored.controller.start();
  assert.equal(restored.requests[0].provider, 'antigravity');
  restored.controller.setSource('auto');
  restored.state.terminals.set('new-antigravity-1', { provider: 'antigravity' });
  restored.state.activeToken = 'new-antigravity-1'; restored.controller.sync();
  assert.equal(restored.rendered.at(-1).provider, 'antigravity');
  restored.controller.stop();
});

test('Antigravity sync rereads local observations without a fifteen minute cache', async () => {
  const f = fixture(); f.controller.start(); f.controller.setSource('antigravity');
  f.requests[0].resolve({ provider: 'antigravity', status: 'available', windows: [] });
  await Promise.resolve(); await Promise.resolve();
  f.controller.sync();
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve({ provider: 'antigravity', status: 'unavailable', windows: [] });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(f.rendered.at(-1).snapshot.status, 'unavailable');
  f.controller.stop();
});

test('Antigravity quota events ignore duplicates and coalesce changes during a read', async () => {
  const f = fixture();
  f.controller.start();
  f.controller.setSource('antigravity');
  const snapshot = (status, plan) => ({ provider: 'antigravity', status, plan, windows: [] });
  f.requests[0].resolve(snapshot('available', 'initial'));
  await Promise.resolve();
  f.controller.observeQuotaEvent({provider: 'antigravity', revision: 1});
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve(snapshot('available', 'fresh'));
  await Promise.resolve();
  f.controller.observeQuotaEvent({provider: 'antigravity', revision: 1});
  assert.equal(f.requests.length, 2);

  f.controller.observeQuotaEvent({provider: 'antigravity', revision: 2});
  f.controller.observeQuotaEvent({provider: 'antigravity', revision: 3});
  f.controller.observeQuotaEvent({provider: 'antigravity', revision: 4});
  f.controller.observeQuotaEvent({provider: 'antigravity', revision: 3});
  assert.equal(f.requests.length, 3);
  f.requests[2].resolve(snapshot('available', 'obsolete'));
  await Promise.resolve();
  assert.equal(f.requests.length, 4);
  assert.equal(f.rendered.at(-1).snapshot.plan, 'fresh');
  f.requests[3].resolve(snapshot('unavailable'));
  await Promise.resolve();
  assert.equal(f.rendered.at(-1).snapshot.status, 'unavailable');

  f.controller.setSource('claude');
  const count = f.requests.length;
  f.controller.observeQuotaEvent({provider: 'antigravity', revision: 5});
  assert.equal(f.requests.length, count);
  f.controller.stop();
});

test('source switching keeps caches separate and errors do not change the selection', async () => {
  const f = fixture(); f.controller.start();
  f.controller.setSource('codex'); f.controller.setSource('claude');
  f.requests[0].resolve({ provider: 'codex', status: 'available', plan: 'Codex fixture', windows: [] });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(f.rendered.at(-1).provider, 'claude');
  assert.equal(f.rendered.at(-1).snapshot, null);
  f.requests[1].resolve({ provider: 'claude', status: 'error', message: 'not logged in', windows: [] });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(f.rendered.at(-1).source, 'claude');
  assert.equal(f.rendered.at(-1).snapshot.message, 'not logged in');
  f.controller.setSource('codex');
  assert.equal(f.rendered.at(-1).snapshot.plan, 'Codex fixture');
  assert.equal(f.requests.length, 2);
  f.controller.setSource('unknown');
  assert.equal(f.rendered.at(-1).source, 'codex');
  f.controller.stop();
});

test('missing or invalid saved quota sources fall back to automatic without rewriting settings', () => {
  for (const value of [null, '', 'unknown', 'CODEX']) {
    const writes = [];
    const f = fixture(undefined, { getItem: () => value, setItem: (...args) => writes.push(args) });
    f.state.activeToken = 'claude-1'; f.controller.start();
    assert.equal(f.rendered.at(-1).source, 'auto');
    assert.equal(f.requests[0].provider, 'claude');
    assert.deepEqual(writes, []); f.controller.stop();
  }
});


test('reset details and mutation supersede old quota reads without automatic redemption', async () => {
  const detail = { snapshot: { provider: 'codex', status: 'available', windows: [{ usedPercent: 90 }], resetCredits: { availableCount: 1, credits: [] } }, offerToken: 'fixture-offer' };
  let finish; let uses = 0;
  const f = fixture(undefined, undefined, {
    GetCodexResetCredits: async () => detail,
    ConsumeCodexResetCredit: () => { uses++; return new Promise(resolve => { finish = resolve; }); },
  });
  f.state.activeToken = 'new-codex-1'; f.controller.start();
  await f.controller.viewResetCredits(); assert.equal(uses, 0);
  const first = f.controller.consumeResetCredit('fixture-offer', '');
  const duplicate = f.controller.consumeResetCredit('fixture-offer', '');
  assert.equal(uses, 1);
  f.requests[0].resolve({ provider: 'codex', status: 'available', windows: [{ usedPercent: 99 }] });
  await Promise.resolve(); await Promise.resolve();
  finish({ outcome: 'reset', message: 'done', snapshot: { provider: 'codex', status: 'available', windows: [{ usedPercent: 0 }], resetCredits: { availableCount: 0, credits: [] } } });
  await first; await duplicate;
  assert.equal(f.rendered.at(-1).snapshot.windows[0].usedPercent, 0);
  assert.equal(f.rendered.at(-1).resetDetails.offerToken, '');
  assert.equal(f.rendered.at(-1).resetMessage, 'done'); f.controller.stop();
});

test('uncertain reset retries only the same offer and card after reopening details', async () => {
  let unknown = false; const calls = [];
  const f = fixture(undefined, undefined, {
    GetCodexResetCredits: async () => ({ snapshot: { provider: 'codex', status: 'available', windows: [], resetCredits: { availableCount: unknown ? 0 : 1, credits: [] } }, offerToken: 'same-offer', pending: unknown, pendingCreditId: 'same-card' }),
    ConsumeCodexResetCredit: async (token, id) => { calls.push([token, id]); unknown = true; return { outcome: calls.length === 1 ? 'unknown' : 'alreadyRedeemed', message: 'fixture result' }; },
  });
  f.state.activeToken = 'new-codex-1'; f.controller.start(); await f.controller.viewResetCredits();
  await f.controller.consumeResetCredit('same-offer', 'same-card');
  await f.controller.viewResetCredits();
  assert.equal(f.rendered.at(-1).resetDetails.pending, true);
  assert.equal(calls.length, 1);
  await f.controller.consumeResetCredit('same-offer', 'same-card');
  assert.deepEqual(calls, [['same-offer', 'same-card'], ['same-offer', 'same-card']]); f.controller.stop();
});


test('late superseded quota response clears its loading flag without replacing card details', async () => {
 const f = fixture(undefined, undefined, { GetCodexResetCredits: async () => ({ snapshot: { provider: 'codex', status: 'available', windows: [{ usedPercent: 12 }] }, offerToken: 'fresh-offer' }) });
 f.state.activeToken = 'new-codex-1'; f.controller.start(); await f.controller.viewResetCredits();
 assert.equal(f.rendered.at(-1).loading, true);
 f.requests[0].resolve({ provider: 'codex', status: 'available', windows: [{ usedPercent: 90 }] });
 await Promise.resolve(); await Promise.resolve();
 assert.equal(f.rendered.at(-1).loading, false);
 assert.equal(f.rendered.at(-1).snapshot.windows[0].usedPercent, 12); f.controller.stop();
});


test('polling and focus syncs never fetch card details without explicit View', async () => {
 let now = 0; let reads = 0;
 const f = fixture(() => now, undefined, { GetCodexResetCredits: async () => {
  reads++; return { snapshot: { provider: 'codex', status: 'available', windows: [], resetCredits: { availableCount: 1, credits: [] } }, offerToken: 'manual-offer' };
 } });
 f.state.activeToken = 'new-codex-1'; f.controller.start();
 assert.equal(reads, 0);
 await f.controller.viewResetCredits(); assert.equal(reads, 1);
 f.requests[0].resolve({ provider: 'codex', status: 'available', windows: [] });
 await Promise.resolve(); await Promise.resolve();
 now = 900_001; f.controller.sync();
 assert.equal(reads, 1); assert.equal(f.requests.length, 2);
 f.requests[1].resolve({ provider: 'codex', status: 'signed_out', windows: [] });
 await Promise.resolve(); await Promise.resolve();
 assert.equal(f.rendered.at(-1).resetDetails, null);
 assert.equal(f.rendered.at(-1).snapshot.status, 'signed_out');
 const manual = f.controller.refresh(true);
 f.requests.at(-1).resolve({ provider: 'codex', status: 'signed_out', windows: [] }); await manual;
 assert.equal(reads, 1); f.controller.stop();
});

test('provider quota events supersede in-flight reads and coalesce duplicate and out-of-order revisions', async () => {
  for (const provider of ['antigravity', 'codex', 'claude']) {
    const f = fixture(() => 0);f.controller.start();f.controller.setSource(provider);
    const snapshot = plan => ({provider, status: 'available', plan, windows: []});
    f.requests[0].resolve(snapshot('initial'));await Promise.resolve();
    f.controller.observeQuotaEvent({provider, revision: 1});assert.equal(f.requests.length, 2);
    assert.equal(f.requests[1].force, false, 'event reads retain the normal backend cache contract');
    f.controller.observeQuotaEvent({provider, revision: 1});f.controller.observeQuotaEvent({provider, revision: 0});
    f.controller.observeQuotaEvent({provider, revision: 3});f.controller.observeQuotaEvent({provider, revision: 2});
    assert.equal(f.requests.length, 2);
    f.requests[1].resolve(snapshot('obsolete'));await Promise.resolve();
    assert.equal(f.requests.length, 3);assert.equal(f.rendered.at(-1).snapshot.plan, 'initial');
    f.requests[2].resolve(snapshot('latest'));await Promise.resolve();
    assert.equal(f.rendered.at(-1).snapshot.plan, 'latest');
    assert.ok(f.intervals.every(ms => ms === 900_000));f.controller.stop();
  }
});

test('quota event revisions are independent per provider and invalidate inactive cached providers', async () => {
  const f = fixture(() => 0);f.controller.start();f.controller.setSource('codex');
  f.requests[0].resolve({provider: 'codex', status: 'available', windows: []});await Promise.resolve();
  f.controller.setSource('claude');f.requests[1].resolve({provider: 'claude', status: 'available', windows: []});await Promise.resolve();
  f.controller.observeQuotaEvent({provider: 'codex', revision: 10});assert.equal(f.requests.length, 2);
  f.controller.observeQuotaEvent({provider: 'claude', revision: 1});assert.equal(f.requests.length, 3);
  f.requests[2].resolve({provider: 'claude', status: 'available', windows: []});await Promise.resolve();
  f.controller.setSource('codex');assert.equal(f.requests.length, 4, 'inactive event must bypass the frontend TTL on next selection');
  f.controller.stop();
});

test('quota events validate object payloads and reset revision tracking across stop and restart', async () => {
  const f = fixture(() => 0);f.controller.start();f.controller.setSource('antigravity');
  f.requests[0].resolve({provider: 'antigravity', status: 'available', windows: []});await Promise.resolve();
  for (const event of [null, [], [{provider: 'antigravity', revision: 1}], {provider: 'auto', revision: 1},
    {provider: 'unknown', revision: 1}, {provider: 'antigravity', revision: NaN}, {provider: 'antigravity', revision: 1.5},
    {provider: 'antigravity', revision: Number.MAX_SAFE_INTEGER + 1}]) f.controller.observeQuotaEvent(event);
  assert.equal(f.requests.length, 1);
  f.controller.observeQuotaEvent({provider: 'antigravity', revision: 99});assert.equal(f.requests.length, 2);
  f.controller.stop();f.controller.observeQuotaEvent({provider: 'antigravity', revision: 100});
  f.controller.start();f.controller.setSource('antigravity');
  f.requests[1].resolve({provider: 'antigravity', status: 'available', plan: 'old', windows: []});await Promise.resolve();
  f.controller.observeQuotaEvent({provider: 'antigravity', revision: 1});
  f.requests[2].resolve({provider: 'antigravity', status: 'available', plan: 'superseded', windows: []});await Promise.resolve();
  assert.equal(f.requests.length, 4);assert.notEqual(f.rendered.at(-1).snapshot?.plan, 'old');
  f.requests[3].resolve({provider: 'antigravity', status: 'available', plan: 'fresh', windows: []});await Promise.resolve();
  assert.equal(f.rendered.at(-1).snapshot.plan, 'fresh');f.controller.stop();
});

test('quota events do not supersede explicit Codex reset detail or redemption results', async () => {
  let finishDetails, finishUse, uses = 0;
  const snapshot = percent => ({provider: 'codex', status: 'available', windows: [{usedPercent: percent}]});
  const f = fixture(() => 0, undefined, {
    GetCodexResetCredits: () => new Promise(resolve => {finishDetails = resolve;}),
    ConsumeCodexResetCredit: () => {uses++;return new Promise(resolve => {finishUse = resolve;});},
  });
  f.state.activeToken = 'new-codex-1';f.controller.start();
  const details = f.controller.viewResetCredits();f.controller.observeQuotaEvent({provider: 'codex', revision: 1});
  finishDetails({snapshot: snapshot(90), offerToken: 'offer'});await details;
  assert.equal(f.rendered.at(-1).resetDetails.offerToken, 'offer');
  f.requests[0].resolve(snapshot(99));await Promise.resolve();
  const consuming = f.controller.consumeResetCredit('offer', 'card');
  f.controller.observeQuotaEvent({provider: 'codex', revision: 2});
  finishUse({outcome: 'reset', message: 'done', snapshot: snapshot(0)});await consuming;
  assert.equal(uses, 1);assert.equal(f.requests.length, 1);
  assert.equal(f.rendered.at(-1).snapshot.windows[0].usedPercent, 0);
  assert.equal(f.rendered.at(-1).resetDetails.offerToken, '');assert.equal(f.rendered.at(-1).resetMessage, 'done');
  f.controller.stop();
});

test('custom registered quota capabilities drive saved sources, events, push polling and explicit false', async () => {
  const f = fixture(() => 0, {getItem: () => 'custom', setItem() {}});
  f.state.agentProviders.set('custom', {hasQuota: true, quotaPush: true});f.controller.start();
  assert.equal(f.requests[0].provider, 'custom');assert.equal(f.activeTimers(), 0);
  f.requests[0].resolve({provider: 'custom', status: 'available', windows: []});await Promise.resolve();
  f.controller.observeQuotaEvent({provider: 'custom', revision: 1});assert.equal(f.requests.length, 2);
  f.requests[1].resolve({provider: 'custom', status: 'available', windows: []});await Promise.resolve();
  f.state.agentProviders.get('custom').quotaPush = false;f.controller.sync();assert.equal(f.activeTimers(), 1);
  assert.equal(f.requests.length, 2, 'non-push automatic reads retain the cooldown');
  f.state.terminals.set('custom-terminal', {provider: 'custom'});f.state.activeToken = 'custom-terminal';f.controller.setSource('auto');
  assert.equal(f.rendered.at(-1).provider, 'custom');
  f.state.agentProviders.get('custom').hasQuota = false;f.controller.sync();assert.equal(f.rendered.at(-1).provider, null);
  f.controller.observeQuotaEvent({provider: 'custom', revision: 2});assert.equal(f.requests.length, 2);f.controller.stop();
});

test('push quota has no fifteen-minute poll and keeps events and manual reads', async () => {
  let now = 0;
  const f = fixture(() => now);
  f.state.terminals.set('ag-one', {provider: 'antigravity'});
  f.state.activeToken = 'ag-one';
  f.controller.start();
  assert.equal(f.requests.length, 1);
  assert.equal(f.activeTimers(), 0, 'Antigravity must not arm an automatic quota timer');
  f.requests[0].resolve({provider: 'antigravity', status: 'available', windows: []});
  await Promise.resolve();
  now = 900_000;
  f.tick();
  assert.equal(f.requests.length, 1);
  f.controller.observeQuotaEvent({provider: 'antigravity', revision: 1});
  assert.equal(f.requests.length, 2);
  f.requests[1].resolve({provider: 'antigravity', status: 'available', windows: []});
  await Promise.resolve();
  const manual = f.controller.refresh(true);
  assert.equal(f.requests[2].force, true);
  f.requests[2].resolve({provider: 'antigravity', status: 'available', windows: []});
  await manual;
  f.state.activeToken = 'claude-1';
  f.controller.sync();
  assert.equal(f.activeTimers(), 1);
  f.requests[3].resolve({provider: 'claude', status: 'available', windows: []});
  await Promise.resolve();
  f.state.activeToken = 'ag-one';
  f.controller.sync();
  f.requests[4].resolve({provider: 'antigravity', status: 'available', windows: []});
  await Promise.resolve();
  assert.equal(f.activeTimers(), 0, 'switching from polled to pushed provider clears the interval');
  const count = f.requests.length;
  f.tick(); // Model a timer callback already queued before clearInterval.
  assert.equal(f.requests.length, count);
  f.controller.stop();
});

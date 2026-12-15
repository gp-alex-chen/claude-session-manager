import test from 'node:test';
import assert from 'node:assert/strict';
import {createReviewDeletionController} from '../src/reviews/deletion.js';
function fixture(options={}){
 let documentRef;
 class Node{
  constructor(tag,cls,text){this.tag=tag;this.className=cls||'';this.textContent=text||'';this.children=[];this.listeners=new Map();}
  append(...items){this.children.push(...items);}appendChild(node){this.children.push(node);return node;}setAttribute(){}
  addEventListener(name,fn){this.listeners.set(name,fn);}click(){return this.listeners.get('click')?.({target:this});}focus(){documentRef.activeElement=this;}
  querySelectorAll(selector){const all=this.children.flatMap(v=>[v,...v.querySelectorAll('*')]);return all.filter(v=>selector==='*'||selector.startsWith('#')&&v.id===selector.slice(1)||selector.startsWith('.')&&v.className.split(' ').includes(selector.slice(1))||v.tag===selector);}
  querySelector(selector){return this.querySelectorAll(selector)[0];}
 }
 documentRef={body:new Node('body')};const state={reviewSessions:[{id:'review'}]},calls=[],removed=[],statuses=[];
 let info={reviewId:'review',id:'native-child',name:'审核',provider:'claude',dir:'fixture',supported:true,running:false,exists:true,pending:false,...options.info};
 const backend={GetReviewDeleteInfo:options.GetReviewDeleteInfo||(async()=>info),
  DeleteNativeReview:options.DeleteNativeReview||(async id=>{calls.push(['delete',id]);return{stage:'deleted',message:'原生删除成功'};}),
  CheckReviewDeletion:async id=>{calls.push(['check',id]);return{stage:'deleted',message:'已核验'};}};
 const controller=createReviewDeletionController({state,backend,documentRef,el:(...args)=>new Node(...args),workspaceRoot:new Node('main'),setStatus:(...args)=>statuses.push(args),onDeleted:result=>{removed.push(result);state.reviewSessions=[];},onChange:options.onChange});
 return{controller,state,calls,removed,statuses,q:s=>documentRef.body.querySelector(s),setInfo:value=>{info={...info,...value};}};
}
test('native review deletion confirms a specific target and removes it only after backend success',async()=>{
 const f=fixture();f.controller.open({reviewId:'review'});await Promise.resolve();await Promise.resolve();
 assert.match(f.q('.review-delete-details').textContent,/native-child/);assert.equal(f.q('.review-delete-confirm').disabled,false);
 await f.q('.review-delete-confirm').click();assert.deepEqual(f.calls,[['delete','review']]);assert.deepEqual(f.removed,[{reviewId:'review',targetId:'native-child'}]);assert.equal(f.q('#review-delete-overlay').hidden,true);
});
test('unsupported Agent offers manual native instructions and read-only verification without delete fallback',async()=>{
 const f=fixture({info:{supported:false,instructions:'输入 /resume，按 F4'}});f.controller.open({reviewId:'review'});await Promise.resolve();await Promise.resolve();
 assert.equal(f.q('.review-delete-confirm').hidden,true);assert.match(f.q('.review-note').textContent,/原会话/);
 await f.q('.review-delete-verify').click();assert.deepEqual(f.calls,[['check','review']]);
});
test('running review confirms one backend close-and-delete action without a separate terminal close',async()=>{
 const f=fixture({info:{running:true}});f.controller.open({reviewId:'review'});await Promise.resolve();
 assert.equal(f.q('.review-delete-confirm').disabled,false);assert.equal(f.q('.review-delete-verify').disabled,true);
 assert.match(f.q('.review-note').textContent,/关闭审核终端/);
 assert.equal(f.q('#review-delete-overlay').children[0].children[3].hidden,true);
 await f.q('.review-delete-confirm').click();assert.deepEqual(f.calls,[['delete','review']]);
});
test('pending native deletion cannot replay a destructive request',async()=>{
 const f=fixture({info:{pending:true}});f.controller.open({reviewId:'review'});await Promise.resolve();
 assert.equal(f.q('.review-delete-confirm').disabled,true);await f.q('.review-delete-confirm').click();assert.equal(f.calls.length,0);
});

test('busy close can be confirmed again without manually closing the terminal',async()=>{
 let calls=0;
 const f=fixture({info:{running:true},DeleteNativeReview:async()=>++calls===1?{stage:'close_retry',message:'暂时忙碌，尚未原生删除'}:{stage:'deleted'}});
 f.controller.open({reviewId:'review'});await Promise.resolve();await f.q('.review-delete-confirm').click();
 assert.equal(calls,1);assert.equal(f.q('.review-delete-confirm').disabled,false);assert.equal(f.removed.length,0);
 await f.q('.review-delete-confirm').click();assert.equal(calls,2);assert.equal(f.removed.length,1);
});
test('successful native deletion is not reported as failure when UI history refresh fails',async()=>{
 const f=fixture({onChange:async()=>{throw Error('history unavailable');}});f.controller.open({reviewId:'review'});await Promise.resolve();await f.q('.review-delete-confirm').click();
 assert.equal(f.q('#review-delete-overlay').hidden,true);assert.match(f.statuses[0][0],/原生已删除/);assert.equal(f.statuses[0][1],'warn');assert.equal(f.calls.length,1);
});

test('closed and reopened deletion panel ignores a late target status response',async()=>{
 let resolveOld;
 const f=fixture({GetReviewDeleteInfo:id=>id==='old'?new Promise(resolve=>{resolveOld=resolve;}):Promise.resolve({id:'new-native',name:'新目标',provider:'codex',dir:'fixture',supported:true,exists:true})});
 f.controller.open({reviewId:'old'});f.controller.close();f.controller.open({reviewId:'new'});await Promise.resolve();
 resolveOld({id:'old-native',name:'旧目标',provider:'claude',dir:'fixture',supported:true,exists:true});await Promise.resolve();await Promise.resolve();
 assert.match(f.q('.review-delete-details').textContent,/new-native/);assert.doesNotMatch(f.q('.review-delete-details').textContent,/old-native/);
});

test('duplicate clicks cannot submit native deletion twice while the first response is pending',async()=>{
 let complete,calls=0;
 const f=fixture({DeleteNativeReview:()=>{calls++;return new Promise(resolve=>{complete=resolve;});}});
 f.controller.open({reviewId:'review'});await Promise.resolve();
 const first=f.q('.review-delete-confirm').click();await f.q('.review-delete-confirm').click();assert.equal(calls,1);
 complete({stage:'deleted'});await first;assert.equal(f.removed.length,1);
});

test('reopening deletion dialog clears previous target details while loading and provides header close button', async () => {
  let resolveSecond;
  const f = fixture({
    GetReviewDeleteInfo: (id) => id === 'first'
      ? Promise.resolve({id: 'first-native', name: '旧目标', provider: 'claude', dir: 'old-dir', supported: true, exists: true})
      : new Promise(resolve => { resolveSecond = resolve; }),
  });
  f.controller.open({reviewId: 'first'});
  await Promise.resolve();
  assert.match(f.q('.review-delete-details').textContent, /first-native/);
  f.controller.close();
  f.controller.open({reviewId: 'second'});
  assert.equal(f.q('.review-delete-details').textContent, '', 'stale details must be cleared immediately on reopen');
  assert.ok(f.q('.review-close'), 'deletion dialog should expose a header close button');
  resolveSecond({id: 'second-native', name: '新目标', provider: 'codex', dir: 'new-dir', supported: true, exists: true});
  await Promise.resolve();
  assert.match(f.q('.review-delete-details').textContent, /second-native/);
});

test('refresh failure clears stale deletion info, disables confirm button, and resets scope text', async () => {
  let fail = false;
  const f = fixture({
    GetReviewDeleteInfo: async () => {
      if (fail) throw Error('后端核验超时');
      return {id: 'first-native', name: '旧目标', provider: 'claude', dir: 'old-dir', supported: true, running: true, exists: true};
    },
  });
  f.controller.open({reviewId: 'first'});
  await Promise.resolve();
  assert.match(f.q('.review-note').textContent, /关闭审核终端/);
  assert.equal(f.q('.review-delete-confirm').disabled, false);

  fail = true;
  f.controller.close();
  f.controller.open({reviewId: 'second'});
  assert.match(f.q('.review-note').textContent, /将永久删除该审核会话/);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.q('.review-delete-confirm').disabled, true, 'failed load must clear stale info and disable confirm');
  assert.match(f.q('.review-note').textContent, /将永久删除该审核会话/);
  assert.match(f.q('.review-error').textContent, /后端核验超时/);
  await f.q('.review-delete-confirm').click();
  assert.equal(f.calls.length, 0);
});

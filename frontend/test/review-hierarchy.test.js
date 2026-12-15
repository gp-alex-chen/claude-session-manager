import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewHierarchy, retainReviewParents } from '../src/reviews/hierarchy.js';
import { createAppState } from '../src/state/app-state.js';

const rec={id:'review-1',parentId:'parent',parentName:'原会话',runtimeToken:'runtime',childId:'codex:child',provider:'codex',dir:'work',requirement:'检查'};
test('review children follow their parent once, including cross-provider filtered parent context',()=>{
 const state=createAppState();
 const child={id:'codex:child',dir:'work',name:'审阅',provider:'codex'};
 const rows=reviewHierarchy([child,{id:'other',dir:'work'}],[rec],state,[]);
 assert.deepEqual(rows.map(v=>v.id),['other','parent','codex:child']);
 assert.equal(rows[1].reviewContext,true);
 assert.equal(rows[2].reviewParentId,'parent');
 assert.deepEqual(retainReviewParents(rows,[rows[2]]).map(v=>v.id),['parent','codex:child']);
});

test('review parent context prefers structured session provider over history and key prefix',()=>{
 const state=createAppState();
 const parentId='codex:legacy-parent';
 state.sessionProviders.set(parentId,'antigravity');
 const child={id:rec.childId,dir:'work',name:'审阅',provider:'codex'};
 const original={id:parentId,provider:'claude',name:'历史标题'};
 const rows=reviewHierarchy([child],[{...rec,parentId}],state,[original]);
 assert.deepEqual(rows.map(row=>row.id),[parentId,child.id]);
 assert.equal(rows[0].provider,'antigravity');
 assert.equal(rows[0].name,original.name);
 assert.equal(rows[0].reviewContext,true);
 assert.equal(rows[1].provider,'codex');
 assert.equal(original.provider,'claude');
 assert.equal(state.sessionProviders.get(parentId),'antigravity');
});

test('review parent context uses explicit history provider and supports older untyped keys',()=>{
 const cases=[
  {id:'codex:explicit',history:[{id:'codex:explicit',provider:'antigravity'}],want:'antigravity'},
  {id:'codex:old',history:[],want:'codex'},
  {id:'antigravity:old',history:[],want:'antigravity'},
  {id:'old-claude',history:[],want:'claude'},
 ];
 for(const {id,history,want} of cases){
  const state=createAppState();
  const rows=reviewHierarchy([{id:rec.childId,provider:'codex'}],[{...rec,parentId:id}],state,history);
  assert.equal(rows.find(row=>row.id===id).provider,want,id);
 }
});
test('live review remains visible before native history and does not migrate on runtime /new',()=>{
 const state=createAppState();state.terminals.set('runtime',{exited:false});
 state.newToReal.set('runtime','codex:child');
 const rows=reviewHierarchy([], [rec],state,[]);
 assert.deepEqual(rows.map(v=>v.id),['parent','codex:child']);
 state.newToReal.set('runtime','codex:another');
 assert.deepEqual(reviewHierarchy([{id:'codex:another',dir:'work'}],[rec],state,[]).map(v=>v.id),['codex:another']);
 assert.deepEqual(reviewHierarchy([], [rec],createAppState(),[]),[]);
});

test('restored Antigravity reviewer retains its canonical terminal identity and live host',()=>{
 const state=createAppState();
 const child={id:'antigravity:saved',dir:'work',name:'已保存的审核',provider:'antigravity'};
 const host={fixture:true};state.terminals.set(child.id,{exited:false,host});
 const record={...rec,provider:'antigravity',runtimeToken:'new-antigravity-review-old',childId:child.id};
 const rows=reviewHierarchy([child],[record],state,[]);
 assert.deepEqual(rows.map(v=>v.id),['parent',child.id]);
 assert.equal(rows[1].temporary,undefined);
 assert.equal(state.terminals.get(rows[1].id).host,host);
});

test('a deletion awaiting verification remains visible as a review without recreating a terminal',()=>{
 const state=createAppState();state.reviewDeletions=[{reviewId:rec.id,targetId:rec.childId,phase:'pending'}];
 const rows=reviewHierarchy([], [rec], state, []);
 assert.deepEqual(rows.map(row=>row.id),['parent',rec.childId]);assert.equal(rows[1].deletionPending,true);assert.equal(rows[1].time,'删除结果待核验');assert.equal(state.terminals.size,0);
});

test('promoted Antigravity reviewer stays canonical and an ambiguous detached runtime does not hijack the saved review child',()=>{
 const state=createAppState();
 const child={id:'antigravity:child',dir:'work',name:'AG 审核',provider:'antigravity'};
 const record={...rec,provider:'antigravity',runtimeToken:'new-antigravity-review-1',childId:child.id};
 state.terminals.set(record.runtimeToken,{exited:false});
 state.newToReal.set(record.runtimeToken,child.id);
 state.realToNew.set(child.id,record.runtimeToken);
 const promoted=reviewHierarchy([child],[record],state,[]);
 assert.deepEqual(promoted.map(row=>row.id),['parent',child.id]);
 assert.equal(promoted[1].temporary,undefined);
 assert.equal(promoted[1].reviewId,record.id);

 state.newToReal.delete(record.runtimeToken);
 state.realToNew.delete(child.id);
 state.pendingNew.push({token:record.runtimeToken,dir:'work',provider:'antigravity',name:'已切换终端',ambiguous:true});
 const detached=reviewHierarchy([child,{id:record.runtimeToken,dir:'work',name:'已切换终端',provider:'antigravity',temporary:true}],[record],state,[]);
 assert.deepEqual(detached.map(row=>row.id),[record.runtimeToken,'parent',child.id]);
 assert.equal(detached[0].reviewId,undefined);
 assert.equal(detached[2].reviewId,record.id);
});

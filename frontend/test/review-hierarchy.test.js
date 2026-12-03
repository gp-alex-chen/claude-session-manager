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

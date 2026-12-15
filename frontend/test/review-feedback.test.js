import test from 'node:test';
import assert from 'node:assert/strict';

test('feedback receipt polling follows custom file mode and explicit built-in overrides', async () => {
  for (const [provider, mode, expected] of [['custom', 'terminal_guarded', true], ['antigravity', 'rpc', false]]) {
    const state = {agentProviders: new Map([[provider, {fileSendMode: mode}]])};
    const f = fixture({GetReviewFeedbackView: async () => ({
      review: {id: 'review', parentId: provider + ':parent', parentProvider: provider},
      report: {id: 'report', body: 'pinned', hash: 'hash'}, feedback: [], fileTasks: [{id: 'task', stage: 'submitted'}],
    })}, {state});
    await f.controller.open({reviewId: 'review'});assert.equal(f.hasTimer(), expected);f.controller.stop();
  }
});
import {createReviewFeedbackController} from '../src/reviews/feedback.js';

function fixture(overrides = {}, options = {}) {
  let documentRef, tick;
  let timeoutID = 0;const timeouts = new Map();
  class Node {
    constructor(tag, cls = '', text = '') {Object.assign(this,{tag,className:cls,textContent:text,children:[],value:'',dataset:{},listeners:new Map(),hidden:false});}
    set innerHTML(value) {this.children = [];}
    append(...nodes) {this.children.push(...nodes);}
    appendChild(node) {this.children.push(node);return node;}
    setAttribute() {}
    addEventListener(type, fn) {this.listeners.set(type,fn);}
    click() {return this.listeners.get('click')?.({target:this});}
    focus() {documentRef.activeElement=this;}
    querySelectorAll(selector) {const nodes=this.children.flatMap(node=>[node,...node.querySelectorAll('*')]);return nodes.filter(node=>selector.split(',').some(value=>{const s=value.trim();return s==='*'||s.startsWith('#')&&node.id===s.slice(1)||s.startsWith('.')&&node.className.split(' ').includes(s.slice(1))||node.tag===s;}));}
    querySelector(selector) {return this.querySelectorAll(selector)[0];}
  }
  documentRef={body:new Node('body')};
  const workspaceRoot=new Node('main'),queued=[],opened=[],statuses=[];
  let report={id:'report-1',body:'original audit',hash:'abcdef123456'},feedback=[];
  const backend={
    GetReviewFeedbackView:async id=>({review:{id,parentId:'codex:parent',parentName:'A',dir:'project'},report,feedback:[...feedback],canAutoSend:true,capabilityNote:'wait for idle'}),
    CaptureReviewReport:async()=>report,
    QueueReviewFeedback:async req=>{queued.push(req);const item={id:'delivery',stage:'queued',message:'waiting'};feedback=[item];return item;},
    CancelReviewFeedback:async()=>{feedback=feedback.map(item=>({...item,stage:'canceled'}));},
    ...overrides,
  };
  const controller=createReviewFeedbackController({state:options.state,backend,documentRef,workspaceRoot,el:(...args)=>new Node(...args),setStatus:(...args)=>statuses.push(args),onOpenParent:async parent=>opened.push(parent),onFileFeedback:options.onFileFeedback,setIntervalFn:fn=>{tick=fn;return 1;},clearIntervalFn:()=>{tick=null;},
    setTimeoutFn:(callback,delay)=>{timeouts.set(++timeoutID,{callback,delay});return timeoutID;},clearTimeoutFn:id=>timeouts.delete(id)});
  return {controller,backend,documentRef,workspaceRoot,queued,opened,statuses,q:s=>documentRef.body.querySelector(s),tick:()=>tick?.(),hasTimer:()=>Boolean(tick)||timeouts.size>0,timerDelay:()=>timeouts.values().next().value?.delay,fireTimer:()=>{const [id,timer]=timeouts.entries().next().value;timeouts.delete(id);return timer.callback();},setReport:value=>{report=value;},setFeedback:value=>{feedback=value;}};
}

test('feedback pins the reviewed version, preserves optional opinions during delivery updates and confirms one delivery', async()=>{
  const f=fixture();await f.controller.open({reviewId:'review'});
  assert.equal(f.queued.length,0);assert.equal(f.workspaceRoot.inert,true);
  f.q('#review-feedback-body').value='user approved subset';
  f.setReport({id:'report-2',body:'later output',hash:'99999999'});
  await f.controller.observeDeliveryChanged({kind:'review_feedback',reviewId:'review'});
  assert.equal(f.q('#review-feedback-body').value,'user approved subset');
  await f.q('#review-feedback-send').click();
  assert.deepEqual(f.queued,[{reviewId:'review',reportId:'report-1',body:'original audit',instruction:'user approved subset'}]);
  assert.equal(f.opened.length,0,'queue must not bypass backend restoration by opening a native session');
  assert.match(f.q('.review-feedback-history').children[0].children[0].textContent,/待发送/);
  await f.q('#review-feedback-refresh').click();
  assert.equal(f.q('#review-feedback-body').value,'user approved subset');
  assert.equal(f.q('#review-report-preview').textContent,'later output');
  await f.q('#review-feedback-parent').click();assert.equal(f.opened[0].id,'codex:parent','explicit parent button remains available');
  f.controller.close();assert.equal(f.workspaceRoot.inert,false);assert.equal(f.hasTimer(),false);
});

test('duplicate confirm does not start a second in-flight request and unknown delivery offers no retry', async()=>{
  let finish;
  const f=fixture({QueueReviewFeedback:request=>{f.queued.push(request);return new Promise(resolve=>{finish=resolve;});}});
  await f.controller.open({reviewId:'review'});
  const first=f.q('#review-feedback-send').click();await f.q('#review-feedback-send').click();
  assert.equal(f.queued.length,1);
  finish({id:'delivery',stage:'unknown'});await first;
  f.setFeedback([{id:'delivery',stage:'unknown',message:'do not retry'}]);await f.controller.observeDeliveryChanged({kind:'review_feedback',reviewId:'review'});
  const row=f.q('.review-feedback-record');assert.equal(row.children[0].textContent,'结果未知');assert.equal(row.children.length,2);
  f.controller.stop();
});

test('unsupported sender saves feedback without opening or writing to a native terminal', async()=>{
  const f=fixture();const original=f.backend.GetReviewFeedbackView;
  f.backend.GetReviewFeedbackView=async id=>({...await original(id),canAutoSend:false,capabilityNote:'no native receipt'});
  await f.controller.open({reviewId:'review'});
  assert.equal(f.q('#review-feedback-send').textContent,'保存反馈（待发送）');
  await f.q('#review-feedback-send').click();assert.equal(f.queued.length,1);assert.equal(f.opened.length,0);
  const row=f.q('.review-feedback-record');await row.children[2].click();
  assert.equal(f.q('.review-feedback-record').children[0].textContent,'已取消');
  f.controller.stop();
});

test('a closed panel ignores late data and does not restart its timer', async()=>{
  let finish;
  const f=fixture({GetReviewFeedbackView:()=>new Promise(resolve=>{finish=resolve;})});
  const opening=f.controller.open({reviewId:'old'});f.controller.close();
  finish({review:{parentName:'old'},report:null,feedback:[],canAutoSend:true});await opening;
  assert.equal(f.q('#review-feedback-overlay').hidden,true);assert.equal(f.workspaceRoot.inert,false);assert.equal(f.hasTimer(),false);
});

test('capture pins its returned version even when another capture changed the server current report', async()=>{
  const f=fixture({CaptureReviewReport:async()=>({id:'v1',body:'captured v1',hash:'11111111'})});
  await f.controller.open({reviewId:'review'});f.setReport({id:'v2',body:'other capture',hash:'22222222'});
  await f.q('#review-feedback-refresh').click();assert.equal(f.q('#review-feedback-body').value,'');assert.equal(f.q('#review-report-preview').textContent,'captured v1');
  await f.q('#review-feedback-send').click();assert.equal(f.queued[0].reportId,'v1');f.controller.stop();
});

test('file feedback saves optional opinions separately and hands off without queuing the legacy sender',async()=>{
  const saved=[],handoff=[];
  const f=fixture({GetReviewFeedbackView:async()=>({review:{id:'review',parentId:'antigravity:parent',parentName:'A',dir:'project'},report:{id:'v1',body:'report',hash:'12345678'},reportPath:'project/.theone/reviews/review/report.md',feedback:[],fileTasks:[],canSendFile:true}),SaveReviewFeedbackFile:async req=>{saved.push(req);return{path:'project/.theone/reviews/review/feedback-hash.md',hash:'hash',size:10};}}, {onFileFeedback:async value=>handoff.push(value)});
  await f.controller.open({reviewId:'review'});f.q('#review-feedback-body').value='只核对第一个问题，暂不修改代码';
  await f.q('#review-feedback-send').click();
  assert.deepEqual(saved,[{reviewId:'review',reportId:'v1',body:'只核对第一个问题，暂不修改代码',instruction:''}]);
  assert.equal(f.queued.length,0);assert.equal(handoff.length,1);assert.equal(handoff[0].session.id,'antigravity:parent');assert.equal(handoff[0].file.hash,'hash');
  assert.equal(f.q('#review-feedback-overlay').hidden,true);assert.equal(f.hasTimer(),false);
});

test('file feedback defaults to empty optional opinions and sends the original report without special requirements',async()=>{
  const saved=[],handoff=[];
  const f=fixture({GetReviewFeedbackView:async()=>({review:{id:'review',parentId:'antigravity:parent',parentName:'A',dir:'project'},report:{id:'v1',body:'original audit',hash:'12345678'},reportPath:'project/report.md',feedback:[],fileTasks:[],canSendFile:true}),SaveReviewFeedbackFile:async req=>{saved.push(req);return{path:'project/report.md',hash:'report-hash',size:14};}}, {onFileFeedback:async value=>handoff.push(value)});
  await f.controller.open({reviewId:'review'});
  assert.equal(f.q('#review-feedback-body').value,'');
  assert.equal(f.q('#review-report-preview').textContent,'original audit');
  assert.equal(f.q('#review-feedback-send').disabled,false);
  await f.q('#review-feedback-send').click();
  assert.deepEqual(saved,[{reviewId:'review',reportId:'v1',body:'',instruction:''}]);
  assert.equal(handoff[0].file.path,'project/report.md');
  assert.equal(handoff[0].instruction,'请读取这份审核报告，并在当前会话反馈核对结果。');
  assert.equal(f.queued.length,0);f.controller.stop();
});

test('legacy pending feedback stays visible after many file deliveries',async()=>{
  const f=fixture({GetReviewFeedbackView:async()=>({review:{id:'review',parentId:'codex:parent',parentName:'A',dir:'project'},report:{id:'v1',body:'report',hash:'12345678'},feedback:[{id:'old-queued',stage:'queued',message:'旧反馈仍待发送'}],fileTasks:Array.from({length:12},(_,i)=>({id:'file-'+i,stage:'accepted',message:'已接收'})),canSendFile:true})});
  await f.controller.open({reviewId:'review'});
  const pending=f.q('.review-feedback-history').children.find(row=>row.dataset.feedbackId==='old-queued');
  assert.ok(pending);assert.equal(pending.children.at(-1).textContent,'取消发送');f.controller.stop();
});

test('idempotent accepted and unknown responses never reopen the parent or claim a new queued send', async()=>{
  for(const stage of ['accepted','unknown']){
    const f=fixture({QueueReviewFeedback:async()=>({id:'existing',stage})});await f.controller.open({reviewId:'review'});
    await f.q('#review-feedback-send').click();assert.equal(f.opened.length,0);
    assert.match(f.statuses.at(-1)[0],stage==='accepted'?/已被原会话接收/:/不会自动发送|不会自动重发/);f.controller.stop();
  }
});

test('a pending status update keeps the opinion field focused and lets the user prepare the pinned report', async () => {
  const saved = [], handoff = [];
  const f = fixture({
    SaveReviewFeedbackFile: async request => {
      saved.push(request);
      return {path: 'project/report.md', hash: 'report-hash'};
    },
  }, {onFileFeedback: async value => handoff.push(value)});
  const original = f.backend.GetReviewFeedbackView;
  f.backend.GetReviewFeedbackView = async id => ({...await original(id), canSendFile: true});
  await f.controller.open({reviewId: 'review'});
  const body = f.q('#review-feedback-body');
  const send = f.q('#review-feedback-send');
  assert.equal(f.documentRef.activeElement, body);
  body.value = '请核对本轮修复';
  const pending = Promise.withResolvers();
  f.backend.GetReviewFeedbackView = () => pending.promise;
  const polling = f.controller.observeDeliveryChanged({kind:'review_feedback',reviewId:'review'});
  f.setReport({id: 'report-2', body: 'new version', hash: '87654321'});
  try {
    assert.equal(body.disabled, false);
    assert.equal(f.documentRef.activeElement, body);
    assert.equal(send.disabled, false);
    await send.click();
  } finally {
    pending.resolve({...await original('review'), canSendFile: true});
    await polling;
  }
  assert.deepEqual(saved, [{reviewId: 'review', reportId: 'report-1', body: '请核对本轮修复', instruction: ''}]);
  assert.equal(handoff.length, 1);
});

test('status refreshes keep the report-version error visible until the user reloads the report', async () => {
  const f = fixture({
    SaveReviewFeedbackFile: async () => {throw Error('审核报告文件已变化，请点击“读取最新报告”后再回传');},
  }, {onFileFeedback: () => assert.fail('the stale report must not reach confirmation')});
  const original = f.backend.GetReviewFeedbackView;
  f.backend.GetReviewFeedbackView = async id => ({...await original(id), canSendFile: true});
  await f.controller.open({reviewId: 'review'});
  await f.q('#review-feedback-send').click();
  const message = f.q('.review-feedback-dialog').children.find(node => node.textContent.includes('审核报告文件已变化'));
  assert.ok(message);
  await f.controller.observeDeliveryChanged({kind:'review_feedback',reviewId:'review'});
  assert.match(message.textContent, /请点击“读取最新报告”后再回传/);
  await f.q('#review-feedback-refresh').click();
  assert.match(message.textContent, /留空只回传审核报告/);
  f.controller.stop();
});

test('feedback without unresolved AG file receipts has no timer and refreshes only matching delivery events', async () => {
  const f = fixture();let reads = 0;const original = f.backend.GetReviewFeedbackView;
  f.backend.GetReviewFeedbackView = async id => {reads++;return {...await original(id), fileTasks: [{id: 'codex-pending', stage: 'submitted'}]};};
  await f.controller.open({reviewId: 'review'});assert.equal(f.hasTimer(), false);
  f.q('#review-feedback-body').value = '保留我的意见';f.setReport({id: 'new-report', body: 'new', hash: 'new-hash'});
  await f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'other'});
  await f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'other'});assert.equal(reads, 1);
  await f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'review'});
  await f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'codex:parent'});
  assert.equal(reads, 3);assert.equal(f.q('#review-feedback-body').value, '保留我的意见');
  assert.equal(f.q('#review-report-preview').textContent, 'original audit');assert.equal(f.hasTimer(), false);f.controller.stop();
});

test('delivery events during initial load and capture coalesce without replacing the pinned version or draft', async () => {
  const f = fixture();const original = f.backend.GetReviewFeedbackView;let finishInitial, finishCapture, reads = 0;
  f.backend.GetReviewFeedbackView = id => {reads++;return reads === 1 ? new Promise(resolve => {finishInitial = resolve;}) : original(id);};
  const opening = f.controller.open({reviewId: 'review'});
  f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'review'});
  f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'review'});
  finishInitial(await original('review'));await opening;assert.equal(reads, 2);
  f.q('#review-feedback-body').value = 'capture时也保留';
  f.backend.CaptureReviewReport = () => new Promise(resolve => {finishCapture = resolve;});
  const capture = f.q('#review-feedback-refresh').click();
  f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'review'});
  f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'review'});
  assert.equal(reads, 2);finishCapture({id: 'captured', body: 'captured version', hash: 'capture-hash'});await capture;
  assert.equal(reads, 4);assert.equal(f.q('#review-report-preview').textContent, 'captured version');
  assert.equal(f.q('#review-feedback-body').value, 'capture时也保留');f.controller.stop();
});

test('AG submitted feedback receipts use one-shot backoff and stop as soon as all are terminal', async () => {
  let stage = 'submitted', reads = 0;
  const f = fixture({GetReviewFeedbackView: async () => {reads++;return {
    review: {id: 'review', parentId: 'antigravity:parent', parentProvider: 'antigravity', parentName: 'Parent'},
    report: {id: 'report', body: 'pinned', hash: 'report-hash'}, feedback: [], fileTasks: [{id: 'task', stage}], canSendFile: true};}});
  await f.controller.open({reviewId: 'review'});assert.equal(f.timerDelay(), 1500);
  await f.fireTimer();assert.equal(f.timerDelay(), 3000);await f.fireTimer();assert.equal(f.timerDelay(), 6000);
  stage = 'accepted';await f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'antigravity:parent'});
  assert.equal(f.hasTimer(), false);assert.equal(reads, 4);
  stage = 'submitted';await f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'antigravity:parent'});
  assert.equal(f.timerDelay(), 1500);f.controller.close();assert.equal(f.hasTimer(), false);
  await f.controller.open({reviewId: 'review'});assert.equal(f.timerDelay(), 1500);f.controller.stop();assert.equal(f.hasTimer(), false);
});

test('feedback file events during initial lookup are matched after the parent becomes known', async () => {
  let finish, reads = 0;
  const result = stage => ({review: {id: 'review', parentId: 'antigravity:parent', parentName: 'Parent'},
    report: {id: 'report', body: 'pinned', hash: 'report-hash'}, feedback: [], fileTasks: [{id: 'task', stage}]});
  const f = fixture({GetReviewFeedbackView: () => ++reads === 1 ? new Promise(resolve => {finish = resolve;}) : Promise.resolve(result('accepted'))});
  const opening = f.controller.open({reviewId: 'review'});
  f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'unrelated'});
  f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'antigravity:parent'});
  finish(result('submitted'));await opening;
  assert.equal(reads, 2);assert.equal(f.hasTimer(), false);assert.equal(f.q('.review-feedback-record').children[0].textContent, '已接收');f.controller.stop();
});

test('delivery events during cancellation merge into its subsequent status read and preserve the draft', async () => {
  let finish, reads = 0;const f = fixture({CancelReviewFeedback: () => new Promise(resolve => {finish = resolve;})});
  f.setFeedback([{id: 'queued', stage: 'queued'}]);const original = f.backend.GetReviewFeedbackView;
  f.backend.GetReviewFeedbackView = id => {reads++;return original(id);};
  await f.controller.open({reviewId: 'review'});f.q('#review-feedback-body').value = '取消期间的草稿';
  const canceling = f.q('.review-feedback-record').children[2].click();
  f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'review'});
  f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'review'});assert.equal(reads, 1);
  finish();await canceling;assert.equal(reads, 2);assert.equal(f.q('#review-feedback-body').value, '取消期间的草稿');
  assert.equal(f.q('#review-report-preview').textContent, 'original audit');f.controller.stop();
});

test('feedback close and reopen discard old delivery work and do not arm an old AG receipt timer', async () => {
  let finish;const original = {review: {id: 'old', parentId: 'antigravity:old'},
    report: {id: 'old', body: 'old report', hash: 'old-hash'}, feedback: [], fileTasks: [{id: 'old', stage: 'submitted'}]};
  const f = fixture({GetReviewFeedbackView: id => id === 'old' ? new Promise(resolve => {finish = resolve;})
    : Promise.resolve({review: {id, parentId: 'codex:new'}, report: {id: 'new', body: 'new report', hash: 'new-hash'}, feedback: []})});
  const old = f.controller.open({reviewId: 'old'});f.controller.observeDeliveryChanged({kind: 'review_feedback', reviewId: 'old'});
  f.controller.close();await f.controller.open({reviewId: 'new'});finish(original);await old;
  assert.equal(f.q('#review-report-preview').textContent, 'new report');assert.equal(f.hasTimer(), false);f.controller.stop();
});

test('missing initial report shows friendly empty message when auto-capture fails and disables footer close while busy', async () => {
  let finishSend;
  const f = fixture({
    GetReviewFeedbackView: async () => ({
      review: {id: 'review', parentId: 'codex:parent', parentName: 'A', dir: 'project'},
      report: null, feedback: [], canAutoSend: true,
    }),
    CaptureReviewReport: async () => { throw Error('no report output yet'); },
  });
  await f.controller.open({reviewId: 'review'});
  const status = f.q('.review-feedback-dialog').children.find(node => node.textContent.includes('尚无已保存的报告'));
  assert.ok(status, 'auto-capture error on initial empty report must show friendly message');
  f.controller.stop();

  const f2 = fixture({
    QueueReviewFeedback: () => new Promise(resolve => { finishSend = resolve; }),
  });
  await f2.controller.open({reviewId: 'review'});
  const footerCancel = f2.q('.review-footer').children[0];
  assert.equal(footerCancel.disabled, false);
  const sending = f2.q('#review-feedback-send').click();
  assert.equal(footerCancel.disabled, true);
  finishSend({id: 'delivery', stage: 'queued'});
  await sending;
  assert.equal(footerCancel.disabled, false);
  f2.controller.stop();
});

test('non-empty auto-capture errors surface exact backend error and reopening clears stale meta on load failure', async () => {
  const f = fixture({
    GetReviewFeedbackView: async () => ({
      review: {id: 'review', parentId: 'codex:parent', parentName: 'A', dir: 'project'},
      report: null, feedback: [], canAutoSend: true,
    }),
    CaptureReviewReport: async () => { throw Error('报告必须是普通 UTF-8 文件，且最多64 KiB'); },
  });
  await f.controller.open({reviewId: 'review'});
  const status1 = f.q('.review-feedback-dialog').children.find(node => node.className === 'review-note');
  assert.match(status1.textContent, /报告必须是普通 UTF-8 文件，且最多64 KiB/);
  assert.doesNotMatch(status1.textContent, /尚无已保存的报告/);
  f.controller.stop();

  const f2 = fixture({
    GetReviewFeedbackView: async (id) => {
      if (id === 'first') {
        return {
          review: {id: 'first', parentId: 'codex:first', parentName: '旧目标', dir: 'project-old'},
          report: {id: 'rep-1', body: '旧报告', hash: 'h1'}, feedback: [], canAutoSend: true,
        };
      }
      throw Error('读取第二份审核失败');
    },
  });
  await f2.controller.open({reviewId: 'first'});
  assert.match(f2.q('.review-parent').textContent, /旧目标/);
  f2.controller.close();
  await f2.controller.open({reviewId: 'second'});
  const status2 = f2.q('.review-feedback-dialog').children.find(node => node.className === 'review-note');
  assert.equal(f2.q('.review-parent').textContent, '', 'stale meta text must clear when reopening fails');
  assert.equal(f2.q('.review-parent').title, '', 'stale meta title must clear when reopening fails');
  assert.match(status2.textContent, /读取第二份审核失败/);
  f2.controller.stop();
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createFileInstructionController} from '../src/sessions/file-instructions.js';

test('manual file mode never automatically prepares or sends an ordinary file', async () => {
  const state = {agentProviders: new Map([['custom', {fileSendMode: 'manual'}]])};
  const f = fixture({}, state);
  await f.controller.open({id: 'custom:one', provider: 'custom', name: 'Manual'},
    {file: {path: 'D:/fixture/instructions.md', hash: 'confirmed'}, instruction: 'review'});
  assert.equal(f.q('#file-instruction-send').disabled, true);
  await f.q('#file-instruction-send').click();assert.equal(f.prepared.length, 0);assert.equal(f.sent.length, 0);
  f.controller.stop();
});

test('file modes support custom guarded receipts and manual continuation while overriding built-in defaults', async () => {
  const state = {agentProviders: new Map([
    ['custom', {name: 'Custom', fileSendMode: 'terminal_guarded'}],
    ['antigravity', {fileSendMode: 'rpc'}],
    ['manual', {name: 'Manual', fileSendMode: 'manual'}],
  ])};
  const f = fixture({ListFileInstructions: async () => [{id: 'pending', stage: 'submitted'}]}, state);
  await f.controller.open({id: 'custom:one', provider: 'custom', name: 'Custom'});
  assert.equal(f.timerDelay(), 1500);
  await f.q('#file-instruction-choose').click();
  assert.match(f.q('#file-instruction-send').textContent, /输入区已就绪/);
  await f.q('#file-instruction-send').click();assert.equal(f.sent[0].ready, true);
  await f.controller.open({id: 'antigravity:one', provider: 'antigravity', name: 'AG'});
  assert.equal(f.hasTimer(), false);
  await f.q('#file-instruction-choose').click();await f.q('#file-instruction-send').click();
  assert.equal(f.sent[1].ready, false);
  await f.controller.open({id: 'manual:one', provider: 'manual', name: 'Manual'},
    {continuation: {reviewId: 'review', body: 'locked material'}});
  assert.equal(f.q('#file-instruction-send').textContent, '复制复审材料');
  await f.q('#file-instruction-send').click();assert.deepEqual(f.copied, ['locked material']);
  assert.match(f.q('#file-instruction-message').textContent, /Manual/);assert.equal(f.sent.length, 2);f.controller.stop();
});

function fixture(overrides = {}, state) {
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
  documentRef={body:new Node('body')};const workspaceRoot=new Node('main'),prepared=[],sent=[],focused=[],items=[],copied=[];
  const backend={
    ChooseInstructionFile:async()=>({path:'D:/fixture/中文 交付.md',hash:'hash',size:12}),
    PrepareFileInstruction:async request=>{prepared.push(request);const item={...request,id:'task-'+prepared.length,stage:'prepared'};items.push(item);return item;},
    SendFileInstruction:async(id,ready)=>{sent.push({id,ready});const item=items.find(item=>item.id===id);Object.assign(item,{stage:'accepted',message:'目标已接收'});return item;},
    ListFileInstructions:async()=>structuredClone(items),...overrides,
  };
  const controller=createFileInstructionController({state,backend,documentRef,workspaceRoot,el:(...args)=>new Node(...args),onFocusTarget:id=>focused.push(id),
    writeClipboard: async text => {copied.push(text);},setIntervalFn:fn=>{tick=fn;return 1;},clearIntervalFn:()=>{tick=null;},
    setTimeoutFn:(callback,delay)=>{timeouts.set(++timeoutID,{callback,delay});return timeoutID;},clearTimeoutFn:id=>timeouts.delete(id)});
  return{controller,backend,documentRef,workspaceRoot,prepared,sent,focused,copied,q:s=>documentRef.body.querySelector(s),hasTimer:()=>Boolean(tick)||timeouts.size>0,timerDelay:()=>timeouts.values().next().value?.delay,fireTimer:()=>{const [id,timer]=timeouts.entries().next().value;timeouts.delete(id);return timer.callback();}};
}

test('each review send panel allows one confirmed task and closes before a later round',async()=>{
  const f=fixture();await f.controller.open({id:'codex:one',provider:'codex',name:'Existing B'});
  assert.equal(f.sent.length,0);assert.equal(f.workspaceRoot.inert,true);
  await f.q('#file-instruction-choose').click();assert.equal(f.prepared.length,0);
  f.q('#file-instruction-requirement').value='复核这一批修改';
  await f.q('#file-instruction-send').click();await f.q('#file-instruction-send').click();
  assert.deepEqual(f.prepared,[{target:'codex:one',path:'D:/fixture/中文 交付.md',instruction:'复核这一批修改',expectedHash:'hash'}]);
  assert.deepEqual(f.sent,[{id:'task-1',ready:false}]);
  assert.equal(f.q('#file-instruction-next'),undefined);
  assert.equal(f.q('#file-instruction-send').hidden,true);
  assert.equal(f.q('#file-instruction-choose').disabled,true);
  await f.q('#file-instruction-choose').click();await f.q('#file-instruction-send').click();assert.equal(f.sent.length,1);
  await f.q('#file-instruction-close').click();assert.equal(f.q('#file-instruction-overlay').hidden,true);assert.equal(f.hasTimer(),false);
  await f.controller.open({id:'codex:one',provider:'codex',name:'Existing B'},{file:{path:'D:/fixture/中文 交付.md',hash:'hash',size:12},instruction:'复核新一轮修改'});
  assert.equal(f.q('#file-instruction-send').hidden,false);await f.q('#file-instruction-send').click();
  assert.equal(f.sent.length,2);assert.equal(f.prepared[1].target,'codex:one');assert.deepEqual(f.focused,['codex:one','codex:one']);
  f.controller.stop();assert.equal(f.workspaceRoot.inert,false);assert.equal(f.hasTimer(),false);
});

test('AG uses a one-time ready confirmation on the send button',async()=>{
  const f=fixture();await f.controller.open({id:'antigravity:one',provider:'antigravity',name:'Existing AG'});
  await f.q('#file-instruction-choose').click();assert.match(f.q('#file-instruction-send').textContent,/输入区已就绪/);assert.equal(f.sent.length,0);
  await f.q('#file-instruction-send').click();assert.equal(f.sent[0].ready,true);f.controller.stop();
});

test('guarded input confirmation uses the selected provider short name, including legacy fallback', async () => {
  const state = {agentProviders: new Map([
    ['custom', {name: 'Custom CLI', shortName: 'CC', fileSendMode: 'terminal_guarded'}],
    ['antigravity', {name: 'Antigravity', shortName: 'Custom AG'}],
    ['plain', {name: 'Plain CLI', fileSendMode: 'terminal_guarded'}],
  ])};
  const f = fixture({}, state);
  const check = async (provider, label) => {
    await f.controller.open({id: `${provider}:one`, provider, name: 'Session'});
    const note = f.documentRef.body.querySelectorAll('.review-note').find(node => !node.hidden && node.textContent.startsWith('请确认 '));
    assert.equal(note?.textContent, `请确认 ${label} 当前为普通输入区、输入框为空且没有打开菜单。`);
  };
  await check('custom', 'CC');
  await check('antigravity', 'Custom AG');
  delete state.agentProviders.get('antigravity').shortName;
  await check('antigravity', 'AG');
  await check('plain', 'Plain CLI');
  f.controller.stop();
});

test('unknown request does not auto retry and duplicate in-flight clicks stay single',async()=>{
  let finish;const f=fixture({SendFileInstruction:(id,ready)=>{f.sent.push({id,ready});return new Promise((resolve,reject)=>{finish=reject;});}});
  await f.controller.open({id:'codex:one',provider:'codex',name:'A'});await f.q('#file-instruction-choose').click();
  const pending=f.q('#file-instruction-send').click();await Promise.resolve();await f.q('#file-instruction-send').click();
  finish(Error('connection lost'));await pending;await f.q('#file-instruction-send').click();
  assert.equal(f.sent.length,1);assert.equal(f.q('#file-instruction-send').disabled,true);assert.match(f.q('#file-instruction-message').textContent,/核对目标会话/);f.controller.stop();
});

test('late history cannot restart polling after stop',async()=>{
  let resolve;const f=fixture({ListFileInstructions:()=>new Promise(done=>{resolve=done;})});
  const opening=f.controller.open({id:'codex:one',provider:'codex',name:'A'});f.controller.stop();resolve([]);await opening;
  assert.equal(f.hasTimer(),false);assert.equal(f.q('#file-instruction-overlay').hidden,true);
});

test('native receipt polling replaces the initial AG pending status',async()=>{
  let stage='submitted';
  const f=fixture({SendFileInstruction:async id=>({id,stage,message:'接收待核验'}),ListFileInstructions:async()=>[{id:'task-1',stage,message:stage==='accepted'?'目标 AG 已接收':'接收待核验'}]});
  await f.controller.open({id:'antigravity:one',provider:'antigravity',name:'AG'});await f.q('#file-instruction-choose').click();await f.q('#file-instruction-send').click();
  assert.equal(f.q('#file-instruction-message').textContent,'接收待核验');stage='accepted';await f.controller.refreshStatus();
  assert.equal(f.q('#file-instruction-message').textContent,'目标 AG 已接收');f.controller.stop();
});

test('prefilled feedback file opens ready for confirmation without choosing or sending',async()=>{
  const f=fixture();await f.controller.open({id:'antigravity:one',provider:'antigravity',name:'A'},{file:{path:'D:/project/.theone/reviews/review/feedback.md',hash:'confirmed',size:20},instruction:'核对文件中的审核意见',message:'反馈文件已保存，尚未投递。'});
  assert.equal(f.q('#file-instruction-path').textContent,'D:/project/.theone/reviews/review/feedback.md');assert.equal(f.prepared.length,0);assert.equal(f.sent.length,0);
  await f.q('#file-instruction-send').click();assert.equal(f.prepared[0].expectedHash,'confirmed');assert.equal(f.sent[0].ready,true);f.controller.stop();
});

test('continuation confirmation locks the material and binds the file task to the review', async () => {
  const f = fixture();
  const dismissals = [];
  const session = {id: 'codex:existing-review', provider: 'codex', name: '首轮审核'};
  const preset = {file: {path: 'D:/work/continue.md', hash: 'digest', size: 10},
    continuation: {reviewId: 'saved-review', body: '复审要求', onDismiss: back => dismissals.push(back)}};
  await f.controller.open(session, preset);
  assert.equal(f.q('#file-instruction-choose').hidden, true);
  assert.equal(f.q('#file-instruction-requirement').disabled, true);
  assert.equal(f.q('#file-instruction-close').textContent, '返回');
  assert.equal(f.prepared.length, 0);
  await f.q('#file-instruction-close').click();
  assert.deepEqual(dismissals, [true]);
  await f.controller.open(session, preset);
  await f.q('#file-instruction-send').click();
  await f.q('#file-instruction-send').click();
  assert.equal(f.prepared[0].reviewId, 'saved-review');
  assert.equal(f.prepared[0].target, session.id);
  assert.equal(f.prepared[0].expectedHash, 'digest');
  assert.deepEqual(f.sent, [{id: 'task-1', ready: false}]);
  await f.q('#file-instruction-close').click();
  assert.deepEqual(dismissals, [true, false]);
});

test('Claude continuation copies the reviewed material without preparing or sending a file instruction', async () => {
  const f = fixture({ListFileInstructions: async () => assert.fail('Claude manual preview does not poll file tasks')});
  const body = '本轮要求\n\n交付说明';
  await f.controller.open({id: 'claude-review', provider: 'claude', name: 'Claude 审核'}, {
    continuation: {reviewId: 'saved-review', body},
  });
  assert.equal(f.hasTimer(), false);
  assert.equal(f.q('#file-instruction-send').textContent, '复制复审材料');
  await f.q('#file-instruction-send').click();
  assert.deepEqual(f.copied, [body]);
  assert.equal(f.prepared.length, 0);
  assert.equal(f.sent.length, 0);
  f.controller.stop();
});

test('a continuation preparation failure leaves the same material available for retry or return', async () => {
  let attempts = 0;
  const f = fixture({PrepareFileInstruction: async () => {
    attempts++;
    throw Error('请等待身份确认');
  }});
  const dismissals = [];
  await f.controller.open({id: 'codex:existing-review', provider: 'codex', name: '首轮审核'}, {
    file: {path: 'D:/work/continue.md', hash: 'digest', size: 10},
    continuation: {reviewId: 'saved-review', body: '复审草稿', onDismiss: back => dismissals.push(back)},
  });
  await f.q('#file-instruction-send').click();
  assert.equal(attempts, 1);
  assert.equal(f.sent.length, 0);
  assert.equal(f.q('#file-instruction-send').disabled, false);
  assert.match(f.q('#file-instruction-message').textContent, /请等待身份确认/);
  await f.q('#file-instruction-close').click();
  assert.deepEqual(dismissals, [true]);
});

test('file panels have no unconditional timer and only matching delivery events reread history', async () => {
  let reads = 0;const f = fixture({ListFileInstructions: async () => {reads++;return [];}});
  await f.controller.open({id: 'codex:one', provider: 'codex', name: 'Codex'});assert.equal(f.hasTimer(), false);
  f.q('#file-instruction-requirement').value = '保留草稿';
  await f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'codex:other'});
  await f.controller.observeDeliveryChanged({kind: 'review_feedback', targetId: 'codex:one'});assert.equal(reads, 1);
  await f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'codex:one'});
  assert.equal(reads, 2);assert.equal(f.q('#file-instruction-requirement').value, '保留草稿');f.controller.stop();
});

test('AG submitted file receipts back off with one-shot timers while Codex submitted receipts never poll', async () => {
  let stage = 'submitted';const f = fixture({ListFileInstructions: async () => [{id: 'pending', stage}]});
  await f.controller.open({id: 'antigravity:one', provider: 'antigravity', name: 'AG'});assert.equal(f.timerDelay(), 1500);
  await f.fireTimer();assert.equal(f.timerDelay(), 3000);await f.fireTimer();assert.equal(f.timerDelay(), 6000);
  await f.fireTimer();assert.equal(f.timerDelay(), 12000);await f.fireTimer();assert.equal(f.timerDelay(), 12000);
  stage = 'accepted';await f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'antigravity:one'});
  assert.equal(f.hasTimer(), false);stage = 'submitted';
  await f.controller.open({id: 'codex:one', provider: 'codex', name: 'Codex'});assert.equal(f.hasTimer(), false);
  f.controller.stop();assert.equal(f.hasTimer(), false);
});

test('file events during choosing defer one history read and do not alter the selected file or instruction', async () => {
  let finish, reads = 0;const f = fixture({ChooseInstructionFile: () => new Promise(resolve => {finish = resolve;}),
    ListFileInstructions: async () => {reads++;return [];}});
  await f.controller.open({id: 'codex:one', provider: 'codex', name: 'Codex'});
  const choosing = f.q('#file-instruction-choose').click();f.q('#file-instruction-requirement').value = '选择期间的草稿';
  f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'codex:one'});
  f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'codex:one'});assert.equal(reads, 1);
  finish({path: 'synthetic/file.md', hash: 'hash'});await choosing;
  assert.equal(reads, 2);assert.equal(f.q('#file-instruction-path').textContent, 'synthetic/file.md');
  assert.equal(f.q('#file-instruction-requirement').value, '选择期间的草稿');f.controller.stop();
});

test('old file events and responses cannot schedule a receipt timer after switching targets', async () => {
  let finish;const f = fixture({ListFileInstructions: id => id === 'antigravity:old'
    ? new Promise(resolve => {finish = resolve;}) : Promise.resolve([{id: 'new', stage: 'accepted'}])});
  const old = f.controller.open({id: 'antigravity:old', provider: 'antigravity', name: 'Old'});
  f.controller.observeDeliveryChanged({kind: 'file_instruction', targetId: 'antigravity:old'});
  await f.controller.open({id: 'codex:new', provider: 'codex', name: 'New'});
  finish([{id: 'old', stage: 'submitted'}]);await old;
  assert.equal(f.hasTimer(), false);assert.equal(f.q('.review-feedback-record').dataset.taskId, 'new');f.controller.stop();
});

test('file events during an in-flight history read coalesce into exactly one subsequent read', async () => {
  let finish, reads = 0;const f = fixture({ListFileInstructions: () => ++reads === 1
    ? new Promise(resolve => {finish = resolve;}) : Promise.resolve([{id: 'latest', stage: 'accepted'}])});
  const opening = f.controller.open({id: 'codex:one', provider: 'codex', name: 'Codex'});
  const event = {kind: 'file_instruction', targetId: 'codex:one'};
  f.controller.observeDeliveryChanged(event);f.controller.observeDeliveryChanged(event);f.controller.observeDeliveryChanged(event);
  assert.equal(reads, 1);finish([]);await opening;
  assert.equal(reads, 2);assert.equal(f.q('.review-feedback-record').dataset.taskId, 'latest');assert.equal(f.hasTimer(), false);f.controller.stop();
});

test('ordinary file send allows retry when preparation fails before send or send returns canceled', async () => {
  let prepareAttempts = 0;
  let sendAttempts = 0;
  const f = fixture({
    PrepareFileInstruction: async (req) => {
      prepareAttempts++;
      if (prepareAttempts === 1) throw Error('文件已变化');
      return {...req, id: 'task-' + prepareAttempts, stage: 'prepared'};
    },
    SendFileInstruction: async (id) => {
      sendAttempts++;
      if (sendAttempts === 1) return {id, stage: 'canceled', message: '目标忙碌，已取消发送'};
      return {id, stage: 'accepted', message: '目标已接收'};
    },
  });
  await f.controller.open({id: 'codex:one', provider: 'codex', name: 'Codex'}, {
    file: {path: 'D:/work/report.md', hash: 'hash'},
    instruction: '核对报告',
  });
  await f.q('#file-instruction-send').click();
  assert.equal(prepareAttempts, 1);
  assert.equal(sendAttempts, 0);
  assert.equal(f.q('#file-instruction-send').hidden, false);
  assert.equal(f.q('#file-instruction-send').disabled, false);

  await f.q('#file-instruction-send').click();
  assert.equal(sendAttempts, 1);
  assert.equal(f.q('#file-instruction-send').hidden, false);
  assert.equal(f.q('#file-instruction-send').disabled, false);

  await f.q('#file-instruction-send').click();
  assert.equal(sendAttempts, 2);
  assert.equal(f.q('#file-instruction-send').hidden, true);
  f.controller.stop();
});

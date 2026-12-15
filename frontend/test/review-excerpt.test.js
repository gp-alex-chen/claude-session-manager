import test from 'node:test';
import assert from 'node:assert/strict';
import {exportConversationMessages, latestAssistantExcerpt} from '../src/native/review-excerpt.js';

test('review excerpt returns main assistant text without tool calls, thinking or subagent output',()=>{
  const output=latestAssistantExcerpt([
    {type:'assistant',uuid:'main',message:{content:[{type:'thinking',thinking:'private reasoning'},{type:'text',text:'Delivered file.'},{type:'text',text:'Tests passed.'}]}},
    {type:'assistant',parent_tool_use_id:'tool',message:{content:[{type:'text',text:'subagent result'}]}},
    {type:'assistant',message:{stop_reason:'tool_use',content:[{type:'text',text:'intermediate progress'},{type:'tool_use',input:{}}]}},
  ]);
  assert.equal(output.text,'Delivered file.\nTests passed.');assert.equal(output.sourceId,'main');assert.equal(output.truncated,false);
});

test('review excerpt bounds UTF-8 without splitting Chinese characters or emoji and labels truncation',()=>{
  const output=latestAssistantExcerpt([{type:'assistant',uuid:'m',message:{content:'中文🙂中文'}}],8);
  assert.equal(output.text,'中文');assert.equal(output.truncated,true);assert.ok(Buffer.byteLength(output.text)<=8);assert.equal(output.text.includes('�'),false);
});

test('no final assistant text is reported as unavailable instead of exporting user or tool content',()=>{
  assert.throws(()=>latestAssistantExcerpt([{type:'user',message:{content:'request'}},{type:'assistant',parent_agent_id:'child',message:{content:'child result'}}]),/尚无可读取/);
});

test('exportConversationMessages keeps chronological user and assistant text while filtering tools, thinking, meta and subagents',()=>{
  const result=exportConversationMessages([
    {type:'user',isMeta:true,message:{content:'system prompt'}},
    {type:'user',message:{content:'音频重采样爆音怎么查？'}},
    {type:'assistant',message:{content:[{type:'thinking',thinking:'internal thought'},{type:'text',text:'先查缓冲区大小。'},{type:'tool_use',name:'read_file'}]}},
    {type:'user',message:{content:[{type:'tool_result',content:'raw file bytes'}]}},
    {type:'assistant',parent_tool_use_id:'sub-1',message:{content:[{type:'text',text:'subagent noise'}]}},
    {type:'assistant',isSidechain:true,message:{content:'sidechain noise'}},
    {type:'assistant',message:{content:[{type:'text',text:'根因是 48kHz 与 44.1kHz 混用。'}]}},
    {type:'user',message:{content:[{type:'text',text:'改成统一 48kHz 后正常了'}]}},
  ]);
  assert.equal(result.truncated,false);
  assert.deepEqual(result.messages,[
    {role:'user',text:'音频重采样爆音怎么查？'},
    {role:'assistant',text:'先查缓冲区大小。'},
    {role:'assistant',text:'根因是 48kHz 与 44.1kHz 混用。'},
    {role:'user',text:'改成统一 48kHz 后正常了'},
  ]);
});

test('exportConversationMessages bounds oversized history with head+tail preservation and valid UTF-8',()=>{
  const messages=[
    {type:'user',message:{content:'首轮问题A'}},
    {type:'assistant',message:{content:'中间内容1-'+ '中'.repeat(40)}},
    {type:'user',message:{content:'中间内容2-'+ '文'.repeat(40)}},
    {type:'assistant',message:{content:'尾轮结论Z'}},
  ];
  const result=exportConversationMessages(messages,45,30);
  assert.equal(result.truncated,true);
  assert.equal(result.messages[0].text,'首轮问题A');
  assert.equal(result.messages[result.messages.length-1].text,'尾轮结论Z');
  for (const m of result.messages) assert.equal(m.text.includes('\uFFFD'),false);
  assert.throws(()=>exportConversationMessages([{type:'user',message:{content:[{type:'tool_result',content:'only tool'}]}}]),/尚无可导出/);
});

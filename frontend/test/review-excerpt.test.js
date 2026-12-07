import test from 'node:test';
import assert from 'node:assert/strict';
import {latestAssistantExcerpt} from '../src/native/review-excerpt.js';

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

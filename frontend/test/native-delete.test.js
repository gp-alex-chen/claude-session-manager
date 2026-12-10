import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';

test('official SDK native deletion removes only the selected synthetic session and its own subagent transcripts',()=>{
  const root=mkdtempSync(join(tmpdir(),'native-delete-'));
  try {
    const home=join(root,'home'),dir=join(root,'project');mkdirSync(dir,{recursive:true});
    const project=join(home,'projects',dir.replace(/[^a-zA-Z0-9]/g,'-'));mkdirSync(project,{recursive:true});
    const child='01900000-0000-7000-8000-000000000001',parent='01900000-0000-7000-8000-000000000002';
    const record=id=>JSON.stringify({type:'user',sessionId:id,cwd:dir,uuid:'fixture',message:{role:'user',content:'Synthetic'}})+'\n';
    writeFileSync(join(project,child+'.jsonl'),record(child));writeFileSync(join(project,parent+'.jsonl'),record(parent));
    const own=join(project,child,'subagents');mkdirSync(own,{recursive:true});writeFileSync(join(own,'agent-fixture.jsonl'),'synthetic');
    writeFileSync(join(dir,'document.md'),'Project document preserved');
    const helper=readFileSync(resolve('../internal/provider/claude/claude_rename_helper.cjs'));
    const result=spawnSync(process.execPath,['-',JSON.stringify({operation:'delete',sessionId:child,dir})],{input:helper,cwd:root,encoding:'utf8',timeout:15000,windowsHide:true,env:{...process.env,CLAUDE_CONFIG_DIR:home}});
    assert.equal(result.status,0,result.stderr);assert.deepEqual(JSON.parse(result.stdout),{sessionId:child,deleted:true});
    assert.equal(existsSync(join(project,child+'.jsonl')),false);assert.equal(existsSync(join(project,child)),false);
    assert.equal(readFileSync(join(project,parent+'.jsonl'),'utf8'),record(parent));assert.equal(readFileSync(join(dir,'document.md'),'utf8'),'Project document preserved');
  } finally {rmSync(root,{recursive:true,force:true});}
});

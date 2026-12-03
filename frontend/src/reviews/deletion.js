export function createReviewDeletionController({state,backend,documentRef,el,workspaceRoot,setStatus,onDeleted,onChange}) {
  let overlay,dialog,title,details,scope,instructions,message,remove,verify,refresh,cancel;
  let target,info,previousFocus;
  let busy=false,loading=false,generation=0;
  function button(text,cls,fn){const node=el('button',cls,text);node.type='button';node.addEventListener('click',fn);return node;}
  function ensure(){
    if(overlay)return;
    overlay=el('div','review-overlay');overlay.id='review-delete-overlay';overlay.hidden=true;
    dialog=el('section','review-dialog');dialog.setAttribute('role','dialog');dialog.setAttribute('aria-modal','true');dialog.setAttribute('aria-labelledby','review-delete-title');
    title=el('h2','','删除审核会话');title.id='review-delete-title';details=el('p','review-delete-details');instructions=el('p','review-note');
    scope=el('p','review-note','将永久删除该审核会话，原会话和常用要求保留。');
    message=el('p','review-error');message.setAttribute('role','status');
    const footer=el('div','review-footer');cancel=button('取消','review-secondary',close);refresh=button('刷新状态','review-delete-refresh',()=>loadInfo());
    verify=button('核验删除结果','review-delete-verify',()=>run('verify'));remove=button('确认原生删除','review-delete-confirm',()=>run('delete'));
    footer.append(cancel,refresh,verify,remove);dialog.append(title,details,scope,instructions,message,footer);overlay.appendChild(dialog);documentRef.body.appendChild(overlay);
    overlay.addEventListener('click',event=>{if(event.target===overlay)close();});
    overlay.addEventListener('keydown',event=>{
      if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}
      if(event.key==='Tab'){const nodes=[...dialog.querySelectorAll('button')].filter(v=>!v.hidden&&!v.disabled),first=nodes[0],last=nodes.at(-1);
        if(event.shiftKey&&documentRef.activeElement===first){event.preventDefault();last?.focus();}else if(!event.shiftKey&&documentRef.activeElement===last){event.preventDefault();first?.focus();}}
    });
  }
  function update(){cancel.disabled=busy;refresh.disabled=busy||loading;verify.disabled=busy||loading||!info||info.running;remove.disabled=busy||loading||!info?.supported||info.pending||!info.exists;remove.hidden=Boolean(info&&!info.supported);remove.textContent=busy?'正在处理…':'确认原生删除';}
  async function loadInfo(keepMessage=false){
    if(!target||busy)return;const request=++generation;loading=true;if(!keepMessage)message.textContent='正在核对原生会话…';update();
    try{const result=await backend.GetReviewDeleteInfo(target.reviewId);if(request!==generation||overlay.hidden)return;
      info=result;details.textContent=result.name+'\nAgent：'+result.provider+'\n会话 ID：'+result.id+'\n目录：'+result.dir;
      scope.textContent=result.supported?'将关闭审核终端并永久删除该会话，原会话和常用要求保留。':'将永久删除该审核会话，原会话和常用要求保留。';
      instructions.textContent=result.pending?'上次操作结果待核验，不会自动重复执行删除。':result.instructions||(!result.exists?'原生会话已不存在，可核验并清理记录。':'');
      instructions.hidden=!instructions.textContent;
      if(!keepMessage)message.textContent='';
    }catch(error){if(request===generation)message.textContent='读取删除状态失败：'+error;}finally{if(request===generation){loading=false;update();}}
  }
  async function run(kind){
    if(busy||loading||!info||(kind==='verify'&&info.running))return;if(kind==='delete'&&(!info.supported||info.pending||!info.exists))return;
    busy=true;message.textContent=kind==='delete'?'正在关闭审核终端、执行原生删除并核验…':'正在只读核验原生历史…';update();const request=generation;
    try{const result=await(kind==='delete'?backend.DeleteNativeReview:backend.CheckReviewDeletion)(target.reviewId);if(request!==generation)return;
      if(result.stage==='deleted'){
        let refreshError;
        try{onDeleted?.({reviewId:target.reviewId,targetId:info.id});await onChange?.();}catch(error){refreshError=error;}
        if(request!==generation)return;
        busy=false;close();setStatus(refreshError?'原生已删除，界面刷新失败：'+refreshError:result.message||'已原生删除审核会话',refreshError?'warn':'ok');return;
      }
      message.textContent=result.message||'原生删除尚未完成';await onChange?.();if(request!==generation)return;
      if(!state.reviewSessions.some(rec=>rec.id===target.reviewId)){onDeleted?.({reviewId:target.reviewId,targetId:info.id});busy=false;close();setStatus('已核验原生会话不存在，审核记录已清理','ok');return;}
      busy=false;await loadInfo(true);
    }catch(error){if(request===generation)message.textContent='操作未完成：'+error;}finally{if(request===generation){busy=false;update();}}
  }
  function open(row){ensure();if(busy)return;target={...row};info=null;previousFocus=documentRef.activeElement;overlay.hidden=false;if(workspaceRoot)workspaceRoot.inert=true;cancel.focus?.();void loadInfo();}
  function close(){if(!overlay||busy)return;++generation;loading=false;overlay.hidden=true;target=null;if(workspaceRoot)workspaceRoot.inert=false;previousFocus?.focus?.();}
  function stop(){busy=false;close();}
  return{open,close,stop};
}

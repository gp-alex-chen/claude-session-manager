import {attachModalBehavior, createButton} from '../ui/modal.js';

const DEFAULT_SCOPE = '将永久删除该审核会话，原会话和常用要求保留。';

export function createReviewDeletionController({state,backend,documentRef,el,workspaceRoot,setStatus,onDeleted,onChange}) {
  let overlay,dialog,title,closeButton,details,scope,instructions,message,remove,verify,refresh,cancel;
  let target,info,modal;
  let busy=false,loading=false,generation=0;
  const button = (text, cls, fn) => createButton(el, text, cls, fn);
  function setMessage(text, isError = false) {
    message.textContent = text;
    message.className = isError ? 'review-error' : 'review-note';
  }
  function ensure(){
    if(overlay)return;
    overlay=el('div','review-overlay');overlay.id='review-delete-overlay';overlay.hidden=true;
    dialog=el('section','review-dialog');dialog.setAttribute('role','dialog');dialog.setAttribute('aria-modal','true');dialog.setAttribute('aria-labelledby','review-delete-title');
    const header=el('div','review-header');
    title=el('h2','','删除审核会话');title.id='review-delete-title';
    closeButton=button('×','review-close',close);closeButton.setAttribute('aria-label','关闭删除确认');
    header.append(title,closeButton);
    details=el('p','review-delete-details');instructions=el('p','review-note');
    scope=el('p','review-note',DEFAULT_SCOPE);
    message=el('p','review-note');message.setAttribute('role','status');
    const footer=el('div','review-footer');cancel=button('取消','review-secondary',close);refresh=button('刷新状态','review-delete-refresh',()=>loadInfo());
    verify=button('核验删除结果','review-delete-verify',()=>run('verify'));remove=button('确认原生删除','review-delete-confirm',()=>run('delete'));
    footer.append(cancel,refresh,verify,remove);dialog.append(header,details,scope,instructions,message,footer);overlay.appendChild(dialog);documentRef.body.appendChild(overlay);
    modal = attachModalBehavior({overlay, dialog, documentRef, workspaceRoot,
      focusableSelector: 'button', onRequestClose: close});
  }
  function update(){closeButton.disabled=cancel.disabled=busy;refresh.disabled=busy||loading;verify.disabled=busy||loading||!info||info.running;remove.disabled=busy||loading||!info?.supported||info.pending||!info.exists;remove.hidden=Boolean(info&&!info.supported);remove.textContent=busy?'正在处理…':'确认原生删除';}
  async function loadInfo(keepMessage=false){
    if(!target||busy)return;const request=++generation;loading=true;info=null;if(!keepMessage)setMessage('正在核对原生会话…');update();
    try{const result=await backend.GetReviewDeleteInfo(target.reviewId);if(request!==generation||overlay.hidden)return;
      info=result;details.textContent=result.name+'\nAgent：'+result.provider+'\n会话 ID：'+result.id+'\n目录：'+result.dir;
      scope.textContent=result.supported?'将关闭审核终端并永久删除该会话，原会话和常用要求保留。':DEFAULT_SCOPE;
      instructions.textContent=result.pending?'上次操作结果待核验，不会自动重复执行删除。':result.instructions||(!result.exists?'原生会话已不存在，可核验并清理记录。':'');
      instructions.hidden=!instructions.textContent;
      if(!keepMessage)setMessage('');
    }catch(error){if(request===generation){info=null;scope.textContent=DEFAULT_SCOPE;instructions.textContent='';instructions.hidden=true;setMessage('读取删除状态失败：'+error,true);}}finally{if(request===generation){loading=false;update();}}
  }
  async function run(kind){
    if(busy||loading||!info||(kind==='verify'&&info.running))return;if(kind==='delete'&&(!info.supported||info.pending||!info.exists))return;
    busy=true;setMessage(kind==='delete'?'正在关闭审核终端、执行原生删除并核验…':'正在只读核验原生历史…');update();const request=generation;
    try{const result=await(kind==='delete'?backend.DeleteNativeReview:backend.CheckReviewDeletion)(target.reviewId);if(request!==generation)return;
      if(result.stage==='deleted'){
        let refreshError;
        try{onDeleted?.({reviewId:target.reviewId,targetId:info.id});await onChange?.();}catch(error){refreshError=error;}
        if(request!==generation)return;
        busy=false;close();setStatus(refreshError?'原生已删除，界面刷新失败：'+refreshError:result.message||'已原生删除审核会话',refreshError?'warn':'ok');return;
      }
      setMessage(result.message||'原生删除尚未完成',true);await onChange?.();if(request!==generation)return;
      if(!state.reviewSessions.some(rec=>rec.id===target.reviewId)){onDeleted?.({reviewId:target.reviewId,targetId:info.id});busy=false;close();setStatus('已核验原生会话不存在，审核记录已清理','ok');return;}
      busy=false;await loadInfo(true);
    }catch(error){if(request===generation)setMessage('操作未完成：'+error,true);}finally{if(request===generation){busy=false;update();}}
  }
  function open(row){ensure();if(busy)return;target={...row};info=null;details.textContent='';scope.textContent=DEFAULT_SCOPE;instructions.textContent='';instructions.hidden=true;setMessage('');modal.open(cancel);void loadInfo();}
  function close(){if(!overlay||busy)return;++generation;loading=false;target=null;modal.close();}
  function stop(){busy=false;close();}
  return{open,close,stop};
}

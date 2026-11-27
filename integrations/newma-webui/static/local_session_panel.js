(function(root){
  'use strict';
  const TASK_ID=/^[A-Za-z0-9-]{8,100}$/;
  const REQUEST_ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  function validHistory(value){
    return !!value&&typeof value==='object'&&Object.keys(value).sort().join(',')==='anchor,runId'
      &&typeof value.runId==='string'&&TASK_ID.test(value.runId)&&typeof value.anchor==='string'
      &&value.anchor.length>0&&value.anchor.length<=2048&&!/[\x00-\x1f]/.test(value.anchor);
  }
  let frame=null,pending=null,selection=null,chatHidden=false;
  const state=()=>root.NewmaDeskCollaboration&&root.NewmaDeskCollaboration._state;
  const loopback=url=>['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  function originFor(mod){
    try{
      const runtime=(mod&&mod.runtime)||(mod&&mod.mod&&mod.mod.runtime);
      if(!mod||mod.key!=='workflow-sessions'||!runtime||runtime.kind!=='newma-desk'||runtime.moduleId!==mod.key)return null;
      const origin=new URL(runtime.localSessionsOrigin),host=new URL(root.location.href);
      if(!['http:','https:'].includes(origin.protocol)||!loopback(origin)||!loopback(host)
        ||origin.origin!==runtime.localSessionsOrigin||origin.origin===host.origin)return null;
      return origin.origin;
    }catch(_){return null;}
  }
  function activeOrigin(){
    const current=state(),binding=current&&current.activeBinding;
    if(!current||!current.open||!binding||binding.modId!=='workflow-sessions')return null;
    return originFor(current.mods.find(mod=>mod.key===binding.modId));
  }
  function finish(opened){
    if(!pending)return;
    const request=pending;pending=null;clearTimeout(request.timer);request.resolve(opened);
  }
  function hide(){
    finish(false);
    if(frame){visibility(false);frame.hidden=true;frame.inert=true;}
    const chat=document.getElementById('mainChat');
    if(selection&&chat)chat.hidden=chatHidden;
    selection=null;
  }
  function close(){hide();if(frame){frame.remove();frame=null;}}
  function visibility(visible){
    if(!frame||!frame.contentWindow||!frame.src)return;
    const route=new URL(frame.src),hash=new URLSearchParams(route.hash.slice(1));
    frame.contentWindow.postMessage({type:'newma:local-conversation-visibility',protocol:'newma:local-conversation:v1',
      taskId:hash.get('task'),requestId:hash.get('request'),visible},route.origin);
  }
  function reveal(){
    const current=state(),chat=document.getElementById('mainChat');
    if(!selection&&chat)chatHidden=chat.hidden;
    if(chat)chat.hidden=true;
    frame.hidden=false;
    frame.inert=false;visibility(true);
    current.projectDrawerOpen=false;
    current.agentDrawerOpen=(Number(root.innerWidth)||0)<=1280;
    root.NewmaDeskCollaboration.syncDrawerState();
  }
  async function open(taskId,options){
    const opts=options||{},current=state(),origin=activeOrigin();
    if(!TASK_ID.test(taskId)||!origin||!current||current.agentRequest||typeof opts.isCurrent!=='function'||!opts.isCurrent())return false;
    const mount=document.getElementById('deskAgentMount');
    if(!mount)return false;
    finish(false);
    const requestId=opts.requestId;
    if(!REQUEST_ID.test(requestId))return false;
    if(opts.history!==undefined&&!validHistory(opts.history))return false;
    const route=new URL('/mod-runtime/workflow-center/',origin);
    route.search=new URLSearchParams({workspace:'sessions',source:'local',view:'conversation',panelParentOrigin:new URL(root.location.href).origin}).toString();
    route.hash=new URLSearchParams({task:taskId,request:requestId,...(opts.history?{run:opts.history.runId,anchor:opts.history.anchor}:{})}).toString();
    if(frame&&new URL(frame.src).origin!==origin)close();
    if(!frame){
      frame=document.createElement('iframe');frame.className='desk-local-session-panel';frame.title='看板本地对话';
      frame.referrerPolicy='no-referrer';frame.hidden=true;
      frame.setAttribute('sandbox','allow-scripts allow-forms allow-downloads allow-same-origin');
      mount.appendChild(frame);
    }
    const result=new Promise(resolve=>{
      pending={requestId,taskId,origin,isCurrent:opts.isCurrent,resolve,timer:setTimeout(hide,7500)};
    });
    // Hash-only navigation retains the connection and per-task drafts, model and scroll caches.
    frame.inert=true;frame.src=route.href;
    return result;
  }
  function receive(event){
    const data=event&&event.data;
    if(!frame||event.source!==frame.contentWindow||!data||data.protocol!=='newma:local-conversation:v1')return;
    if(data.type==='newma:local-conversation-ready'){
      if(!pending||event.origin!==pending.origin||data.taskId!==pending.taskId||data.requestId!==pending.requestId)return;
      if(!pending.isCurrent()||activeOrigin()!==pending.origin){hide();return;}
      reveal();selection={taskId:data.taskId,requestId:data.requestId,origin:event.origin};finish(true);
    }else if(data.type==='newma:local-conversation-closed'&&selection&&event.origin===selection.origin
      &&data.taskId===selection.taskId&&data.requestId===selection.requestId){hide();}
  }
  root.NewmaLocalSessionPanel={originFor,activeOrigin,validHistory,open,hide,close,isActive:()=>!!selection};
  root.addEventListener('message',receive);
})(typeof window!=='undefined'?window:globalThis);

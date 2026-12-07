(function(root){
  "use strict";
  const MOD_CONTEXT_PROTOCOL="newma:mod-host:v1";
  const MOD_AGENT_REQUEST_ID_RE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  function appState(){ return typeof S!=="undefined" ? S : root.S; }
  function httpUrl(value){
    try { const url=new URL(value); return ["http:","https:"].includes(url.protocol)&&!url.username&&!url.password?url:null; } catch (_) { return null; }
  }
  function projectSessionBoard(payload,projects,baseUrl){
    if(!payload||!Array.isArray(payload.sessions))throw new Error('invalid_session_index');
    const base=new URL('.',baseUrl);
    const names=new Map((projects&&Array.isArray(projects.projects)?projects.projects:[])
      .map(function(project){return [String(project.id),String(project.name||'未命名项目').slice(0,200)];}));
    const text=function(value,max){return typeof value==='string'?value.slice(0,max):'';};
    const stamp=function(value){
      if(value===null||value===undefined||value==='')return null;
      const date=new Date(typeof value==='number'?value*1000:value);
      return Number.isFinite(date.getTime())?date.toISOString():null;
    };
    const visible=payload.sessions.filter(function(row){
      return row&&typeof row.session_id==='string'&&row.session_id.length<=256
        &&!row.archived&&!row.default_hidden&&!row.federated&&!row.is_cli_session&&!row.is_messaging_session
        &&!(typeof root.isPrivateSessionId==='function'&&root.isPrivateSessionId(row.session_id));
    }).sort(function(a,b){return (Date.parse(stamp(b.updated_at)||'')||0)-(Date.parse(stamp(a.updated_at)||'')||0);});
    return {source:'newma-hermes',scope:String(payload.active_profile||'default').slice(0,300),
      fetchedAt:new Date().toISOString(),truncated:visible.length>500,
      sessions:visible.slice(0,500).map(function(row){
        const attention=row.attention&&['approval','clarify'].includes(row.attention.kind)?row.attention.kind:'';
        const url=new URL(base);url.searchParams.set('session',row.session_id);
        const projectId=text(row.project_id,128)||'unassigned';
        return {id:row.session_id,title:text(row.display_title||row.title,300)||'未命名会话',projectId,
          projectName:names.get(projectId)||'未分组',model:text(row.model,160),
          status:attention?'attention':row.is_streaming===true?'running':row.has_pending_user_message===true?'queued':row.is_streaming===false?'idle':'unknown',
          attention:attention==='approval'?'等待你的审批':attention==='clarify'?'等待补充信息':'',
          pinned:row.pinned===true,readOnly:row.read_only===true||row.is_read_only===true,
          updatedAt:stamp(row.last_message_at||row.updated_at),url:url.href};
      })};
  }

  // The standalone Hermes build uses only the metadata projection.
  if(typeof module==='object'&&module.exports){
    module.exports={projectSessionBoard};
    return;
  }

  let pendingBoardRead=null;
  let sessionBoardOpenGeneration=0;
  function handleSessionBoardRequest(event){
    const data=event&&event.data;
    if(!data||!['newma:sessions-request','newma:session-open-request','newma:local-board-capabilities-request','newma:local-task-open-request'].includes(data.type))return false;
    const local=data.type.startsWith('newma:local-');
    const opening=data.type==='newma:session-open-request';
    const state=root.NewmaDeskCollaboration&&root.NewmaDeskCollaboration._state;
    if(!state||!state.open)return true;
    const binding=state.activeBinding,frame=state.contextFrame;
    if(!binding||binding.modId!=='workflow-sessions'||!frame||event.source!==frame.contentWindow
      ||event.origin!==state.contextFrameOrigin||data.protocol!==MOD_CONTEXT_PROTOCOL
      ||data.modId!==binding.modId||data.projectId!==binding.projectId||data.workspaceId!==binding.workspaceId
      ||typeof data.requestId!=='string'||!MOD_AGENT_REQUEST_ID_RE.test(data.requestId))return true;
    const generation=state.modOpenGeneration,origin=state.contextFrameOrigin;
    const profile=appState()&&appState().activeProfile;
    const matchesProfile=name=>typeof name==='string'&&name.trim()!==''&&(
      typeof root._profileMatchesActiveProfile==='function'
        ?root._profileMatchesActiveProfile(name,profile):name===(profile||'default'));
    const singleProfileIndex=value=>value&&(value.all_profiles===undefined||value.all_profiles===false)
      &&matchesProfile(value.active_profile);
    const profileGeneration=root.sessionBoardProfileGeneration?.();
    const bindingCurrent=()=>root.NewmaDeskCollaboration?._state===state&&state.open&&state.activeBinding===binding
      &&state.contextFrame===frame&&state.contextFrameOrigin===origin&&state.modOpenGeneration===generation;
    const scopeCurrent=()=>bindingCurrent()&&root.sessionBoardProfileGeneration?.()===profileGeneration
      &&(appState()&&appState().activeProfile)===profile;
    const reply=function(body){
      if(!bindingCurrent())return;
      const type=local?(data.type==='newma:local-task-open-request'?'newma:local-task-open-result':'newma:local-board-capabilities-result'):(opening?'newma:session-open-result':'newma:sessions-result');
      frame.contentWindow.postMessage(Object.assign({type,protocol:MOD_CONTEXT_PROTOCOL,
        requestId:data.requestId,projectId:binding.projectId,workspaceId:binding.workspaceId,modId:binding.modId},body),origin);
    };
    if(profileGeneration===null){reply({ok:false,error:'stale'});return true;}
    if(local){
      const panel=root.NewmaLocalSessionPanel;
      if(!panel||panel.activeOrigin()!==origin){reply({ok:false,error:'unavailable'});return true;}
      if(data.type==='newma:local-board-capabilities-request'){reply({ok:true,capabilities:['local.tasks.open',...(typeof panel.validHistory==='function'?['local.history.open']:[])]});return true;}
      const input=data.input;
      if(!input||!['taskId','history,taskId'].includes(Object.keys(input).sort().join(','))
        ||typeof input.taskId!=='string'||!/^[A-Za-z0-9-]{8,100}$/.test(input.taskId)
        ||('history' in input&&(typeof panel.validHistory!=='function'||!panel.validHistory(input.history)))){
        reply({ok:false,error:'invalid'});return true;
      }
      if(state.agentRequest){reply({ok:false,error:'busy'});return true;}
      const sequence=++sessionBoardOpenGeneration;
      const isCurrent=()=>scopeCurrent()&&sequence===sessionBoardOpenGeneration;
      Promise.resolve(panel.open(input.taskId,{isCurrent,requestId:data.requestId,...(input.history?{history:input.history}:{})})).then(opened=>{
        if(isCurrent())reply(opened?{ok:true,result:{opened:true,taskId:input.taskId}}:{ok:false,error:'unavailable'});
      }).catch(()=>{if(isCurrent())reply({ok:false});});
      return true;
    }
    if(opening){
      const input=data.input,desk=root.NewmaDeskCollaboration;
      if(!input||Object.keys(input).sort().join(',')!=='scope,sessionId'
        ||typeof input.sessionId!=='string'||!input.sessionId||input.sessionId.length>256
        ||!matchesProfile(input.scope)){reply({ok:false,error:'stale'});return true;}
      if(typeof desk.openBoardSession!=='function'||typeof root.api!=='function'){reply({ok:false,error:'unavailable'});return true;}
      if(state.agentRequest){reply({ok:false,error:'busy'});return true;}
      const sequence=++sessionBoardOpenGeneration,started=Date.now();
      const nativeGeneration=root.sessionBoardNavigationGeneration?.();
      const isCurrent=()=>scopeCurrent()&&sequence===sessionBoardOpenGeneration&&Date.now()-started<11000;
      // Both reads stay in the host; no transcript or native session metadata is sent to the Mod.
      Promise.all([
        root.api('/api/sessions?newma_source=cloud&exclude_hidden=1',{retries:0,timeoutMs:5000,redirect401:false,timeoutToast:false}),
        root.api('/api/session?session_id='+encodeURIComponent(input.sessionId)+'&messages=0&resolve_model=0',
          {retries:0,timeoutMs:5000,redirect401:false,timeoutToast:false}),
      ]).then(async function(values){
        if(!isCurrent()||root.sessionBoardNavigationGeneration?.()!==nativeGeneration){reply({ok:false,error:'stale'});return;}
        const index=values[0],detail=values[1];
        const visible=singleProfileIndex(index)&&index.active_profile===input.scope
          &&projectSessionBoard(index,{},root.location.href).sessions.some(row=>row.id===input.sessionId);
        if(!visible||!detail||!detail.session||detail.session.session_id!==input.sessionId
          ||!projectSessionBoard({sessions:[detail.session]}, {}, root.location.href).sessions.length){reply({ok:false});return;}
        // The visibility check requested messages=0. The native loader reads its own transcript tail.
        const opened=await desk.openBoardSession(input.sessionId,{isCurrent});
        if(!isCurrent()){reply({ok:false,error:'stale'});return;}
        reply(opened?{ok:true,result:{opened:true,sessionId:input.sessionId,scope:input.scope}}:{ok:false});
      }).catch(function(){reply({ok:false});});
      return true;
    }
    if(pendingBoardRead?.()||typeof root.api!=='function'){reply({ok:false});return true;}
    pendingBoardRead=scopeCurrent;
    Promise.all([
      root.api('/api/sessions?newma_source=cloud&exclude_hidden=1',{retries:0,timeoutMs:8000,redirect401:false,timeoutToast:false}),
      root.api('/api/projects',{retries:0,timeoutMs:8000,redirect401:false,timeoutToast:false}),
    ]).then(function(values){
      if(pendingBoardRead!==scopeCurrent)return;
      if(!scopeCurrent()){reply({ok:false});return;}
      if(!values.every(singleProfileIndex)){reply({ok:false});return;}
      const base=httpUrl(document.baseURI),current=httpUrl(root.location.href);
      if(!base||!current||base.origin!==current.origin)throw new Error('invalid_base');
      const snapshot=projectSessionBoard(values[0],values[1],base.href);
      snapshot.capabilities=typeof root.NewmaDeskCollaboration.openBoardSession==='function'?['sessions.open']:[];
      reply({ok:true,snapshot});
    }).catch(function(){if(pendingBoardRead===scopeCurrent)reply({ok:false});})
      .finally(function(){if(pendingBoardRead===scopeCurrent)pendingBoardRead=null;});
    return true;
  }

  root.NewmaSessionBoard={projectSessionBoard,handleSessionBoardRequest};
  if(typeof root.addEventListener==="function")root.addEventListener("message",handleSessionBoardRequest);
})(typeof window!=="undefined"?window:globalThis);

(function(root){
  'use strict';

  const PROTOCOL='newma-desk.v1';
  const FRAGMENT_KEY='newma-handoff';
  const PREFERENCE_KEY='vibedesk.sidebarNavigation.v1';
  const PENDING_KEY='newma.numa-desk.pending-handoff.v1';
  const PENDING_ENVELOPE_VERSION=1;
  const PENDING_MAX_AGE_MS=10*60*1000;
  const DESK_REACHABILITY_TIMEOUT_MS=4500;
  const MOD_CONTEXT_PROTOCOL='newma:mod-host:v1';
  // The nested Desk bridge may wait five seconds for its Mod page.
  const MOD_CONTEXT_TIMEOUT_MS=6500;
  const MOD_CONTEXT_CACHE_MAX_AGE_MS=5*60*1000;
  const MOD_AGENT_OBSERVATION_MS=180000;
  const MOD_AGENT_REQUEST_ID_RE=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  const MOD_VISUAL_CONTEXT_TIMEOUT_MS=9000;
  const MOD_VISUAL_CONTEXT_MAX_BYTES=5*1024*1024;
  const MOD_VISUAL_DATA_URL_MAX_CHARS=7100000;
  const WIKI_BLOCKED_STATUS='关联研究尚未确认，草稿已保留；请等待结果，或切换页面后重新选择标的。';
  const VISUAL_INTENT_RE=/截图|图表|曲线|画布|布局|箭头|连线|节点|视觉|3d|三维|chart|graph|canvas|diagram/i;
  const IDENTIFIER_RE=/^[a-z][a-z0-9-]{1,127}$/;
  const PROJECT_ID_RE=/^[a-z][a-z0-9-]{1,47}$/;
  const GENERIC_PROJECT_NAME_SUFFIXES=new Set(['agent','app','desk','mod','module','platform','project','suite','system','tool','tools']);

  const state={
    open:false,
    wired:false,
    mods:[],
    projects:[],
    activeModuleId:'',
    activeProjectId:'',
    handoff:null,
    pending:null,
    pendingGeneration:0,
    pendingError:false,
    initialPending:false,
    bootResolution:null,
    resuming:false,
    resumeUiSnapshot:null,
    chatHome:null,
    agentDrawerOpen:false,
    projectDrawerOpen:false,
    lastDrawerTrigger:null,
    returnProbeInFlight:false,
    modOpenGeneration:0,
    activeBinding:null,
    contextFrame:null,
    contextFrameOrigin:'',
    pageStateBinding:null,
    contextRequestSequence:0,
    contextRequests:new Map(),
    visualContextRequests:new Map(),
    pageActionRequest:null,
    pageActionPreparation:null,
    pageActionReceipt:null,
    pageActionUncertain:false,
    pageActionsSupported:false,
    trustedContext:null,
    contextStatus:'idle',
    agentRequest:null,
    boardSessionOpening:null,
    settledAgentRequests:new Set(),
    wikiNavigation:null,
    pageNavigation:null,
    lateWikiNavigation:null,
    wikiNavigationUnconfirmed:false,
  };

  function boundedString(value,maxLength){
    if(typeof value!=='string')return null;
    const trimmed=value.trim();
    return trimmed&&trimmed.length<=maxLength?trimmed:null;
  }

  function hasCompetingModuleField(payload){
    return !!(payload&&typeof payload==='object'&&Object.prototype.hasOwnProperty.call(payload,'modId'));
  }

  function handoffIdentifier(value){
    const candidate=boundedString(value,128);
    return candidate&&IDENTIFIER_RE.test(candidate)?candidate:null;
  }

  function projectIdentifier(value){
    const candidate=boundedString(value,48);
    return candidate&&PROJECT_ID_RE.test(candidate)?candidate:null;
  }

  function httpUrl(value,base){
    const candidate=boundedString(value,4096);
    if(!candidate)return null;
    try{
      const parsed=new URL(candidate,base);
      if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password)return null;
      return parsed;
    }catch(_){return null;}
  }

  function scopedModRoute(path){
    const candidate=boundedString(path,512);
    if(!candidate||!candidate.startsWith('/')||candidate.startsWith('//')||candidate.includes('\\'))return null;
    if(typeof document==='undefined')return null;
    const declared=httpUrl(document.baseURI);
    const current=httpUrl(root&&root.location&&root.location.href)||declared;
    if(!current||!declared)return null;
    if(!declared||declared.origin!==current.origin||declared.search||declared.hash)return null;
    let decodedPath;
    try{decodedPath=decodeURIComponent(candidate.split(/[?#]/,1)[0]);}
    catch(_){return null;}
    if(decodedPath.includes('\\')||decodedPath.split('/').some(function(segment){return segment==='.'||segment==='..';}))return null;
    const base=new URL('.',declared.toString());
    const resolved=httpUrl(candidate.slice(1),base.toString());
    if(!resolved||resolved.origin!==current.origin)return null;
    const basePath=base.pathname.endsWith('/')?base.pathname:base.pathname+'/';
    if(!resolved.pathname.startsWith(basePath))return null;
    return resolved.toString();
  }

  function newmaDeskRuntimeFor(mod){
    const runtime=(mod&&mod.runtime)||(mod&&mod.mod&&mod.mod.runtime);
    if(!runtime||runtime.kind!=='newma-desk'||runtime.moduleId!==mod.key||!handoffIdentifier(runtime.moduleId))return null;
    const origin=httpUrl(runtime.origin);
    if(!origin||origin.pathname!=='/'||origin.search||origin.hash)return null;
    const secure=origin.protocol==='https:';
    const loopback=origin.protocol==='http:'&&isLoopbackHostname(origin.hostname);
    if(!secure&&!loopback)return null;
    const current=httpUrl(root&&root.location&&root.location.href);
    // allow-same-origin is safe only because the reviewed Desk runtime must be
    // cross-origin from the host WebUI. A same-origin runtime plus scripts
    // could escape its iframe sandbox and reach the authenticated parent.
    if(current&&current.origin===origin.origin)return null;
    return {moduleId:runtime.moduleId,origin:origin.origin};
  }

  function newmaHostParentOrigin(){
    const current=root&&root.location&&root.location.href;
    try{
      const parsed=new URL(current);
      if(parsed.protocol==='http:'||parsed.protocol==='https:')return parsed.origin;
      if(parsed.protocol==='file:')return 'file:///';
    }catch(_){ }
    return null;
  }

  function appendNewmaHostIdentity(route,binding){
    const parentOrigin=newmaHostParentOrigin();
    if(!route||!binding||!parentOrigin)return route;
    route.searchParams.set('host','newma');
    route.searchParams.set('project',binding.projectId);
    route.searchParams.set('workspace',binding.workspaceId);
    route.searchParams.set('parentOrigin',parentOrigin);
    return route;
  }

  function newmaDeskRuntimeRoute(mod,binding,search){
    const runtime=newmaDeskRuntimeFor(mod);
    if(!runtime)return null;
    const localOrigin=root.NewmaLocalSessionPanel&&root.NewmaLocalSessionPanel.originFor(mod);
    if(localOrigin){
      const local=new URL('/mod-runtime/workflow-center/',localOrigin);
      local.searchParams.set('workspace','sessions');local.searchParams.set('source','local');
      appendNewmaHostIdentity(local,binding);
      return local.toString();
    }
    const route=new URL('/',runtime.origin+'/');
    route.searchParams.set('mod',runtime.moduleId);
    route.searchParams.set('copilot','1');
    if(search)route.searchParams.set('modSearch',search);
    appendNewmaHostIdentity(route,binding);
    return route.toString();
  }

  function newmaDeskAgentSettingsRoute(mods){
    const runtime=(Array.isArray(mods)?mods:[]).map(newmaDeskRuntimeFor).find(Boolean);
    if(!runtime)return null;
    const route=new URL('/',runtime.origin+'/');
    route.searchParams.set('view','agent-settings');
    return route.toString();
  }

  function pageNavigationSearch(value){
    if(typeof value!=='string'||value.length>4096)return '';
    const params=new URLSearchParams(value);
    for(const key of [...params.keys()])if(key.startsWith('__newma_'))params.delete(key);
    const search=params.toString();
    return search.length<=4096?search:'';
  }

  function restoredPageSearch(mod,binding){
    const saved=root.history?.state?.newmaModNavigation;
    if(!saved||!binding||saved.version!==1||saved.profile!==activeProfileName()||
       saved.sessionId!==binding.sessionId||saved.projectId!==binding.projectId||
       saved.modId!==binding.modId||saved.workspaceId!==binding.workspaceId||
       saved.runtimeOrigin!==newmaDeskRuntimeFor(mod)?.origin)return '';
    return pageNavigationSearch(saved.search);
  }

  function rememberPageSearch(mod,binding,search){
    if(!root.history||typeof root.history.replaceState!=='function')return false;
    if(!search&&!root.history.state?.newmaModNavigation)return true;
    // History state is scoped to this browser entry. It contains only navigation
    // input, never evidence, credentials, authorization or an instruction to run.
    const next={...(root.history.state||{})};
    delete next.newmaModNavigation;
    if(search&&binding&&currentSessionId()===binding.sessionId){
      next.newmaModNavigation={version:1,profile:activeProfileName(),sessionId:binding.sessionId,
        projectId:binding.projectId,modId:binding.modId,workspaceId:binding.workspaceId,
        runtimeOrigin:newmaDeskRuntimeFor(mod)?.origin,search};
    }
    try{root.history.replaceState(next,'',root.location.href);return true;}
    catch(_){if(typeof root.showToast==='function')root.showToast('刷新恢复信息未保存，请先保留当前页。',4000,'error');return false;}
  }

  function openAgentSettings(mods){
    const route=newmaDeskAgentSettingsRoute(mods||state.mods);
    if(!route)return false;
    const opened=root&&typeof root.open==='function'
      ?root.open(route,'_blank','noopener,noreferrer')
      :null;
    if(opened&&typeof opened.opener!=='undefined')opened.opener=null;
    return true;
  }

  function webuiApi(path,options){
    if(typeof root.api==='function')return root.api(path,options||{});
    const fetchImpl=root&&typeof root.fetch==='function'?root.fetch.bind(root):null;
    if(!fetchImpl)return Promise.reject(new Error('Newma API unavailable'));
    const rel=String(path||'').replace(/^\//,'');
    const url=new URL(rel,(typeof document!=='undefined'&&document.baseURI)||(root.location&&root.location.href));
    return fetchImpl(url.toString(),{
      credentials:'include',
      headers:{'Content-Type':'application/json'},
      ...(options||{}),
    }).then(async function(response){
      let payload={};
      try{payload=await response.json();}catch(_){ }
      if(!response.ok){
        const error=new Error(payload&&payload.error?payload.error:'Newma API request failed');
        error.status=response.status;
        throw error;
      }
      return payload;
    });
  }

  function activeProfileName(){
    const current=appState();
    return boundedString(current&&current.activeProfile,128)||
      boundedString(current&&current.session&&current.session.profile,128)||'default';
  }

  function normalizeManagedBinding(payload,modId,projectId){
    const session=payload&&payload.session;
    const sessionId=boundedString(session&&session.session_id,1024);
    const workspaceId=boundedString(payload&&payload.workspace_id,256);
    if(!payload||payload.ok!==true||payload.newma_source!=='cloud'||
       payload.mod_id!==modId||payload.project_id!==projectId||
       !sessionId||!workspaceId||session.newma_mod_managed!==true||
       session.newma_mod_project_id!==projectId||session.newma_mod_id!==modId||
       session.newma_mod_workspace_id!==workspaceId){
      throw new Error('managed Mod session identity mismatch');
    }
    return {sessionId,workspaceId,projectId,modId};
  }

  async function prepareManagedModBinding(modId,projectId,isCurrent=()=>true){
    const payload=await webuiApi('/api/newma/mod-session/ensure',{
      method:'POST',body:JSON.stringify({newma_source:'cloud',profile:activeProfileName(),mod_id:modId,project_id:projectId}),
    });
    if(!isCurrent())throw new Error('Mod opening superseded');
    return normalizeManagedBinding(payload,modId,projectId);
  }

  async function ensureManagedModBinding(modId,projectId,isCurrent=()=>true){
    if(typeof root.activateNewmaCloudSessionSource!=='function'||
       typeof root.activateNewmaManagedModSession!=='function'){
      throw new Error('managed Mod session activation unavailable');
    }
    await root.activateNewmaCloudSessionSource();
    if(!isCurrent())throw new Error('Mod opening superseded');
    const binding=await prepareManagedModBinding(modId,projectId,isCurrent);
    await root.activateNewmaManagedModSession(binding);
    return binding;
  }

  function handoffFragmentValues(url){
    const values=[];
    const pattern=new RegExp('(?:^|[?&])'+FRAGMENT_KEY+'=([^&]*)','g');
    const fragment=url.hash.slice(1);
    let match;
    while((match=pattern.exec(fragment))!==null)values.push(match[1]);
    return values;
  }

  function readFragmentPayload(url){
    const values=handoffFragmentValues(url);
    // Duplicate handoff entries are ambiguous even when their decoded payloads
    // happen to match. Fail closed instead of letting fragment order choose the
    // session or return target that wins.
    if(values.length!==1||!values[0])return null;
    try{
      const value=JSON.parse(decodeURIComponent(values[0]));
      return value&&typeof value==='object'&&!Array.isArray(value)?value:null;
    }catch(_){return null;}
  }

  function hasHandoffFragment(url){
    return handoffFragmentValues(url).length>0;
  }

  function writeFragmentPayload(url,payload){
    const encoded=encodeURIComponent(JSON.stringify(payload));
    const existing=url.hash.slice(1);
    const entry=FRAGMENT_KEY+'='+encoded;
    if(!existing){url.hash=entry;return;}
    const pattern=new RegExp('(^|[?&])'+FRAGMENT_KEY+'=[^&]*');
    if(pattern.test(existing)){
      url.hash=existing.replace(pattern,function(_matched,prefix){return prefix+entry;});
      return;
    }
    url.hash=existing+(existing.includes('?')?'&':'?')+entry;
  }

  function stripHandoffFragment(urlValue){
    const parsed=httpUrl(urlValue);
    if(!parsed)return null;
    const fragment=parsed.hash.slice(1);
    if(!fragment)return null;
    const queryIndex=fragment.indexOf('?');
    const route=queryIndex>=0?fragment.slice(0,queryIndex):'';
    const serialized=queryIndex>=0?fragment.slice(queryIndex+1):fragment;
    const params=new URLSearchParams(serialized);
    if(!params.has(FRAGMENT_KEY))return null;
    params.delete(FRAGMENT_KEY);
    const remaining=params.toString();
    parsed.hash=route?(remaining?route+'?'+remaining:route):remaining;
    return parsed.toString();
  }

  function stringList(value){
    const rows=Array.isArray(value)?value:(typeof value==='string'?value.split(','):[]);
    return rows.map(function(item){return boundedString(item,4096);}).filter(Boolean);
  }

  function isLoopbackHostname(hostname){
    const normalized=String(hostname||'').toLowerCase();
    if(normalized==='localhost'||normalized.endsWith('.localhost')||normalized==='::1'||normalized==='[::1]')return true;
    const octets=normalized.split('.');
    return octets.length===4&&octets[0]==='127'&&octets.every(function(octet){
      return /^\d{1,3}$/.test(octet)&&Number(octet)<=255;
    });
  }

  function runtimeAllowedDeskOrigins(){
    const runtime=root&&root.__NEWMA_NUMA_CONFIG__;
    const configured=stringList(runtime&&runtime.deskAllowedOrigins);
    if(configured.length)return configured;
    if(typeof document!=='undefined'){
      const meta=document.querySelector('meta[name="newma-numa:desk-allowed-origins"]');
      const fromMeta=stringList(meta&&meta.getAttribute('content'));
      if(fromMeta.length)return fromMeta;
    }
    return [];
  }

  function isHandoffCaptureOnlyPage(){
    if(typeof document==='undefined'||!document.documentElement)return false;
    const rootElement=document.documentElement;
    if(typeof rootElement.hasAttribute==='function'){
      return rootElement.hasAttribute('data-newma-numa-handoff-capture-only');
    }
    return !!(rootElement.dataset&&
      Object.prototype.hasOwnProperty.call(rootElement.dataset,'newmaNumaHandoffCaptureOnly'));
  }

  function normalizedAllowedDeskOrigins(allowedOrigins){
    const origins=[];
    stringList(allowedOrigins).forEach(function(candidate){
      if(candidate.includes('*'))return;
      if(!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(candidate))return;
      const allowed=httpUrl(candidate);
      const secure=allowed&&allowed.protocol==='https:';
      const loopbackHttp=allowed&&allowed.protocol==='http:'&&isLoopbackHostname(allowed.hostname);
      if(!allowed||allowed.pathname!=='/'||allowed.search||allowed.hash||
         (!secure&&!loopbackHttp)||
         origins.includes(allowed.origin))return;
      origins.push(allowed.origin);
    });
    return origins;
  }

  function isAllowedDeskOrigin(target,numa,allowedOrigins){
    if(!target||!numa)return false;
    const configured=normalizedAllowedDeskOrigins(allowedOrigins);
    // Current v1 handoffs carry no authenticated source Origin, so every Desk
    // return target must be an exact operator-configured Origin. HTTPS Origins
    // are allowed as configured; HTTP is retained only for exact loopback
    // development Origins by normalizedAllowedDeskOrigins(). No same-origin or
    // loopback-pair bypass is permitted here.
    return configured.includes(target.origin);
  }

  function readDeskReturnPayload(returnUrl,expected){
    const parsed=httpUrl(returnUrl);
    if(!parsed)return null;
    const payload=readFragmentPayload(parsed);
    const copilot=parsed.searchParams.get('copilot');
    const moduleId=handoffIdentifier(payload&&payload.moduleId);
    const projectId=projectIdentifier(payload&&payload.projectId);
    const workspaceId=boundedString(payload&&payload.workspaceId,256);
    const upstreamSessionId=boundedString(payload&&payload.upstreamSessionId,1024);
    const queryEntries=Array.from(parsed.searchParams.entries());
    if(copilot!=='1'||
       queryEntries.length!==2||
       parsed.searchParams.get('mod')!==expected.moduleId||
       hasCompetingModuleField(payload)||
       !payload||payload.protocol!==PROTOCOL||payload.source!=='numa-agent'||
       moduleId!==expected.moduleId||projectId!==expected.projectId||
       workspaceId!==expected.workspaceId||upstreamSessionId!==expected.upstreamSessionId){
      return null;
    }
    return {moduleId,projectId,workspaceId,upstreamSessionId};
  }

  function validateNumaPayload(payload,numaUrl,allowedOrigins){
    const moduleId=handoffIdentifier(payload&&payload.moduleId);
    const projectId=projectIdentifier(payload&&payload.projectId);
    const workspaceId=boundedString(payload&&payload.workspaceId,256);
    const upstreamSessionId=boundedString(payload&&payload.upstreamSessionId,1024);
    const returnTo=httpUrl(payload&&payload.returnTo);
    if(!payload||hasCompetingModuleField(payload)||payload.protocol!==PROTOCOL||payload.source!=='newma-desk'||
       !moduleId||!projectId||!workspaceId||!upstreamSessionId||!returnTo||
       !isAllowedDeskOrigin(returnTo,numaUrl,allowedOrigins)||
       !readDeskReturnPayload(returnTo.toString(),{moduleId,projectId,workspaceId,upstreamSessionId})){
      return null;
    }
    return {
      protocol:PROTOCOL,
      source:'newma-desk',
      moduleId,
      projectId,
      workspaceId,
      upstreamSessionId,
      returnTo:returnTo.toString(),
    };
  }

  function readNumaHandoffPayload(handoffUrl,options){
    const parsed=httpUrl(handoffUrl);
    if(!parsed)return null;
    const opts=options||{};
    const numa=httpUrl(opts.currentUrl||parsed.toString());
    if(!numa)return null;
    return validateNumaPayload(
      readFragmentPayload(parsed),
      numa,
      Object.prototype.hasOwnProperty.call(opts,'allowedOrigins')?opts.allowedOrigins:runtimeAllowedDeskOrigins()
    );
  }

  function buildDeskReturnUrl(handoff,upstreamSessionId){
    const session=boundedString(upstreamSessionId,1024);
    const base=httpUrl(handoff&&handoff.returnTo);
    const moduleId=handoffIdentifier(handoff&&handoff.moduleId);
    const projectId=projectIdentifier(handoff&&handoff.projectId);
    const workspaceId=boundedString(handoff&&handoff.workspaceId,256);
    if(!base||!moduleId||!projectId||!workspaceId||!session)return null;
    base.search='';
    base.searchParams.set('mod',moduleId);
    base.searchParams.set('copilot','1');
    writeFragmentPayload(base,{
      protocol:PROTOCOL,
      source:'numa-agent',
      moduleId,
      projectId,
      workspaceId,
      upstreamSessionId:session,
    });
    return base.toString();
  }

  function controlledDeskReturnUrl(handoff,upstreamSessionId){
    const value=buildDeskReturnUrl(handoff,upstreamSessionId);
    const target=httpUrl(value);
    const numa=httpUrl(root&&root.location&&root.location.href);
    const moduleId=handoffIdentifier(handoff&&handoff.moduleId);
    const projectId=projectIdentifier(handoff&&handoff.projectId);
    const workspaceId=boundedString(handoff&&handoff.workspaceId,256);
    const session=boundedString(upstreamSessionId,1024);
    if(!target||!numa||!moduleId||!projectId||!workspaceId||!session||
       !isAllowedDeskOrigin(target,numa,runtimeAllowedDeskOrigins())||
       !readDeskReturnPayload(target.toString(),{
         moduleId,
         projectId,
         workspaceId,
         upstreamSessionId:session,
       }))return null;
    return target.toString();
  }

  function publicDeskReturnUrl(returnUrl){
    const target=httpUrl(returnUrl);
    const numa=httpUrl(root&&root.location&&root.location.href);
    const moduleId=handoffIdentifier(target&&target.searchParams.get('mod'));
    const queryEntries=target?Array.from(target.searchParams.entries()):[];
    if(!target||!numa||!moduleId||queryEntries.length!==2||
       target.searchParams.get('copilot')!=='1'||
       !isAllowedDeskOrigin(target,numa,runtimeAllowedDeskOrigins()))return null;
    // A failed reachability check must never offer the fragment-bearing URL as
    // an independent navigation. Browsers can inherit a fragment across HTTP
    // redirects, so remove the entire fragment before opening an unverified
    // Desk route. The public query remains limited to mod + copilot.
    target.hash='';
    return target.toString();
  }

  function reachabilityTimeoutMs(){
    const runtime=root&&root.__NEWMA_NUMA_CONFIG__;
    const configured=Number(runtime&&runtime.deskReachabilityTimeoutMs);
    if(!Number.isFinite(configured))return DESK_REACHABILITY_TIMEOUT_MS;
    return Math.min(10000,Math.max(1000,Math.round(configured)));
  }

  async function probeDeskReachability(returnUrl){
    // Probe the exact public return route that the later navigation will use,
    // including only the allowed mod + copilot query. The private continuity
    // fragment is removed before fetch(), so it never enters an HTTP request,
    // access log, redirect request, or referrer.
    const target=httpUrl(publicDeskReturnUrl(returnUrl));
    if(!target){
      return {reachable:false,reason:'origin'};
    }
    const fetchImpl=root&&typeof root.fetch==='function'?root.fetch.bind(root):null;
    if(!fetchImpl)return {reachable:false,reason:'network'};
    const controller=typeof root.AbortController==='function'?new root.AbortController():null;
    const schedule=root&&typeof root.setTimeout==='function'?root.setTimeout.bind(root):setTimeout;
    const cancel=root&&typeof root.clearTimeout==='function'?root.clearTimeout.bind(root):clearTimeout;
    let timer=null;
    const request=function(){
      return fetchImpl(target.toString(),{
        // Match the real authenticated GET as closely as fetch permits. Desk
        // must expose a CORS-visible terminal response for this exact route;
        // a redirect or opaque response fails closed and keeps Numa open.
        method:'GET',
        mode:'cors',
        credentials:'include',
        redirect:'manual',
        cache:'no-store',
        referrerPolicy:'no-referrer',
        signal:controller?controller.signal:undefined,
      });
    };
    const classify=function(response,reason){
      const status=Number(response&&response.status)||0;
      const type=String(response&&response.type||'');
      if(type==='opaqueredirect'||(status>=300&&status<400)){
        return {reachable:false,reason:'redirect',status};
      }
      if(type==='opaque')return {reachable:false,reason:'unverifiable',status};
      if(status>=200&&status<300)return {reachable:true,reason:reason||'ok',status};
      if(status===401||status===403)return {reachable:false,reason:'auth',status};
      if(status===404||status===410)return {reachable:false,reason:'missing',status};
      if(status>=400&&status<500)return {reachable:false,reason:'client',status};
      if(status>=500)return {reachable:false,reason:'server',status};
      return {reachable:false,reason:'unverifiable',status};
    };
    const aborted=function(error){
      return !!(controller&&controller.signal&&controller.signal.aborted)||!!(error&&error.name==='AbortError');
    };
    const probe=Promise.resolve().then(async function(){
      try{
        return classify(await request(),'ok');
      }catch(error){
        return {reachable:false,reason:aborted(error)?'timeout':'network'};
      }
    });
    const timeout=new Promise(function(resolve){
      timer=schedule(function(){
        if(controller){try{controller.abort();}catch(_){ }}
        resolve({reachable:false,reason:'timeout'});
      },reachabilityTimeoutMs());
    });
    const result=await Promise.race([probe,timeout]);
    if(timer!==null)cancel(timer);
    return result;
  }

  function finiteOrder(value,fallback){
    return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:fallback;
  }

  function safePreferenceMap(value){
    if(!value||typeof value!=='object'||Array.isArray(value))return {};
    const out={};
    Object.keys(value).forEach(function(id){
      const source=value[id];
      if(!source||typeof source!=='object'||Array.isArray(source))return;
      const row={};
      const order=finiteOrder(source.order,null);
      if(order!==null)row.order=order;
      if(typeof source.pinned==='boolean')row.pinned=source.pinned;
      if(typeof source.hidden==='boolean')row.hidden=source.hidden;
      const label=boundedString(source.label,40);
      if(label)row.label=label;
      out[id]=row;
    });
    return out;
  }

  function loadNavigationPreferences(){
    try{
      const parsed=JSON.parse(localStorage.getItem(PREFERENCE_KEY)||'{}');
      if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('invalid');
      const modules={};
      const rawModules=parsed.modules&&typeof parsed.modules==='object'&&!Array.isArray(parsed.modules)?parsed.modules:{};
      Object.keys(rawModules).forEach(function(moduleId){
        const source=rawModules[moduleId];
        if(!source||typeof source!=='object'||Array.isArray(source))return;
        const row={};
        const order=finiteOrder(source.order,null);
        if(order!==null)row.order=order;
        if(typeof source.pinned==='boolean')row.pinned=source.pinned;
        if(typeof source.hidden==='boolean')row.hidden=source.hidden;
        if(Object.prototype.hasOwnProperty.call(source,'directory')){
          if(source.directory===null)row.directory=null;
          else if(source.directory&&typeof source.directory==='object'){
            const id=boundedString(source.directory.id,48);
            const label=boundedString(source.directory.label,40);
            if(id&&label)row.directory={id,label};
          }
        }
        modules[moduleId]=row;
      });
      const rawSections=parsed.sections&&typeof parsed.sections==='object'&&!Array.isArray(parsed.sections)?parsed.sections:{};
      const sections={};
      Object.keys(rawSections).forEach(function(projectId){
        const projectSections=safePreferenceMap(rawSections[projectId]);
        if(Object.keys(projectSections).length)sections[projectId]=projectSections;
      });
      return {
        version:1,
        modules,
        directories:safePreferenceMap(parsed.directories),
        projects:safePreferenceMap(parsed.projects),
        sections,
      };
    }catch(_){return {version:1,modules:{},directories:{},projects:{},sections:{}};}
  }

  function navigationFor(mod){
    const source=(mod&&mod.navigation)||(mod&&mod.mod&&mod.mod.navigation);
    return source&&typeof source==='object'?source:{};
  }

  function collisionSafeProjectId(prefix,id){
    const candidate=prefix+'-'+id;
    if(candidate.length<=48)return candidate;
    let hash=2166136261;
    for(const character of candidate){
      hash^=character.codePointAt(0)||0;
      hash=Math.imul(hash,16777619);
    }
    const suffix=(hash>>>0).toString(36);
    return prefix+'-'+id.slice(0,46-prefix.length-suffix.length)+'-'+suffix;
  }

  function projectReservations(mods){
    const explicit=new Set();
    const legacy=new Set();
    mods.forEach(function(mod){
      const navigation=navigationFor(mod);
      if(navigation.project&&navigation.project.id)explicit.add(navigation.project.id);
      else if(navigation.directory&&navigation.directory.id)legacy.add(navigation.directory.id);
    });
    return {explicit,legacy};
  }

  function automaticProjectMark(projectName,projectId){
    const explicitWordsFrom=function(value){return String(value||'').match(/[A-Za-z]+/g)||[];};
    const camelWordsFrom=function(value){
      return String(value||'')
        .replace(/([a-z0-9])([A-Z])/g,'$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g,'$1 $2')
        .match(/[A-Za-z]+/g)||[];
    };
    const wordsFrom=function(value){
      const explicit=explicitWordsFrom(value);
      return explicit.length>=2?explicit:camelWordsFrom(value);
    };
    const nameWords=wordsFrom(projectName);
    const genericMixedLanguageName=nameWords.length===1&&/[\u3400-\u9fff]/u.test(String(projectName||''))&&
      GENERIC_PROJECT_NAME_SUFFIXES.has(nameWords[0].toLowerCase());
    const words=nameWords.length>0&&!genericMixedLanguageName?nameWords:wordsFrom(projectId);
    if(words.length>=2)return (words[0][0]+words[1][0]).toUpperCase();
    const single=(words[0]||'MD').toUpperCase();
    return single.slice(0,2).padEnd(2,single[0]||'D');
  }

  function compileProjectNavigation(mods,preferences){
    const rows=(Array.isArray(mods)?mods:[]).filter(function(mod){return mod&&mod.key&&mod.path&&mod.enabled!==false;});
    const prefs=preferences||{modules:{},directories:{},projects:{},sections:{}};
    const reservations=projectReservations(rows);
    const pages=[];
    const sectionOwners=new Map();
    rows.forEach(function(mod){
      const navigation=navigationFor(mod);
      const modulePreference=(prefs.modules&&prefs.modules[mod.key])||{};
      if(modulePreference.hidden===true)return;
      let project;
      let promotedLegacyDirectoryId=null;
      if(navigation.project&&PROJECT_ID_RE.test(String(navigation.project.id||''))){
        project={
          id:navigation.project.id,
          name:String(navigation.project.name||mod.name||mod.key),
          description:String(navigation.project.description||''),
          order:finiteOrder(navigation.project.order,100),
        };
      }else if(navigation.directory&&navigation.directory.id){
        const directoryId=String(navigation.directory.id);
        promotedLegacyDirectoryId=directoryId;
        project={
          id:reservations.explicit.has(directoryId)?collisionSafeProjectId('legacy',directoryId):directoryId,
          name:String(navigation.directory.label||mod.name||mod.key),
          description:'',
          order:finiteOrder(navigation.groupOrder,100)*1000+finiteOrder(navigation.directory.order,100),
        };
      }else{
        const rawId=String(mod.key);
        project={
          id:(reservations.explicit.has(rawId)||reservations.legacy.has(rawId))?collisionSafeProjectId('standalone',rawId):rawId,
          name:String(mod.name||mod.key),
          description:String(mod.description||''),
          order:finiteOrder(navigation.groupOrder,100)*1000+finiteOrder(navigation.itemOrder,100),
        };
      }
      let directory=null;
      if(Object.prototype.hasOwnProperty.call(modulePreference,'directory'))directory=modulePreference.directory;
      else if(navigation.directory)directory={id:navigation.directory.id,label:navigation.directory.label};
      // A legacy Mod without navigation.project promotes its historical
      // navigation.directory into the project container. If that id collides
      // with an explicit project, the generated project id is namespaced, but
      // the promoted directory must still remain the container rather than
      // reappearing as a synthetic section inside it. Preserve a genuinely
      // customized module directory as a section.
      if(promotedLegacyDirectoryId&&directory&&directory.id===promotedLegacyDirectoryId){
        directory=null;
      }
      if(directory&&directory.id!==project.id){
        const owners=sectionOwners.get(directory.id)||new Set();
        owners.add(project.id);
        sectionOwners.set(directory.id,owners);
      }
      pages.push({
        mod,
        moduleId:String(mod.key),
        label:String(navigation.label||mod.name||mod.key),
        order:finiteOrder(modulePreference.order,finiteOrder(navigation.itemOrder,100)),
        pinned:modulePreference.pinned===true,
        project,
        directory,
        role:navigation.role==='settings'?'settings':'page',
      });
    });
    const grouped=new Map();
    pages.forEach(function(page){
      const members=grouped.get(page.project.id)||[];
      members.push(page);
      grouped.set(page.project.id,members);
    });
    const comparePage=function(a,b){
      if(a.pinned!==b.pinned)return a.pinned?-1:1;
      return a.order-b.order||a.moduleId.localeCompare(b.moduleId);
    };
    const projects=[];
    grouped.forEach(function(members,projectId){
      members.sort(comparePage);
      const representative=members.slice().sort(function(a,b){return a.project.order-b.project.order||comparePage(a,b);})[0];
      const legacyPreference=sectionOwners.has(projectId)?null:(prefs.directories&&prefs.directories[projectId]);
      const projectPreference=(prefs.projects&&prefs.projects[projectId])||legacyPreference||{};
      if(projectPreference.hidden===true)return;
      const sectionsMap=new Map();
      const direct=[];
      const settingsPage=members.find(function(page){return page.role==='settings';})||null;
      members.forEach(function(page){
        if(page===settingsPage)return;
        if(!page.directory||page.directory.id===projectId){direct.push(page);return;}
        const legacySectionPreference=sectionOwners.get(page.directory.id)&&sectionOwners.get(page.directory.id).size===1
          ? (prefs.directories&&prefs.directories[page.directory.id])||{}
          : {};
        const sectionPreference=Object.assign(
          {},
          legacySectionPreference,
          prefs.sections&&prefs.sections[projectId]&&prefs.sections[projectId][page.directory.id]||{}
        );
        if(sectionPreference.hidden===true)return;
        const navigation=navigationFor(page.mod);
        const section=sectionsMap.get(page.directory.id)||{
          id:page.directory.id,
          label:sectionPreference.label||page.directory.label,
          order:finiteOrder(sectionPreference.order,finiteOrder(navigation.directory&&navigation.directory.order,100)),
          pinned:sectionPreference.pinned===true,
          pages:[],
        };
        section.pages.push(page);
        sectionsMap.set(section.id,section);
      });
      const sections=Array.from(sectionsMap.values()).map(function(section){
        section.pages.sort(comparePage);return section;
      }).sort(function(a,b){
        if(a.pinned!==b.pinned)return a.pinned?-1:1;
        return a.order-b.order||a.label.localeCompare(b.label,'zh-CN');
      });
      const flatPages=members.filter(function(page){return page!==settingsPage;}).sort(comparePage);
      projects.push({
        id:projectId,
        name:projectPreference.label||representative.project.name,
        description:representative.project.description,
        order:finiteOrder(projectPreference.order,representative.project.order),
        pinned:projectPreference.pinned===true,
        flatPages,
        pages:direct.sort(comparePage),
        sections,
        settingsPage,
      });
    });
    return projects.sort(function(a,b){
      if(a.pinned!==b.pinned)return a.pinned?-1:1;
      return a.order-b.order||a.id.localeCompare(b.id);
    });
  }

  function currentSessionId(){
    const current=appState();
    try{return boundedString(current&&current.session&&current.session.session_id,1024);}catch(_){return null;}
  }

  function appState(){
    try{
      if(typeof S!=='undefined')return S;
    }catch(_){}
    return root&&root.S;
  }

  function captureChatUi(){
    if(typeof document==='undefined')return null;
    const textarea=document.getElementById('msg');
    const messages=document.getElementById('messages');
    return {
      value:textarea?textarea.value:null,
      selectionStart:textarea&&typeof textarea.selectionStart==='number'?textarea.selectionStart:null,
      selectionEnd:textarea&&typeof textarea.selectionEnd==='number'?textarea.selectionEnd:null,
      focused:textarea&&document.activeElement===textarea,
      scrollTop:messages?messages.scrollTop:null,
    };
  }

  function restoreChatUi(snapshot){
    if(!snapshot||typeof document==='undefined')return;
    const restore=function(){
      const textarea=document.getElementById('msg');
      const messages=document.getElementById('messages');
      if(textarea&&snapshot.value!==null&&textarea.value!==snapshot.value)textarea.value=snapshot.value;
      if(textarea&&snapshot.selectionStart!==null&&typeof textarea.setSelectionRange==='function'){
        try{textarea.setSelectionRange(snapshot.selectionStart,snapshot.selectionEnd);}catch(_){}
      }
      if(messages&&snapshot.scrollTop!==null)messages.scrollTop=snapshot.scrollTop;
      if(textarea&&snapshot.focused){try{textarea.focus({preventScroll:true});}catch(_){textarea.focus();}}
    };
    if(typeof requestAnimationFrame==='function')requestAnimationFrame(restore);else setTimeout(restore,0);
  }

  function moveChat(target){
    const chat=document.getElementById('mainChat');
    if(!chat||!target)return;
    if(!state.chatHome)state.chatHome={parent:chat.parentNode,next:chat.nextSibling};
    const snapshot=captureChatUi();
    target.appendChild(chat);
    restoreChatUi(snapshot);
  }

  function restoreChatHome(){
    const chat=document.getElementById('mainChat');
    if(!chat||!state.chatHome||!state.chatHome.parent)return;
    const snapshot=captureChatUi();
    state.chatHome.parent.insertBefore(chat,state.chatHome.next||null);
    restoreChatUi(snapshot);
  }

  function textNode(tag,className,text){
    const node=document.createElement(tag);
    if(className)node.className=className;
    node.textContent=text;
    return node;
  }

  function projectMark(name,id){
    const mark=document.createElement('span');
    mark.className='desk-project-mark';
    mark.textContent=automaticProjectMark(name,id);
    return mark;
  }

  function activeProject(){
    const matched=state.projects.find(function(project){return project.id===state.activeProjectId;})||null;
    if(matched||state.activeProjectId)return matched;
    return state.projects[0]||null;
  }

  function allProjectPages(project){
    if(!project)return [];
    const pages=project.pages.slice();
    project.sections.forEach(function(section){pages.push.apply(pages,section.pages);});
    if(project.settingsPage)pages.push(project.settingsPage);
    return pages;
  }

  function renderProjectRail(){
    const rail=document.getElementById('deskProjectLogoRail');
    const pagePanel=document.getElementById('deskProjectPagePanel');
    if(!rail||!pagePanel)return;
    rail.innerHTML='';
    state.projects.forEach(function(project){
      const button=document.createElement('button');
      button.type='button';
      button.className='desk-project-logo'+(project.id===state.activeProjectId?' is-active':'')+(project.pinned?' is-pinned':'');
      button.setAttribute('aria-label',project.name);
      button.title=project.name+(project.pinned?' · 已冻结':'');
      button.appendChild(projectMark(project.name,project.id));
      button.addEventListener('click',function(){
        state.activeProjectId=project.id;
        const first=allProjectPages(project).find(function(page){return page.role!=='settings';})||allProjectPages(project)[0];
        renderProjectRail();
        if(first)openMod(first.mod,state.mods,{keepHandoff:false});
      });
      rail.appendChild(button);
    });
    const project=activeProject();
    pagePanel.innerHTML='';
    if(!project){
      pagePanel.appendChild(textNode('div','desk-project-empty','没有已启用的 Mod 项目'));
      return;
    }
    const head=document.createElement('div');
    head.className='desk-project-heading';
    const titleWrap=document.createElement('div');
    titleWrap.appendChild(textNode('strong','',project.name));
    if(project.description)titleWrap.appendChild(textNode('span','',project.description));
    head.appendChild(titleWrap);
    if(project.pinned)head.appendChild(textNode('span','desk-project-pin','已冻结'));
    pagePanel.appendChild(head);
    function appendPage(page,sectionLabel){
      const button=document.createElement('button');
      button.type='button';
      button.className='desk-project-page'+(page.moduleId===state.activeModuleId?' is-active':'')+(page.role==='settings'?' is-settings':'');
      button.dataset.moduleId=page.moduleId;
      const copy=document.createElement('span');
      copy.appendChild(textNode('strong','',page.label));
      if(sectionLabel)copy.appendChild(textNode('small','',sectionLabel));
      button.appendChild(copy);
      if(page.pinned)button.appendChild(textNode('span','desk-page-pin','冻结'));
      button.addEventListener('click',function(){openMod(page.mod,state.mods,{keepHandoff:false});});
      pagePanel.appendChild(button);
    }
    project.pages.forEach(function(page){appendPage(page,'');});
    project.sections.forEach(function(section){
      const label=textNode('div','desk-project-section-label',section.label);
      if(section.pinned)label.appendChild(textNode('span','',' · 已冻结'));
      pagePanel.appendChild(label);
      section.pages.forEach(function(page){appendPage(page,section.label);});
    });
    if(project.settingsPage){
      pagePanel.appendChild(textNode('div','desk-project-section-label desk-project-settings-label','项目设置'));
      appendPage(project.settingsPage,'设置');
    }
  }

  function findPage(moduleId){
    for(const project of state.projects){
      const page=allProjectPages(project).find(function(item){return item.moduleId===moduleId;});
      if(page)return {project,page};
    }
    return null;
  }

  function projectIdForModule(moduleId,mods){
    const candidate=(Array.isArray(mods)?mods:[]).find(function(item){return item&&item.key===moduleId;});
    if(!candidate)return null;
    const validationMods=mods.map(function(item){
      return item===candidate&&item.enabled===false?Object.assign({},item,{enabled:true}):item;
    });
    // Handoff identity comes from the validated manifest graph, not from a
    // browser's presentation preferences. A locally hidden module/project must
    // remain addressable by its stable moduleId -> projectId mapping.
    const projects=compileProjectNavigation(validationMods,{
      version:1,
      modules:{},
      directories:{},
      projects:{},
      sections:{},
    });
    for(const project of projects){
      if(allProjectPages(project).some(function(page){return page.moduleId===moduleId;}))return project.id;
    }
    return null;
  }

  function handoffForSelection(moduleId,projectId){
    if(!state.handoff)return null;
    const next=Object.assign({},state.handoff,{moduleId,projectId});
    const returnTo=buildDeskReturnUrl(next,next.upstreamSessionId);
    if(!returnTo)return null;
    next.returnTo=returnTo;
    return next;
  }

  async function retryUnavailableMod(moduleId){
    const mods=await availableMods(true);
    const refreshed=mods.find(function(item){return item&&item.key===moduleId;})||null;
    if(refreshed&&refreshed.enabled!==false&&state.pending&&state.pending.moduleId===moduleId){
      return resumePending(false);
    }
    await openMod(refreshed,mods,{moduleId,keepHandoff:true,keepPending:true});
    if(!refreshed||refreshed.enabled===false){
      if(typeof root.showToast==='function')root.showToast('Mod 仍不可用；未更改当前对话。');
      return false;
    }
    return true;
  }

  async function requestUnavailableModAction(action,moduleId,button){
    if(button)button.disabled=true;
    try{
      const sessionId=currentSessionId();
      const returnUrl=state.handoff&&sessionId===state.handoff.upstreamSessionId
        ? buildDeskReturnUrl(state.handoff,sessionId)
        : null;
      const request={action,moduleId,userConfirmed:true};
      if(returnUrl)request.returnUrl=returnUrl;
      const handled=typeof root.requestWebDeskModAction==='function'
        ? await root.requestWebDeskModAction(request)
        : false;
      if(!handled){
        if(typeof root.showToast==='function')root.showToast('无法打开受信任的 Mods 操作流程；当前对话保持不变。');
        return false;
      }
      if(action==='enable')return retryUnavailableMod(moduleId);
      return true;
    }finally{
      if(button&&button.isConnected)button.disabled=false;
    }
  }

  function appendUnavailableModActions(empty,mod,moduleId){
    const actions=document.createElement('div');
    actions.className='desk-mod-missing-actions';
    const confirm=document.createElement('button');
    confirm.type='button';
    confirm.className='desk-mod-missing-action is-primary';
    confirm.dataset.modAction=mod?'enable':'install';
    confirm.textContent=mod?'确认启用':'确认安装并打开 Mods 管理';
    confirm.addEventListener('click',function(){
      requestUnavailableModAction(mod?'enable':'install',moduleId,confirm);
    });
    const retry=document.createElement('button');
    retry.type='button';
    retry.className='desk-mod-missing-action';
    retry.dataset.modAction='retry';
    retry.textContent='重新检查';
    retry.addEventListener('click',function(){
      retry.disabled=true;
      retryUnavailableMod(moduleId).finally(function(){if(retry.isConnected)retry.disabled=false;});
    });
    actions.append(confirm,retry);
    empty.appendChild(actions);
  }

  function cancelContextRequests(){
    state.contextRequests.forEach(function(request){
      if(request&&request.timer)clearTimeout(request.timer);
      if(request&&typeof request.resolve==='function')request.resolve(null);
    });
    state.contextRequests.clear();
    state.visualContextRequests.forEach(function(request){
      if(request&&request.timer)clearTimeout(request.timer);
      if(request&&typeof request.resolve==='function')request.resolve(null);
    });
    state.visualContextRequests.clear();
  }

  function clearModContext(options){
    const opts=options||{};
    cancelContextRequests();
    state.pageActionPreparation=null;
    if(state.pageActionRequest){
      clearTimeout(state.pageActionRequest.timer);
      state.pageActionRequest.reject(new Error('页面已关闭或切换；已发出的操作可能仍在运行，请回原页面核验，勿直接重做。'));
      state.pageActionRequest=null;
    }
    state.pageActionUncertain=false;
    state.pageActionsSupported=false;
    state.pageActionReceipt=null;
    const actionPanel=document.getElementById('deskPageActions');
    if(actionPanel)actionPanel.remove();
    if(state.agentRequest)clearTimeout(state.agentRequest.timer);
    state.agentRequest=null;
    state.settledAgentRequests.clear();
    state.contextFrame=null;
    state.contextFrameOrigin='';
    state.pageStateBinding=null;
    state.contextStatus='idle';
    if(!opts.keepTrusted)state.trustedContext=null;
  }

  function trustedContextForActiveBinding(){
    const cached=state.trustedContext;
    const binding=state.activeBinding;
    if(!cached||!binding||cached.projectId!==binding.projectId||cached.modId!==binding.modId||
       cached.workspaceId!==binding.workspaceId)return null;
    if(Date.now()-cached.receivedAt>MOD_CONTEXT_CACHE_MAX_AGE_MS)return null;
    return cached;
  }

  function isWikiNavigationUnconfirmed(){
    return state.open&&!isDetachedBoardChat()&&!!(state.pageNavigation||state.wikiNavigation||state.wikiNavigationUnconfirmed);
  }

  function clearWikiBlockedStatus(){
    const status=document.getElementById('composerStatus');
    if(status&&status.textContent===WIKI_BLOCKED_STATUS&&typeof root.setComposerStatus==='function')root.setComposerStatus('');
  }

  function modContextStatusText(){
    if(state.pageNavigation)return '上下文：正在切换目标页面';
    if(state.wikiNavigation)return '上下文：正在确认研究对象';
    if(state.wikiNavigationUnconfirmed)return '上下文：交接未确认，发送与动作已暂停';
    if(state.contextStatus==='loading')return '上下文：正在获取页面状态';
    if(state.contextStatus==='connected')return '上下文：页面上下文已连接';
    if(state.contextStatus==='cached')return '上下文：使用最近可信页面状态';
    return '上下文：当前页面未提供上下文';
  }

  function refreshSourceContextStatus(){
    const context=document.getElementById('deskHandoffContextLevel');
    if(context)context.textContent=isDetachedBoardChat()?'不附带看板上下文':modContextStatusText();
  }

  function requestModContext(reason,options){
    const opts=options||{};
    const binding=state.activeBinding;
    const frame=state.contextFrame;
    const contentWindow=frame&&frame.contentWindow;
    if(!state.open||!binding||!contentWindow||!state.contextFrameOrigin){
      state.contextStatus=trustedContextForActiveBinding()?'cached':'unavailable';
      refreshSourceContextStatus();
      return Promise.resolve(null);
    }
    const generation=state.modOpenGeneration;
    const requestId='ctx-'+Date.now().toString(36)+'-'+(++state.contextRequestSequence).toString(36);
    state.contextStatus='loading';
    refreshSourceContextStatus();
    return new Promise(function(resolve){
      const timer=setTimeout(function(){
        const pending=state.contextRequests.get(requestId);
        if(!pending)return;
        state.contextRequests.delete(requestId);
        const cached=trustedContextForActiveBinding();
        state.contextStatus=cached?'cached':'unavailable';
        refreshSourceContextStatus();
        resolve(opts.allowCached&&cached?cached.envelope:null);
      },MOD_CONTEXT_TIMEOUT_MS);
      state.contextRequests.set(requestId,{resolve,timer,generation});
      try{
        contentWindow.postMessage({
          type:'newma:mod-context-request',
          protocol:MOD_CONTEXT_PROTOCOL,
          requestId,
          projectId:binding.projectId,
          modId:binding.modId,
          workspaceId:binding.workspaceId,
          reason:['initial','agent','refresh'].includes(reason)?reason:'refresh',
          wikiNavigation:typeof root.activateNewmaCloudSessionSource==='function'&&
            typeof root.activateNewmaManagedModSession==='function',
          pageNavigation:typeof root.activateNewmaCloudSessionSource==='function'&&
            typeof root.activateNewmaManagedModSession==='function',
          catalystTransfer:typeof root.activateNewmaCloudSessionSource==='function'&&
            typeof root.activateNewmaManagedModSession==='function',
          researchTransfer:typeof root.activateNewmaCloudSessionSource==='function'&&
            typeof root.activateNewmaManagedModSession==='function',
          filingTransfer:typeof root.activateNewmaCloudSessionSource==='function'&&
            typeof root.activateNewmaManagedModSession==='function',
          mapTransfer:typeof root.activateNewmaCloudSessionSource==='function'&&
            typeof root.activateNewmaManagedModSession==='function',
          pageStateKey:state.pageStateBinding?.key,
        },state.contextFrameOrigin);
      }catch(_){
        clearTimeout(timer);
        state.contextRequests.delete(requestId);
        const cached=trustedContextForActiveBinding();
        state.contextStatus=cached?'cached':'unavailable';
        refreshSourceContextStatus();
        resolve(opts.allowCached&&cached?cached.envelope:null);
      }
    });
  }

  function requestModVisualContext(reason){
    const binding=state.activeBinding;
    const frame=state.contextFrame;
    const contentWindow=frame&&frame.contentWindow;
    if(!state.open||!binding||!contentWindow||!state.contextFrameOrigin)return Promise.resolve(null);
    const generation=state.modOpenGeneration;
    const requestId='visual-'+Date.now().toString(36)+'-'+(++state.contextRequestSequence).toString(36);
    return new Promise(function(resolve){
      const timer=setTimeout(function(){
        if(!state.visualContextRequests.has(requestId))return;
        state.visualContextRequests.delete(requestId);
        resolve(null);
      },MOD_VISUAL_CONTEXT_TIMEOUT_MS);
      state.visualContextRequests.set(requestId,{resolve,timer,generation});
      try{
        contentWindow.postMessage({
          type:'newma:mod-visual-context-request',
          protocol:MOD_CONTEXT_PROTOCOL,
          requestId,
          projectId:binding.projectId,
          modId:binding.modId,
          workspaceId:binding.workspaceId,
          reason:reason==='refresh'?'refresh':'agent',
          maxBytes:MOD_VISUAL_CONTEXT_MAX_BYTES,
        },state.contextFrameOrigin);
      }catch(_){
        clearTimeout(timer);
        state.visualContextRequests.delete(requestId);
        resolve(null);
      }
    });
  }

  function validVisualCapture(value){
    if(!value||typeof value!=='object')return null;
    const dataUrl=boundedString(value.dataUrl,MOD_VISUAL_DATA_URL_MAX_CHARS);
    const width=Number(value.width);
    const height=Number(value.height);
    const capturedAt=boundedString(value.capturedAt,80);
    const title=boundedString(value.title,160);
    if(!dataUrl||!dataUrl.startsWith('data:image/png;base64,')||
       !/^[A-Za-z0-9+/]+={0,2}$/.test(dataUrl.slice('data:image/png;base64,'.length))||
       !Number.isInteger(width)||width<1||width>8192||
       !Number.isInteger(height)||height<1||height>8192||!capturedAt)return null;
    const payload=dataUrl.slice('data:image/png;base64,'.length);
    const padding=payload.endsWith('==')?2:(payload.endsWith('=')?1:0);
    const bytes=Math.floor(payload.length*3/4)-padding;
    if(bytes<8||bytes>MOD_VISUAL_CONTEXT_MAX_BYTES)return null;
    return {dataUrl,width,height,capturedAt,title:title||undefined,bytes};
  }

  function handleModVisualContextMessage(event){
    const binding=state.activeBinding;
    const frame=state.contextFrame;
    const data=event&&event.data;
    if(!binding||!frame||event.source!==frame.contentWindow||event.origin!==state.contextFrameOrigin||
       !data||data.type!=='newma:mod-visual-context'||data.protocol!==MOD_CONTEXT_PROTOCOL||
       data.projectId!==binding.projectId||data.modId!==binding.modId||data.workspaceId!==binding.workspaceId){
      return false;
    }
    const requestId=boundedString(data.requestId,128);
    const pending=requestId&&state.visualContextRequests.get(requestId);
    if(!pending||pending.generation!==state.modOpenGeneration)return true;
    clearTimeout(pending.timer);
    state.visualContextRequests.delete(requestId);
    pending.resolve(data.ok===true?validVisualCapture(data.capture):null);
    return true;
  }

  async function invokePageAction(actionId,input){
    const binding=state.activeBinding,frame=state.contextFrame,generation=state.modOpenGeneration;
    const isCurrent=()=>state.open&&state.activeBinding===binding&&state.contextFrame===frame&&
      state.modOpenGeneration===generation&&binding&&currentSessionId()===binding.sessionId&&
      !isDetachedBoardChat()&&!isWikiNavigationUnconfirmed();
    if(isWikiNavigationUnconfirmed())throw new Error('关联研究尚未确认，请检查目标页面；动作未执行。');
    if(!isCurrent()||!frame||!state.contextFrameOrigin)throw new Error('当前页面或专属会话未就绪，未执行。');
    if(state.pageActionPreparation||state.pageActionRequest||state.pageActionUncertain)throw new Error('已有在途动作或结果未确认，请先在原页面核验；不会重复执行。');
    const preparation={};
    state.pageActionPreparation=preparation;
    try{
    // Capture conditions before confirmation, then Desk checks them again before dispatch.
    const envelope=await requestModContext('agent',{allowCached:false});
    if(!isCurrent())throw new Error('页面或会话已变化，未执行。');
    const page=envelope&&envelope.context;
    if(!state.pageActionsSupported)throw new Error('当前 Desk 尚未提供动作回执通道，请在原页面操作。');
    const action=page&&Array.isArray(page.actions)&&page.actions.find(item=>item.id===actionId&&item.available!==false);
    if(!action)throw new Error('当前页动作不可用，未执行。');
    const parameters=input===undefined?{}:input;
    if(!parameters||typeof parameters!=='object'||Array.isArray(parameters))throw new Error('动作参数必须是对象。');
    const description=JSON.stringify({selection:page.selection||{},filters:page.filters||{},input:parameters},null,2);
    if(description.length>8000)throw new Error('确认内容过长，请在原页面操作。');
    if(typeof root.confirm!=='function'||!root.confirm('确认在当前页面执行「'+(action.label||actionId)+'」？\n'+description+'\n仍需遵循页面自身的业务确认。')){
      return {cancelled:true};
    }
    if(!isCurrent()||state.pageActionRequest||state.pageActionUncertain)throw new Error('页面或动作状态已变化，未执行。');
    const requestId='ui-'+Date.now().toString(36)+'-'+(++state.contextRequestSequence).toString(36);
    return await new Promise(function(resolve,reject){
      const pending={requestId,actionId,binding,frame,generation,resolve,reject,isCurrent};
      // Manifest permits up to 300s; leave room for the two current-page reads.
      pending.timer=setTimeout(function(){
        if(state.pageActionRequest!==pending)return;
        state.pageActionRequest=null;
        state.pageActionUncertain=true;
        reject(new Error('动作等待超时，结果未确认；操作可能仍在运行，请在原页面核验，不会自动重试。'));
      },315000);
      state.pageActionRequest=pending;
      try{
        frame.contentWindow.postMessage({type:'newma:mod-ui-action-request',protocol:MOD_CONTEXT_PROTOCOL,
          requestId,projectId:binding.projectId,modId:binding.modId,workspaceId:binding.workspaceId,
          actionId,input:parameters,userConfirmed:true,expectedContext:page},state.contextFrameOrigin);
      }catch(error){
        clearTimeout(pending.timer);
        state.pageActionRequest=null;
        state.pageActionUncertain=true;
        reject(new Error('动作传输失败，结果未确认；未自动重试。'));
      }
    });
    }finally{
      if(state.pageActionPreparation===preparation)state.pageActionPreparation=null;
    }
  }

  function handleModUiActionMessage(event){
    const data=event&&event.data,pending=state.pageActionRequest;
    if(!data||data.type!=='newma:mod-ui-action-result')return false;
    if(!pending||!pending.isCurrent()||event.source!==pending.frame.contentWindow||event.origin!==state.contextFrameOrigin||
       data.protocol!==MOD_CONTEXT_PROTOCOL||data.requestId!==pending.requestId||data.actionId!==pending.actionId||
       data.projectId!==pending.binding.projectId||data.modId!==pending.binding.modId||data.workspaceId!==pending.binding.workspaceId||
       typeof data.ok!=='boolean')return true;
    clearTimeout(pending.timer);
    state.pageActionRequest=null;
    if(data.ok)pending.resolve({result:data.result,context:data.context||null,warning:data.warning||''});
    else{
      // A failure receipt need not prove that every external side effect was rolled back.
      state.pageActionUncertain=!(data.error&&data.error.code==='action_not_executed');
      pending.reject(new Error(boundedString(data.error&&data.error.message,1000)||'动作结果未确认；请在原页面核验。'));
    }
    return true;
  }

  function renderPageActions(page){
    const card=document.getElementById('deskHandoffSourceCard');
    if(!card||state.pageActionPreparation||state.pageActionRequest||state.pageActionUncertain)return;
    const previous=document.getElementById('deskPageActions');
    const wasOpen=!!(previous&&previous.open);
    if(previous)previous.remove();
    const actions=page&&Array.isArray(page.actions)?page.actions.filter(item=>item.available!==false).slice(0,8):[];
    const binding=state.activeBinding,generation=state.modOpenGeneration;
    if(!binding||currentSessionId()!==binding.sessionId||!state.pageActionsSupported||
       isDetachedBoardChat()||isWikiNavigationUnconfirmed()){
      state.pageActionReceipt=null;
      return;
    }
    if(!actions.length&&!state.pageActionReceipt)return;
    const panel=document.createElement('details');panel.id='deskPageActions';
    panel.open=wasOpen;
    panel.appendChild(textNode('summary','','当前页动作（确认后执行）'));
    panel.appendChild(textNode('span','','沿用当前页面条件；需要填写参数时请在原页面操作。'));
    const status=textNode('p','','');status.setAttribute('role','status');
    const output=document.createElement('div');
    function showReceipt(receipt){
      output.innerHTML='';
      if(!receipt)return;
      status.textContent=receipt.status;
      output.appendChild(textNode('pre','',receipt.text));
      // An explicit next message uses the existing composer and fresh prepareTurn, not another Agent runner.
      const readback=document.createElement('button');readback.type='button';readback.textContent='询问更新后的页面';
      readback.addEventListener('click',()=>openAgentDraft('请读取当前页面的最新状态，说明操作后的实际结果；缺少证据时不要判断为成功。'));
      output.appendChild(readback);
    }
    const buttons=[];
    actions.forEach(function(action){
      const button=document.createElement('button');button.type='button';
      button.textContent=action.label||action.id;buttons.push(button);
      const requiresInput=action.inputSchema&&Array.isArray(action.inputSchema.required)&&action.inputSchema.required.length>0;
      button.disabled=!!requiresInput;
      if(requiresInput)button.title='该动作需要填写参数，请在原页面操作。';
      button.addEventListener('click',async function(){
        if(state.activeBinding!==binding||state.modOpenGeneration!==generation||currentSessionId()!==binding.sessionId||isDetachedBoardChat())return;
        state.pageActionReceipt=null;
        output.innerHTML='';
        buttons.forEach(item=>{item.disabled=true;});
        status.textContent='正在读取当前条件；确认后执行并等待页面回执…';
        try{
          const outcome=await invokePageAction(action.id,{});
          if(state.activeBinding!==binding||state.modOpenGeneration!==generation||currentSessionId()!==binding.sessionId||isDetachedBoardChat())return;
          if(outcome.cancelled){status.textContent='已取消，未执行。';buttons.forEach((item,index)=>{
            const schema=actions[index].inputSchema;
            item.disabled=!!(schema&&Array.isArray(schema.required)&&schema.required.length);
          });return;}
          const title=outcome.context&&outcome.context.view&&outcome.context.view.title;
          const receiptStatus='上一条动作「'+(action.label||action.id)+'」：已收到动作回执'+
            (title?'并回读页面「'+title+'」':'，页面回读缺失')+(outcome.warning?'；'+outcome.warning:'')+'；回执不一定表示业务已完成。';
          let serialized=JSON.stringify(outcome.result,null,2)||'无返回内容';
          const result=outcome.result;
          if(serialized.length>8000&&result&&typeof result==='object'&&!Array.isArray(result)&&
             result.context&&typeof result.context==='object'&&result.context.view){
            const compact=Object.assign({},result);
            delete compact.context;
            compact.context={};
            ['view','selection','filters'].forEach(key=>{
              if(Object.prototype.hasOwnProperty.call(result.context,key))compact.context[key]=result.context[key];
            });
            const shortened='完整页面上下文未在此重复显示；下方仅保留结果页面的视图和条件。\n'+JSON.stringify(compact,null,2);
            if(shortened.length<=8000)serialized=shortened;
          }
          state.pageActionReceipt={binding,generation,status:receiptStatus,
            text:serialized.length<=8000?serialized:'回执超过显示上限，请到原页面查看完整业务结果。'};
          showReceipt(state.pageActionReceipt);
          // The correlated readback may arrive while rendering is paused by the action.
          // Restore only its available controls; do not wait for another publication.
          if(outcome.context)renderPageActions(outcome.context);
        }catch(error){
          if(state.activeBinding===binding&&state.modOpenGeneration===generation&&currentSessionId()===binding.sessionId&&!isDetachedBoardChat())status.textContent=error.message||'动作结果未确认，请在原页面核验。';
        }
      });
      panel.appendChild(button);
    });
    panel.appendChild(status);panel.appendChild(output);card.appendChild(panel);
    const receipt=state.pageActionReceipt;
    if(receipt&&receipt.binding===binding&&receipt.generation===generation)showReceipt(receipt);
  }

  function openAgentDraft(prompt){
    if(root.NewmaLocalSessionPanel)root.NewmaLocalSessionPanel.hide();
    const input=document.getElementById('msg');
    const clean=boundedString(prompt,8000);
    state.projectDrawerOpen=false;
    state.agentDrawerOpen=(Number(root&&root.innerWidth)||0)<=1280;
    syncDrawerState();
    if(input&&clean){
      const current=String(input.value||'').trim();
      if(!current){
        input.value=clean;
        try{input.dispatchEvent(new Event('input',{bubbles:true}));}catch(_){ }
        if(typeof root.autoResize==='function')root.autoResize();
        else if(typeof root.updateSendBtn==='function')root.updateSendBtn();
      }else if(current!==clean&&typeof root.showToast==='function'){
        root.showToast('Agent 已打开；为避免覆盖，已保留当前草稿。');
      }
    }
    if(input&&typeof input.focus==='function')input.focus();
  }

  function isDetachedBoardChat(){
    return state.open&&state.activeBinding&&state.activeBinding.modId==='workflow-sessions'
      &&(state.boardSessionOpening||(root.NewmaLocalSessionPanel&&root.NewmaLocalSessionPanel.isActive())||currentSessionId()!==state.activeBinding.sessionId);
  }

  async function openBoardSession(sessionId,options){
    const opts=options||{},binding=state.activeBinding;
    if(!state.open||!binding||binding.modId!=='workflow-sessions'||state.agentRequest
      ||typeof root.loadSession!=='function'||typeof opts.isCurrent!=='function'||!opts.isCurrent())return false;
    const operation={};
    state.boardSessionOpening=operation;
    const isCurrent=()=>state.boardSessionOpening===operation&&state.activeBinding===binding&&opts.isCurrent();
    try{
      // Keep the current chat and its draft visible until the target history is ready.
      const nativeGeneration=root.sessionBoardNavigationGeneration?.();
      const data=await root._fetchSessionMessagesForLoad(sessionId);
      const target=data&&data.session;
      if(!isCurrent()||root.sessionBoardNavigationGeneration?.()!==nativeGeneration||!target||target.session_id!==sessionId
        ||!root._profileMatchesActiveProfile(target.profile,activeProfileName())||!Array.isArray(target.messages)
        ||!root.NewmaSessionBoard.projectSessionBoard({sessions:[target]}, {}, root.location.href).sessions.length)return false;
      const previous=appState()&&appState().session;
      if(previous&&previous.session_id===sessionId&&!root._profileMatchesActiveProfile(previous.profile,activeProfileName()))return false;
      const loaded=await root.loadSession(sessionId,{prefetchedSessionData:data,refreshLiveHistory:true,
        skipProfileResolve:true,skipLineageResolve:true,skipContinuationResolve:true,
        skipYoloPrewarm:true,navigationGuard:isCurrent});
      if(!loaded||!isCurrent()||currentSessionId()!==sessionId)return false;
      // Reveal the existing native composer; never create a session or inject a prompt.
      openAgentDraft();
      renderSourceCard(state.mods.find(item=>item.key===binding.modId));
      return true;
    }finally{
      if(state.boardSessionOpening===operation)state.boardSessionOpening=null;
    }
  }

  function postAgentMessage(request,type,payload){
    if(!state.open||request.generation!==state.modOpenGeneration||
       state.contextFrame!==request.frame||state.activeBinding!==request.binding)return;
    try{
      request.frame.contentWindow.postMessage({
        type,protocol:MOD_CONTEXT_PROTOCOL,
        projectId:request.binding.projectId,modId:request.binding.modId,
        workspaceId:request.binding.workspaceId,requestId:request.requestId,...payload,
      },request.origin);
    }catch(_){ /* Detached observation must not affect the original task. */ }
  }

  function postAgentOutcome(request,outcome){
    postAgentMessage(request,'newma:agent-result',{
      outcome:request.streamId?{...outcome,taskId:request.streamId}:outcome,
    });
  }

  function settleAgentRequest(outcome){
    const request=state.agentRequest;
    if(!request)return;
    clearTimeout(request.timer);
    state.agentRequest=null;
    state.settledAgentRequests.add(request.requestId);
    if(state.settledAgentRequests.size>64)state.settledAgentRequests.delete(state.settledAgentRequests.values().next().value);
    postAgentOutcome(request,outcome);
  }

  function agentObservationFailure(code,message){return {status:'failed',error:{code,message}};}

  function handleAgentTurnStarted(event){
    const request=state.agentRequest;
    const detail=event&&event.detail;
    if(!request||request.streamId||!detail||detail.sessionId!==request.binding.sessionId)return;
    if(detail.message!==request.prompt){
      settleAgentRequest(agentObservationFailure('host_draft_changed','发送的草稿已改变，未将该任务作为原请求结果；请在宿主查看。'));
      return;
    }
    const streamId=boundedString(detail.streamId,128);
    if(streamId){
      request.streamId=streamId;
      postAgentMessage(request,'newma:agent-started',{taskId:streamId});
    }
  }

  function handleAgentTurnTerminal(event){
    const request=state.agentRequest;
    const detail=event&&event.detail;
    if(!request||!request.streamId||!detail||detail.sessionId!==request.binding.sessionId||detail.streamId!==request.streamId)return;
    const data=detail.data||{};
    if(detail.status==='completed'){
      if(data.terminal_state){
        settleAgentRequest(agentObservationFailure('host_task_limited','宿主任务达到执行限制，请在原会话查看未完成事项。'));
        return;
      }
      const result=data.newma_agent_result;
      if(!result||result.session_id!==detail.sessionId||result.stream_id!==detail.streamId){
        settleAgentRequest(agentObservationFailure('host_result_missing','该任务未提供可关联的原始结果；未采用聊天历史中的其他回复。'));
        return;
      }
      const answer=typeof result.answer==='string'&&result.answer.trim()&&result.answer.length<=60000
        ? result.answer : null;
      settleAgentRequest(answer
        ? {status:'completed',answer,taskId:request.streamId}
        : agentObservationFailure('host_result_invalid','本次结果为空或超过回传上限，请在宿主查看完整结果。'));
      return;
    }
    if(detail.status==='failed'||detail.status==='cancelled'){
      settleAgentRequest({status:detail.status,taskId:request.streamId,error:{
        code:detail.status==='cancelled'?'host_task_cancelled':'host_task_failed',
        message:boundedString(data.message,1000)||'宿主任务已结束，请在原会话核对详情。',
      }});
    }
  }

  function handleModAgentRequestMessage(event){
    const binding=state.activeBinding;
    const frame=state.contextFrame;
    const data=event&&event.data;
    if(!binding||!frame||event.source!==frame.contentWindow||event.origin!==state.contextFrameOrigin||
       !data||data.protocol!==MOD_CONTEXT_PROTOCOL||
       data.projectId!==binding.projectId||data.modId!==binding.modId||data.workspaceId!==binding.workspaceId)return false;
    const resultEventsReady=typeof root._notifyNewmaDeskAgentTerminal==='function';
    if(data.type==='newma:agent-capabilities-request'){
      if(typeof data.requestId==='string'&&MOD_AGENT_REQUEST_ID_RE.test(data.requestId)){
        frame.contentWindow.postMessage({type:'newma:agent-capabilities',protocol:MOD_CONTEXT_PROTOCOL,
          requestId:data.requestId,projectId:binding.projectId,modId:binding.modId,workspaceId:binding.workspaceId,
          capabilities:resultEventsReady?['agent-result-v1']:[]},state.contextFrameOrigin);
      }
      return true;
    }
    if(data.type!=='newma:agent-request'||!['ask','edit'].includes(data.mode))return false;
    if(data.requestId!==undefined){
      if(typeof data.requestId!=='string'||!MOD_AGENT_REQUEST_ID_RE.test(data.requestId)||data.replyTo!=='newma:agent-result')return true;
      if(state.settledAgentRequests.has(data.requestId)||state.agentRequest&&state.agentRequest.requestId===data.requestId)return true;
      const request={requestId:data.requestId,prompt:boundedString(data.prompt,8000),binding,frame,
        origin:state.contextFrameOrigin,generation:state.modOpenGeneration,streamId:''};
      const input=document.getElementById('msg');
      const current=appState();
      if(!resultEventsReady||!request.prompt||request.prompt.startsWith('/')){
        postAgentOutcome(request,agentObservationFailure('host_request_unsupported','本请求无法通过当前宿主的结果通道执行，未启动任务。'));
        return true;
      }
      if(state.agentRequest||isDetachedBoardChat()||currentSessionId()!==binding.sessionId||current&&current.busy||
         input&&String(input.value||'').trim()&&String(input.value).trim()!==request.prompt){
        postAgentOutcome(request,agentObservationFailure('host_busy','当前会话有任务或其他草稿，未覆盖或追加新任务。'));
        return true;
      }
      state.agentRequest=request;
      request.timer=setTimeout(function(){
        if(state.agentRequest===request)settleAgentRequest(agentObservationFailure('host_observation_timeout','等待结果超时；任务状态未知，请查看宿主，不会自动重发或取消。'));
      },MOD_AGENT_OBSERVATION_MS);
      if(typeof root.showToast==='function')root.showToast('已填入 Agent 草稿；确认发送后，本次任务结果将回传 Desk。');
    }
    if(isDetachedBoardChat()){
      if(typeof root.showToast==='function')root.showToast('当前正在查看原会话；未向该会话填入看板指令。');
      return true;
    }
    openAgentDraft(data.prompt);
    return true;
  }

  function settleWikiNavigation(ok,message,allowLate){
    const navigation=state.wikiNavigation;
    if(!navigation)return;
    clearTimeout(navigation.timer);
    state.wikiNavigation=null;
    if(ok){state.wikiNavigationUnconfirmed=false;clearWikiBlockedStatus();}
    else if(navigation.binding&&navigation.binding===state.activeBinding&&navigation.generation===state.modOpenGeneration&&state.contextFrame){
      state.wikiNavigationUnconfirmed=true;
    }
    // A timed-out import may still finish in the current destination. Keep only
    // the binding and expected identity needed to reconcile its one receipt.
    if(!ok&&allowLate&&navigation.phase==='importing'&&navigation.binding===state.activeBinding&&
       navigation.generation===state.modOpenGeneration&&state.contextFrame){
      state.lateWikiNavigation={requestId:navigation.requestId,binding:navigation.binding,
        generation:navigation.generation,frame:state.contextFrame,
        canonicalId:navigation.context.primarySubject.canonicalId};
    }
    refreshSourceContextStatus();
    navigation.resolve(ok);
    if(ok)void requestModContext('refresh',{allowCached:false});
    if(!ok){
      navigation.source.postMessage({type:'newma:wiki-navigation-result',protocol:MOD_CONTEXT_PROTOCOL,
        projectId:navigation.sourceBinding.projectId,modId:navigation.sourceBinding.modId,
        workspaceId:navigation.sourceBinding.workspaceId,requestId:navigation.requestId,status:'failed'},navigation.origin);
      if(message&&typeof root.showToast==='function')root.showToast(message,4000,'error');
    }
  }

  function startWikiNavigationTimer(navigation){
    clearTimeout(navigation.timer);
    const timerVersion=(navigation.timerVersion||0)+1;
    navigation.timerVersion=timerVersion;
    navigation.timer=setTimeout(()=>{
      if(state.wikiNavigation===navigation&&navigation.timerVersion===timerVersion)settleWikiNavigation(false,
        '关联研究交接暂未确认，目标可能仍在处理；请检查页面，勿重复操作。',true);
    },30000);
  }

  function deliverWikiNavigation(){
    const navigation=state.wikiNavigation;
    if(!navigation||navigation.phase!=='waiting'||navigation.binding!==state.activeBinding||
       navigation.generation!==state.modOpenGeneration||!state.contextFrame)return;
    navigation.phase='importing'; // One delivery, never replay on Context refresh.
    startWikiNavigationTimer(navigation);
    state.contextFrame.contentWindow.postMessage({type:'newma:wiki-navigation-import',protocol:MOD_CONTEXT_PROTOCOL,
      requestId:navigation.requestId,projectId:navigation.binding.projectId,
      modId:navigation.binding.modId,workspaceId:navigation.binding.workspaceId,
      sourceModId:navigation.sourceBinding.modId,entrypointId:navigation.entrypointId,
      context:navigation.context},navigation.origin);
  }

  function handleWikiNavigationMessage(event){
    const data=event&&event.data;
    if(!data||!['newma:wiki-navigation-request','newma:wiki-navigation-import-result'].includes(data.type))return false;
    const binding=state.activeBinding,frame=state.contextFrame;
    if(!state.open||!binding||!frame||event.source!==frame.contentWindow||event.origin!==state.contextFrameOrigin||
       data.protocol!==MOD_CONTEXT_PROTOCOL||data.modId!==binding.modId||data.projectId!==binding.projectId||
       data.workspaceId!==binding.workspaceId||!MOD_AGENT_REQUEST_ID_RE.test(data.requestId||''))return true;
    if(data.type==='newma:wiki-navigation-import-result'){
      const pending=state.wikiNavigation;
      if(pending&&pending.phase==='importing'&&pending.requestId===data.requestId&&
         pending.binding===binding&&pending.generation===state.modOpenGeneration){
        const ok=data.ok===true&&data.canonicalId===pending.context.primarySubject.canonicalId;
        settleWikiNavigation(ok,ok?'':'目标研究对象未确认，请检查当前页面；未自动重做。');
      }else{
        const late=state.lateWikiNavigation;
        if(late&&late.requestId===data.requestId&&late.binding===binding&&
           late.generation===state.modOpenGeneration&&late.frame===frame){
          state.lateWikiNavigation=null;
          if(data.ok===true&&data.canonicalId===late.canonicalId){
            state.wikiNavigationUnconfirmed=false;
            clearWikiBlockedStatus();
            refreshSourceContextStatus();
            void requestModContext('refresh',{allowCached:false});
            if(typeof root.showToast==='function')root.showToast('关联研究对象已确认，可继续使用当前页面。',4000);
          }
        }
      }
      return true;
    }
    if(state.wikiNavigation||state.pageNavigation)return true;
    const target=state.mods.find(item=>item.key===data.targetModId);
    const runtime=newmaDeskRuntimeFor(target);
    const context=data.context;
    if(!target||target.enabled===false||!runtime||runtime.origin!==event.origin||target.key===binding.modId||
       !/^[a-z][a-z0-9-]{1,63}$/.test(data.entrypointId||'')||!context||typeof context!=='object'||
       !context.primarySubject||typeof context.primarySubject.canonicalId!=='string'||JSON.stringify(context).length>32768){
      event.source.postMessage({type:'newma:wiki-navigation-result',protocol:MOD_CONTEXT_PROTOCOL,
        projectId:binding.projectId,modId:binding.modId,workspaceId:binding.workspaceId,
        requestId:data.requestId,status:'failed'},event.origin);
      return true;
    }
    let resolve;
    const settled=new Promise(done=>{resolve=done;});
    const navigation={requestId:data.requestId,source:event.source,sourceBinding:{...binding},origin:event.origin,
      targetModId:target.key,entrypointId:data.entrypointId,context,phase:'opening',settled,resolve};
    state.lateWikiNavigation=null;
    state.wikiNavigation=navigation;
    refreshSourceContextStatus();
    renderPageActions(null);
    startWikiNavigationTimer(navigation);
    event.source.postMessage({type:'newma:wiki-navigation-result',protocol:MOD_CONTEXT_PROTOCOL,
      projectId:binding.projectId,modId:binding.modId,workspaceId:binding.workspaceId,
      requestId:data.requestId,status:'accepted'},event.origin);
    void openMod(target,state.mods,{wikiNavigation:navigation,keepHandoff:false}).then(ok=>{
      if(!ok&&state.wikiNavigation===navigation)settleWikiNavigation(false,'无法打开关联研究，未转交研究对象。');
    }).catch(()=>{
      if(state.wikiNavigation===navigation)settleWikiNavigation(false,'无法打开关联研究，未转交研究对象。');
    });
    return true;
  }

  function settlePageNavigation(status){
    const navigation=state.pageNavigation;
    if(!navigation)return;
    clearTimeout(navigation.timer);
    state.pageNavigation=null;
    navigation.source.postMessage({type:'newma:page-navigation-result',protocol:MOD_CONTEXT_PROTOCOL,
      projectId:navigation.binding.projectId,modId:navigation.binding.modId,
      workspaceId:navigation.binding.workspaceId,requestId:navigation.requestId,status},navigation.origin);
    refreshSourceContextStatus();
  }

  function handlePageNavigationMessage(event){
    const data=event&&event.data;
    if(!data||!['newma:page-navigation-request','newma:page-navigation-commit'].includes(data.type))return false;
    const binding=state.activeBinding,frame=state.contextFrame;
    if(!state.open||!binding||!frame||event.source!==frame.contentWindow||event.origin!==state.contextFrameOrigin||
       data.protocol!==MOD_CONTEXT_PROTOCOL||data.modId!==binding.modId||data.projectId!==binding.projectId||
       data.workspaceId!==binding.workspaceId||!MOD_AGENT_REQUEST_ID_RE.test(data.requestId||''))return true;
    if(data.type==='newma:page-navigation-commit'){
      const navigation=state.pageNavigation;
      if(!navigation||navigation.phase!=='prepared'||navigation.requestId!==data.requestId||
         navigation.source!==event.source||navigation.binding!==binding)return true;
      if(!pageTransferSourceCurrent(navigation)||data.status!=='ready'){
        settlePageNavigation('failed');return true;
      }
      navigation.phase='opening';
      openPageNavigation(navigation);return true;
    }
    if(state.pageNavigation||state.wikiNavigation)return true;
    const target=state.mods.find(item=>item.key===data.targetModId),runtime=newmaDeskRuntimeFor(target);
    const navigation={requestId:data.requestId,source:event.source,binding,origin:event.origin,
      profile:activeProfileName(),generation:state.modOpenGeneration,target};
    state.pageNavigation=navigation;
    if(!target||target.enabled===false||!runtime||runtime.origin!==event.origin||target.key===binding.modId||
       typeof data.search!=='string'||data.search.length>4096){
      settlePageNavigation('failed');return true;
    }
    navigation.search=pageNavigationSearch(data.search);
    if(data.search&& !navigation.search){settlePageNavigation('failed');return true;}
    if(data.catalystTransfer!==undefined||data.researchTransfer!==undefined||data.filingTransfer!==undefined||data.mapTransfer!==undefined){
      const query=new URLSearchParams(navigation.search);
      const keys=['catalystTransfer','researchTransfer','filingTransfer','mapTransfer'].filter(key=>data[key]!==undefined);
      const key=keys[0];
      const pairAllowed=key==='mapTransfer' ? binding.modId==='industry-map'&&target.key==='instock-industry-chain' : key==='filingTransfer'
        ? (binding.modId==='earnings-workbench'&&['industry-prosperity','instock-industry-chain'].includes(target.key))||
          (binding.modId==='industry-prosperity'&&target.key==='instock-industry-chain')
        : binding.modId===(key==='researchTransfer'?'research-memo':'event-timeline')&&
          target.key===(key==='researchTransfer'?'orchestra-committee':'catalyst-calendar');
      if(keys.length!==1||!pairAllowed||
         typeof data[key]!=='string'||
         !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(data[key])||
         query.size!==1||query.get(key)!==data[key]){
        settlePageNavigation('failed');return true;
      }
      navigation.transferKey=key;
      navigation.transferId=data[key];
      navigation.phase='preparing';
    }
    navigation.timer=setTimeout(()=>{
      if(state.pageNavigation!==navigation)return;
      settlePageNavigation('failed');
      if(typeof root.showToast==='function')root.showToast('页面切换超时，请检查当前页面；未自动重试。',4000,'error');
    },30000);
    refreshSourceContextStatus();
    event.source.postMessage({type:'newma:page-navigation-result',protocol:MOD_CONTEXT_PROTOCOL,
      projectId:binding.projectId,modId:binding.modId,workspaceId:binding.workspaceId,
      requestId:data.requestId,status:'accepted'},event.origin);
    if(navigation.transferId)void preparePageTransfer(navigation);
    else openPageNavigation(navigation);
    return true;
  }

  function pageTransferSourceCurrent(navigation){
    return state.pageNavigation===navigation&&state.open&&state.activeBinding===navigation.binding&&
      state.modOpenGeneration===navigation.generation&&activeProfileName()===navigation.profile&&
      currentSessionId()===navigation.binding.sessionId;
  }

  async function preparePageTransfer(navigation){
    try{
      const mods=typeof root.activateNewmaCloudModSource==='function'
        ? await root.activateNewmaCloudModSource({requireFresh:true}) : await availableMods(true);
      if(!pageTransferSourceCurrent(navigation))throw new Error('source changed');
      const target=mods.find(item=>item.key===navigation.target.key);
      const projectId=projectIdForModule(target?.key,mods);
      if(!target||target.enabled===false||!projectId||newmaDeskRuntimeFor(target)?.origin!==navigation.origin)
        throw new Error('destination changed');
      const prepared=await prepareManagedModBinding(target.key,projectId,()=>pageTransferSourceCurrent(navigation));
      navigation.target=target;
      navigation.preparedBinding=prepared;
      navigation.phase='prepared';
      navigation.search=new URLSearchParams({[navigation.transferKey]:navigation.transferId,
        sourceWorkspaceId:navigation.binding.workspaceId,
        ...(['filingTransfer','mapTransfer'].includes(navigation.transferKey)?{sourceModule:navigation.binding.modId}:{})}).toString();
      navigation.source.postMessage({type:'newma:page-navigation-result',protocol:MOD_CONTEXT_PROTOCOL,
        projectId:navigation.binding.projectId,modId:navigation.binding.modId,workspaceId:navigation.binding.workspaceId,
        requestId:navigation.requestId,status:'prepared',targetModId:target.key,
        targetWorkspaceId:prepared.workspaceId,[navigation.transferKey]:navigation.transferId},navigation.origin);
    }catch(_){if(state.pageNavigation===navigation)settlePageNavigation('failed');}
  }

  function openPageNavigation(navigation){
    void openMod(navigation.target,state.mods,{pageNavigation:navigation,keepHandoff:false}).then(ok=>{
      if(state.pageNavigation===navigation)settlePageNavigation(ok?'opened':'failed');
    }).catch(()=>{if(state.pageNavigation===navigation)settlePageNavigation('failed');});
  }

  function resetPageStateBinding(binding){
    state.pageStateBinding={key:'page-state-'+Date.now().toString(36)+'-'+(++state.contextRequestSequence).toString(36),
      profile:activeProfileName(),sessionId:binding.sessionId,generation:state.modOpenGeneration};
  }

  function handlePageStateMessage(event){
    const data=event&&event.data;
    if(!data||data.type!=='newma:page-state-request')return false;
    const binding=state.activeBinding,frame=state.contextFrame,opening=state.pageStateBinding;
    if(!state.open||!binding||!frame||!opening||event.source!==frame.contentWindow||event.origin!==state.contextFrameOrigin||
       data.protocol!==MOD_CONTEXT_PROTOCOL||data.projectId!==binding.projectId||data.modId!==binding.modId||
       data.workspaceId!==binding.workspaceId||data.pageStateKey!==opening.key||
       opening.generation!==state.modOpenGeneration||opening.profile!==activeProfileName()||
       opening.sessionId!==currentSessionId()||binding.sessionId!==currentSessionId()||
       !MOD_AGENT_REQUEST_ID_RE.test(data.requestId||''))return true;
    const mod=state.mods.find(item=>item.key===binding.modId),runtime=newmaDeskRuntimeFor(mod);
    const search=pageNavigationSearch(data.search);
    const valid=mod&&mod.enabled!==false&&runtime?.origin===event.origin&&!state.pageNavigation&&!state.wikiNavigation&&
      typeof data.search==='string'&&data.search.length<=4096&&(!data.search||Boolean(search));
    const saved=Boolean(valid&&rememberPageSearch(mod,binding,search));
    if(saved){
      const independent=document.getElementById('deskModIndependent');
      const route=newmaDeskRuntimeRoute(mod,null,search);
      if(independent&&route)independent.href=route;
    }
    event.source.postMessage({type:'newma:page-state-result',protocol:MOD_CONTEXT_PROTOCOL,
      projectId:binding.projectId,modId:binding.modId,workspaceId:binding.workspaceId,
      requestId:data.requestId,status:saved?'saved':'failed'},event.origin);
    return true;
  }

  // Read-only projection of the existing profile-scoped session index. This
  // does not own task state, chat history, credentials, or Hermes dispatch.
  function handleModContextMessage(event){
    if(handlePageStateMessage(event))return;
    if(handlePageNavigationMessage(event))return;
    if(handleWikiNavigationMessage(event))return;
    if(handleModUiActionMessage(event))return;
    if(handleModVisualContextMessage(event)||handleModAgentRequestMessage(event))return;
    const binding=state.activeBinding;
    const frame=state.contextFrame;
    const data=event&&event.data;
    if(!binding||!frame||event.source!==frame.contentWindow||event.origin!==state.contextFrameOrigin||
       !data||data.type!=='newma:mod-context'||data.protocol!==MOD_CONTEXT_PROTOCOL||
       data.projectId!==binding.projectId||data.modId!==binding.modId||data.workspaceId!==binding.workspaceId||
       typeof data.updatedAt!=='number'||!Number.isFinite(data.updatedAt)||!data.context||typeof data.context!=='object')return;
    // Desk may finish loading after the initial request expired, and publishes
    // again when the Mod selection changes. Treat an unsolicited publication
    // only as invalidation: fetch through a new request, never trust its body.
    if(data.requestId===undefined){
      if(state.open&&state.contextRequests.size===0){
        void requestModContext('refresh',{allowCached:false});
      }
      return;
    }
    const requestId=boundedString(data.requestId,128);
    if(!requestId)return;
    const pending=state.contextRequests.get(requestId);
    if(!pending||pending.generation!==state.modOpenGeneration)return;
    clearTimeout(pending.timer);
    state.contextRequests.delete(requestId);
    const envelope={
      protocol:MOD_CONTEXT_PROTOCOL,
      projectId:binding.projectId,
      modId:binding.modId,
      workspaceId:binding.workspaceId,
      updatedAt:data.updatedAt,
      context:data.context,
    };
    state.trustedContext={...binding,envelope,receivedAt:Date.now()};
    state.contextStatus='connected';
    state.pageActionsSupported=data.uiActions===true;
    refreshSourceContextStatus();
    pending.resolve(envelope);
    renderPageActions(data.context);
    deliverWikiNavigation();
  }

  async function contextForSend(){
    if(state.pageNavigation)return null;
    const navigation=state.wikiNavigation;
    if(navigation&&!(await navigation.settled))return null;
    if(state.wikiNavigationUnconfirmed)return null;
    if(!state.open||!state.activeBinding||isDetachedBoardChat())return null;
    const binding=state.activeBinding;
    const generation=state.modOpenGeneration;
    const context=await requestModContext('agent',{allowCached:false});
    if(!state.open||state.activeBinding!==binding||state.modOpenGeneration!==generation||isDetachedBoardChat())return null;
    if(context)return context;
    state.contextStatus='unavailable';
    refreshSourceContextStatus();
    const mod=state.mods.find(item=>item.key===binding.modId);
    // The reviewed host knows the page identity even when the embedded page
    // cannot provide live data. Never invent its selection or visible content.
    return {
      protocol:MOD_CONTEXT_PROTOCOL,
      projectId:binding.projectId,modId:binding.modId,workspaceId:binding.workspaceId,
      updatedAt:Date.now(),
      context:{view:{id:binding.modId,title:boundedString(mod&&(mod.name||mod.key),200)||binding.modId}},
    };
  }

  function visualCaptureFile(capture,binding){
    if(!capture||!binding||typeof root.atob!=='function'||typeof root.File!=='function')return null;
    try{
      const payload=capture.dataUrl.slice('data:image/png;base64,'.length);
      const binary=root.atob(payload);
      if(binary.length!==capture.bytes||binary.length>MOD_VISUAL_CONTEXT_MAX_BYTES)return null;
      const bytes=new Uint8Array(binary.length);
      for(let index=0;index<binary.length;index+=1)bytes[index]=binary.charCodeAt(index);
      return new root.File(
        [bytes],
        `newma-mod-${binding.modId}-${Date.now()}.png`,
        {type:'image/png',lastModified:Date.now()}
      );
    }catch(_){return null;}
  }

  function shouldRequestVisualContext(prompt,envelope){
    const page=envelope&&envelope.context;
    const summary=page&&page.data&&page.data.summary;
    const source=summary&&typeof summary.contextSource==='string'?summary.contextSource:'';
    const identityOnly=page&&Object.keys(page).every(key=>key==='view');
    return !envelope||identityOnly||source.includes('dom-html')||VISUAL_INTENT_RE.test(String(prompt||''));
  }

  async function prepareTurn(prompt){
    const binding=state.activeBinding;
    const generation=state.modOpenGeneration;
    const isCurrent=()=>state.open&&binding&&state.activeBinding===binding&&state.modOpenGeneration===generation&&!isDetachedBoardChat();
    if(!isCurrent())return {context:null,visualFile:null};
    const unconfirmed=()=>{
      if(isCurrent()&&typeof root.showToast==='function')root.showToast(WIKI_BLOCKED_STATUS,5000,'error');
      return {context:null,visualFile:null,isCurrent,blocked:'wiki-navigation-unconfirmed'};
    };
    if(state.pageNavigation)return unconfirmed();
    const navigation=state.wikiNavigation;
    if(navigation&&!(await navigation.settled))return unconfirmed();
    if(state.wikiNavigationUnconfirmed)return unconfirmed();
    const context=await contextForSend();
    if(!isCurrent())return {context:null,visualFile:null,isCurrent};
    if(state.wikiNavigationUnconfirmed)return unconfirmed();
    let visualFile=null;
    let visualCapture=null;
    if(shouldRequestVisualContext(prompt,context)){
      const capture=await requestModVisualContext('agent');
      // Text and image must belong to the same opening of the same page.
      if(!isCurrent())return {context:null,visualFile:null,isCurrent};
      visualFile=visualCaptureFile(capture,binding);
      if(visualFile)visualCapture={
        title:capture.title||'',capturedAt:capture.capturedAt,width:capture.width,height:capture.height,
      };
    }
    return {context,visualFile,visualCapture,isCurrent};
  }

  function renderModFrame(mod,binding,search){
    const container=document.getElementById('deskModFrameContainer');
    const title=document.getElementById('deskModTitle');
    const independent=document.getElementById('deskModIndependent');
    if(!container)return;
    const isDeskRuntime=!!((mod&&mod.runtime)||(mod&&mod.mod&&mod.mod.runtime));
    const independentRoute=mod&&mod.enabled!==false
      ? (isDeskRuntime?newmaDeskRuntimeRoute(mod,null,search):scopedModRoute(mod.path))
      : null;
    const route=mod&&mod.enabled!==false
      ? (isDeskRuntime?newmaDeskRuntimeRoute(mod,binding,search):scopedModRoute(mod.path))
      : null;
    if(title)title.textContent=mod?mod.name:'未安装的 Mod';
    if(independent){
      independent.hidden=!independentRoute;
      if(independentRoute){
        independent.href=independentRoute;
        independent.setAttribute('aria-label','独立打开 '+mod.name);
      }else{
        independent.removeAttribute('href');
        independent.removeAttribute('aria-label');
        independent.href='';
      }
    }
    const existing=container.querySelector('iframe[data-mod-id]');
    if(route&&existing&&existing.dataset.modId===mod.key&&existing.dataset.modPath===mod.path&&existing.getAttribute('src')===route){
      state.contextFrame=existing;
      state.contextFrameOrigin=isDeskRuntime?new URL(route).origin:'';
      if(isDeskRuntime&&binding){resetPageStateBinding(binding);void requestModContext('refresh',{allowCached:false});}
      return;
    }
    clearModContext({keepTrusted:true});
    container.innerHTML='';
    if(!mod||mod.enabled===false){
      const moduleId=mod&&mod.key?mod.key:state.activeModuleId;
      const empty=document.createElement('div');
      empty.className='desk-mod-missing';
      empty.appendChild(textNode('strong','',mod?'此 Mod 尚未启用':'此 Mod 尚未安装'));
      const awaitingVerifiedInstall=!!(state.pending&&state.pending.moduleId===moduleId&&!mod);
      empty.appendChild(textNode('span','',mod
        ? '只有在你明确确认后才会启用；Newma 不会静默启用扩展。'
        : (awaitingVerifiedInstall
          ? 'Newma 不会静默安装。安装并验证项目归属前，不会恢复 Desk 私有会话。'
          : 'Newma 不会静默安装。确认后仅进入受信任的 Mod 安装流程，当前协议不会伪造安装结果。')));
      appendUnavailableModActions(empty,mod,moduleId);
      container.appendChild(empty);
      return;
    }
    if(!route){
      const empty=document.createElement('div');
      empty.className='desk-mod-missing';
      empty.appendChild(textNode('strong','','无法安全打开此 Mod'));
      empty.appendChild(textNode('span','',isDeskRuntime
        ? 'Newma-Desk 必须配置为独立的 HTTPS 来源（本地开发可使用精确 loopback），不能使用浏览器侧的远程服务器 127.0.0.1 或与 WebUI 相同的来源。'
        : 'Mod 路径未通过当前 Newma 工作区的同源代理校验。'));
      container.appendChild(empty);
      return;
    }
    const iframe=document.createElement('iframe');
    iframe.src=route;
    iframe.dataset.modId=mod.key;
    iframe.dataset.modPath=mod.path;
    iframe.title=mod.name||'Mod';
    iframe.referrerPolicy='no-referrer';
    iframe.setAttribute('sandbox',isDeskRuntime
      ? 'allow-scripts allow-forms allow-downloads allow-popups allow-same-origin'
      : 'allow-scripts allow-forms allow-popups');
    if(isDeskRuntime&&binding){
      state.contextFrame=iframe;
      state.contextFrameOrigin=new URL(route).origin;
      iframe.addEventListener('load',function(){
        if(state.contextFrame===iframe&&state.activeBinding===binding){
          resetPageStateBinding(binding);
          void requestModContext('initial',{allowCached:false});
        }
      });
    }
    container.appendChild(iframe);
  }

  function renderSourceCard(mod){
    const card=document.getElementById('deskHandoffSourceCard');
    const title=document.getElementById('deskHandoffSourceTitle');
    const meta=document.getElementById('deskHandoffSourceMeta');
    const context=document.getElementById('deskHandoffContextLevel');
    const back=document.getElementById('deskReturnToMod');
    if(!card)return;
    const sourceModuleId=state.handoff?state.handoff.moduleId:state.activeModuleId;
    const located=findPage(sourceModuleId);
    const sourceMod=state.handoff
      ? state.mods.find(function(item){return item&&item.key===sourceModuleId;})||null
      : mod;
    const projectName=located&&located.project?located.project.name:(state.handoff?state.handoff.projectId:'Desk 项目');
    const modName=sourceMod&&sourceMod.name?sourceMod.name:(sourceModuleId||'Mod');
    card.hidden=!state.handoff&&!mod;
    if(title)title.textContent=(state.handoff?'来自 ':'')+projectName+' · '+modName;
    const sessionId=currentSessionId();
    const sameSession=!!(state.handoff&&sessionId&&sessionId===state.handoff.upstreamSessionId);
    if(state.activeBinding&&(sessionId!==state.activeBinding.sessionId||isDetachedBoardChat())){
      state.pageActionReceipt=null;
      const actionPanel=document.getElementById('deskPageActions');
      if(actionPanel)actionPanel.remove();
    }
    if(meta)meta.textContent=isDetachedBoardChat()?'正在查看所选原会话；回复与模型选择沿用该会话。':state.handoff
      ? (sameSession?'已续接同一 Agent 会话；Desk 当前协议未提供上下文更新时间。':'当前对话已切换；返回入口已暂停以避免会话串线。')
      : '当前 Mod 与 Newma 会话并行工作。';
    if(context)context.textContent=isDetachedBoardChat()?'不附带看板上下文':modContextStatusText();
    if(back){
      clearDeskReturnUnavailable();
      const returnUrl=sameSession?buildDeskReturnUrl(state.handoff,sessionId):null;
      back.hidden=!returnUrl;
      // Never expose continuity identifiers through a DOM URL attribute. A
      // normal click is intercepted below and navigates only after the exact
      // Origin and a CORS-visible terminal 2xx have been revalidated. Middle
      // click, drag, copy-link, and context-menu actions therefore cannot
      // bypass the reachability gate with the private fragment.
      back.href='#';
      if(returnUrl){
        back.removeAttribute('target');
        back.removeAttribute('rel');
      }
    }
  }

  function clearDeskReturnUnavailable(){
    if(typeof document==='undefined')return;
    const existing=document.getElementById('deskReturnUnavailable');
    if(existing)existing.remove();
  }

  function showDeskReturnUnavailable(returnUrl,reason){
    if(typeof document==='undefined')return;
    const card=document.getElementById('deskHandoffSourceCard');
    const back=document.getElementById('deskReturnToMod');
    if(!card||!back||!returnUrl)return;
    clearDeskReturnUnavailable();
    const box=document.createElement('div');
    box.id='deskReturnUnavailable';
    box.className='desk-return-unavailable';
    box.dataset.reachabilityReason=reason||'network';
    box.appendChild(textNode('span','','Desk 当前不可达；Newma 对话已保留。可稍后重试，或在独立标签页打开。'));
    const actions=document.createElement('div');
    const retry=document.createElement('button');
    retry.type='button';
    retry.textContent='重试';
    retry.addEventListener('click',function(){back.click();});
    actions.appendChild(retry);
    const independentUrl=publicDeskReturnUrl(returnUrl);
    if(independentUrl){
      const independent=document.createElement('a');
      independent.href=independentUrl;
      independent.target='_blank';
      independent.rel='noopener noreferrer';
      independent.referrerPolicy='no-referrer';
      independent.textContent='独立打开 Desk';
      actions.appendChild(independent);
    }
    box.appendChild(actions);
    card.appendChild(box);
  }

  function setDrawerA11y(panel,isOverlay,isOpen){
    if(!panel)return;
    const unavailable=isOverlay&&!isOpen;
    if(unavailable){
      panel.setAttribute('aria-hidden','true');
      panel.setAttribute('inert','');
      try{panel.inert=true;}catch(_){ }
      return;
    }
    if(typeof panel.removeAttribute==='function'){
      panel.removeAttribute('aria-hidden');
      panel.removeAttribute('inert');
    }else if(panel.attributes){
      delete panel.attributes['aria-hidden'];
      delete panel.attributes.inert;
    }
    try{panel.inert=false;}catch(_){ }
  }

  function syncDrawerState(){
    const shell=document.getElementById('deskCollaborationShell');
    const agent=document.getElementById('deskAgentPane');
    const project=document.getElementById('deskProjectNav');
    const scrim=document.getElementById('deskCollaborationScrim');
    if(agent)agent.classList.toggle('is-open',state.agentDrawerOpen);
    if(project)project.classList.toggle('is-open',state.projectDrawerOpen);
    const width=Number(root&&root.innerWidth)||Number.POSITIVE_INFINITY;
    setDrawerA11y(agent,width<=1280,state.agentDrawerOpen);
    setDrawerA11y(project,width<=1024,state.projectDrawerOpen);
    if(shell)shell.classList.toggle('has-open-drawer',state.agentDrawerOpen||state.projectDrawerOpen);
    if(scrim)scrim.hidden=!(state.agentDrawerOpen||state.projectDrawerOpen);
    const agentToggle=document.getElementById('deskAgentToggle');
    const projectToggle=document.getElementById('deskProjectToggle');
    if(agentToggle)agentToggle.setAttribute('aria-expanded',state.agentDrawerOpen?'true':'false');
    if(projectToggle)projectToggle.setAttribute('aria-expanded',state.projectDrawerOpen?'true':'false');
  }

  function closeDrawers(options){
    const opts=options||{};
    const trigger=state.lastDrawerTrigger;
    state.agentDrawerOpen=false;
    state.projectDrawerOpen=false;
    state.lastDrawerTrigger=null;
    syncDrawerState();
    if(opts.restoreFocus!==false&&trigger&&trigger.isConnected&&typeof trigger.focus==='function'){
      try{trigger.focus({preventScroll:true});}catch(_){trigger.focus();}
    }
  }

  function normalizeDrawersForViewport(){
    if(root.innerWidth>1280)state.agentDrawerOpen=false;
    if(root.innerWidth>1024)state.projectDrawerOpen=false;
    if(!state.agentDrawerOpen&&!state.projectDrawerOpen)state.lastDrawerTrigger=null;
    syncDrawerState();
  }

  function applyPrivateSessionRotation(event){
    const detail=event&&event.detail&&typeof event.detail==='object'?event.detail:{};
    const previous=boundedString(detail.oldSessionId,1024);
    const next=boundedString(detail.newSessionId,1024);
    if(!previous||!next||previous===next||!state.handoff||state.handoff.upstreamSessionId!==previous)return false;
    if(typeof root.isPrivateSessionId!=='function'||!root.isPrivateSessionId(previous)||!root.isPrivateSessionId(next))return false;
    state.handoff=Object.assign({},state.handoff,{upstreamSessionId:next});
    Promise.resolve().then(function(){
      if(state.open)renderSourceCard(state.mods.find(function(item){return item&&item.key===state.activeModuleId;})||null);
    });
    return true;
  }

  function ensureWired(){
    if(state.wired||typeof document==='undefined')return;
    state.wired=true;
    const chat=document.getElementById('mainChat');
    if(chat)state.chatHome={parent:chat.parentNode,next:chat.nextSibling};
    const closeButton=document.getElementById('deskCloseMod');
    if(closeButton)closeButton.addEventListener('click',function(){close({returnToChat:true});});
    const returnButton=document.getElementById('deskReturnToMod');
    if(returnButton)returnButton.addEventListener('click',async function(event){
      event.preventDefault();
      returnButton.href='#';
      if(!state.handoff||currentSessionId()!==state.handoff.upstreamSessionId){
        renderSourceCard(state.mods.find(function(item){return item&&item.key===state.activeModuleId;})||null);
        if(typeof root.showToast==='function')root.showToast('当前对话已切换，已阻止返回以避免会话串线。');
        return;
      }
      const expectedHandoff=state.handoff;
      const expectedSession=currentSessionId();
      const returnUrl=controlledDeskReturnUrl(expectedHandoff,expectedSession);
      if(!returnUrl){
        clearDeskReturnUnavailable();
        returnButton.hidden=true;
        if(typeof root.showToast==='function')root.showToast('已阻止未经授权的 Desk 返回地址。');
        return;
      }
      if(root.navigator&&root.navigator.onLine===false){
        showDeskReturnUnavailable(returnUrl,'offline');
        if(typeof root.showToast==='function')root.showToast('Desk 当前不可达；Newma 对话保持不变。');
        return;
      }
      if(state.returnProbeInFlight)return;
      state.returnProbeInFlight=true;
      returnButton.setAttribute('aria-busy','true');
      try{
        const reachability=await probeDeskReachability(returnUrl);
        if(!state.open||state.handoff!==expectedHandoff||currentSessionId()!==expectedSession){
          renderSourceCard(state.mods.find(function(item){return item&&item.key===state.activeModuleId;})||null);
          return;
        }
        const latestReturnUrl=controlledDeskReturnUrl(expectedHandoff,expectedSession);
        if(!latestReturnUrl||latestReturnUrl!==returnUrl){
          clearDeskReturnUnavailable();
          returnButton.hidden=true;
          if(typeof root.showToast==='function')root.showToast('已阻止未经授权的 Desk 返回地址。');
          return;
        }
        if(!reachability.reachable){
          showDeskReturnUnavailable(returnUrl,reachability.reason);
          if(typeof root.showToast==='function')root.showToast('Desk 当前不可达；Newma 对话保持不变。');
          return;
        }
        clearDeskReturnUnavailable();
        try{
          if(root.location&&typeof root.location.assign==='function')root.location.assign(returnUrl);
          else if(root.location)root.location.href=returnUrl;
          else throw new Error('navigation unavailable');
        }catch(_){
          showDeskReturnUnavailable(returnUrl,'navigation');
          if(typeof root.showToast==='function')root.showToast('Desk 当前不可达；Newma 对话保持不变。');
        }
      }finally{
        state.returnProbeInFlight=false;
        returnButton.removeAttribute('aria-busy');
      }
    });
    const agentToggle=document.getElementById('deskAgentToggle');
    if(agentToggle)agentToggle.addEventListener('click',function(){
      state.projectDrawerOpen=false;
      state.agentDrawerOpen=!state.agentDrawerOpen;
      state.lastDrawerTrigger=state.agentDrawerOpen?agentToggle:null;
      syncDrawerState();
    });
    const agentDrawerClose=document.getElementById('deskAgentDrawerClose');
    if(agentDrawerClose)agentDrawerClose.addEventListener('click',function(){closeDrawers();});
    const projectToggle=document.getElementById('deskProjectToggle');
    if(projectToggle)projectToggle.addEventListener('click',function(){
      state.agentDrawerOpen=false;
      state.projectDrawerOpen=!state.projectDrawerOpen;
      state.lastDrawerTrigger=state.projectDrawerOpen?projectToggle:null;
      syncDrawerState();
    });
    const scrim=document.getElementById('deskCollaborationScrim');
    if(scrim)scrim.addEventListener('click',function(){closeDrawers();});
    if(root&&root.addEventListener){
      root.addEventListener('resize',normalizeDrawersForViewport);
      root.addEventListener('online',clearDeskReturnUnavailable);
      root.addEventListener('message',handleModContextMessage);
      root.addEventListener('newma:chat-started',handleAgentTurnStarted);
      root.addEventListener('newma:chat-terminal',handleAgentTurnTerminal);
      root.addEventListener('newma:chat-start-failed',function(event){
        const request=state.agentRequest,detail=event&&event.detail;
        if(request&&!request.streamId&&detail&&detail.sessionId===request.binding.sessionId&&detail.message===request.prompt){
          settleAgentRequest(agentObservationFailure('host_start_unknown','未能确认任务启动，请在宿主核对；不会自动重发。'));
        }
      });
      root.addEventListener('newma:session-loaded',function(){
        if(state.open)renderSourceCard(state.mods.find(function(item){return item&&item.key===state.activeModuleId;})||null);
      });
      root.addEventListener('newma:private-session-rotated',applyPrivateSessionRotation);
      root.addEventListener('keydown',function(event){
        if(event&&event.key==='Escape'&&(state.agentDrawerOpen||state.projectDrawerOpen)){
          event.preventDefault();
          closeDrawers();
        }
      });
      root.addEventListener('hashchange',function(){
        const handoff=consumeLocationHandoff(false);
        if(handoff)resumePending(false);
        else if(state.pendingError){
          if(typeof root.showToast==='function')root.showToast('已拒绝无效或未授权的 Desk 交接。');
          state.pendingError=false;
        }
      });
    }
  }

  function syncModInventory(mods){
    // Only the navigation projection changes; keep frame, draft and task state.
    state.mods=Array.isArray(mods)?mods.slice():[];
    state.projects=compileProjectNavigation(state.mods,loadNavigationPreferences());
  }

  async function availableMods(force){
    if(typeof root.loadModsPanel==='function'){
      const mods=await root.loadModsPanel(!!force);
      if(typeof root.getWebDeskMods==='function')return root.getWebDeskMods({requireFresh:true});
      if(Array.isArray(mods))return mods;
    }
    return state.mods;
  }

  async function openMod(mod,mods,options){
    if(typeof document==='undefined')return false;
    if(typeof root.getWebDeskMods==='function'){
      mods=root.getWebDeskMods({requireFresh:true});
      if(mod){
        mod=mods.find(item=>item.key===mod.key)||null;
        if(!mod||mod.enabled===false)return false;
      }
    }
    ensureWired();
    const opts=options||{};
    if(state.pageNavigation&&state.pageNavigation!==opts.pageNavigation)settlePageNavigation('failed');
    if(state.wikiNavigation&&state.wikiNavigation!==opts.wikiNavigation)settleWikiNavigation(false);
    state.lateWikiNavigation=null;
    const generation=++state.modOpenGeneration;
    const isCurrentOpen=()=>generation===state.modOpenGeneration&&
      (!opts.restoredSession||appState()?.session===opts.restoredSession)&&
      (!opts.wikiNavigation||state.wikiNavigation===opts.wikiNavigation)&&
      (!opts.pageNavigation||state.pageNavigation===opts.pageNavigation);
    if(root.NewmaLocalSessionPanel)root.NewmaLocalSessionPanel.close();
    if(state.pending&&!opts.handoff&&opts.keepPending!==true)clearPending();
    state.mods=Array.isArray(mods)?mods:await availableMods(false);
    if(!isCurrentOpen())return false;
    if(!mod&&opts.moduleId)mod=state.mods.find(function(item){return item.key===opts.moduleId;})||null;
    const requestedModuleId=mod&&mod.key?mod.key:(opts.moduleId||state.activeModuleId);
    let requestedProjectId=projectIdForModule(requestedModuleId,state.mods)||projectIdentifier(opts.projectId);
    let binding=opts.handoff?{
      sessionId:boundedString(opts.handoff.upstreamSessionId,1024),
      workspaceId:boundedString(opts.handoff.workspaceId,256),
      projectId:requestedProjectId,
      modId:requestedModuleId,
    }:null;
    const canActivateManagedSession=
      typeof root.activateNewmaCloudSessionSource==='function'&&
      typeof root.activateNewmaManagedModSession==='function';
    if((opts.wikiNavigation||opts.pageNavigation)&&!canActivateManagedSession)return false;
    if(opts.restoredSession){
      const session=opts.restoredSession;
      if(!isCurrentOpen()||!mod||mod.enabled===false||!newmaDeskRuntimeFor(mod)||
         session.newma_mod_managed!==true||session.federated===true||
         session.newma_mod_id!==requestedModuleId||session.newma_mod_project_id!==requestedProjectId)return false;
      binding=normalizeManagedBinding({ok:true,newma_source:'cloud',session,
        mod_id:requestedModuleId,project_id:requestedProjectId,
        workspace_id:session.newma_mod_workspace_id},requestedModuleId,requestedProjectId);
    }else if(mod&&mod.enabled!==false&&!opts.handoff&&canActivateManagedSession){
      if(!requestedProjectId)throw new Error('Mod project identity unavailable');
      try{
        await root.activateNewmaCloudSessionSource();
        if(!isCurrentOpen())return false;
        state.mods=typeof root.activateNewmaCloudModSource==='function'
          ? await root.activateNewmaCloudModSource({requireFresh:true})
          : await availableMods(true);
        if(!isCurrentOpen())return false;
        mod=state.mods.find(function(item){return item&&item.key===requestedModuleId;})||null;
        const refreshedProjectId=projectIdForModule(requestedModuleId,state.mods);
        if(!mod||mod.enabled===false||!refreshedProjectId||refreshedProjectId!==requestedProjectId){
          throw new Error('Mod manifest changed while opening');
        }
        if(opts.wikiNavigation&&newmaDeskRuntimeFor(mod)?.origin!==opts.wikiNavigation.origin){
          throw new Error('Wiki destination runtime changed while opening');
        }
        if(opts.pageNavigation&&newmaDeskRuntimeFor(mod)?.origin!==opts.pageNavigation.origin){
          throw new Error('Page destination runtime changed while opening');
        }
        const prepared=opts.pageNavigation?.preparedBinding;
        if(prepared){
          if(prepared.modId!==requestedModuleId||prepared.projectId!==requestedProjectId||
             activeProfileName()!==opts.pageNavigation.profile||
             currentSessionId()!==opts.pageNavigation.binding.sessionId)throw new Error('transfer binding changed');
          await root.activateNewmaManagedModSession(prepared);
          binding=prepared;
        }else binding=await ensureManagedModBinding(requestedModuleId,requestedProjectId,isCurrentOpen);
        if(!isCurrentOpen())return false;
      }catch(error){
        if(generation===state.modOpenGeneration&&typeof root.showToast==='function'){
          root.showToast('无法建立此 Mod 的专属工作区与对话：'+(error&&error.message?error.message:String(error)),4000,'error');
        }
        return false;
      }
    }
    if(typeof root.switchPanel==='function'&&!state.open){
      await root.switchPanel('mods',{keepDeskCollaboration:true});
      if(!isCurrentOpen())return false;
    }
    state.projects=compileProjectNavigation(state.mods,loadNavigationPreferences());
    state.activeModuleId=mod&&mod.key?mod.key:requestedModuleId;
    const located=findPage(state.activeModuleId);
    if(located)state.activeProjectId=located.project.id;
    else if(opts.projectId)state.activeProjectId=opts.projectId;
    else if((!state.activeProjectId||!state.projects.some(function(project){return project.id===state.activeProjectId;}))&&state.projects[0]){
      state.activeProjectId=state.projects[0].id;
    }
    if(typeof root.syncWebDeskProjectNavigation==='function'){
      root.syncWebDeskProjectNavigation(state.activeProjectId,state.activeModuleId);
    }
    if(opts.handoff)state.handoff=opts.handoff;
    else if(opts.keepHandoff===false&&state.handoff){
      if(currentSessionId()!==state.handoff.upstreamSessionId){
        state.handoff=null;
      }else{
        const selectedProject=located&&located.project?located.project.id:projectIdForModule(state.activeModuleId,state.mods);
        state.handoff=selectedProject?handoffForSelection(state.activeModuleId,selectedProject):null;
      }
    }
    if(binding&&(!binding.sessionId||!binding.workspaceId||!binding.projectId||!binding.modId))binding=null;
    state.activeBinding=binding;
    if(opts.wikiNavigation){
      if(!binding||state.wikiNavigation!==opts.wikiNavigation)return false;
      Object.assign(opts.wikiNavigation,{binding,generation,phase:'waiting'});
    }
    if(!binding)clearModContext();
    const shell=document.getElementById('deskCollaborationShell');
    const mount=document.getElementById('deskAgentMount');
    const main=document.querySelector('main.main');
    const layout=document.querySelector('.layout');
    if(!shell||!mount||!main)return false;
    moveChat(mount);
    shell.hidden=false;
    main.classList.add('desk-collaboration-open');
    if(layout)layout.classList.add('desk-collaboration-mode');
    document.documentElement.dataset.numaLayout='desk-collaboration';
    state.open=true;
    renderProjectRail();
    const previousFrame=state.contextFrame;
    const pageSearch=opts.restoredSession?restoredPageSearch(mod,binding):(opts.pageNavigation?.search||'');
    renderModFrame(mod,binding,pageSearch);
    rememberPageSearch(mod,binding,state.contextFrame?pageSearch:'');
    if(!state.contextFrame||state.contextFrame!==previousFrame){state.wikiNavigationUnconfirmed=false;clearWikiBlockedStatus();}
    renderSourceCard(mod);
    state.agentDrawerOpen=!!opts.openAgentDrawer&&root.innerWidth<=1280;
    state.projectDrawerOpen=false;
    syncDrawerState();
    return true;
  }

  async function openByPath(path,label){
    const safePath=boundedString(path,256);
    if(!safePath||!scopedModRoute(safePath))return false;
    const mods=await availableMods(false);
    const mod=mods.find(function(item){return item.path===safePath;});
    if(!mod)return false;
    if(label&&!mod.name)mod.name=String(label);
    return openMod(mod,mods,{keepHandoff:false});
  }

  function close(options){
    state.modOpenGeneration+=1;
    settlePageNavigation('failed');
    settleWikiNavigation(false);
    state.lateWikiNavigation=null;
    state.wikiNavigationUnconfirmed=false;
    clearWikiBlockedStatus();
    if(!state.open)return false;
    const opts=options||{};
    if(root.NewmaLocalSessionPanel)root.NewmaLocalSessionPanel.close();
    state.activeBinding=null;
    clearModContext();
    const shell=document.getElementById('deskCollaborationShell');
    const main=document.querySelector('main.main');
    const layout=document.querySelector('.layout');
    restoreChatHome();
    if(main)main.classList.remove('desk-collaboration-open');
    if(layout)layout.classList.remove('desk-collaboration-mode');
    if(shell)shell.hidden=true;
    document.documentElement.dataset.numaLayout='chat-only';
    state.open=false;
    closeDrawers({restoreFocus:false});
    if(opts.returnToChat&&typeof root.switchPanel==='function')root.switchPanel('chat',{keepDeskCollaboration:true});
    return true;
  }

  function pendingScope(){
    const current=httpUrl(root&&root.location&&root.location.href);
    if(!current)return null;
    const declared=httpUrl(typeof document!=='undefined'&&document.baseURI,current.toString());
    const base=declared&&declared.origin===current.origin?declared:current;
    const basePath=new URL('.',base.toString()).pathname;
    return {origin:current.origin,basePath};
  }

  function persistPending(payload){
    try{
      if(payload){
        const scope=pendingScope();
        if(!scope){sessionStorage.removeItem(PENDING_KEY);return;}
        sessionStorage.setItem(PENDING_KEY,JSON.stringify({
          version:PENDING_ENVELOPE_VERSION,
          capturedAt:Date.now(),
          scopeOrigin:scope.origin,
          scopeBase:scope.basePath,
          payload,
        }));
      }
      else sessionStorage.removeItem(PENDING_KEY);
    }catch(_){}
  }

  function loadPersistedPending(){
    try{
      const raw=sessionStorage.getItem(PENDING_KEY);
      if(!raw)return null;
      const envelope=JSON.parse(raw);
      const current=httpUrl(root.location&&root.location.href);
      const scope=pendingScope();
      const capturedAt=Number(envelope&&envelope.capturedAt);
      const age=Date.now()-capturedAt;
      const scoped=!!(
        envelope&&envelope.version===PENDING_ENVELOPE_VERSION&&
        Number.isFinite(capturedAt)&&age>=0&&age<=PENDING_MAX_AGE_MS&&
        scope&&envelope.scopeOrigin===scope.origin&&envelope.scopeBase===scope.basePath
      );
      const payload=scoped?envelope.payload:null;
      const validated=current&&payload?validateNumaPayload(payload,current,runtimeAllowedDeskOrigins()):null;
      if(!validated)persistPending(null);
      return validated;
    }catch(_){persistPending(null);return null;}
  }

  function replacePending(payload,initial,persist){
    state.pendingGeneration+=1;
    state.pending=payload||null;
    state.initialPending=!!(payload&&initial);
    if(persist!==false)persistPending(payload||null);
    return state.pendingGeneration;
  }

  function consumeLocationHandoff(initial){
    if(!root||!root.location)return null;
    const current=httpUrl(root.location.href);
    if(!current||!hasHandoffFragment(current))return null;
    const payload=readNumaHandoffPayload(current.toString(),{currentUrl:current.toString()});
    const stripped=stripHandoffFragment(current.toString());
    if(stripped&&root.history&&typeof root.history.replaceState==='function'){
      const clean=new URL(stripped);
      root.history.replaceState(root.history.state||null,'',clean.pathname+clean.search+clean.hash);
    }
    if(!payload){
      replacePending(null,false,true);
      state.pendingError=true;
      return null;
    }
    state.pendingError=false;
    replacePending(payload,initial,true);
    return payload;
  }

  function clearPending(expectedGeneration){
    if(expectedGeneration!==undefined&&state.pendingGeneration!==expectedGeneration)return false;
    state.pending=null;
    state.initialPending=false;
    persistPending(null);
    return true;
  }

  function pendingSessionId(){
    return state.pending&&state.pending.upstreamSessionId||null;
  }

  function markBootSessionResolved(requestedSessionId,resolvedSessionId){
    state.bootResolution={requested:requestedSessionId||'',resolved:resolvedSessionId||''};
  }

  async function resumePending(initial){
    if(state.resuming||!state.pending)return false;
    state.resuming=true;
    const payload=state.pending;
    const generation=state.pendingGeneration;
    if(!state.resumeUiSnapshot)state.resumeUiSnapshot=captureChatUi();
    const isCurrent=function(){
      return state.pendingGeneration===generation&&state.pending===payload;
    };
    try{
      const mods=await availableMods(false);
      if(!isCurrent())return false;
      const mod=mods.find(function(item){return item.key===payload.moduleId;})||null;
      if(!mod){
        // An absent manifest cannot prove the Desk-supplied project identity.
        // Keep the validated fragment pending and show the explicit install
        // confirmation, but do not read or activate the private session until
        // discovery can verify moduleId -> projectId locally.
        state.handoff=null;
        await openMod(null,mods,{
          moduleId:payload.moduleId,
          keepHandoff:true,
          keepPending:true,
        });
        if(!isCurrent())return false;
        if(typeof root.showToast==='function')root.showToast('请先安装并验证此 Mod，再续接 Desk 私有会话。');
        return true;
      }
      const matchingProject=projectIdForModule(payload.moduleId,mods);
      if(!matchingProject||matchingProject!==payload.projectId)throw new Error('project mismatch');
      let resumed=currentSessionId();
      const bootMatched=!!(
        state.bootResolution&&
        state.bootResolution.requested===payload.upstreamSessionId&&
        state.bootResolution.resolved===payload.upstreamSessionId&&
        resumed===payload.upstreamSessionId
      );
      if(!bootMatched){
        if(typeof root.loadExactSessionForHandoff!=='function')throw new Error('secure resume unavailable');
        await root.loadExactSessionForHandoff(payload.upstreamSessionId,{
          atomicHandoff:true,
          privateSessionRead:true,
          preserveActiveInput:false,
          skipLineageResolve:true,
          skipContinuationResolve:true,
        });
        resumed=currentSessionId();
      }
      if(!isCurrent())return false;
      if(resumed!==payload.upstreamSessionId)throw new Error('session mismatch');
      markBootSessionResolved(payload.upstreamSessionId,resumed);
      const canonical=Object.assign({},payload,{upstreamSessionId:resumed});
      await openMod(mod,mods,{
        moduleId:canonical.moduleId,
        projectId:canonical.projectId,
        handoff:canonical,
        openAgentDrawer:true,
      });
      if(!isCurrent())return false;
      clearPending(generation);
      state.resumeUiSnapshot=null;
      return true;
    }catch(_){
      if(isCurrent()){
        restoreChatUi(state.resumeUiSnapshot);
        clearPending(generation);
        state.resumeUiSnapshot=null;
        if(typeof root.showToast==='function')root.showToast('无法安全续接 Desk 会话；未创建新的对话。');
      }
      return false;
    }finally{
      state.resuming=false;
      if(state.pending&&state.pendingGeneration!==generation){
        Promise.resolve().then(function(){resumePending(false);});
      }else if(!state.pending&&state.pendingGeneration!==generation&&state.resumeUiSnapshot){
        restoreChatUi(state.resumeUiSnapshot);
        state.resumeUiSnapshot=null;
      }
    }
  }

  async function restoreManagedSession(){
    const session=appState()?.session;
    if(!session||session.newma_mod_managed!==true||session.federated===true||state.open)return false;
    const generation=state.modOpenGeneration,profile=activeProfileName();
    const isCurrent=()=>appState()?.session===session&&activeProfileName()===profile&&
      state.modOpenGeneration===generation&&!state.open&&!state.pending&&
      (typeof root.getNewmaSessionScope!=='function'||root.getNewmaSessionScope()==='cloud');
    if(!isCurrent())return false;
    try{
      // Discovery is read-only. Never ensure/create a replacement session on reload.
      const mods=typeof root.activateNewmaCloudModSource==='function'
        ? await root.activateNewmaCloudModSource({requireFresh:true}) : await availableMods(true);
      if(!isCurrent())return false;
      const mod=mods.find(item=>item.key===session.newma_mod_id);
      if(!mod||mod.enabled===false||projectIdForModule(mod.key,mods)!==session.newma_mod_project_id||
         !newmaDeskRuntimeFor(mod))throw new Error('Mod unavailable');
      return await openMod(mod,mods,{restoredSession:session,keepHandoff:false});
    }catch(_){
      if(isCurrent()&&typeof root.showToast==='function')root.showToast('原模组暂时无法恢复；对话与工作区已保留，请从模组菜单重新打开。');
      return false;
    }
  }

  function waitForBoot(){
    let attempts=0;
    const poll=function(){
      attempts+=1;
      const current=appState();
      if(current&&current._bootReady){
        if(state.pending)resumePending(true);
        else if(state.pendingError&&typeof root.showToast==='function')root.showToast('已拒绝无效或未授权的 Desk 交接。');
        else void restoreManagedSession();
        state.pendingError=false;
        return;
      }
      if(attempts<1200)setTimeout(poll,50);
    };
    poll();
  }

  const api={
    protocol:PROTOCOL,
    pendingSessionId,
    markBootSessionResolved,
    isOpen:function(){return state.open;},
    syncModInventory,
    openMod,
    openByPath,
    close,
    contextForSend,
    isWikiNavigationUnconfirmed,
    invokePageAction,
    prepareTurn,
    openAgentSettings,
    openBoardSession,
    syncDrawerState,
    readNumaHandoffPayload,
    buildDeskReturnUrl,
    stripHandoffFragment,
    automaticProjectMark,
    compileProjectNavigation,
    loadNavigationPreferences,
    _state:state,
  };
  root.NewmaDeskCollaboration=api;

  if(typeof document==='undefined'||!root.location)return;
  const fromLocation=consumeLocationHandoff(true);
  // The public local-auth login page loads this parser-blocking script before
  // its own login runtime. Capture and scrub a validated v1 handoff there, but
  // do not wire the collaboration UI or start the app-boot poll until the
  // authenticated app shell loads in the same tab. sessionStorage carries the
  // already validated payload across that same-origin login navigation.
  if(isHandoffCaptureOnlyPage())return;
  if(!fromLocation&&!state.pendingError){
    const persisted=loadPersistedPending();
    if(persisted)replacePending(persisted,true,false);
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',function(){ensureWired();waitForBoot();},{once:true});
  else{ensureWired();waitForBoot();}
})(typeof window!=='undefined'?window:globalThis);

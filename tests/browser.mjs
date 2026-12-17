// Real Chrome/CDP checks using Node's built-in WebSocket; no npm dependencies.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';

import {once} from 'node:events';
import {fileURLToPath} from 'node:url';

const results=await fs.mkdtemp(path.join(os.tmpdir(),'frce-browser-results-'));
console.log('Browser test artifacts',results);
let browser, browserLog, ownedDirectory;
let info;
if (process.env.FRCE_CHROME_INFO) {
  info = JSON.parse(await fs.readFile(process.env.FRCE_CHROME_INFO,'utf8'));
} else {
  const candidates = [process.env.FRCE_CHROME_BINARY, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium'].filter(Boolean);
  let binary;
  for (const candidate of candidates) {try {await fs.access(candidate);binary=candidate;break;} catch {}}
  assert(binary,'Set FRCE_CHROME_BINARY to an installed Chrome or Chromium');
  ownedDirectory=await fs.mkdtemp(path.join(os.tmpdir(),'frce-dashboard-browser-test.'));
  browserLog=await fs.open(path.join(ownedDirectory,'chrome.log'),'a',0o600);
  browser=spawn(binary,['--headless=new',`--user-data-dir=${ownedDirectory}`,'--remote-debugging-port=0','--remote-debugging-address=127.0.0.1',
    // Keep disposable headless profiles independent of the Mac's login keychain.
    ...(process.platform==='darwin' ? ['--use-mock-keychain'] : []),
    '--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-sync','--disable-extensions','about:blank'],
    {stdio:['ignore',browserLog.fd,browserLog.fd]});
  for(let attempt=0;attempt<300;attempt++) {try {await fs.access(path.join(ownedDirectory,'DevToolsActivePort'));break;} catch {await delay(100);}}
  info={directory:ownedDirectory};
}
const [port, endpoint] = (await fs.readFile(path.join(info.directory,'DevToolsActivePort'),'utf8')).trim().split('\n');
const socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
await new Promise((resolve,reject) => {socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
let serial=0, sessionId;
const pending = new Map(), errors=[], requests=[];
const mockedLevelRequests=[];
const mockedRecentRequests=[];
const mockedBackgroundRequests=[];
const mockedSampling=[];
let backgroundFixture={enabled:false,next_at:null}, folderBackgroundFixture=false;
let backgroundErrorFixture=null;
let holdSessionReads=false;
const heldSessionResponses=[];
let fixture=null, offlineFixture=false;
let settingsFixture=null;
let folderHistoryFixture=true, folderEmptyFixture=false, folderMissingTreeFixture=false;
let folderEstimatedFixture=false, folderRunningFixture=false;
let previewStage=0;
let recentFixture=false;
let folderResumeFixture=null;
let holdNextFolderRead=false, heldFolderResponse=null;
const folderFixtureTime=Date.now();
const rootPath='/mnt/beegfs/example';
const projectFixture={root:rootPath,partial:true,estimated:false,baseline_at:null,
  finished_at:new Date(folderFixtureTime).toISOString(),recent_since:new Date(folderFixtureTime-7*86400000).toISOString(),
  root_bytes:'3298534883328',above_bytes:'1024',
  ownership:{owner_bytes:{'101':'1099511627776','999':'1099511627776'},unknown_owner_bytes:'1099511627776'},
  rows:[{path:rootPath+'/projects/alpha/J1',bytes:'2199023255552',recent_bytes:'1073741824',delta:null}]};
function projectResponse(url) {
  if(folderEmptyFixture) return null;
  const query=new URL(url).searchParams;
  const level=Number(query.get('level')), offset=Number(query.get('offset'));
  const row=projectFixture.rows[0];
  const rows=Array.from({length:level===3 ? 6 : 1},(_,i)=>({...row,path:rootPath+
    ['/projects','/projects/alpha','/projects/alpha/J'+(i+1)][level-1]}));
  const saved=recentFixture && !previewStage ? {root_bytes:String(102n*1024n**4n),baseline_at:null} : {};
  return {...projectFixture,...saved,level,offset,order:query.get('order'),total:rows.length,rows:rows.slice(offset,offset+5)};
}
function folderFixture(requestUrl) {
  const root=rootPath, unit=1024n**4n;
  const leaf=(parent,name,size)=>({path:parent+'/'+name,name,level:parent.slice(root.length).split('/').filter(Boolean).length+1,
    bytes:String(BigInt(size)*unit),direct_bytes:String(BigInt(size)*unit),recent_bytes:String(unit),files:12,complete:true,children:[]});
  const projects=leaf(root,'projects',65);
  projects.direct_bytes='0';
  projects.children=[leaf(projects.path,'alpha',35),leaf(projects.path,'beta',30)];
  const alpha=projects.children[0];
  alpha.direct_bytes='0';
  alpha.children=[leaf(alpha.path,'J1',35)];
  const tree={path:root,name:'example',level:0,bytes:String(102n*unit),direct_bytes:String(2n*unit),files:300,complete:false,
    children:[projects,leaf(root,'analysis',20),leaf(root,'archive',15)]};
  const selected=new URL(requestUrl).searchParams.get('path') || root;
  const highlights=recentFixture ? [
    {path:root+'/projects/alpha/J1',verified_bytes:String(12n*unit)},
    {path:root+'/projects/beta/'+('long-name-'.repeat(8)),verified_bytes:String(2n*unit)},
    {path:root+'/analysis',verified_bytes:String(unit)}] : undefined;
  const nodes=[tree,...tree.children,...projects.children,...alpha.children];
  const node=nodes.find(n=>n.path===selected) || tree;
  node.estimated=folderEstimatedFixture || recentFixture;
  const now=new Date(folderFixtureTime).toISOString(), before=new Date(folderFixtureTime-7*86400000).toISOString();
  const changes=folderEmptyFixture ? [] : node.children.map((n,i)=>{
    const delta=(i===0 ? 1n : i===1 ? 4n : -1n)*unit;
    if(recentFixture) return {...n,complete:false,previous_bytes:null,delta:null};
    return {...n,previous_bytes:String(BigInt(n.bytes)-delta),delta:folderHistoryFixture ? String(delta) : null};
  });
  if(new URL(requestUrl).searchParams.get('order')==='growth') changes.sort((a,b)=>Number(BigInt(b.delta || 0)-BigInt(a.delta || 0)));
  if(previewStage && new URL(requestUrl).searchParams.get('order')!=='usage') {
    return {root,path:selected,tree:null,changes:[],level_check:{running:true,checked:300},scan:{running:false}};
  }
  if(previewStage && (selected===root || node===projects)) {
    const pending=root+'/waiting';
    changes[0].pending_folders=6;
    if(previewStage>1 && selected===root) {
      const newFolder=leaf(root,'incoming',91);
      tree.children.unshift(newFolder);
      tree.bytes=String(193n*unit);
      changes.unshift(newFolder);
    }
    if(selected===root) changes.push({path:pending,name:'waiting',status:'pending',bytes:null,files:0,delta:null});
    return {root,path:selected,tree:node,offset:0,child_count:changes.length,changes,gaps:[],gap_count:0,
      observation:{finished_at:now,state:'partial'},
      level_check:{running:true,checked:previewStage*100,mode:recentFixture ? 'recent' : 'levels'},scan:{running:false,background:true},
      measurement:{mode:'preview',estimated:true,verified_bytes:tree.bytes,cached_bytes:'0',highlights,
        checked_folders:previewStage*100,pending_folders:7,check_gaps:0,revision:previewStage,rings:previewStage}};
  }
  return {root,path:node.path,tree:folderEmptyFixture || folderMissingTreeFixture ? null : node,
    selected_summary:!folderEmptyFixture && node.level===3 ? {
      path:node.path,name:node.name,bytes:node.bytes,previous_bytes:folderHistoryFixture ? String(BigInt(node.bytes)-unit) : null,
      delta:folderHistoryFixture ? String(unit) : null,recent_bytes:node.recent_bytes,complete:node.complete,files:node.files} : null,
    observation:folderEmptyFixture ? null : {id:1,started_at:now,finished_at:now,state:'partial'},
    baseline:folderHistoryFixture && !recentFixture ? {started_at:before,finished_at:before,measurement:{last_full_at:before,
      scope_dates:[{path:root+'/projects',oldest_check:before,newest_check:before,oldest_full_check:before,unindexed:0}]}} : null,
    first_observed_at:before,history_state:folderHistoryFixture ? 'ready' : 'building',
    background:backgroundFixture,
    scan:{state:folderRunningFixture ? 'running' : folderResumeFixture==='cancelled' ? 'cancelled' : folderResumeFixture ? 'partial' : 'complete',running:folderRunningFixture,started:Date.now()/1000,
      background:folderBackgroundFixture,batch_checked:7,error:backgroundErrorFixture,
      resume_at:folderResumeFixture==='ready' ? Date.now()/1000-1 : folderResumeFixture==='waiting' ? Date.now()/1000+60 : null,
      mode:'incremental',unit:'directories',completed:12,total:24,files:500,reused_files:480,placement_files:3,path:root+'/projects'},
    index:{ready:true,last_full_at:before,next_full_at:now,last_full_complete:false,unfinished:folderRunningFixture || Boolean(folderResumeFixture),pending:12},
    measurement:recentFixture ? {mode:'recent',estimated:true,highlights,checked_folders:137,check_gaps:1,
      verified_bytes:String(15n*unit),cached_bytes:String(87n*unit),timed_out:true} :
      {mode:folderBackgroundFixture ? 'background' : folderEstimatedFixture ? 'incremental' : 'full',estimated:folderEstimatedFixture,cached_files:folderEstimatedFixture ? 480 : 0,last_full_at:before,last_full_complete:false,
      verified_bytes:'1099511627776',cached_bytes:'2199023255552',cached_from:before,cached_until:now,check_gaps:2,
      scope_dates:[{path:root+'/projects',oldest_check:before,newest_check:now,oldest_full_check:before,unindexed:0}]},
    comparison_estimated:folderEstimatedFixture || recentFixture,
    offset:0,child_count:node.children.length,
    gap_count:1,gaps:[{path:root+'/private',message:'Fixture: permission denied'}],
    changes};
}
socket.addEventListener('message', event => {
  const message=JSON.parse(event.data);
  if(message.id) {
    const task=pending.get(message.id);
    if(task) {pending.delete(message.id); message.error ? task.reject(new Error(JSON.stringify(message.error))) : task.resolve(message.result);}
  } else if(message.sessionId===sessionId) {
    if(message.method==='Fetch.requestPaused') {
      const requestId=message.params.requestId;
      const route=new URL(message.params.request.url).pathname;
      if(offlineFixture) send('Fetch.failRequest',{requestId,errorReason:'ConnectionRefused'}).catch(error=>errors.push(error.message));
      else {
        if(route==='/api/sampling') {
          const payload=JSON.parse(message.params.request.postData);
          mockedSampling.push(payload);
          fixture.sampling.enabled=payload.enabled;
        }
        if(route==='/api/folders/levels') mockedLevelRequests.push(message.params.request);
        if(route==='/api/folders/recent') {
          mockedRecentRequests.push(message.params.request);
          recentFixture=true;
          previewStage=3;
        }
        if(route==='/api/folders/background') {
          mockedBackgroundRequests.push(message.params.request);
          const payload=JSON.parse(message.params.request.postData || '{}');
          if(typeof payload.enabled==='boolean') {
            backgroundFixture={enabled:payload.enabled,next_at:payload.enabled ? new Date(Date.now()+60000).toISOString() : null};
            folderBackgroundFixture=true;
            if(!payload.enabled) folderRunningFixture=false;
          } else if(payload.continue && backgroundFixture.enabled) {
            folderBackgroundFixture=true;folderRunningFixture=true;
          }
        }
        if(route==='/api/folders/scan' && folderResumeFixture==='ready') {
          folderResumeFixture=null;folderRunningFixture=true;
        }
        if(route==='/api/folders/cancel' && folderResumeFixture) folderResumeFixture='cancelled';
        if(route==='/api/folders/cancel' && recentFixture) {
          recentFixture=false;
          previewStage=0;
        }
        if(route==='/api/settings' && message.params.request.method==='POST') {
          Object.assign(settingsFixture,JSON.parse(message.params.request.postData));
          fixture.preferences=settingsFixture.preferences;
          fixture.settings_revision='saved-in-browser-fixture';
        }
        if(route==='/api/settings/bookmark') {
          settingsFixture.bookmark.enabled=JSON.parse(message.params.request.postData).enabled;
        }
        const body=route==='/api/settings' ? settingsFixture
          : route==='/api/settings/bookmark' ? settingsFixture.bookmark
          : route==='/api/status' ? fixture : route==='/api/folders' ? folderFixture(message.params.request.url)
          : route==='/api/project-activity' ? projectResponse(message.params.request.url)
          : route==='/api/session' ? {token:'browser-fixture-token',app_id:'frce-dashboard-v1'}
          : ['/api/folders/levels','/api/folders/recent'].includes(route) ? {started:true} : {started:[]};
        if(route==='/api/folders' && holdNextFolderRead) {
          heldFolderResponse={requestId,body};holdNextFolderRead=false;return;
        }
        if(route==='/api/session' && holdSessionReads) {heldSessionResponses.push({requestId,body});return;}
        send('Fetch.fulfillRequest',{requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:'application/json'}],body:Buffer.from(JSON.stringify(body)).toString('base64')}).catch(error=>errors.push(error.message));
      }
    }
    if(message.method==='Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text + ': ' + (message.params.exceptionDetails.exception?.description || ''));
    if(message.method==='Log.entryAdded' && ['error','warning'].includes(message.params.entry.level)) errors.push(message.params.entry.text);
    if(message.method==='Network.requestWillBeSent') requests.push({url:message.params.request.url,method:message.params.request.method,postData:message.params.request.postData});
  }
});
function send(method,params={},targetSession=sessionId) {
  const id=++serial;
  return new Promise((resolve,reject) => {
    const timer=setTimeout(()=>{pending.delete(id);reject(new Error(`CDP timeout: ${method}`));},15000);
    pending.set(id,{resolve:value=>{clearTimeout(timer);resolve(value);},reject:error=>{clearTimeout(timer);reject(error);}});
    socket.send(JSON.stringify({id,method,params,...(targetSession ? {sessionId:targetSession} : {})}));
  });
}
async function evaluate(expression) {
  const value=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
  if(value.exceptionDetails) throw new Error(value.exceptionDetails.exception?.description || value.exceptionDetails.text);
  return value.result.value;
}
async function until(expression, timeout=15000) {
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline) {if(await evaluate(expression)) return;await delay(150);}
  const note=await evaluate("document.getElementById('settings-message')?.textContent || document.getElementById('notice')?.textContent");
  throw new Error('Browser condition timed out: '+expression+' '+(note || '')+' '+errors.join(', '));
}
async function viewport(width,height) {
  await send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
  await evaluate('document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))');
}
async function click(selector) {
  const rect=await evaluate(`(()=>{
    const e=document.querySelector(${JSON.stringify(selector)});
    if(!e || !e.getClientRects().length) return null;
    const header=document.querySelector('.masthead');
    const top=e.closest('.masthead,dialog') ? 0 : header.getBoundingClientRect().bottom;
    const bounds=e.getBoundingClientRect();
    if(bounds.top<top || bounds.bottom>innerHeight || e.closest('dialog')) e.scrollIntoView({block:'center',behavior:'instant'});
    const r=e.getBoundingClientRect();
    return {x:r.x,y:r.y,width:r.width,height:r.height};
  })()`);
  assert(rect,`Missing or hidden click target ${selector}`);
  const point={x:rect.x+Math.min(rect.width/2,40),y:rect.y+Math.min(rect.height/2,20),button:'left',clickCount:1};
  await send('Input.dispatchMouseEvent',{type:'mousePressed',...point});
  await send('Input.dispatchMouseEvent',{type:'mouseReleased',...point});
}
async function key(key,code=key) {
  const virtualKey={ArrowDown:40,ArrowUp:38,ArrowLeft:37,ArrowRight:39,Enter:13,Escape:27,Tab:9,Home:36,End:35,' ':32}[key] || 0;
  await send('Input.dispatchKeyEvent',{type:key==='Enter' ? 'keyDown' : 'rawKeyDown',key,code,windowsVirtualKeyCode:virtualKey,...(key==='Enter' ? {text:'\r',unmodifiedText:'\r'} : {})});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode:virtualKey});
}

async function storageTab(name) {
  const selector='#storage-tab-'+name;
  await click(selector);
  await until("document.querySelector('"+selector+"').getAttribute('aria-selected')==='true'");
}
async function closeTool() {
  if(await evaluate("document.getElementById('tool-dialog').open")) {
    await key('Escape');
    await until("!document.getElementById('tool-dialog').open");
  }
}
async function showView(name) {
  await closeTool();
  if(name==='failures' || name==='runway') {
    const forecast=name==='runway';
    if(forecast) await storageTab('overview');
    const selector=forecast ? '#forecast-toggle' : '#failures-toggle';
    if(!await evaluate("document.querySelector('"+selector+"').parentElement.open")) await click(selector);
    else await evaluate("document.querySelector('"+selector+"').scrollIntoView()");
    await until("document.querySelector('"+selector+"').parentElement.open");
  } else {
    await click('#plan-'+name);
    if(['alerts','reports'].includes(name))
      await until("document.querySelector('#tool-dialog[open] #"+name+"')");
    else await until("document.querySelector('#plan-"+name+"').getAttribute('aria-pressed')==='true'");
  }
}

const folderViewVisible="document.querySelector('#folders-content')?.getClientRects().length>0";
const reportedRows="document.querySelectorAll('#usage-accounts tbody tr:not([hidden])').length";
const scanRequested=()=>requests.some(r=>r.method==='POST' && /\/api\/folders\/(scan|levels|recent)$/.test(r.url));

function contrast(first,second) {
  const luminance=color=>{
    let hex=color.trim().replace('#','');
    if(hex.length===3) hex=[...hex].map(c=>c+c).join('');
    const rgb=hex.match(/.{2}/g).map(c=>parseInt(c,16)/255).map(c=>c<=0.04045 ? c/12.92 : ((c+0.055)/1.055)**2.4);
    return rgb[0]*0.2126+rgb[1]*0.7152+rgb[2]*0.0722;
  };
  const a=luminance(first),b=luminance(second);
  return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
}
async function checkContrast() {
  const colors=await evaluate("Object.fromEntries(['ink','muted','surface','bg','blue','teal','amber','red','soft-blue','soft-green','soft-amber','soft-red'].map(key=>[key,getComputedStyle(document.documentElement).getPropertyValue('--'+key)]))");
  for(const [foreground,background] of [['ink','surface'],['muted','surface'],['muted','bg'],['blue','soft-blue'],['teal','soft-green'],['amber','soft-amber'],['red','soft-red']])
    assert(contrast(colors[foreground],colors[background])>=4.5,`Low text contrast: ${foreground}/${background}`);
  const {fills,tracks,valid}=await evaluate(`(()=>{
    const meters=Array.from(document.querySelectorAll('.meter'));
    const backgrounds=selector=>[...new Set(Array.from(document.querySelectorAll(selector),e=>getComputedStyle(e).backgroundColor))];
    return {
      fills:backgrounds('.meter .segment, .cluster-piece.assigned, .cluster-user-track i, .lab-track i, .share-track i, .hist-usage'),
      tracks:backgrounds('.meter, .cluster-track, .cluster-user-track, .lab-track, .share-track'),
      valid:meters.length>0 && meters.every(m=>m.childElementCount===1 && m.firstElementChild.matches('.segment.allocated')
        && m.title && m.title===m.getAttribute('aria-label'))
    };
  })()`);
  assert(valid,'Compute and storage meters have one accessible usage fill');
  assert.equal(fills.length,1,'Use a common color for usage across panels');
  assert.equal(tracks.length,1,'Unused capacity has a single neutral background');
  assert.notEqual(fills[0],tracks[0]);
}
async function screenshot(name,full=false) {
  const options={format:'png'};
  if(full) {
    const metrics=await send('Page.getLayoutMetrics');
    options.captureBeyondViewport=true;
    options.clip={x:0,y:0,width:metrics.cssContentSize.width,height:metrics.cssContentSize.height,scale:1};
  }
  const result=await send('Page.captureScreenshot',options);
  await fs.writeFile(path.join(results,name+'.png'),Buffer.from(result.data,'base64'));
}
const unsafeJobName='<img src=x onerror="window.__frceJobInjection=true">';
const unsafeJobPath=rootPath+'/projects/<img src=x onerror="window.__frceJobPathInjection=true">/J18';
function jobReadings(account,service) {
  const started=Math.floor(Date.now()/1000)-3600;
  const row=(id,name,overrides={})=>({id,name,state:'RUNNING',pending:false,partition:'gpu',cpus:2,gpus:1,
    gpu_types:{v100:1},devices:[{node:'cn001',model:'v100',indices:[3]}],nodes:'cn001',
    folder:'/home/fixture/personal-run',folder_source:'workdir',workdir:'/home/fixture/personal-run',
    reason:null,start_time:started,...overrides});
  return {
    own:{account,cpus:2,gpus:1,running_records:1,pending_records:1,excluded_records:0,rows:[
      row(100,unsafeJobName),row(101,'Personal queued job',{state:'PENDING',pending:true,cpus:4,gpus:2,
        gpu_types:{a100:2},devices:[],nodes:null,folder:null,folder_source:null,workdir:'/home/fixture',reason:'Resources',start_time:null})]},
    cryosparc:{account:service,cpus:8,gpus:1,running_records:1,pending_records:1,excluded_records:0,rows:[
      row(200,'CryoSPARC refinement',{cpus:8,gpu_types:{a100:1},devices:[{node:'cn002',model:'a100',indices:[1]}],nodes:'cn002',
        folder:rootPath+'/projects/example-run/J17',folder_source:'output',workdir:'/home/fixture-cryosparc'}),
      row(201,'CryoSPARC queued job',{state:'PENDING',pending:true,cpus:16,gpus:4,gpu_types:{a100:4},devices:[],nodes:null,
        folder:unsafeJobPath,folder_source:'output',workdir:'/home/fixture-cryosparc',reason:'Resources',start_time:null})]}
  };
}
function historyReading(account,observed_at) {
  const calendar=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'})
    .formatToParts(new Date(observed_at));
  const part=type=>calendar.find(value=>value.type===type).value;
  const end=`${part('year')}-${part('month')}-${part('day')}`;
  const midnight=Date.parse(end+'T00:00:00Z');
  const days=Array.from({length:92},(_,index)=>({date:new Date(midnight-(91-index)*86400000).toISOString().slice(0,10),
    gpu_seconds:(index+1)*3600,cpu_seconds:(index+1)*7200,models:{l40s:(index+1)*3600}}));
  return {account,timezone:'America/New_York',start:days[0].date,end,observed_at,days,allocations:92,skipped:0,estimated:false};
}

// A fixture always has 92 rows, while three calendar months can be shorter
// or longer. Count the rows that fall inside the requested calendar.
function historyWindow(reading) {
  const end=new Date(reading.end);
  const start=new Date(Date.UTC(end.getUTCFullYear(),end.getUTCMonth()-2,0));
  start.setUTCDate(Math.min(start.getUTCDate(),end.getUTCDate()));
  const days=1+(end-start)/86400000;
  const gpu=reading.days.filter(row=>new Date(row.date)>=start).reduce((sum,row)=>sum+row.gpu_seconds/3600,0);
  return {days,gpu};
}
function freshFixture(snapshot) {
  const copy=structuredClone(snapshot), now=new Date().toISOString();
  copy.config_id='browser-fixture-'+folderFixtureTime;
  copy.sampling={enabled:false,running:false,incomplete:[]};
  copy.gpu_history={models:[]};
  copy.sections.planning={collection_state:'ok',data:null,source:'fixture',cadence_seconds:3600};
  for(const key of Object.keys(copy.storage_history || {})) {
    if(key.startsWith('capacity-')) delete copy.storage_history[key];
  }
  copy.sections.compute.data.lab=null;
  if(copy.sections.compute.data.checks) delete copy.sections.compute.data.checks.lab_jobs;
  copy.sections.compute.data.cluster=null;
  if(copy.sections.compute.data.checks) delete copy.sections.compute.data.checks.cluster_users;
  if(copy.sections.lab_history) copy.sections.lab_history.data=null;
  copy.sections.quotas.data.members_1=null;
  copy.sections.quotas.data.members_2=null;
  copy.account='Browser test fixture';
  copy.service_account='fixture-cryosparc';
  copy.sections.history={...copy.sections.history,cadence_seconds:3600,data:historyReading(copy.account,now)};
  Object.assign(copy.sections.compute.data,jobReadings(copy.account,copy.service_account));
  copy.sections.compute.data.checks={...copy.sections.compute.data.checks,
    jobs:{state:'ok',last_success_at:now,last_attempt_at:now,error:null},
    cryosparc_jobs:{state:'ok',last_success_at:now,last_attempt_at:now,error:null}};
  const quotas=copy.sections.quotas.data;
  Object.assign(quotas.checks,{members_1:{},members_2:{},project_hints:{}});
  quotas.usage_1={observed_at:now,requested:3,source:'members_1',used_bytes:'3298534883328',
    baseline_at:new Date(Date.now()-5*86400000).toISOString(),matched:1,delta:'1073741824',
    rows:[{id:101,name:copy.account,used_bytes:'2199023255552',delta:'1073741824'},
          {id:'202',name:quotas.pools['1'].service.name,used_bytes:'1099511627776',delta:null}]};
  quotas.project_hints={root:rootPath,partial:true,rows:[{path:rootPath+'/projects/<img onerror=alert()>',modified_at:now}]};
  for(const section of Object.values(copy.sections)) {
    Object.assign(section,{collection_state:'ok',refreshing:false,last_success_at:now,last_attempt_at:now,diagnostics:[]});
    for(const check of Object.values(section.data?.checks || {})) Object.assign(check,{state:'ok',last_success_at:now,last_attempt_at:now,error:null});
  }
  return copy;
}

// This server has a temporary cache. It cannot access local profiles or run SSH.
const server=spawn('python3',[fileURLToPath(new URL('./browser_server.py',import.meta.url))],
  {stdio:['pipe','pipe','inherit']});
const {targetId}=await send('Target.createTarget',{url:'about:blank'},null);
({sessionId}=await send('Target.attachToTarget',{targetId,flatten:true},null));
try {
  for(const method of ['Page.enable','Runtime.enable','Log.enable','Network.enable','Performance.enable','Accessibility.enable']) await send(method);
  await viewport(1440,900);
  const url=await Promise.race([
    once(server.stdout,'data').then(([data])=>data.toString().trim()),
    once(server,'exit').then(()=>{throw new Error('Browser fixture server did not start');})
  ]);
  assert.equal(new URL(url).hostname,'127.0.0.1');
  const field=async(id,value)=>evaluate(`(()=>{const input=document.getElementById(${JSON.stringify(id)});input.value=${JSON.stringify(value)};input.dispatchEvent(new Event(input.tagName==="SELECT"?"change":"input",{bubbles:true}));})()`);

  // Use the actual profile API until both first launch and a lab setup work.
  await send('Page.navigate',{url});
  await until("document.getElementById('pref-lab_group') && !document.getElementById('settings-save').disabled");
  assert.equal(await evaluate("document.getElementById('pref-lab_group').value"),'');
  assert.equal(await evaluate("document.getElementById('pref-beegfs_path').value"),'');
  assert.equal(await evaluate("document.getElementById('pref-service_account')"),null);
  await screenshot('first-launch');
  await click('#settings-save');
  await until("document.querySelector('#add-share')");
  assert.equal(await evaluate("document.querySelectorAll('.settings-row.share').length"),0);
  await click('#settings-save');
  await until("document.getElementById('pref-gpu')");
  assert.equal(await evaluate("document.getElementById('pref-scope')"),null);
  await click('#settings-save');
  await until("document.querySelector('#jobs-title')?.textContent==='My jobs' && document.querySelector('#usage-title')?.textContent==='Pool 1 · My account'");
  assert.equal(await evaluate("document.querySelectorAll('#lab-table tbody tr').length"),1);
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('#lab-table tbody td')).every(cell=>{
    const labels=cell.headers.split(' ').map(id=>document.getElementById(id));
    return labels.length===3 && labels.every(label=>label?.tagName==='TH') && labels.includes(cell.parentElement.cells[0]);
  })`),true,'Each account value identifies the row, column and group header');
  assert.equal(await evaluate("document.querySelectorAll('.cluster-capacity th:not([scope])').length"),0);
  assert.equal(await evaluate("document.getElementById('accounts-lab').textContent"),'My account');
  assert.equal(await evaluate("document.getElementById('account-share-title').textContent"),'Your share of FRCE');
  assert.equal(await evaluate("document.querySelector('#folders-panel, #account-content, #view-folders')"),null);
  assert.equal(await evaluate("document.querySelector('#inventory-panel').hidden"),true);
  assert.equal(await evaluate("document.querySelector('#usage-accounts .badge.warning')"),null,'Personal mode has full coverage with just the owner');
  assert.equal(await evaluate("document.querySelector('#usage-panel').hidden"),false);
  assert.equal(await evaluate("document.querySelector('#jobs-cryosparc, #manual-scan-link, #lab-all, #history-account')"),null);
  assert(!requests.some(r=>/\/api\/(folders|project-activity)/.test(r.url)),'Personal mode requested a folder');
  await screenshot('personal-dashboard',true);
  for(const page of ['queue','efficiency','failures','reports']) {
    await showView(page);
    assert.doesNotMatch(await evaluate("document.querySelector('#tool-dialog[open]')?.innerText || (document.querySelector('#planner-panel').innerText+document.querySelector('#history-failures').innerText)"),/Whole lab|Lab accounts|Lab queue|Lab job|Monthly lab|CryoSPARC/);
  }
  await closeTool();
  await click('#plan-fit');
  // A direct link may reveal a panel for one visit. Saving a new layout must win.
  await click('.masthead a[href="#jobs-panel"]');
  await until("location.hash==='#jobs-panel'");
  const beforeHide=await evaluate('performance.timeOrigin');
  await click('#open-settings');
  await until("document.getElementById('show-jobs')?.checked");
  await click('#show-jobs');
  await click('#settings-save');
  await until("performance.timeOrigin!=="+beforeHide+" && document.querySelector('#jobs-title')?.textContent==='My jobs'");
  assert.equal(await evaluate("document.getElementById('jobs-panel').hidden"),true);
  assert.equal(await evaluate("document.querySelector('.masthead a[href=\"#jobs-panel\"]').hidden"),true);
  await click('#open-settings');
  await until("document.querySelector('#settings-profile')");
  await click('#show-jobs');
  await click('#settings-profile');
  await click('#detect-profile');
  await until("!document.getElementById('pref-lab_group').disabled");
  await field('pref-lab_group','example_team');
  await field('pref-lab_name','Example lab');
  await field('pref-service_account','example_worker');
  await click('#settings-save');
  await until("document.querySelector('#settings-message')?.textContent.includes('BeeGFS folder')");
  await field('pref-beegfs_path',rootPath);
  await click('#settings-storage');
  for(const [index,name] of ['Archive','Shared'].entries()) {
    await click('#add-share');
    await field('pref-share-'+index+'-label',name);
    await field('pref-share-'+index+'-path','/mnt/example-'+name.toLowerCase());
  }
  await click('#settings-save');
  await until("document.getElementById('lab-name')?.textContent==='Example lab'");
  const baseline=await (await fetch(url+'/api/status')).json();
  assert.equal(baseline.personal_only,false);
  assert.equal(baseline.beegfs_path,rootPath);
  assert.equal(baseline.storage_locations.length,5);
  // Use the real imported index on the local fixture server before switching
  // to the independent Pool 1 and compute fixtures.
  await until("document.querySelector('#inventory-content .scan-row')");
  assert.equal(await evaluate("document.querySelector('#inventory-pool-all span').textContent"),'16.0 GiB');
  assert.equal(await evaluate("document.querySelector('.scan-center-name').textContent"),'Largest folder');
  assert.equal(await evaluate("document.querySelector('.scan-center-value').textContent"),'50.0%');
  assert.equal(await evaluate("document.querySelector('.scan-row-name strong').textContent"),'a');
  assert.match(await evaluate("document.querySelector('.scan-gaps').textContent"),/2 inaccessible paths/);
  assert.equal(await evaluate("document.querySelector('#inventory-gaps').open"),false);
  assert.equal(await evaluate("document.querySelector('#inventory-gap-list').childElementCount"),0);
  assert.equal(await evaluate("document.querySelector('#pool1-inventory span').textContent"),'6.0 GiB');
  await until("!document.querySelector('#usage-scopes').hidden");
  const rootDifference=await evaluate("document.querySelector('#usage-comparison').textContent");
  assert.equal(rootDifference,'The folder map shows 3.0 GiB more.');
  assert.equal(requests.filter(r=>new URL(r.url).pathname==='/api/inventory').length,1,
    'The account comparison reuses the explorer request');
  await click('#inventory-link');
  await until("document.querySelector('#storage-tab-folders[aria-selected=true]') && document.querySelector('#inventory-link[aria-current]')");
  await evaluate("document.querySelector('#inventory-gaps-summary').focus()");
  await key('Enter');
  await until("document.querySelectorAll('#inventory-gap-list code').length===2");
  assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('#inventory-gap-list code'),e=>e.textContent)"),
    [rootPath+'/a/b/locked',rootPath+'/missing']);
  await key('Tab');
  assert.equal(await evaluate("document.activeElement.id"),'inventory-gap-search');
  await field('inventory-gap-search','none');
  await until("document.querySelector('#inventory-gaps [role=status]').textContent==='No matching paths'");
  assert.equal(await evaluate("document.querySelector('#inventory-gap-download').disabled"),true);
  await field('inventory-gap-search','LOCK');
  await key('Enter');
  await until("document.querySelector('#inventory-gap-list code')?.textContent.endsWith('/locked')");
  assert.equal(await evaluate("document.querySelectorAll('#inventory-gap-list code').length"),1);
  await evaluate("document.querySelector('#inventory-gaps-summary').focus()");
  await key(' ','Space');
  await until("!document.querySelector('#inventory-gaps').open");
  assert.equal(await evaluate("document.querySelectorAll('.scan-rings').length"),1);
  assert.equal(await evaluate("document.querySelector('#project-column').hidden"),true);
  assert.equal(await evaluate("document.querySelector('#folders-panel, #account-content, .account-sector, a[href=\"#account-sunburst\"]')"),null);
  // Keep the real Pool 1 response pending until the newer All pools bookmark is handled.
  const poolResponse=await evaluate(`new Promise(resolve=>{
    const original=window.fetch;
    window.fetch=async(...args)=>{
      const response=await original(...args);
      const url=new URL(response.url);
      if(url.pathname==='/api/inventory' && url.searchParams.get('pool')==='1') {
        window.fetch=original;
        await new Promise(done=>{
          addEventListener('hashchange',done,{once:true});
          location.hash='#inventory-panel';
        });
        resolve(response.status);
      }
      return response;
    };
    location.hash='#pool1-inventory';
  })`);
  assert.equal(poolResponse,200);
  await until("document.querySelector('#inventory-content[aria-busy=false]')");
  assert.deepEqual(await evaluate(`(()=>{
    const pressed=id=>{
      const button=document.getElementById(id);
      return button.getClientRects().length ? button.getAttribute('aria-pressed') : 'hidden';
    };
    return {hash:location.hash,map:document.querySelector('.scan-rings').getAttribute('aria-label').split(' · ')[0],
      all:pressed('inventory-pool-all'),pool1:pressed('pool1-inventory')};
  })()`),{hash:'#inventory-panel',map:'All pools',all:'true',pool1:'false'});
  await click('#storage-link');
  await until("location.hash==='#storage-panel' && document.querySelector('#storage-accounts .bee-band') && !document.getElementById('usage-panel').hidden");
  assert.equal(await evaluate("document.querySelectorAll('#usage-panel .bee-gauge').length"),3);
  assert.equal(await evaluate("document.querySelectorAll('#usage-panel .health-tile').length"),4);
  assert.equal(await evaluate("document.querySelector('#usage-panel .scan-rings, #usage-panel .scan-row, #usage-panel .scan-gaps')"),null);
  assert.equal(await evaluate("document.querySelector('#usage-panel .bee-quotas').open"),false);
  assert.equal(await evaluate("document.querySelector('#health-targets').open"),false);
  await screenshot('beegfs-overview');
  await click('#quota-detail-summary');
  await until("document.querySelector('#quota-detail').open");
  assert.match(await evaluate("document.querySelector('#quota-detail').innerText"),/Byte limit/);
  await click('#quota-detail-summary');
  await click('#health-targets-summary');
  await until("document.querySelector('#health-targets').open");
  assert.equal(await evaluate("document.querySelectorAll('.bee-target').length"),13);
  assert.equal(await evaluate("document.querySelectorAll('.bee-target[tabindex=\"0\"]').length"),3);
  assert.equal(await evaluate("document.querySelector('#bee-target-1-101').tabIndex"),0);
  await click('#bee-target-1-101');
  await key('ArrowRight');
  await until("document.activeElement.id==='bee-target-1-102'");
  assert.match(await evaluate("document.querySelector('.bee-target-reading').textContent"),/Target 102.*50.0% free/);
  await key('End');
  assert.equal(await evaluate('document.activeElement.id'),'bee-target-1-106');
  await key('Home');
  assert.equal(await evaluate('document.activeElement.id'),'bee-target-1-101');
  assert.equal(await evaluate("document.querySelector('#bee-target-list table')"),null);
  await click('#bee-target-list-summary');
  await until("document.querySelectorAll('#bee-target-list tbody tr').length===13");
  await click('#bee-target-list-summary');
  await click('#health-targets-summary');
  // An old folder bookmark must switch a mounted All pools chart to Pool 1.
  await evaluate("location.hash='#folders-panel'");
  await until("location.hash==='#pool1-inventory' && document.querySelector('#storage-tab-folders[aria-selected=true]') && document.querySelector('#pool1-inventory[aria-pressed=true]')");
  assert.doesNotMatch(await evaluate("document.querySelector('.scan-totals').innerText"),/6.0 GiB/);
  assert.match(await evaluate("document.querySelector('.scan-gaps').textContent"),/51 inaccessible paths.*1 file with unverified placement/);
  assert.equal(await evaluate("document.querySelector('#inventory-gaps').open"),false);
  await click('#inventory-gaps-summary');
  await until("document.querySelectorAll('#inventory-gap-list code').length===50");
  assert.equal(await evaluate("document.querySelector('#inventory-gap-kind').value"),'denied');
  await click('#inventory-gaps [aria-label="Next paths"]');
  await until("document.querySelector('#inventory-gap-list code')?.textContent.endsWith('/<img src=x>')");
  assert.equal(await evaluate("document.querySelector('#inventory-gap-list img')"),null);
  assert.equal(await evaluate("document.activeElement.getAttribute('aria-label')"),'Previous paths');
  const paths=await evaluate(`(async()=>{
    const create=URL.createObjectURL,click=HTMLAnchorElement.prototype.click;
    let blob;
    try {
      URL.createObjectURL=b=>{blob=b;return create(b)};
      HTMLAnchorElement.prototype.click=()=>{};
      const download=document.querySelector('#inventory-gap-download');
      download.click();
      while(download.disabled) await new Promise(r=>setTimeout(r,20));
      return await blob.text();
    } finally {URL.createObjectURL=create;HTMLAnchorElement.prototype.click=click;}
  })()`);
  assert.deepEqual(paths.trimEnd().split('\n'),[...Array.from({length:50},(_,i)=>rootPath+'/private/'+String(i).padStart(2,'0')),
    rootPath+'/private/<img src=x>']);
  await field('inventory-gap-kind','unverified');
  await until("document.querySelector('#inventory-gap-list code')?.textContent.endsWith('/a/mixed')");
  assert.equal(await evaluate("document.querySelector('#inventory-gap-search').value"),'');
  assert.equal(await evaluate("document.querySelector('#inventory-details').open"),false);
  await click('#inventory-gaps-summary');
  await click('.scan-row[data-id="3"]');
  await until("document.querySelector('.scan-crumbs strong')?.textContent==='a'");
  assert.equal(await evaluate("document.querySelector('#inventory-gaps').open"),false);
  assert.equal(await evaluate("document.querySelector('#pool1-inventory span').textContent"),'5.0 GiB');
  assert.equal(await evaluate("document.querySelector('#usage-comparison').textContent"),rootDifference);
  await click('#inventory-pool-all');
  await until("document.querySelector('#inventory-pool-all').getAttribute('aria-pressed')==='true'");
  assert.equal(await evaluate("document.querySelector('.scan-crumbs strong').textContent"),'a');
  assert.equal(await evaluate("document.querySelector('#usage-comparison').textContent"),rootDifference);
  await click('.scan-crumbs button');
  await until("document.querySelector('.scan-crumbs strong')?.textContent==="+JSON.stringify(rootPath));
  await click('#open-settings');
  await until("document.querySelector('#show-inventory')");
  assert.equal(await evaluate("document.querySelectorAll('.panel-order .order-row').length"),5);
  assert.equal(await evaluate("document.querySelector('#move-health-1, #move-pool-1')"),null);
  assert.equal(await evaluate("document.querySelector('#move-trends-1')"),null);
  assert.equal(await evaluate("document.querySelectorAll('.storage-settings input').length"),6);
  assert.equal(await evaluate("document.querySelectorAll('.history-settings input').length"),2);
  assert.equal(await evaluate("document.querySelector('#move-efficiency-1')"),null);
  assert.equal(await evaluate("document.querySelector('#show-folders')"),null,'No empty explorer setting');
  assert.equal(await evaluate("document.querySelector('#move-inventory-1, #move-storage-1')"),null);
  await click('#move-usage--1');
  assert.equal(await evaluate("document.querySelector('#show-inventory').closest('.order-row').previousElementSibling.querySelector('input').id"),'show-compute');
  await key('Escape');
  await until("!document.querySelector('#settings').open");
  assert(!requests.some(r=>/\/api\/(folders|project-activity|inventory\/pool1)/.test(r.url)),
    'The new explorer must not start or poll the legacy scanner');
  await click('#pool1-inventory');
  await until("document.querySelector('.scan-rings')?.getAttribute('aria-label').startsWith('Pool 1 · Space')");
  assert.equal(await evaluate("document.querySelector('.scan-center-value').textContent"),'83.3%');
  assert.match(await evaluate("document.querySelector('#inventory-details').textContent"),/328 regular files/);
  assert.match(await evaluate("document.querySelector('.scan-rings').getAttribute('aria-label')"),/^Pool 1/);
  assert.equal(await evaluate("document.querySelector('#folders-content')"),null);
  assert.equal(await evaluate("document.querySelector('#storage-folders').hidden"),false);
  await click('#pool1-update');
  await until("!document.querySelector('#pool1-confirm').hidden");
  await click('#pool1-dismiss');
  assert(!requests.some(r=>r.url.endsWith('/api/inventory/pool1')));
  await evaluate("document.querySelector('#inventory-panel').scrollIntoView()");
  await screenshot('pool1-map');
  for(const width of [320,390,601,768,1024,1241,1440]) {
    await viewport(width,900);
    assert.equal(await evaluate("document.querySelector('#inventory-panel').scrollWidth<=document.querySelector('#inventory-panel').clientWidth"),true);
    for(const [view,selectors] of [['overview',['#usage-panel','.bee-capacity']],['accounts',['#usage-accounts','#usage-distribution']],['folders',['#inventory-panel']]]) {
      await storageTab(view);
      const parts=JSON.stringify(['#storage-panel','.masthead',...selectors]);
      assert.equal(await evaluate(parts+".every(sel=>{const e=document.querySelector(sel);return e.clientWidth>0 && e.scrollWidth<=e.clientWidth+1})"),true,view+' fits '+width+'px');
    }
    assert.equal(await evaluate("document.querySelector('#pool1-inventory').getAttribute('aria-pressed')"),'true');
  }
  await click('#inventory-files');
  await until("document.querySelector('.scan-row-name strong')?.textContent==='0-new'");
  assert.equal(await evaluate("document.querySelector('#pool1-inventory span').textContent"),'43');
  assert.match(await evaluate("document.querySelector('.scan-totals').innerText"),/6.0 GiB/);
  assert.doesNotMatch(await evaluate("document.querySelector('.scan-totals').innerText"),/43 files/);
  await click('.scan-row[data-id="3"]');
  await until("document.querySelector('.scan-crumbs strong')?.textContent==='a'");
  await click('#inventory-pool-all');
  await until("document.querySelector('#inventory-pool-all').getAttribute('aria-pressed')==='true'");
  assert.equal(await evaluate("document.querySelector('.scan-crumbs strong').textContent"),'a');
  assert.equal(await evaluate("document.querySelector('#inventory-pool-all span').textContent"),'29');
  assert.equal(await evaluate("document.querySelector('.scan-center-value').textContent"),'8.8%');
  await click('.scan-crumbs button');
  await until("document.querySelector('.scan-row-name strong')?.textContent==='a-other'");
  await click('.scan-row');
  await until("document.querySelector('.scan-leaf h3')?.textContent==='a-other'");
  assert.equal(await evaluate("document.querySelector('#inventory-gaps')"),null);
  await click('#pool1-inventory');
  await until("document.querySelector('#inventory-notice')?.textContent.includes('nearest recorded parent')");
  await click('#inventory-size');
  await until("document.querySelector('.scan-rings')?.getAttribute('aria-label').startsWith('Pool 1 · Space')");
  await click('#inventory-pool-all');
  await until("document.querySelector('.scan-rings')?.getAttribute('aria-label').startsWith('All pools · Space')");
  const focusInventory=async selector=>{
    const {root}=await send('DOM.getDocument',{depth:0});
    const {nodeId}=await send('DOM.querySelector',{nodeId:root.nodeId,selector});
    await send('DOM.focus',{nodeId});
  };
  await focusInventory('.scan-slice[data-key="2"]');
  assert.equal(await evaluate("document.querySelector('.scan-center-value').textContent"),'8.0 GiB');
  assert.match(await evaluate("document.querySelector('.scan-inspect').textContent"),/29 files/);
  assert.doesNotMatch(await evaluate("document.querySelector('.scan-inspect').textContent"),/8\.0 GiB/);
  await key('Enter');
  await until("document.querySelector('.scan-crumbs strong')?.textContent==='a'");
  await focusInventory('.scan-slice[data-key="6"]');
  await key(' ','Space');
  await until("document.querySelector('.scan-leaf h3')?.textContent==='leaf'");
  assert.equal(await evaluate("document.querySelectorAll('.scan-ancestor').length"),4);
  await click('.scan-crumbs button');
  await until("document.querySelector('#inventory-files') && document.querySelector('#inventory-direct')");
  await click('#inventory-files');
  await until("document.querySelector('.scan-row-name strong')?.textContent==='a-other'");
  await click('#inventory-direct');
  await until("document.querySelector('#inventory-direct')?.getAttribute('aria-pressed')==='true'");
  await click('#inventory-large');
  await until("document.querySelector('.scan-ranking .scan-pages')?.textContent.includes('of 3')");
  await click('.scan-row');
  await until("document.querySelector('#inventory-back')");
  await click('#inventory-back');
  await until("document.querySelector('#inventory-large')?.checked");
  await click('#inventory-search');
  await send('Input.insertText',{text:'LEAF'});
  await until("document.querySelector('.scan-row-name strong')?.textContent==='leaf'");
  assert.equal(await evaluate("document.querySelector('.scan-row-value').textContent"),'2');
  await screenshot('all-pools-search');
  assert(!scanRequested());
  // The offline server mocks only Slurm. Use the real, token-protected
  // submission path, then reload while the saved chart is still available.
  await click('#pool1-inventory');
  await until("document.querySelector('#inventory-details')?.textContent.includes('4321')");
  assert.equal(await evaluate("document.querySelector('#inventory-search').value"),'LEAF');
  assert.equal(await evaluate("document.querySelector('.scan-row-value').textContent"),'2');
  await click('#pool1-update');
  await click('#pool1-submit');
  await until("document.querySelector('#pool1-progress')?.textContent.includes('7654')");
  await send('Page.reload',{ignoreCache:true});
  await until("document.querySelector('#pool1-progress')?.textContent.includes('12,345')");
  await until("document.querySelector('.scan-rings')?.getAttribute('aria-label').startsWith('Pool 1 · Space')");
  assert.equal(await evaluate("document.querySelector('#pool1-update').hidden"),true);
  assert.equal(await evaluate("document.querySelector('.scan-center-value').textContent"),'83.3%');
  const poolActions=requests.filter(r=>r.url.endsWith('/api/inventory/pool1')).map(r=>JSON.parse(r.postData).action);
  assert.deepEqual(poolActions,['start','check']);
  assert(!requests.some(r=>/\/api\/(folders|project-activity)/.test(r.url)));
  baseline.inventory_version=null;
  baseline.pool1_inventory_version=null;
  fixture=freshFixture(baseline);
  await send('Fetch.enable',{patterns:[{urlPattern:url+'/api/*',requestStage:'Request'}]});
  await send('Page.navigate',{url:url+'/?no-map#pool1-inventory'});
  await until("document.querySelector('#pool1-build') && !document.querySelector('#pool1-build').hidden");
  assert.equal(await evaluate("document.querySelector('#inventory-pool-all').hidden"),true);
  assert.equal(await evaluate("document.querySelector('#inventory-metrics').hidden"),true);
  await click('#pool1-build');
  await until("!document.querySelector('#pool1-confirm')?.hidden");
  assert.equal(await evaluate("document.querySelector('#pool1-root').textContent"),rootPath);
  await click('#pool1-dismiss');
  assert.equal(await evaluate("document.activeElement.id"),'pool1-build');
  assert.equal(requests.filter(r=>r.url.endsWith('/api/inventory/pool1')).length,2);
  // An old bookmark must reveal the compact table even if its panel was hidden.
  fixture.preferences.hidden=['usage'];
  const accounts=fixture.sections.quotas.data.usage_1;
  accounts.requested=9;
  accounts.used_bytes=String(4n*1024n**4n);
  for(let i=0;i<6;i++) accounts.rows.push({id:310+i,name:i===0 ? 'member_with_a_long_username' : 'member'+i,
    used_bytes:i===5 ? String(1024n**4n) : '0',delta:'0'});
  await send('Page.navigate',{url:url+'/?accounts#account-sunburst'});
  await until("location.hash==='#usage-breakdown' && document.querySelector('#usage-show-all') && !document.querySelector('#storage-accounts').hidden");
  assert.equal(await evaluate(reportedRows),6);
  assert.equal(await evaluate("document.querySelector('#usage-accounts .usage-share').textContent"),'50.0%',
    'Shares include reported owners beyond the first six');
  assert.match(await evaluate("document.querySelector('#usage-accounts').innerText"),/8 of 9 accounts reported/);
  assert.equal(await evaluate("document.querySelector('#usage-scopes').hidden"),true,'No comparison without a saved map');
  await click('#usage-show-all');
  assert.equal(await evaluate(reportedRows),8);
  assert.match(await evaluate("document.querySelector('#usage-accounts tbody tr:nth-child(3)').textContent"),/member5.*25.0%/);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.bee-band span')].map(s=>s.style.width)"),['50%','25%','25%']);
  for(const width of [390,610,942,1024,1440]) {
    await viewport(width,900);
    assert.equal(await evaluate("[...document.querySelectorAll('#usage-distribution td, .bee-owner')].every(cell=>cell.scrollWidth<=cell.clientWidth+1)"),true,'Account cells fit '+width+'px');
  }
  accounts.requested=10;
  await click('#refresh');
  await until("document.querySelector('#usage-accounts').innerText.includes('8 of 10 accounts reported')");
  assert.equal(await evaluate(reportedRows),8,'Refreshing preserves the expanded table');
  await click('#usage-show-all');
  assert.equal(await evaluate(reportedRows),6);
  await evaluate("location.hash='#folders-panel'");
  await until("location.hash==='#pool1-inventory' && document.querySelector('#pool1-build')");
  assert.equal(requests.filter(r=>r.url.endsWith('/api/inventory/pool1')).length,2,'Bookmarks do not submit scans');
  baseline.pool1_scan=null;
  fixture=freshFixture(baseline);
  const navigationStarted=performance.now();
  await send('Page.navigate',{url});
  await until("document.querySelector('#metric-cpus-available .metric-value')?.textContent && !document.querySelector('#metric-cpus-available .metric-value').textContent.includes('—')");
  const cachedRenderMs=Math.round(performance.now()-navigationStarted);
  assert(cachedRenderMs<1000,`Cached overview exceeded the 1-second target: ${cachedRenderMs}ms`);
  await until("document.querySelector('#project-content [data-level]')",10000);
  const folderSummaryMs=Math.round(performance.now()-navigationStarted);
  assert(folderSummaryMs<10000,'A local folder summary should not wait for the inventory');
  assert.equal(requests.some(r=>r.url.endsWith('/api/folders/scan')),false);
  assert.equal(requests.some(r=>r.url.endsWith('/api/folders/levels')),false,'Live-page checks must not start a three-level refresh');
  assert.equal(requests.some(r=>r.url.endsWith('/api/folders/recent')),false,'Recent scans must be manual');
  await until("Date.parse(document.querySelector('#usage-time')?.dateTime) >= performance.timeOrigin - 15000 && !document.querySelector('#usage-cached')?.textContent",60000);
  const usageRenderMs=Math.round(performance.now()-navigationStarted);
  assert(usageRenderMs<60000,'Pool 1 estimate exceeded one minute');
  await until("document.querySelector('#connection')?.textContent === 'Sources current'",30000);
  assert.equal(await evaluate("document.querySelectorAll('#overview a.metric').length"),5);
  assert.equal(await evaluate("document.querySelector('#overview a.metric').getAttribute('href')"),'#jobs-panel');
  assert.equal(await evaluate("document.getElementById('jobs-panel').nextElementSibling.id"),'planner-panel',
    'Resource planner occupies the former availability position');
  assert.equal(await evaluate("document.querySelectorAll('main > #compute-panel, main > #planner-panel').length"),1);
  assert.equal(await evaluate("document.querySelectorAll('.masthead nav a:is([href=\"#compute-panel\"],[href=\"#planner-panel\"])').length"),1);
  assert.equal(await evaluate("['compute-panel','fit-planner'].every(id=>document.getElementById(id).offsetWidth>0)"),true);
  assert.equal(await evaluate("document.querySelectorAll('main > #trends-panel, main > #storage-panel').length"),1);
  assert.equal(await evaluate("document.querySelectorAll('main > .panel').length"),5);
  assert.equal(await evaluate("document.querySelectorAll('#planner-options button').length"),4);
  assert.equal(await evaluate("document.querySelectorAll('#storage-views [role=tab]').length"),4);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#overview a')].slice(-2).map(a=>a.hash)"),['#pool-panel','#my-storage']);
  await storageTab('locations');
  assert.equal(await evaluate("document.querySelectorAll('#storage-panel #storage-content .storage-source').length >= 5"),true);
  assert.equal(await evaluate("document.querySelectorAll('#storage-panel #trends-fs-home').length"),1);
  assert.equal(await evaluate("document.querySelectorAll('#storage-panel .trend-source[aria-pressed=true]').length"),1);
  assert.equal(await evaluate("document.querySelector('#beegfs-health-status').textContent"),'Healthy checks');
  await storageTab('overview');
  await evaluate('scrollTo(0,0)');
  await screenshot('dashboard-desktop');
  await screenshot('dashboard-full',true);
  await checkContrast();
  console.log(JSON.stringify({bodyWidth:await evaluate('document.body.scrollWidth'),errors,requests:requests.length}));
  for(const width of [1024,768,320]) {
    await viewport(width,900);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'),true,`Page overflows at ${width}px`);
  }
  const mobile=await send('Page.captureScreenshot',{format:'png'});
  await fs.writeFile(path.join(results,'dashboard-mobile.png'),Buffer.from(mobile.data,'base64'));
  await viewport(1440,900);
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'}]});
  await checkContrast();
  await screenshot('dashboard-dark');
  await send('Emulation.setEmulatedMedia',{features:[]});
  assert.equal(await evaluate(reportedRows),2);
  assert.equal(await evaluate("document.querySelector('#usage-accounts .usage-totals strong').textContent"),'3.0 TiB');
  assert.match(await evaluate("document.querySelector('#usage-comparison').textContent"),/\b(more|less|equal)\b/i);
  await storageTab('accounts');
  await evaluate("document.querySelector('#storage-panel').scrollIntoView()");
  await screenshot('pool1-accounts');
  for(const width of [1024,768,320]) {
    await viewport(width,900);
    assert.equal(await evaluate('document.documentElement.scrollWidth <= innerWidth'),true,`Account table overflows at ${width}px`);
  }
  await viewport(1440,900);
  await storageTab('folders');
  await until(folderViewVisible);
  assert.equal(scanRequested(),false,'Reading the account table must not initiate a scan');
  await click('#planner-link');
  await until("Math.abs(document.getElementById('planner-panel').getBoundingClientRect().top-document.querySelector('.masthead').getBoundingClientRect().bottom)<24");
  await screenshot('availability-and-fit');
  await evaluate("document.querySelector('[data-fit-kind=model][value=h200]').focus()");
  await key('Enter');
  assert.deepEqual(await evaluate("['fit-model','fit-count','gpu-model'].map(id=>{const e=document.getElementById(id);return e.value||e.textContent})"),
    ['h200','1','all'],'A GPU row checks its model without filtering inventory');
  assert.equal(await evaluate("document.activeElement.id"),'fit-model');
  await click('[data-fit-kind=partition][value=norm]');
  assert.deepEqual(await evaluate("[document.getElementById('fit-partition').value,document.getElementById('fit-count').textContent,!!document.getElementById('fit-gpus')]"),
    ['norm','2',false],'CPU-only jobs can fit a node with no GPUs');
  await click('#fit-gpu');
  assert.equal(await evaluate("document.getElementById('fit-model').value"),'h200');
  await click('#plan-queue');
  assert.equal(await evaluate("document.getElementById('compute-panel').offsetWidth"),0);
  await click('#metric-cpus-available');
  await until("document.getElementById('plan-fit').getAttribute('aria-pressed')==='true' && Math.abs(document.getElementById('planner-panel').getBoundingClientRect().top-document.querySelector('.masthead').getBoundingClientRect().bottom)<24");
  assert.equal(await evaluate("document.getElementById('fit-model').value"),'h200','Returning from Queue waits keeps the request');
  await viewport(320,900);
  await click('#metric-gpus-available');
  await until("Math.abs(document.getElementById('planner-panel').getBoundingClientRect().top-document.querySelector('.masthead').getBoundingClientRect().bottom)<24");
  await click('#jump-fit');
  assert.equal(await evaluate('document.activeElement.id'),'fit-gpu');
  await viewport(1440,900);
  await click('#partition-picker-summary');
  await click('#partition-norm');
  assert.equal(await evaluate("document.querySelector('#partition-norm').checked"),false);
  await click('#partition-norm');
  await click('#gpu-model');
  await key('Escape');
  assert.equal(await evaluate('document.activeElement.id'),'gpu-model');
  // macOS native select menus ignore synthetic arrow navigation in headless CDP.
  // Type-ahead produces genuine input/change events and verifies keyboard operation.
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'h',code:'KeyH',text:'h',windowsVirtualKeyCode:72});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'h',code:'KeyH',windowsVirtualKeyCode:72});
  const selected=await evaluate("document.querySelector('#gpu-model').value");
  assert.notEqual(selected,'all');
  await click('#partition-gpu');
  assert.equal(await evaluate("document.querySelector('#gpu-model').value"),'all','Model filter resets when the selected partition has no such model');
  assert.equal(await evaluate("document.querySelector('#fit-model').value"),'h200','Inventory filters never edit the fit request');
  assert.match(await evaluate("document.getElementById('fit-scope').innerText"),/checks gpu.*hidden/);
  const partitionNodeCount=await evaluate("document.querySelector('#table-cpu-allocation-by-partition tbody tr td:nth-child(2)').textContent");
  assert.equal(await evaluate(`document.querySelector('#node-inventory-summary').textContent.includes(${JSON.stringify(partitionNodeCount+' nodes')})`),true);
  await click('#partition-gpu');
  assert.equal(await evaluate("document.getElementById('fit-scope').innerText"),'');
  await click('#gpu-model');
  await key('Escape');
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'h',code:'KeyH',text:'h',windowsVirtualKeyCode:72});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'h',code:'KeyH',windowsVirtualKeyCode:72});
  await click('#refresh');
  await delay(300);
  assert.equal(await evaluate("document.querySelector('#gpu-model').value"),selected);
  assert.equal(await evaluate("document.querySelector('#partition-picker').open"),true);
  const ax=await send('Accessibility.getFullAXTree');
  const unnamed=ax.nodes.filter(n=>!n.ignored && ['button','checkbox','combobox','link'].includes(n.role?.value) && !n.name?.value);
  assert.equal(unnamed.length,0,'Interactive controls need accessible names');
  const performanceMetrics=await send('Performance.getMetrics');
  assert.deepEqual(errors,[],'Browser console must be clean');

  // API fixtures exercise failures without changing a cluster service or the user's browser.
  fixture=freshFixture(baseline);
  fixture.sections.policy.data={account:fixture.account,partitions:[{name:'gpu',state:['UP'],
    access:'visible ACL permits',qos:'gpu-current'}],
    qos:{'gpu-current':{gpu_limit:22,gpu_types:{l40s:26,h200:4}}}};
  const scratchPath='/scratch/cluster_scratch/'+fixture.account;
  const scratchRow=fixture.sections.filesystems.data.locations.find(row=>row.id==='scratch');
  Object.assign(scratchRow,{account:fixture.account,path:scratchPath,resolved_path:scratchPath,
    owner_uid:123,quota:{state:'unavailable'}});
  fixture.scratch={running:false,error:null,last_attempt_at:new Date().toISOString(),
    reading:{account:fixture.account,path:scratchPath,owner_uid:123,bytes:'50000000000',owned_bytes:'40000000000',
      gaps:3,entries:50,job_id:'7788',node:'cn127',observed_at:new Date().toISOString()}};
  await send('Page.reload');
  await until("document.querySelector('#account-label')?.textContent.includes('Browser test fixture')");
  await until("document.querySelector('#gpu-combined')?.textContent.includes('22 GPUs per user')");
  assert.match(await evaluate("document.getElementById('fit-policy').innerText"),/22 GPUs/);
  assert.equal(await evaluate("document.querySelector('.gpu-ceilings').textContent.includes('L40S 22')"),true);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#compute-policy tbody tr')[1].cells].map(cell=>cell.textContent)"),
    ['L40S','22','26','22']);
  await storageTab('locations');
  await click('#trends-fs-beegfs');
  assert.match(await evaluate("document.querySelector('#storage-selection .trend-note').textContent"),/all BeeGFS users/);
  await click('#trends-fs-home');
  assert.match(await evaluate("document.querySelector('#storage-policy-home').textContent"),/256 GB/);
  await click('#trends-fs-scratch');
  assert.equal(await evaluate("document.querySelector('#storage-policy-home')"),null);
  assert.equal(await evaluate("document.querySelector('#storage-panel .storage-path code').textContent"),scratchPath);
  assert.match(await evaluate("document.querySelector('#storage-policy-scratch').textContent"),/5 TB per user/);
  assert.match(await evaluate("document.querySelector('#scratch-owned').textContent"),/40\.00 GB/);
  assert.match(await evaluate("document.querySelector('#scratch-remaining').textContent"),/4\.96 TB/);
  assert.match(await evaluate("document.querySelector('#scratch-estimate').textContent"),/3 coverage gaps/);
  assert.match(await evaluate("document.querySelector('#scratch-measurement').textContent"),/7788/);
  assert.match(await evaluate("document.querySelector('#scratch-measurement').textContent"),/50\.00 GB/);
  await click('#location-scratch-summary');
  await until("document.querySelector('#storage-selection #location-scratch[open]')");
  assert.match(await evaluate("document.querySelector('#location-scratch').innerText"),/Backend.*Mount|Mount.*Backend/s);
  assert.match(await evaluate("document.querySelector('#hardware-inventory-summary').textContent"),/277 published/);
  fixture.sections.policy.data.qos['gpu-current'].gpu_limit=12;
  fixture.scratch.error='Scheduled measurement failed';
  await click('#refresh');
  await until("document.querySelector('.gpu-ceilings')?.textContent.includes('L40S 12')");
  assert.match(await evaluate("document.querySelector('#scratch-estimate-stamp').textContent"),/failed/i);
  assert.equal(await evaluate("document.querySelector('#location-scratch').open"),true);
  assert.match(await evaluate("document.querySelector('#scratch-owned').textContent"),/40\.00 GB/);
  fixture.sections.policy.collection_state='partial';
  scratchRow.quota={state:'finite',hard_bytes:'123456789',headroom_bytes:'20000000'};
  await click('#refresh');
  await until("document.querySelector('#policy-freshness') && !document.querySelector('#gpu-combined')");
  assert.match(await evaluate("document.getElementById('fit-policy').innerText"),/Policy unverified/);
  assert.equal(await evaluate("document.querySelector('#scratch-estimate')"),null);
  await storageTab('accounts');
  await click('#trends-pool-1');
  await until("document.querySelector('#trends-pool-1[aria-pressed=true]')");
  assert.equal(await evaluate("document.querySelector('#storage-selection .storage-path')"),null,
    'Switching back to a pool clears the selected location details');
  fixture=freshFixture(baseline);
  await click('#refresh');
  await until("document.querySelectorAll('.sunburst-sector').length>3");
  await until("document.querySelector('#project-content .folder-link')");
  assert.equal(await evaluate("document.querySelector('#folder-background').checked"),false);
  assert.equal(mockedBackgroundRequests.length,0,'Default users must not opt in or start background work');
  // Job views use only intercepted fixture readings, independent of live accounts.
  {
    const jobText=selector=>evaluate(`document.querySelector(${JSON.stringify(selector)}).innerText`);
    const bothJobPanelsVisible=()=>evaluate("['jobs-personal','jobs-cryosparc'].every(id=>{const node=document.getElementById(id);return node && node.getClientRects().length && !node.closest('[hidden]');})");
    const emptyJobs=account=>({account,cpus:0,gpus:0,running_records:0,pending_records:0,rows:[],excluded_records:0});
    await until(`document.querySelector('#jobs-personal')?.innerText.includes(${JSON.stringify(unsafeJobName)})`);
    assert.equal(await bothJobPanelsVisible(),true,'Personal and service jobs must both be exposed without opening a disclosure');
    let personal=await jobText('#jobs-personal'), cryosparc=await jobText('#jobs-cryosparc');
    assert(personal.includes(unsafeJobName),'Remote job names must remain literal text');
    assert(personal.includes('personal-run') && !personal.includes('/home/fixture/'),'The preview shows the folder name');
    assert.equal(await evaluate("document.querySelectorAll('#jobs-content .job-details[open]').length"),0);
    assert.deepEqual(await evaluate("[...document.querySelectorAll('#jobs-panel .job-filter-count')].map(e=>e.textContent)"),['4','2','2']);
    assert.match(personal,/cn001/);
    assert.match(personal,/V100/i);
    assert.match(personal,/GPU\s*3\b/i);
    assert.match(personal,/Pending/i);
    assert.match(personal,/4 CPUs requested/i);
    assert.match(personal,/Resources/);
    assert(cryosparc.includes('example-run/J17'));
    assert.equal(await evaluate("document.querySelector('#job-cryosparc-201-main-details .job-path').textContent"),unsafeJobPath,
      'Output-derived paths must remain literal text');
    assert.match(cryosparc,/cn002/);
    assert.match(cryosparc,/A100/i);
    assert.equal(await evaluate("document.querySelectorAll('#jobs-content img, #jobs-content [onerror]').length"),0);
    assert.equal(await evaluate("typeof window.__frceJobInjection==='undefined' && typeof window.__frceJobPathInjection==='undefined'"),true);
    assert.equal(await evaluate("['gpu-model','partition-picker','node-inventory','fit-planner'].every(id=>document.getElementById('planner-panel').contains(document.getElementById(id)))"),true,
      'Availability controls and job fit share the resource planner');
    assert.equal(await evaluate("document.querySelectorAll('#jobs-content .job-copy').length>0"),true,'Measured job folders have copy controls');
    // Intercept copying in the fixture so these checks never touch the system clipboard.
    await evaluate("Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{window.fixtureCopy=value;}}}) && true");
    await click('#job-cryosparc-200-main-copy');
    assert.equal(await evaluate("window.fixtureCopy"),rootPath+'/projects/example-run/J17');
    assert.equal(await evaluate("document.getElementById('job-cryosparc-200-main-details').open"),false);
    await evaluate("navigator.clipboard.writeText=async()=>{throw new Error('Clipboard unavailable')};true");
    await click('#job-cryosparc-200-main-copy');
    await until("document.getElementById('job-cryosparc-200-main-details').open");
    assert.equal(await evaluate('window.getSelection().toString()'),rootPath+'/projects/example-run/J17');
    // Reproduce a background refresh without moving focus away from Copy.
    const running=fixture.sections.compute.data.cryosparc.rows[0];
    const originalFolder=running.folder;
    const changeReading=async(folder,cpus)=>{
      Object.assign(running,{folder,cpus});
      await evaluate("document.getElementById('refresh').click()");
      await until("document.querySelector('#job-cryosparc-200-main-toggle .job-hardware').innerText.includes('"+cpus+" CPUs')");
    };
    await changeReading(originalFolder,9);
    assert.equal(await evaluate('window.getSelection().toString()'),originalFolder,
      'A refresh keeps the same job path selected for manual copy');
    await changeReading(originalFolder+'-new',10);
    assert.equal(await evaluate('window.getSelection().toString()'),'',
      'Never substitute a changed job path for the text the user selected');
    await changeReading(originalFolder,8);
    await evaluate("delete navigator.clipboard");
    await click('#job-cryosparc-200-main-toggle');
    await evaluate("document.getElementById('job-personal-100-main-toggle').focus()");
    await key('Enter');
    await until("document.getElementById('job-personal-100-main-details').open");
    assert((await jobText('#jobs-personal')).includes('/home/fixture/personal-run'),'Expanding exposes the complete working path');
    await key('Enter');
    await click('#jobs-personal-toggle');
    await until("document.querySelector('#jobs-personal-list').hidden");
    assert.equal(await evaluate("document.getElementById('jobs-personal-toggle').getAttribute('aria-expanded')"),'false');
    assert((await jobText('#jobs-cryosparc')).includes('CryoSPARC refinement'));
    await click('#job-cryosparc-201-main-toggle');
    const queued=fixture.sections.compute.data.cryosparc.rows[1];
    queued.reason='JobArrayTaskLimit';
    await click('#refresh');
    await until("document.querySelector('#job-cryosparc-201-main-toggle').innerText.includes('Array limit')");
    assert.equal(await evaluate("document.getElementById('jobs-personal-list').hidden"),true);
    assert.equal(await evaluate("document.getElementById('job-cryosparc-201-main-details').open"),true);
    assert((await jobText('#jobs-cryosparc')).includes('JobArrayTaskLimit'));
    await click('#job-cryosparc-201-main-toggle');
    await click('#jobs-personal-toggle');
    const toggle='#jobs-cryosparc .job-row:first-child summary';
    await click(toggle);
    await until("document.querySelector('#jobs-cryosparc').innerText.includes('/home/fixture-cryosparc')");
    assert((await jobText('#jobs-cryosparc')).includes('example-run/J17'),'Opening the launch directory keeps the lab output path visible');
    await click(toggle);
    await until("!document.querySelector('#jobs-cryosparc').innerText.includes('/home/fixture-cryosparc')");
    await click('#node-inventory-summary');
    await until("document.querySelector('#node-inventory').open");
    const perNode=await evaluate("[...document.querySelectorAll('#node-inventory tbody tr')].map(row=>row.cells[4].textContent)");
    const free=perNode.map(value=>Number(value) || 0);
    assert(free.every((value,i)=>!i || value<=free[i-1]),'The nodes with the most free GPUs must appear first');
    await click('#node-inventory-summary');

    await click('#jobs-pending');
    await until("document.querySelector('#jobs-pending').getAttribute('aria-pressed')==='true'");
    assert.equal(await bothJobPanelsVisible(),true);
    personal=await jobText('#jobs-personal');cryosparc=await jobText('#jobs-cryosparc');
    assert(personal.includes('Personal queued job') && !personal.includes(unsafeJobName));
    assert(cryosparc.includes('CryoSPARC queued job') && !cryosparc.includes('CryoSPARC refinement'));
    await click('#jobs-active');
    await until("document.querySelector('#jobs-active').getAttribute('aria-pressed')==='true'");
    personal=await jobText('#jobs-personal');cryosparc=await jobText('#jobs-cryosparc');
    assert(personal.includes(unsafeJobName) && !personal.includes('Personal queued job'));
    assert(cryosparc.includes('CryoSPARC refinement') && !cryosparc.includes('CryoSPARC queued job'));
    await evaluate("document.getElementById('jobs-all').focus()");
    await key('Enter');
    await until("document.querySelector('#jobs-all').getAttribute('aria-pressed')==='true'");
    assert((await jobText('#jobs-personal')).includes('Personal queued job'),'The state filter works from the keyboard');
    const jobAX=await send('Accessibility.getFullAXTree');
    assert.equal(jobAX.nodes.filter(node=>!node.ignored && ['button','checkbox','combobox','link'].includes(node.role?.value) && !node.name?.value).length,0,
      'Job filters and copy controls must have accessible names');
    for(const width of [320,768,1024,1440]) {
      await viewport(width,900);
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true,`Job layout overflows at ${width}px`);
      assert.equal(await bothJobPanelsVisible(),true,`Both job owners remain visible at ${width}px`);
    }
    await screenshot('jobs-fixture',true);

    fixture=freshFixture(baseline);
    fixture.sections.compute.data.own=emptyJobs(fixture.account);
    fixture.sections.compute.data.cryosparc=null;
    fixture.sections.compute.collection_state='partial';
    fixture.sections.compute.data.checks.cryosparc_jobs={state:'error',last_success_at:null,last_attempt_at:new Date().toISOString(),error:'Fixture: service jobs unavailable'};
    await click('#refresh');
    await until("/No active or pending jobs/i.test(document.querySelector('#jobs-personal').innerText)");
    assert.match(await jobText('#jobs-cryosparc'),/unavailable/i);
    assert(!/No active or pending jobs/i.test(await jobText('#jobs-cryosparc')),'A failed first service reading is not an empty queue');
    assert.equal(await bothJobPanelsVisible(),true);

    fixture=freshFixture(baseline);
    fixture.sections.compute.data.own=null;
    fixture.sections.compute.data.cryosparc=emptyJobs(fixture.service_account);
    fixture.sections.compute.collection_state='partial';
    fixture.sections.compute.data.checks.jobs={state:'error',last_success_at:null,last_attempt_at:new Date().toISOString(),error:'Fixture: personal jobs unavailable'};
    await click('#refresh');
    await until("/unavailable/i.test(document.querySelector('#jobs-personal').innerText)");
    assert.match(await jobText('#jobs-cryosparc'),/No active or pending jobs/i);
    assert(!/No active or pending jobs/i.test(await jobText('#jobs-personal')),'A failed first personal reading is not an empty queue');

    fixture=freshFixture(baseline);
    fixture.sections.compute.data.nodes=null;
    fixture.sections.compute.collection_state='partial';
    fixture.sections.compute.data.checks.nodes={state:'error',last_success_at:null,last_attempt_at:new Date().toISOString(),error:'Fixture: node availability unavailable'};
    await click('#refresh');
    await until("document.querySelector('#metric-cpus-available .metric-value').textContent.includes('—')");
    assert((await jobText('#jobs-personal')).includes(unsafeJobName),'Independent job readings survive missing node availability');
    assert((await jobText('#jobs-cryosparc')).includes('CryoSPARC refinement'));

    fixture=freshFixture(baseline);
    const jobOld=new Date(Date.now()-3600000).toISOString();
    fixture.sections.compute.collection_state='partial';
    fixture.sections.compute.data.checks.cryosparc_jobs={state:'error',last_success_at:jobOld,last_attempt_at:new Date().toISOString(),error:'Fixture: service refresh failed'};
    await click('#refresh');
    await until("/cached|failed|previous|last reading/i.test(document.querySelector('#jobs-cryosparc').innerText)");
    assert((await jobText('#jobs-cryosparc')).includes('CryoSPARC refinement'),'A failed refresh retains prior service rows with a qualifier');
    fixture.sections.compute.data.own={account:fixture.account,cpus:12,gpus:2,running_records:1,pending_records:0,excluded_records:0};
    fixture.sections.compute.data.checks.jobs={state:'error',last_success_at:jobOld,last_attempt_at:new Date().toISOString(),error:'Fixture: legacy personal summary'};
    await click('#refresh');
    await until("document.querySelector('#jobs-personal').innerText.includes('12')");
    assert(!/No active or pending jobs/i.test(await jobText('#jobs-personal')),'A cached aggregate without rows is not an empty queue');
    fixture=freshFixture(baseline);
    await click('#refresh');
    await until(`document.querySelector('#jobs-personal').innerText.includes(${JSON.stringify(unsafeJobName)})`);
  }
  // Historical allocations are synthetic and all API traffic is intercepted.
  {
    const hours=selector=>evaluate(`(()=>{
      const text=document.querySelector(${JSON.stringify(selector)})?.textContent || '';
      const raw=text.match(/[0-9][0-9.,\\s\\u00a0\\u202f]*/)?.[0];
      if(!raw) return null;
      const parts=new Intl.NumberFormat().formatToParts(12345.6);
      const group=parts.find(part=>part.type==='group')?.value;
      const decimal=parts.find(part=>part.type==='decimal')?.value;
      const value=(group ? raw.split(group).join('') : raw).replace(decimal || '.', '.').trim();
      return Number(value);
    })()`);
    const totals=async(gpu,cpu)=>{
      assert.equal(await hours('#history-gpu-total'),gpu,'GPU-hours must reconcile to the selected fixture days');
      assert.equal(await hours('#history-cpu-total'),cpu,'CPU-hours must reconcile to the selected fixture days');
    };
    const selectRange=async id=>{
      await click('#history-'+id);
      await until(`document.getElementById('history-${id}').getAttribute('aria-pressed')==='true'`);
    };
    await until("document.querySelector('#history-cursor') && document.querySelector('#history-3m').getAttribute('aria-pressed')==='true'");
    assert.equal(await evaluate("document.getElementById('planner-panel').nextElementSibling?.id"),'history-panel',
      'Personal history belongs immediately after the planner');
    assert.equal(fixture.sections.history.data.days.length,92);
    const {gpu}=historyWindow(fixture.sections.history.data);
    await totals(gpu,gpu*2);
    assert.equal(await evaluate("document.querySelectorAll('.hist-track:has(.hist-usage)').length"),2);
    await click('#history-by-model');
    await until("document.querySelector('.hist-legend') && !document.querySelector('.hist-gpu .hist-usage')");
    await totals(gpu,gpu*2);
    await click('#history-by-model');
    await until("!document.querySelector('.hist-legend') && document.querySelector('.hist-gpu .hist-usage')");
    const weeklyMax=await evaluate("Number(document.getElementById('history-cursor').max)");
    assert(weeklyMax>0 && weeklyMax<91,'The three-month view groups daily readings into weekly buckets');
    assert.equal(await evaluate("document.querySelector('#history-title').textContent"),'Utilization history');
    assert.equal(await evaluate("document.querySelectorAll('#history-panel [data-history-part]').length"),2);
    assert.equal(await evaluate("document.querySelectorAll('nav a[href=\"#efficiency-panel\"],#le-account,[id^=le-days-]').length"),0);
    assert.equal(await evaluate("document.querySelectorAll('#allocation-panel input[type=range]').length"),1,
      'GPU and CPU history share one date cursor');
    assert.equal(await evaluate("Boolean(document.getElementById('history-cursor').getAttribute('aria-label'))"),true);

    await selectRange('30d');
    await totals(2325,4650);
    assert.equal(await evaluate("Number(document.getElementById('history-cursor').max)"),29);
    await selectRange('7d');
    await totals(623,1246);
    assert.equal(await evaluate("Number(document.getElementById('history-cursor').max)"),6);
    assert.deepEqual(await evaluate("['3m','30d','7d'].map(range=>document.getElementById('history-'+range).getAttribute('aria-pressed'))"),['false','false','true']);
    const days=fixture.sections.history.data.days;
    await evaluate("document.getElementById('history-cursor').focus()");
    await key('Home');
    await until(`document.getElementById('history-detail').dataset.date===${JSON.stringify(days.at(-7).date)}`);
    assert.equal(await evaluate("Number(document.getElementById('history-cursor').value)"),0);
    let detail=await evaluate("document.getElementById('history-detail').textContent");
    assert.match(detail,/\b86\b/);
    assert.match(detail,/\b172\b/);
    await key('End');
    await until(`document.getElementById('history-detail').dataset.date===${JSON.stringify(days.at(-1).date)}`);
    detail=await evaluate("document.getElementById('history-detail').textContent");
    assert.match(detail,/\b92\b/);
    assert.match(detail,/\b184\b/);
    await key('ArrowLeft');
    await until(`document.getElementById('history-detail').dataset.date===${JSON.stringify(days.at(-2).date)}`);
    detail=await evaluate("document.getElementById('history-detail').textContent");
    assert.match(detail,/\b91\b/);
    assert.match(detail,/\b182\b/);
    assert.equal(await evaluate('document.activeElement.id'),'history-cursor','Keyboard inspection must preserve cursor focus');
    await totals(623,1246);
    const historyAX=await send('Accessibility.getFullAXTree');
    assert(historyAX.nodes.some(node=>!node.ignored && node.role?.value==='slider' && node.name?.value),
      'The shared date cursor must be exposed as a named slider');
    for(const range of ['3m','30d']) {
      await selectRange(range);
      for(const width of [320,768,1440]) {
        await viewport(width,900);
        assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true,
          `History ${range} layout overflows at ${width}px`);
        assert.equal(await evaluate("document.getElementById('history-cursor').getBoundingClientRect().width>0 && document.getElementById('history-detail').getClientRects().length>0"),true,
          'Date inspection remains visible at narrow widths');
      }
    }
    await selectRange('3m');
    await screenshot('personal-history-fixture',true);

    const historyOld=new Date(Date.now()-10800000).toISOString();
    fixture.sections.history.collection_state='error';
    fixture.sections.history.last_success_at=historyOld;
    fixture.sections.history.last_attempt_at=new Date().toISOString();
    fixture.sections.history.diagnostics=['Fixture: accounting refresh failed'];
    fixture.sections.history.data.observed_at=historyOld;
    await click('#refresh');
    await until("/cached/i.test(document.getElementById('history-stamp').textContent)");
    await totals(gpu,gpu*2);
    assert.equal(await evaluate("Number(document.getElementById('history-cursor').max)"),weeklyMax,
      'A failed refresh must retain the prior historical series');

    fixture=freshFixture(baseline);
    Object.assign(fixture.sections.history,{collection_state:'error',data:null,last_success_at:null,
      diagnostics:['Fixture: first accounting reading unavailable']});
    await click('#refresh');
    await until("/Allocation history unavailable/.test(document.getElementById('history-content').textContent)");
    assert.equal(await hours('#history-gpu-total'),null,'Missing GPU history must not become zero hours');
    assert.equal(await hours('#history-cpu-total'),null,'Missing CPU history must not become zero hours');
    assert.equal(await evaluate("!document.getElementById('history-cursor') || document.getElementById('history-cursor').disabled"),true);

    fixture=freshFixture(baseline);
    fixture.sections.history.data.allocations=0;
    fixture.sections.history.data.days=fixture.sections.history.data.days.map(day=>({...day,gpu_seconds:0,cpu_seconds:0,models:{}}));
    await click('#refresh');
    await until("document.getElementById('history-gpu-total') && !/unavailable/i.test(document.getElementById('history-stamp').textContent)");
    await totals(0,0);
    fixture=freshFixture(baseline);
    await click('#refresh');
    // The preceding successful zero-usage reading has the same controls and
    // freshness label. Wait for the new series before asserting its totals.
    await until("document.getElementById('history-cursor') && document.getElementById('history-gpu-total').textContent!=='0' && !/cached|unavailable/i.test(document.getElementById('history-stamp').textContent)");
    await totals(gpu,gpu*2);
  }
  // Storage trends use only these saved fixture days, never inferred daily values.
  {
    const gib=1024**3, today=fixture.sections.history.data.end;
    const midnight=Date.parse(today+'T00:00:00Z');
    const dateAgo=days=>new Date(midnight-days*86400000).toISOString().slice(0,10);
    const day=(date,first,used)=>({date,first_at:date===today ? new Date().toISOString() : date+'T15:00:00Z',observed_at:date===today ? new Date().toISOString() : date+'T20:00:00Z',
      first_bytes:String(first*gib),used_bytes:String(used*gib),min_bytes:String(Math.min(first,used)*gib),
      max_bytes:String(Math.max(first,used)*gib),count:2});
    const series=(first,base,step=1)=>Array.from({length:7},(_,index)=>
      day(dateAgo(6-index),index ? base+(index-1)*step : first,base+index*step));
    fixture.storage_history={
      '1-you':[day(dateAgo(20),2,4),...series(8,10)],
      '1-service':[day(dateAgo(20),60,55),...series(50,49,-1)],
      '1-lab':series(298,300),
      '2-you':series(58,60),
      'fs-scratch':series(18,20).filter(reading=>reading.date!==dateAgo(1)),
      'fs-home':[]
    };
    const thisHour=Math.floor(Date.now()/3600000)*3600000;
    const hour=(offset,first,used)=>{
      const at=new Date(thisHour-offset*3600000).toISOString();
      return {...day(today,first,used),date:at.slice(0,13)+':00:00Z',first_at:at,observed_at:at};
    };
    fixture.storage_hours={'1-you':[hour(29,1,2),hour(3,11,13),hour(0,14,16)]};
    const trendText=id=>evaluate(`document.getElementById(${JSON.stringify(id)})?.textContent || ''`);
    const quantity=async id=>{
      const text=await trendText(id);
      const match=text.match(/([+\-−]?\s*[0-9]+(?:[.,][0-9]+)?)\s*(B|KiB|MiB|GiB|TiB|PiB)\b/);
      return match ? Number(match[1].replace(/\s/g,'').replace('−','-').replace(',','.'))*
        1024**['B','KiB','MiB','GiB','TiB','PiB'].indexOf(match[2]) : null;
    };
    const selectTrend=async id=>{
      await click('#trends-'+id);
      await until(`document.getElementById('trends-${id}').getAttribute('aria-pressed')==='true'`);
    };
    const verifyTrend=async(current,change,rows)=>{
      assert.equal(await quantity('trends-current'),current*gib,'Only the selected storage scope contributes to current usage');
      assert.equal(await quantity('trends-change'),change*gib,'Net change starts at the first reading of the first measured day');
      assert.equal(await evaluate("document.querySelectorAll('#trends-days tbody tr').length"),rows,
        'The daily table contains measured dates only');
    };
    await click('#refresh');
    await storageTab('accounts');
    await until("document.querySelectorAll('#trends-days tbody tr').length===7 && /16(?:[.,]0)?\\s*GiB/.test(document.getElementById('trends-current')?.textContent || '')");
    assert.equal(await evaluate("document.getElementById('trends-7d').getAttribute('aria-pressed')"),'true');
    assert.equal(await evaluate("document.getElementById('trends-you').getAttribute('aria-pressed')"),'true');
    assert.equal(await evaluate("document.getElementById('trends-pool-1').getAttribute('aria-pressed')"),'true');
    await verifyTrend(16,8,7);
    assert.equal(await evaluate("document.getElementById('trends-detail').dataset.date"),today,
      'Storage inspection defaults to the latest measured day');
    await evaluate("document.getElementById('trends-cursor').focus()");
    await key('ArrowLeft');
    await until(`document.getElementById('trends-detail').dataset.date===${JSON.stringify(dateAgo(1))}`);
    assert.equal(await evaluate('document.activeElement.id'),'trends-cursor');
    assert.match(await trendText('trends-detail'),/15(?:[.,]0)?\s*GiB/);
    await verifyTrend(16,8,7);

    await selectTrend('24h');
    await verifyTrend(16,5,2);
    assert.equal(await evaluate("document.getElementById('trends-cursor').max"),'23');
    assert.match(await trendText('trends-days'),/Hourly breakdown/);
    await selectTrend('30d');
    await verifyTrend(16,14,8);
    await selectTrend('3m');
    await verifyTrend(16,14,8);
    await selectTrend('7d');
    await selectTrend('service');
    await verifyTrend(43,-7,7);
    await selectTrend('lab');
    await verifyTrend(306,8,7);
    await selectTrend('you');
    await selectTrend('pool-2');
    await verifyTrend(66,8,7);
    await selectTrend('pool-1');
    await verifyTrend(16,8,7);

    const storageOld=new Date(Date.now()-10800000).toISOString();
    fixture.sections.quotas.collection_state='error';
    fixture.sections.quotas.last_success_at=storageOld;
    for(const check of Object.values(fixture.sections.quotas.data.checks || {})) {
      Object.assign(check,{state:'error',last_success_at:storageOld,error:'Fixture: storage refresh failed'});
    }
    await click('#refresh');
    await until("/cached/i.test(document.getElementById('trends-stamp').textContent)");
    await verifyTrend(16,8,7);

    await storageTab('locations');
    await selectTrend('fs-scratch');
    await verifyTrend(26,8,6);
    await evaluate("document.getElementById('trends-cursor').focus()");
    await key('End');
    await until(`document.getElementById('trends-detail').dataset.date===${JSON.stringify(today)}`);
    await key('ArrowLeft');
    await until(`document.getElementById('trends-detail').dataset.date===${JSON.stringify(dateAgo(1))}`);
    assert.match(await trendText('trends-detail'),/No reading/i,'An absent calendar day must remain explicitly unmeasured');
    await verifyTrend(26,8,6);
    await key('ArrowLeft');
    await until(`document.getElementById('trends-detail').dataset.date===${JSON.stringify(dateAgo(2))}`);
    assert.match(await trendText('trends-detail'),/24(?:[.,]0)?\s*GiB/);
    await viewport(320,900);
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true,'Storage history overflows at 320px');
    assert.equal(await evaluate("document.getElementById('trends-cursor').getBoundingClientRect().width>0"),true);
    await viewport(1440,900);
    await selectTrend('fs-home');
    await until("/No readings/i.test(document.getElementById('trends-panel').textContent)");
    assert.equal(await evaluate("document.querySelectorAll('#trends-days tbody tr').length"),0);
    assert.equal(await quantity('trends-current'),null,'A missing storage series must not display zero usage');

    // Restore source freshness and the default selection for the remaining fixtures.
    fixture=freshFixture(baseline);
    await click('#refresh');
    await until("document.getElementById('connection').textContent==='Sources current'");
    await storageTab('accounts');
    await selectTrend('pool-1');
    await selectTrend('you');
    await selectTrend('7d');
  }
  // Lab fixtures are isolated from both real membership and the owner-only cases.
  {
    fixture=freshFixture(baseline);
    const now=new Date().toISOString(), gib=1024**3;
    const members=[{name:fixture.account,id:101,label:'You'},{name:fixture.service_account,id:202,label:'CryoSPARC'},
      {name:'demo1',id:303,label:'Demo One'},{name:'demo2',id:404,label:'Demo Two'}];
    const former={name:'former1',id:505,label:'Former One',former:true};
    const demoJobs={...jobReadings('demo1',fixture.service_account).own,id:303};
    demoJobs.rows=demoJobs.rows.map((row,index)=>({...row,id:30100+index,name:index ? 'Demo1 pending fixture' : 'Demo1 running fixture',
      folder:rootPath+'/demo1/run',folder_source:'workdir',workdir:rootPath+'/demo1/run'}));
    const emptyJobs={id:404,account:'demo2',cpus:0,gpus:0,running_records:0,pending_records:0,rows:[],excluded_records:0};
    fixture.sections.compute.data.lab={members,accounts:[demoJobs,emptyJobs]};
    fixture.sections.compute.data.checks.lab_jobs={state:'ok',last_success_at:now,last_attempt_at:now,error:null};
    const readings=members.slice(1).map((member,index)=>{
      const multiplier=index===2 ? 0 : index+2;
      const reading=historyReading(member.name,now);
      return {...reading,id:member.id,records:multiplier ? 92 : 0,allocations:multiplier ? 92 : 0,
        days:reading.days.map(day=>({...day,gpu_seconds:day.gpu_seconds*multiplier,cpu_seconds:day.cpu_seconds*multiplier,
          models:multiplier ? {l40s:day.gpu_seconds*multiplier} : {}}))};
    });
    const oldHistory=historyReading(former.name,new Date(Date.now()-7*86400000).toISOString());
    readings.push({...oldHistory,id:former.id,records:92,allocations:92,
      days:oldHistory.days.map(day=>({...day,gpu_seconds:day.gpu_seconds*9,cpu_seconds:day.cpu_seconds*9,
        models:{l40s:day.gpu_seconds*9}}))});
    fixture.sections.history.data.records=92;
    fixture.sections.lab_history={...fixture.sections.history,data:{members:[...members,former],accounts:readings,excluded_records:2,observed_at:now}};
    const poolValues={'1':{'101':10,'202':20,'303':30},'2':{'101':100,'202':200,'303':300,'404':400,'505':20}};
    fixture.storage_history={};
    fixture.storage_hours={};
    for(const [pool,values] of Object.entries(poolValues)) {
      const reportedMembers=pool==='2' ? [...members,former] : members;
      const rows=reportedMembers.filter(member=>values[member.id]!=null).map(member=>({name:member.name,id:member.id,used_bytes:String(values[member.id]*gib)}));
      fixture.sections.quotas.data['members_'+pool]={members:reportedMembers.map(({name,id,former})=>({name,id,...(former ? {former:true} : {})})),
        rows,requested:reportedMembers.length,missing:reportedMembers.length-rows.length};
      fixture.sections.quotas.data.checks['members_'+pool]={state:'ok',last_success_at:now,last_attempt_at:now,error:null};
      for(const row of rows) fixture.storage_history[`member-${pool}-${row.id}`]=fixture.sections.history.data.days.slice(-7).map(({date})=>({
        date,first_at:date===fixture.sections.history.data.end ? now : date+'T15:00:00Z',observed_at:date===fixture.sections.history.data.end ? now : date+'T20:00:00Z',
        first_bytes:row.used_bytes,used_bytes:row.used_bytes,min_bytes:row.used_bytes,max_bytes:row.used_bytes,count:1}));
    }
    const number=async id=>{
      const text=await evaluate(`document.getElementById(${JSON.stringify(id)})?.textContent || ''`);
      return Number(text.replaceAll(',','').match(/[0-9]+(?:\.[0-9]+)?/)?.[0]);
    };
    const size=async id=>{
      const text=await evaluate(`document.getElementById(${JSON.stringify(id)})?.textContent || ''`);
      const match=text.replaceAll(',','').match(/([0-9]+(?:\.[0-9]+)?)\s*(B|KiB|MiB|GiB|TiB)\b/);
      return match ? Number(match[1])*1024**['B','KiB','MiB','GiB','TiB'].indexOf(match[2]) : null;
    };
    const selectLab=async id=>{
      await click('#lab-'+id);
      await until(`document.getElementById('lab-${id}').getAttribute('aria-pressed')==='true'`);
    };
    await send('Page.reload');
    await until("document.getElementById('lab-member-demo1') && document.getElementById('lab-all').getAttribute('aria-pressed')==='true'");
    assert.equal(await evaluate("document.getElementById('lab-3m').getAttribute('aria-pressed')"),'true');
    const calendar=historyWindow(fixture.sections.history.data);
    const labHours=calendar.gpu*6;
    assert.equal(await number('lab-total-gpu-hours'),labHours,'Lab history counts own, service and each other member exactly once');
    assert.equal(await number('lab-total-cpu-hours'),labHours*2);
    assert.equal(await size('lab-total-pool-1'),60*gib,'Unreported member quota remains outside the reported subtotal');
    assert.equal(await size('lab-total-pool-2'),1020*gib,'Former members remain included in reported storage totals');
    assert.equal(await evaluate("document.getElementById('lab-table').textContent.includes('Former One') || document.getElementById('lab-table').textContent.includes('former1')"),false,
      'A storage-only former member must not appear in the current lab table');
    await storageTab('accounts');
    for(const id of ['jobs-account','history-account','header-account']) {
      assert.equal(await evaluate(`Array.from(document.getElementById('${id}').options).some(option=>option.value==='former1' || option.textContent.includes('Former One'))`),false,
        'Former members are excluded from '+id);
    }
    assert.deepEqual(await evaluate("Array.from(document.querySelector('#lab-table tbody tr').cells).slice(1,5).map(cell=>Number(cell.textContent.replaceAll(',','')))"),[3,3,3,12],
      'The current roster alone determines live job, GPU and CPU totals');
    assert.equal(await number('history-gpu-total'),labHours,'Stale nonzero former history must not enter the whole-lab chart');
    assert.equal(await evaluate("Boolean(document.querySelector('#trends-owner option[value=\"member-505\"]'))"),true,
      'Storage selection retains the former member by numeric UID');
    await click('#usage-owner-101');
    assert.equal(await evaluate("document.getElementById('trends-owner').value"),'member-101');
    assert.equal(await evaluate("document.getElementById('header-account').value"),'');
    assert.equal(await size('trends-current'),10*gib);
    await click('#trends-pool-1');
    await evaluate("(()=>{const owner=document.getElementById('trends-owner');owner.value='member-505';owner.dispatchEvent(new Event('change',{bubbles:true}));})()");
    await until("document.getElementById('trends-owner').value==='member-505' && document.getElementById('trends-pool-2').getAttribute('aria-pressed')==='true'");
    assert.equal(await size('trends-current'),20*gib,'The former member opens its only reported storage pool');
    await click('#overview a[href="#pool-panel"]');
    await until("!document.getElementById('usage-panel').hidden && document.querySelector('#storage-link[aria-current]')");
    await click('#overview a[href="#my-storage"]');
    await until("document.getElementById('trends-owner').value==='member-101' && document.querySelector('#trends-pool-1[aria-pressed=true]')");
    assert.equal(await size('trends-current'),10*gib);
    assert.equal(await evaluate("document.getElementById('header-account').value"),'');
    await evaluate("document.getElementById('storage-tab-accounts').focus()");
    await key('End');
    assert.equal(await evaluate('document.activeElement.id'),'storage-tab-locations');
    await key('Home');
    assert.equal(await evaluate('document.activeElement.id'),'storage-tab-overview');
    await key('ArrowRight');
    assert.equal(await evaluate('document.activeElement.id'),'storage-tab-accounts');
    assert.equal(await number('history-gpu-total'),labHours,'Storage-only selection must leave current-member compute history unchanged');
    await selectLab('all');
    assert.equal(await evaluate("document.getElementById('jobs-member-demo1').textContent.includes('Demo1 running fixture')"),true);
    const detailHours=await number('history-gpu-total');
    await selectLab('7d');
    assert.equal(await number('lab-total-gpu-hours'),3738);
    assert.equal(await number('lab-total-cpu-hours'),7476);
    assert.equal(await number('history-gpu-total'),detailHours,'Lab summary range must not change detailed history range');
    await selectLab('30d');
    assert.equal(await number('lab-total-gpu-hours'),13950);
    assert.equal(await number('lab-total-cpu-hours'),27900);
    await selectLab('3m');
    await evaluate("document.getElementById('lab-member-demo1').focus()");
    await key('Enter');
    await until("document.getElementById('lab-member-demo1').getAttribute('aria-pressed')==='true'");
    const selectedJobs=await evaluate("document.getElementById('jobs-content').innerText");
    assert(selectedJobs.includes('Demo1 running fixture') && selectedJobs.includes('Demo1 pending fixture'));
    assert(!selectedJobs.includes(unsafeJobName) && !selectedJobs.includes('CryoSPARC refinement'),'Member selection isolates its jobs');
    assert.equal(await number('history-gpu-total'),calendar.gpu*3);
    assert.equal(await evaluate("document.getElementById('header-account').value"),'demo1');
    assert.equal(await size('trends-current'),30*gib,'Member selection uses its saved Pool 1 series');
    await selectLab('member-demo2');
    assert.equal(await number('history-gpu-total'),0,'A successful account history with no records is zero usage');
    assert.equal(await size('trends-current'),400*gib,'Open the reported pool for an account with only Pool 2 data');
    assert.equal(await evaluate("document.getElementById('trends-pool-2').getAttribute('aria-pressed')"),'true');
    await click('#trends-pool-1');
    assert.match(await evaluate("document.getElementById('trends-panel').textContent"),/No readings/i);
    await selectLab('member-demo2');
    assert.equal(await size('trends-current'),400*gib,'Reselecting an account returns to its reported pool');
    await selectLab('all');
    assert.equal(await number('history-gpu-total'),labHours,'All members restores the lab history');
    await evaluate("(()=>{const picker=document.getElementById('header-account');picker.value='demo2';picker.dispatchEvent(new Event('change'));})()");
    assert.deepEqual(await evaluate("['jobs-account','history-account'].map(id=>document.getElementById(id).value)"),['demo2','demo2']);
    await selectLab('all');
    assert.equal(await evaluate("document.getElementById('jobs-content').innerText.includes('Demo1 running fixture') && document.getElementById('jobs-content').innerText.includes('CryoSPARC refinement')"),true);
    await viewport(320,900);
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true,'Lab dashboard overflows at 320px');
    for(const [mode,columns] of [['hours',3],['storage',3],['jobs',5]]) {
      await selectLab('columns-'+mode);
      assert.equal(await evaluate("Array.from(document.querySelector('#lab-table tbody tr').cells).filter(cell=>cell.clientWidth).length"),columns);
      assert.equal(await evaluate("document.getElementById('lab-table').scrollWidth<=document.getElementById('lab-table').clientWidth"),true,
        'Mobile lab columns should fit in '+mode);
    }
    await viewport(1440,900);
    // The planner uses separate filters, never real failure or capacity history.
    {
      assert.equal(await evaluate("document.querySelector('a[href=\"#planner-panel\"]')!==null"),true);
      assert.equal(await evaluate("document.getElementById('sampling-enabled').checked"),false);
      assert.deepEqual(mockedSampling,[]);
      await showView('failures');
      assert.equal(await evaluate("document.getElementById('failures-total').textContent"),'—');
      await showView('queue');
      assert.match(await evaluate("document.getElementById('queue-history').textContent"),/unavailable/i);
      await showView('efficiency');
      assert.match(await evaluate("document.getElementById('balance').textContent"),/unavailable/);
      await click('#efficiency-all');
      assert.equal(await evaluate("document.getElementById('efficiency-completed').textContent"),'—');
      await showView('failures');
      const bucket=(account,gpus,n,seconds)=>({account,partition:'gpu',model:'a100',gpus,
        started:n,waits:[[seconds,n]],submission_waits:[[seconds+120,n]],efficiency:{
          completed:n,cpu_jobs:n,cpu_seconds:n*25,cpu_allocated_seconds:n*100,
          memory_jobs:n,peak_kib:n*30,memory_allocated_kib:n*60,gpu_jobs:n,
          gpu_seconds:n*100*gpus,gpu_telemetry_jobs:0}});
      fixture.sections.planning.data={members,observed_at:now,buckets:[
        bucket(fixture.account,2,4,60),bucket(fixture.service_account,4,1,300),bucket('former1',4,60,700)]};
      const computeFixture=fixture.sections.compute.data;
      const free=total=>({total,allocated:0,candidate:total,unavailable:0,unknown:0});
      computeFixture.nodes.push({...computeFixture.nodes[0],name:'balancefixture',partitions:['gpu'],
        cpu:free(64),gpu:free(4),gpus:[{model:'a100',...free(4)}],gpu_capable:true,
        memory_total_bytes:String(503*gib),memory_allocated_bytes:'0',category:'idle',state:['IDLE']});
      for(const group of fixture.sections.planning.data.buckets) {
        group.balance=[{node:'balancefixture',cpus:16,memory_bytes:String(256*gib),
          allocated_cpus:16,allocated_gpus:group.gpus,allocated_memory_bytes:String(256*gib),
          jobs:group.efficiency.completed,elapsed_seconds:100*group.efficiency.completed,
          max_peak_kib:30,efficiency:group.efficiency}];
      }
      const endDay=fixture.sections.history.data.days.at(-1).date;
      fixture.sections.planning.data.efficiency_history={
        start_date:fixture.sections.history.data.days.at(-7).date,end_date:endDay,partial:true,skipped:0,
        buckets:fixture.sections.planning.data.buckets.map((b,i)=>({...b,date:endDay,
          failed:i===0?1:0,timeouts:i===0?1:0,oom:0,cpu_review_seconds:24}))};
      const runningJob=computeFixture.own.rows[0], priorJob=structuredClone(runningJob);
      Object.assign(runningJob,{nodes:'balancefixture',cpus:64,gpus:1,gpu_types:{a100:1},requested_cpus:64,
        requested_gpus:1,requested_nodes:1,requested_gpu_types:{a100:1},requested_memory_bytes:String(32*gib),
        allocated_memory_bytes:String(32*gib)});
      const firstJob=fixture.sections.compute.data.own.rows[1];
      const observedJobs=Math.floor(Date.parse(fixture.sections.compute.data.checks.jobs.last_success_at)/1000);
      Object.assign(firstJob,{submit_time:observedJobs-2400,eligible_time:observedJobs-1200,
        requested_memory_bytes:String(64*gib),requested_nodes:1});
      const serviceJob=fixture.sections.compute.data.cryosparc.rows[1];
      Object.assign(serviceJob,{reason:'JobHeldUser',submit_time:observedJobs-600,eligible_time:observedJobs-120});
      fixture.sections.history.data.failures={'24h':{FAILED:1},'7d':{FAILED:2}};
      for(const [index,entry] of readings.entries()) {
        entry.failures={'24h':index===0 ? {OUT_OF_MEMORY:2} : {},'7d':{TIMEOUT:3,OUT_OF_MEMORY:2}};
      }
      const slots=[{day:0,hour:0,n:3,total:0,days:2},{day:0,hour:1,n:4,total:9,days:2}];
      fixture.gpu_history={first_at:now,last_at:now,models:[{model:'',cells:slots},{model:'l40s',cells:slots.slice(0,1)}]};
      const pool=fixture.sections.beegfs.data.pools.find(p=>String(p.id)==='1');
      // Use the same source timestamp for the observation and its history,
      // even if fixture construction crosses a millisecond boundary.
      const observed=fixture.sections.beegfs.data.checks.storage_targets.last_success_at;
      Object.assign(pool,{used_bytes:String(500*gib),total_bytes:String(1000*gib),
        free_bytes:String(500*gib),usable_free_bytes:String(500*gib),reported_count:20,expected_count:20,
        state:'complete',complete:true,capacity_scope:'reported target capacity'});
      const used=BigInt(pool.used_bytes);
      fixture.storage_history['capacity-pool-1']=fixture.sections.history.data.days.slice(-4).map(({date},i)=>{
        const at=i===3 ? observed : date+'T12:00:00Z', value=String(used-BigInt(3-i)*BigInt(10*gib));
        return {date,first_at:at,observed_at:at,used_bytes:value,first_bytes:value,total_bytes:pool.total_bytes};
      });
      await click('#refresh');
      await until("document.getElementById('failures-total')?.textContent==='3'");
      assert.match(await evaluate("document.getElementById('failures-rows').innerText"),/CryoSPARC/);
      await click('#failures-7d');
      assert.equal(await number('failures-total'),17,'Only current accounts contribute to failed attempts');
      assert.doesNotMatch(await evaluate("document.getElementById('failures-panel').innerText"),/Former One/);
      const choose=async (id,value)=>evaluate(`(()=>{const picker=document.getElementById(${JSON.stringify(id)});
        picker.value=${JSON.stringify(value)};picker.dispatchEvent(new Event('change'));return picker.value;})()`);
      assert.equal(await evaluate("document.querySelectorAll('#le-accounts tbody tr').length"),3);
      assert.match(await evaluate("document.querySelector('.le-totals').innerText"),/16.7%/);
      assert.equal(await evaluate("document.getElementById('le-workload').value"),'all');
      assert.equal(await evaluate("document.querySelector('#efficiency-extras details[open]')"),null);
      await click('#le-requests-summary');
      assert.match(await evaluate("document.querySelector('.le-review').innerText"),/5 of 5 GPU jobs checked/);
      await click('#history-3m');
      assert.equal(await evaluate("document.querySelector('#lab-efficiency-stamp .badge').innerText"),'7 of '+calendar.days+' days');
      await evaluate("document.getElementById('history-cursor').focus()");
      await key('Home');
      await key('ArrowRight');
      assert.equal(await evaluate("document.querySelector('.eff-trend-band').hidden"),false);
      assert.match(await evaluate("document.getElementById('efficiency-trend-detail').innerText"),/Completions unavailable/);
      await click('#history-7d');
      assert.equal(await evaluate("document.getElementById('efficiency-trend-cursor').max"),'6');
      await evaluate("document.getElementById('history-cursor').focus()");
      await key('Home');
      const cursorDates=()=>evaluate("['history-detail','efficiency-trend-detail'].map(id=>document.getElementById(id).dataset.date)");
      assert.deepEqual(await cursorDates(),Array(2).fill(fixture.sections.history.data.days.at(-7).date));
      await evaluate("document.getElementById('efficiency-trend-cursor').focus()");
      await key('End');
      assert.deepEqual(await cursorDates(),[endDay,endDay]);
      await click('#le-comparison-summary');
      await click('#le-accounts tbody tr:nth-child(2) button');
      assert.equal(await evaluate("document.querySelector('#history-account').value"),fixture.account);
      assert.equal(await evaluate("document.querySelector('#le-comparison').open"),true);
      await choose('efficiency-trend-metric','failures');
      assert.equal(await evaluate("document.querySelector('#efficiency-trend-value').textContent"),'20%');
      await click('#efficiency-trend-cursor');
      await key('End');
      await key('ArrowLeft');
      assert.equal(await evaluate("document.querySelector('#efficiency-trend-value').textContent"),'No reading');
      await choose('le-workload','single');
      assert.match(await evaluate("document.querySelector('#lab-efficiency-content').innerText"),/No recorded attempts/);
      await choose('history-account','');
      await choose('le-workload','gpu');
      await click('#history-3m');
      await click('#le-comparison-summary');
      await click('#le-requests-summary');
      assert.equal(await evaluate("document.getElementById('job-personal-101-main-submitted').dataset.seconds"),'2400');
      assert.equal(await evaluate("document.getElementById('job-personal-101-main-eligible').dataset.seconds"),'1200');
      assert.match(await evaluate("document.getElementById('job-cryosparc-201-main-eligible').textContent"),/not established/i);
      await click('#job-personal-101-main-toggle');
      assert.match(await evaluate("document.getElementById('jobs-personal').innerText"),/64.0 GiB RAM/);
      assert.equal(await evaluate("document.querySelector('#job-personal-100-main-fit,#job-cryosparc-201-main-fit')"),null,
        'Running and incomplete job requests cannot be checked as single-node requests');
      const savedRequests=()=>evaluate("Object.fromEntries(Object.entries(localStorage).filter(([k])=>k.startsWith('frce-fit-v1-')))");
      const savedRequest=await savedRequests();
      await click('#job-personal-101-main-fit');
      await until("document.activeElement.id==='fit-job' && document.querySelector('#plan-fit[aria-pressed=true]')");
      assert.match(await evaluate("document.getElementById('fit-job').textContent"),/job #101/);
      assert.deepEqual(await evaluate("['partition','model','gpus','cpus','memory'].map(k=>document.getElementById('fit-'+k).value)"),
        ['gpu','a100','2','4','64']);
      assert.match(await evaluate("document.getElementById('fit-nodes')?.textContent"),/balancefixture/);
      await screenshot('queued-job-fit');
      await evaluate("document.getElementById('fit-cpus').value='3';document.getElementById('fit-cpus').dispatchEvent(new Event('input'))");
      assert.deepEqual(await savedRequests(),savedRequest);
      await click('#fit-restore');
      assert.equal(await evaluate("document.getElementById('fit-job')"),null);
      await click('#job-personal-101-main-compare');
      await until("document.getElementById('queue-gpus')?.value==='2'");
      assert.deepEqual(await evaluate("['account','partition','model','gpus'].map(k=>document.getElementById('queue-'+k).value)"),['','gpu','a100','2']);
      assert.equal(await evaluate("document.activeElement.id"),'plan-queue');
      assert.equal(await number('queue-pending'),2);
      await click('#queue-reset');
      assert.match(await evaluate("location.search"),/planner=queue/);
      assert.equal(await number('queue-pending'),3);
      assert.equal(await evaluate("document.getElementById('queue-eligible-age').textContent"),'20m 0s');
      assert.equal(await evaluate("document.getElementById('queue-median').textContent"),'1m 0s');
      assert.equal(await evaluate("document.getElementById('queue-p90').textContent"),'5m 0s');
      assert.equal(await evaluate("document.querySelectorAll('#queue-table tbody tr').length"),2);
      await click('#queue-submission_waits');
      assert.equal(await evaluate("document.getElementById('queue-median').textContent"),'3m 0s');
      assert.equal(await choose('queue-gpus','4'),'4');
      assert.equal(await number('queue-pending'),1);
      assert.equal(await evaluate("document.getElementById('queue-median').textContent"),'7m 0s');
      assert.equal(await evaluate("document.querySelector('#queue-coverage').textContent.includes('1 of 1')"),true);
      assert.equal(await choose('queue-model','a100'),'a100');
      assert.equal(await choose('queue-partition','gpu'),'gpu');
      await showView('efficiency');
      assert.equal(await number('efficiency-completed'),5,'Exclude stale, former accounts');
      assert.match(await evaluate("document.getElementById('efficiency-cpu').innerText"),/25%/);
      assert.match(await evaluate("document.getElementById('efficiency-memory').innerText"),/50%/);
      assert.match(await evaluate("document.getElementById('efficiency-gpu').innerText"),/0 of 5/);
      assert.doesNotMatch(await evaluate("document.getElementById('efficiency-gpu').innerText"),/%/);
      assert.equal(await choose('efficiency-account',fixture.service_account),fixture.service_account);
      assert.equal(await number('efficiency-completed'),1);
      await click('#efficiency-history');
      assert.equal(await number('balance-limited'),0);
      await choose('efficiency-account','');
      assert.equal(await evaluate("document.querySelector('#balance-checked').textContent"),'5 of 5');
      assert.equal(await number('balance-limited'),4);
      assert.equal(await number('balance-high'),0);
      assert.match(await evaluate("document.querySelector('#balance-examples').textContent"),/251 GiB RAM/);
      await choose('balance-limit','1');
      assert.equal(await number('balance-high'),4);
      await click('#balance-more');
      assert.equal(await evaluate("document.querySelectorAll('.balance-pattern').length"),2);
      await click('#efficiency-live');
      assert.equal(await number('balance-full'),1);
      assert.match(await evaluate("document.querySelector('#balance-examples').textContent"),/balancefixture/);
      await click('#efficiency-history');
      computeFixture.own.rows[0]=priorJob;
      await showView('fit');
      await evaluate("(()=>{const e=document.getElementById('fit-preset'); e.value='large'; e.dispatchEvent(new Event('change'));})()");
      assert.deepEqual(await evaluate("['gpus','cpus','memory'].map(k=>document.getElementById('fit-'+k).value)"),['4','32','256']);
      await showView('availability');
      assert.equal(await evaluate("document.querySelectorAll('.gpu-cell').length"),168);
      assert.equal(await evaluate("document.querySelectorAll('.gpu-cell.heat-missing').length"),166);
      assert.match(await evaluate("document.getElementById('gpu-hour-0').getAttribute('aria-label')"),/0[.]0 available/);
      await evaluate("document.getElementById('gpu-hour-0').focus()");
      await key('ArrowRight');
      assert.equal(await evaluate("document.activeElement.id"),'gpu-hour-1');
      await evaluate("(()=>{const e=document.getElementById('gpu-history-model'); e.value='l40s'; e.dispatchEvent(new Event('change'));})()");
      assert.match(await evaluate("document.getElementById('gpu-coverage').textContent"),/^1 \/ 168/);
      for(const enabled of [true,false]) {
        await click('#sampling-enabled');
        await until(`!document.getElementById('sampling-enabled').disabled && document.getElementById('sampling-enabled').checked===${enabled}`);
      }
      assert.deepEqual(mockedSampling,[{enabled:true},{enabled:false}]);
      assert.equal(await evaluate("document.getElementById('gpu-history-model').value"),'l40s');
      await showView('runway');
      assert.equal(await evaluate("document.getElementById('runway-pool-1').dataset.state"),'growing');
      await showView('reports');
      assert.equal(await evaluate("document.querySelector('#report-failures').textContent"),'—','Legacy rolling totals cannot supply a month');
      for(const [index,reading] of [fixture.sections.history.data,...readings].entries()) {
        for(const day of reading.days) day.failures={};
        reading.days.at(-1).failures={TIMEOUT:index+1};
      }
      // Exercise a background update with the modal open.
      await evaluate("document.getElementById('refresh').click()");
      await until("document.getElementById('report-failures')?.textContent==='10'");
      const month=fixture.sections.history.data.end.slice(0,7);
      const gpuHours=fixture.sections.history.data.days.filter(day=>day.date.startsWith(month))
        .reduce((n,day)=>n+6*day.gpu_seconds/3600,0);
      assert.equal(await number('report-gpu'),gpuHours);
      assert.equal(await number('report-cpu'),2*gpuHours);
      assert.doesNotMatch(await evaluate("document.getElementById('report-compute').textContent"),/former1/i);
      assert.match(await evaluate("document.querySelector('#report-storage-accounts').textContent"),/former1/i);
      const previous=await evaluate("document.querySelector('#report-month').options[1].value");
      await choose('report-month',previous);
      assert.equal(await number('report-failures'),0);
      await showView('alerts');
      assert.equal(await evaluate("document.querySelectorAll('#alert-rules input:checked').length"),0);
      await evaluate("document.getElementById('alert-pool').focus()");
      await key(' ','Space');
      await evaluate("const p=document.getElementById('alert-percent'); p.value='50';p.dispatchEvent(new Event('input',{bubbles:true}))");
      await click('#alert-save');
      await until("document.querySelectorAll('#alert-events li').length===1");
      assert.match(await evaluate("document.querySelector('#open-alerts').textContent"),/Pool 1/);
      await showView('reports');
      assert.equal(await evaluate("document.querySelector('#report-month').value"),previous);
      await choose('report-month',month);
      // Capture the actual Blob and link without saving a report in the user's Downloads folder.
      const download=await evaluate(`(async()=>{
        const original=URL.createObjectURL, click=HTMLAnchorElement.prototype.click;
        let blob,filename;
        try {
          URL.createObjectURL=value=>{blob=value;return original.call(URL,value)};
          HTMLAnchorElement.prototype.click=function(){filename=this.download};
          document.getElementById('report-download').click();
          return {filename,content:await blob.text()};
        } finally {URL.createObjectURL=original;HTMLAnchorElement.prototype.click=click}
      })()`);
      assert.equal(download.filename,`frce-lab-${month}.csv`);
      assert.match(download.content,/compute_total/);
      assert.doesNotMatch(download.content,/\/mnt\/|\/home\/|Demo1 running|onerror/);
      // Emulate the print lifecycle without opening a system dialog.
      await send('Emulation.setEmulatedMedia',{media:'print'});
      try {
        assert.deepEqual(await evaluate(`(()=>{
          const saved=window.print;
          let contents;
          try {
            window.print=()=>{contents=['main','.masthead','#tool-dialog','#report-body','#report-compute','#report-storage','#report-individual']
              .map(selector=>!!document.querySelector(selector)?.getClientRects().length)};
            document.getElementById('report-print').click();
            window.dispatchEvent(new Event('afterprint'));
            return [...contents,!!document.querySelector('#reports #report-body')];
          } finally { window.print=saved; }
        })()`),[false,false,false,true,true,true,false,true],'Print only the report, then restore the dialog');
      } finally {await send('Emulation.setEmulatedMedia',{media:'screen'});}
      await closeTool();
      assert.equal(await evaluate('document.activeElement.id'),'plan-reports');
      await click('#open-alerts');
      await until("document.querySelector('#tool-dialog[open] #alerts')");
      assert.equal(await evaluate("document.getElementById('alert-count').textContent"),'1');
      await click('#alert-clear');
      await until("!document.getElementById('open-alerts')");
      await click('#alert-save');
      await until("document.getElementById('alert-feedback').textContent==='Rules saved.'");
      assert.equal(await evaluate("document.querySelectorAll('#alert-events li').length"),0,'Clearing the inbox never resets the active condition');
      await click('#alert-off');
      await until("!document.getElementById('alert-pool').checked");
      for(const width of [320,768,1024,1440]) {
        await viewport(width,900);
        for(const view of ['availability','runway','failures','queue','efficiency','alerts','reports','fit']) {
          await showView(view);
          assert.equal(await evaluate("document.documentElement.scrollWidth<=innerWidth && document.getElementById('planner-panel').scrollWidth<=document.getElementById('planner-panel').clientWidth"),true,
            `Planner ${view} overflow at ${width}px`);
        }
      }
      assert.equal(await evaluate("document.getElementById('fit-preset').value"),'large');
      const nodes=fixture.sections.compute.data.checks.nodes;
      nodes.state='error';
      fixture.sections.planning.collection_state='error';
      fixture.sections.beegfs.data.checks.storage_targets.state='error';
      await click('#refresh');
      await until("/cached/i.test(document.getElementById('fit-stamp').textContent)");
      await showView('runway');
      assert.equal(await evaluate("document.getElementById('runway-pool-1').dataset.state"),'cached');
      await showView('failures');
      assert.equal(await number('failures-total'),17);
      await showView('queue');
      assert.match(await evaluate("document.getElementById('queue-stamp').textContent"),/cached/i);
      assert.equal(await evaluate("document.getElementById('queue-gpus').value"),'4');
      assert.equal(await evaluate("document.getElementById('queue-median').textContent"),'7m 0s');
      await showView('efficiency');
      assert.match(await evaluate("document.getElementById('balance-stamp').textContent"),/cached/i);
      assert.equal(await number('balance-limited'),4);
      await click('#efficiency-all');
      await choose('efficiency-account',fixture.service_account);
      assert.match(await evaluate("document.getElementById('efficiency-stamp').textContent"),/cached/i);
      assert.equal(await number('efficiency-completed'),1);
      fixture.sections.planning.collection_state='ok';
      nodes.state='ok';
      fixture.sections.beegfs.data.checks.storage_targets.state='ok';
      await showView('fit');
    }
    // The cluster queue is synthetic, aggregated, and independent of lab selection.
    {
      const cluster={other_records:0,rows:[
        {user:'demo1',partition:'norm',running:2,pending:1,cpus:32,gpus:0,models:{},pending_cpus:4,pending_gpus:0},
        {user:'demo1',partition:'gpu',running:1,pending:1,cpus:8,gpus:2,models:{l40s:2},pending_cpus:16,pending_gpus:4},
        {user:'queue_b',partition:'gpu',running:3,pending:2,cpus:24,gpus:4,models:{a100:4},pending_cpus:8,pending_gpus:1},
        {user:'queue_c',partition:'norm',running:1,pending:0,cpus:96,gpus:0,models:{},pending_cpus:0,pending_gpus:0}
      ]};
      const freshCluster=()=>({state:'ok',last_success_at:new Date().toISOString(),last_attempt_at:new Date().toISOString(),error:null});
      fixture.sections.compute.data.cluster=cluster;
      fixture.sections.compute.data.checks.cluster_users=freshCluster();
      const clusterTotals=()=>evaluate("['cpus','gpus','running','pending','pending-gpus'].map(key=>{const text=document.getElementById('cluster-'+key)?.textContent || '';const value=text.replaceAll(',','').match(/[0-9]+/);return value ? Number(value[0]) : null;})");
      const clusterUsers=()=>evaluate("Array.from(document.querySelectorAll('#cluster-users tbody tr')).map(row=>row.cells[0].textContent.trim().split(/\\s+/)[0])");
      const searchCluster=async value=>{
        await evaluate(`(()=>{const input=document.getElementById('cluster-search');input.value=${JSON.stringify(value)};input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      };
      const clusterPartition=async value=>{
        await evaluate(`(()=>{const select=document.getElementById('cluster-partition');select.value=${JSON.stringify(value)};select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        assert.equal(await evaluate("document.getElementById('cluster-partition').value"),value);
      };
      await click('#refresh');
      await until("document.querySelectorAll('#cluster-users tbody tr').length===3");
      assert.equal(await evaluate("document.querySelectorAll('main > .panel:is(#accounts-panel,#lab-panel,#cluster-panel)').length"),1);
      assert.equal(await evaluate("document.querySelectorAll('#accounts-panel [role=tabpanel]').length"),2);
      const accountViews=()=>evaluate("['lab-panel','cluster-panel','lab-controls','cluster-controls'].map(id=>!!document.getElementById(id).getClientRects().length)");
      const shares=()=>evaluate("Array.from(document.querySelectorAll('.account-metric strong'),n=>n.textContent)");
      assert.deepEqual(await accountViews(),[true,false,true,false]);
      assert.deepEqual(await shares(),['33.3%','25%','42.9%'],'All-partition shares must come from the same cluster report');
      await selectLab('member-demo2');
      assert.deepEqual(await shares(),['0%','0%','0%'],'An idle member has a measured zero share');
      await selectLab('all');
      await evaluate("document.getElementById('accounts-lab').focus()");
      await key('ArrowRight');
      assert.deepEqual(await accountViews(),[false,true,false,true]);
      assert.equal(await evaluate("document.activeElement.id"),'accounts-cluster');
      assert.equal(await evaluate("document.getElementById('accounts-cluster').getAttribute('aria-selected')"),'true');
      assert.equal(await evaluate("location.hash"),'#cluster-panel');
      assert.equal(await evaluate("document.getElementById('cluster-partition').value"),'all');
      assert.deepEqual(await clusterTotals(),[160,6,7,4,5]);
      assert.deepEqual((await clusterUsers()).sort(),['demo1','queue_b','queue_c'],'A user in two partitions appears once');
      const mergedUser=await evaluate("Array.from(document.getElementById('cluster-user-demo1').closest('tr').cells,cell=>cell.textContent)");
      assert.equal(mergedUser[2],'40','Per-user CPU allocation includes both selected partitions');
      assert.equal(mergedUser[1],'2','Per-user GPU allocation remains visible');
      await evaluate("document.getElementById('cluster-user-demo1').focus()");
      await key('Enter');
      await until("document.getElementById('cluster-user-demo1').getAttribute('aria-pressed')==='true'");
      assert.match(await evaluate("document.getElementById('cluster-detail').innerText"),/demo1.*40 CPUs.*2 × L40S/);
      assert.equal(await evaluate("document.querySelectorAll('#cluster-panel .cluster-piece.matched').length>=1"),true);
      await key('Enter');
      const filterUsers=async value=>{
        await evaluate(`(()=>{const select=document.getElementById('cluster-filter');select.value=${JSON.stringify(value)};select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      };
      await filterUsers('scope:lab');
      assert.deepEqual(await clusterUsers(),['demo1'],'The lab filter uses current roster membership');
      assert.deepEqual(await clusterTotals(),[160,6,7,4,5]);
      await filterUsers('l40s');
      assert.deepEqual(await clusterUsers(),['demo1']);
      assert.deepEqual(await clusterTotals(),[160,6,7,4,5]);
      await filterUsers('all');
      await clusterPartition('default');
      assert.deepEqual(await clusterTotals(),[160,6,7,4,5],'Original script partitions count both queues');
      await clusterPartition('all');
      await click('#cluster-sort-cpus');
      assert.deepEqual(await clusterUsers(),['queue_c','demo1','queue_b']);
      assert.deepEqual(await clusterTotals(),[160,6,7,4,5],'Sorting does not change queue totals');
      await searchCluster('queue_b');
      assert.deepEqual(await clusterUsers(),['queue_b']);
      assert.deepEqual(await clusterTotals(),[160,6,7,4,5],'Searching filters rows without changing partition totals');
      await searchCluster('no_matching_queue_user');
      assert.equal((await clusterUsers()).length,0);
      assert.deepEqual(await clusterTotals(),[160,6,7,4,5]);
      await searchCluster('');
      await clusterPartition('norm');
      assert.deepEqual(await clusterTotals(),[128,0,3,1,0]);
      assert.deepEqual(await clusterUsers(),['queue_c','demo1']);
      await clusterPartition('gpu');
      assert.deepEqual(await clusterTotals(),[32,6,4,3,5]);
      assert.deepEqual(await clusterUsers(),['queue_b','demo1']);
      await searchCluster('queue_b');
      await click('#accounts-lab');
      await selectLab('member-demo1');
      await selectLab('7d');
      assert.deepEqual(await shares(),['33.3%','25%','42.9%'],'A cluster search or partition must not change the lab comparison');
      await click('#accounts-cluster');
      assert.equal(await evaluate("document.getElementById('cluster-partition').value"),'gpu');
      assert.equal(await evaluate("document.getElementById('cluster-search').value"),'queue_b');
      assert.deepEqual(await clusterUsers(),['queue_b'],'Lab member filtering must not filter the cluster queue');
      assert.deepEqual(await clusterTotals(),[32,6,4,3,5],'Lab summary range and member selection do not change cluster totals');
      await click('#accounts-lab');
      assert.equal(await evaluate("document.getElementById('lab-member-demo1').getAttribute('aria-pressed')"),'true');
      assert.equal(await evaluate("document.getElementById('lab-7d').getAttribute('aria-pressed')"),'true');
      await selectLab('all');
      await selectLab('3m');
      await click('#accounts-cluster');
      await searchCluster('');
      await clusterPartition('all');
      const clusterText=await evaluate("document.getElementById('cluster-panel').textContent");
      for(const privateText of [unsafeJobName,'Demo1 running fixture','Demo1 pending fixture','CryoSPARC refinement',rootPath,'/home/fixture']) {
        assert(!clusterText.includes(privateText),'Cluster aggregates must not expose lab job details: '+privateText);
      }

      const clusterOld=new Date(Date.now()-3600000).toISOString();
      fixture.sections.compute.collection_state='partial';
      fixture.sections.compute.data.checks.cluster_users={state:'error',last_success_at:clusterOld,last_attempt_at:new Date().toISOString(),error:'Fixture: cluster queue refresh failed'};
      await click('#refresh');
      await until("/cached/i.test(document.getElementById('cluster-stamp').textContent)");
      assert.deepEqual(await accountViews(),[false,true,false,true],'Refresh preserves the active scope');
      assert.match(await evaluate("document.getElementById('account-share').textContent"),/cached/i);
      assert.deepEqual(await clusterTotals(),[160,6,7,4,5],'Failed refresh retains prior cluster allocations');
      assert.equal((await clusterUsers()).length,3);
      fixture.sections.compute.data.cluster=null;
      fixture.sections.compute.data.checks.cluster_users.last_success_at=null;
      await click('#refresh');
      await until("/unavailable|not checked|no.*reading/i.test(document.getElementById('cluster-panel').textContent) && document.querySelectorAll('#cluster-users tbody tr').length===0");
      assert.deepEqual(await clusterTotals(),[null,null,null,null,null],'An unavailable queue is unknown, not an empty queue');
      assert.deepEqual(await shares(),[],'Missing cluster data cannot produce zero shares');
      fixture.sections.compute.collection_state='ok';
      fixture.sections.compute.data.cluster=cluster;
      fixture.sections.compute.data.checks.cluster_users=freshCluster();
      await click('#refresh');
      await until("document.querySelectorAll('#cluster-users tbody tr').length===3 && !/cached/i.test(document.getElementById('cluster-stamp').textContent)");
      assert.deepEqual(await clusterTotals(),[160,6,7,4,5]);
      await viewport(320,900);
      assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true,'Cluster queue overflows at 320px');
      for(const [mode,columns] of [['jobs',3],['requests',3],['allocations',4]]) {
        await click('#cluster-columns-'+mode);
        assert.equal(await evaluate("Array.from(document.querySelector('#cluster-users tbody tr').cells).filter(cell=>cell.clientWidth).length"),columns);
        assert.equal(await evaluate("document.getElementById('cluster-users').scrollWidth<=document.getElementById('cluster-users').clientWidth"),true,
          'Mobile cluster columns should fit in '+mode);
      }
      await click('#accounts-lab');
      await viewport(1440,900);
    }
    fixture=freshFixture(baseline);
    await send('Page.reload');
    await until(`document.getElementById('jobs-personal')?.innerText.includes(${JSON.stringify(unsafeJobName)})`);
    await until("document.querySelector('#project-content .folder-link')");
    assert.equal(await evaluate("document.getElementById('jobs-member-demo1')"),null,'Restoring the owner-only fixture removes lab member details');
  }
  await storageTab('accounts');
  assert.match(await evaluate("document.querySelector('#usage-accounts').innerText"),/3.0 TiB[\s\S]*2 of 3[\s\S]*\+1.0 GiB[\s\S]*CryoSPARC[\s\S]*—/);
  await storageTab('folders');
  assert.match(await evaluate("document.querySelector('#project-content').innerText"),/Partial[\s\S]*1.0 GiB/);
  assert.equal(await evaluate("document.querySelector('#project-content').innerText.includes('+1.0 GiB')"),false);
  assert.equal(await evaluate("document.querySelector('#project-content .folder-link').textContent"),'projects/alpha/J1');
  assert.equal(await evaluate("document.querySelector('#project-content .usage-totals strong').textContent"),'3.0 TiB');
  assert.match(await evaluate("document.querySelector('#project-content').innerText"),/7-day net/);
  await click('#project-next');
  await until("document.querySelector('#project-content .folder-link')?.textContent.endsWith('/J6')");
  await click('#project-level-1');
  await until("document.querySelector('#project-content .folder-link')?.textContent==='projects'");
  await click('#project-level-2');
  await until("document.querySelector('#project-content .folder-link')?.textContent==='projects/alpha'");
  assert.equal(requests.some(r=>r.url.endsWith('/api/folders/scan')),false);
  assert.equal(await evaluate("document.querySelector('#usage-accounts .usage-totals strong').textContent"),'3.0 TiB');
  await storageTab('accounts');
  await click('#usage-scopes summary');
  await until("document.querySelector('#usage-scopes').open");
  assert.match(await evaluate("document.querySelector('#account-owner-reconciliation').textContent"),
    /Mapped to reported owners 1.0 TiB.*other owners 1.0 TiB.*owner unknown 1.0 TiB.*subset.*saved path data/);
  assert.deepEqual(await evaluate("[...document.querySelectorAll('#usage-accounts .usage-share')].map(s=>s.textContent)"),
    ['66.7%','33.3%'],'Only reported accounts contribute to the subtotal');
  await evaluate("location.hash='#storage-accounts'");
  await send('Page.reload');
  await until("document.querySelector('#usage-accounts tbody tr') && !document.querySelector('#storage-accounts').hidden && document.querySelector('#storage-panel').getBoundingClientRect().top<innerHeight");
  await storageTab('folders');
  await click('#project-level-2');
  await until("document.querySelector('#project-content .folder-link')?.textContent==='projects/alpha'");
  await click('#project-content .folder-link');
  await until("document.querySelector('.folder-full-path').textContent==='/mnt/beegfs/example/projects/alpha'");
  await until(folderViewVisible);
  assert.equal(scanRequested(),false,'Selecting a project from the account view must only read saved data');
  await until("document.querySelectorAll('.sunburst-sector').length>0");
  assert.equal(await evaluate("[...document.querySelectorAll('.sunburst-sector')].every(node=>node.dataset.level==='3')"),true,
    'A level-two selection may display only level-three arcs');
  await send('DOM.enable');
  const {root:levelDomRoot}=await send('DOM.getDocument');
  const {nodeId:levelJobNode}=await send('DOM.querySelector',{nodeId:levelDomRoot.nodeId,
    selector:'path[data-folder-path="/mnt/beegfs/example/projects/alpha/J1"]'});
  assert(levelJobNode,'The terminal job sector must remain keyboard selectable');
  await send('DOM.focus',{nodeId:levelJobNode});
  await key('Enter');
  await until("document.querySelector('#folder-level-summary') && document.querySelector('.folder-full-path').textContent==='/mnt/beegfs/example/projects/alpha/J1'");
  assert.equal(await evaluate("document.querySelectorAll('.sunburst-sector').length"),0,'Level three must not display deeper or synthetic arcs');
  assert.equal(await evaluate("document.querySelector('#folder-level-summary').textContent.includes('35.0 TiB')"),true);
  await click('#folder-up');
  await until("document.querySelector('.folder-full-path').textContent==='/mnt/beegfs/example/projects/alpha' && document.querySelector('.sunburst-sector')");
  assert.equal(await evaluate("[...document.querySelectorAll('.sunburst-sector')].every(node=>node.dataset.level==='3')"),true);
  await click('#folders-content button.folder-link[title="/mnt/beegfs/example/projects/alpha/J1"]');
  await until("document.querySelector('#folder-level-summary')");
  assert.equal(await evaluate("document.querySelectorAll('.sunburst-sector').length"),0,'Clicking a terminal table row must respect the same cap');
  await click('.folder-breadcrumbs button:nth-of-type(2)');
  await until("document.querySelector('.folder-full-path').textContent==='/mnt/beegfs/example'");
  assert.equal(await evaluate("[...document.querySelectorAll('.sunburst-sector')].every(node=>Number(node.dataset.level)>=1 && Number(node.dataset.level)<=3)"),true);
  assert.equal(await evaluate("document.querySelector('#folders-content').textContent.includes('−1.0 TiB')"),true);
  // Fetch interception is enabled above: this button must never reach a real scan endpoint.
  assert.equal(mockedLevelRequests.length,0,'Three-level collection must not start automatically');
  previewStage=1;
  await click('#folder-levels');
  for(let i=0;i<40 && !mockedLevelRequests.length;i++) await delay(50);
  assert.equal(mockedLevelRequests.length,1,'The manual button must issue one intercepted three-level request');
  const levelRequest=mockedLevelRequests[0];
  assert.equal(new URL(levelRequest.url).pathname,'/api/folders/levels');
  assert.equal(levelRequest.method,'POST');
  assert.equal(Object.entries(levelRequest.headers).find(([name])=>name.toLowerCase()==='x-dashboard-token')?.[1],
    'browser-fixture-token','The intercepted action must use the mocked local session');
  {
    const depth="Math.max(...[...document.querySelectorAll('.sunburst-sector')].map(p=>Number(p.dataset.level)))";
    await until("document.querySelector('.sunburst-center-hint')?.textContent==='mapped so far'",5000);
    assert.equal(await evaluate(depth),1);
    assert.equal(await evaluate("document.querySelector('#folder-cancel').textContent"),'Stop 3-level scan');
    assert.doesNotMatch(await evaluate("document.querySelector('#folder-progress').textContent"),/false|undefined/);
    assert.match(await evaluate("document.querySelector('#folders-stamp').textContent"),/Saved map/);
    assert.match(await evaluate("document.getElementById('table-pool-1-folders').textContent"),/Pending/);
    assert.match(await evaluate("document.getElementById('table-pool-1-folders').textContent"),/6 folders pending/);
    assert.equal(await evaluate("document.querySelector('[data-folder-path$=\"/waiting\"]')===null"),true);
    assert.equal(await evaluate("document.querySelector('#table-pool-1-folders thead').innerText.includes('7-day')"),false);
    const sector='path[data-folder-path="/mnt/beegfs/example/projects"]';
    const color=await evaluate('document.querySelector('+JSON.stringify(sector)+').getAttribute("class")');
    const {root:previewDoc}=await send('DOM.getDocument');
    const {nodeId}=await send('DOM.querySelector',{nodeId:previewDoc.nodeId,selector:sector});
    await send('DOM.focus',{nodeId});
    previewStage=2;
    await until(depth+'===2',6000);
    assert.equal(await evaluate('document.activeElement.getAttribute("data-folder-path")'),rootPath+'/projects');
    assert.equal(await evaluate('document.activeElement.getAttribute("class")'),color);
    assert.equal(await evaluate("document.querySelector('.sunburst-center-value').textContent"),'193.0 TiB');
    previewStage=3;
    await until(depth+'===3',6000);
    assert.equal(await evaluate("document.querySelector('#project-content .usage-totals strong').textContent"),'3.0 TiB');
    for(const width of [320,768,1440]) {
      await viewport(width,900);
      assert(await evaluate('document.documentElement.scrollWidth<=innerWidth'),'Progressive map overflow at '+width);
    }
    await screenshot('folders-live-preview');
    await click('#folder-rank');
    await key('Escape');
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',text:'a',windowsVirtualKeyCode:65});
    await send('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65});
    await until("document.querySelector('#folder-show-preview') && !document.querySelector('#folder-preview')");
    await click('#folder-show-preview');
    await until("document.querySelector('#folder-preview') && document.querySelector('#folder-rank')?.value==='usage'");
    await click('button[title="/mnt/beegfs/example/projects"]');
    await until("document.querySelector('.folder-full-path')?.textContent==='/mnt/beegfs/example/projects'");
    previewStage=4;
    await until("document.querySelector('#folder-progress').textContent.includes('400 folders')",6000);
    assert.equal(await evaluate("document.querySelector('.folder-full-path').textContent"),rootPath+'/projects');
    await click('#folder-up');
    await until("document.querySelector('.folder-full-path')?.textContent==='/mnt/beegfs/example'");
    previewStage=0;
    await click('#folder-cancel');
    await until("!document.querySelector('#folder-levels').disabled && !document.querySelector('#folder-preview')");
    assert.equal(mockedLevelRequests.length,1);
    assert.equal(mockedBackgroundRequests.length,0);
    assert(requests.some(r=>r.url.endsWith('/api/folders/cancel') && r.method==='POST'));
  }
  {
    assert.equal(mockedRecentRequests.length,0);
    await click('#folder-recent');
    await until("document.querySelector('#folder-preview') && document.querySelector('#folder-highlights')");
    assert.equal(mockedRecentRequests.length,1);
    const request=mockedRecentRequests[0];
    assert.equal(request.method,'POST');
    assert.deepEqual(JSON.parse(request.postData),{force:true});
    assert.equal(Object.entries(request.headers).find(([name])=>name.toLowerCase()==='x-dashboard-token')?.[1],'browser-fixture-token');
    assert.equal(await evaluate("document.querySelector('#folder-cancel').textContent"),'Stop recent scan');
    assert(await evaluate("['folder-recent','folder-scan','folder-full','folder-levels','folder-background'].every(id=>document.getElementById(id).disabled)"));
    assert.match(await evaluate("document.querySelector('#folder-highlights').innerText"),/projects\/alpha\/J1/);
    await click('#folder-cancel');
    await until("!document.querySelector('#folder-recent').disabled && !document.querySelector('#folder-highlights')");
    assert.equal(mockedBackgroundRequests.length,0);
    await click('#folder-recent');
    await until("document.querySelector('#folder-preview') && document.querySelector('#folder-highlights')");
    assert.equal(mockedRecentRequests.length,2);
    previewStage=0;
    await until("!document.querySelector('#folder-recent').disabled && document.querySelector('#folder-measurement')?.textContent.includes('Recent scan')",6500);
    assert.match(await evaluate("document.querySelector('#folder-measurement').textContent"),/15.0 TiB verified.*87.0 TiB from saved/);
    await until("document.querySelector('#project-content .usage-totals strong')?.textContent===document.querySelector('.sunburst-center-value')?.textContent");
    assert.doesNotMatch(await evaluate("document.querySelector('#folder-results').innerText"),/Deeper folders were skipped|undefined/);
    for(const width of [320,768,1440]) {
      await viewport(width,950);
      assert(await evaluate('document.documentElement.scrollWidth<=innerWidth'),'Recent map overflow at '+width);
    }
    await screenshot('folders-recent');
    await click('#folder-highlights button');
    await until("document.querySelector('#folder-level-summary') && !document.querySelector('#folder-highlights')");
    assert.equal(await evaluate("document.querySelector('.folder-full-path').textContent"),rootPath+'/projects/alpha/J1');
    recentFixture=false;
    await click('.folder-breadcrumbs button:nth-of-type(2)');
    await until("document.querySelector('.folder-full-path')?.textContent==='/mnt/beegfs/example'");
    assert.equal(mockedLevelRequests.length,1);
    assert.equal(mockedBackgroundRequests.length,0);
  }
  projectFixture.baseline_at=new Date(folderFixtureTime-7*86400000).toISOString();
  projectFixture.rows[0].delta='536870912';
  await click('#refresh');
  await until("document.querySelector('#project-content').innerText.includes('+512.0 MiB')");
  assert.match(await evaluate("document.querySelector('#project-content').innerText"),/7-day net/);
  await send('DOM.enable');
  const {root:domRoot}=await send('DOM.getDocument');
  const {nodeId:projectNode}=await send('DOM.querySelector',{nodeId:domRoot.nodeId,selector:'path[data-folder-path="/mnt/beegfs/example/projects"]'});
  await send('DOM.focus',{nodeId:projectNode});
  await key('Enter');
  await until("document.querySelector('.folder-full-path').textContent==='/mnt/beegfs/example/projects'");
  assert.equal(await evaluate("document.querySelector('#table-pool-1-folders').textContent.includes('alpha')"),true);
  await click('#folder-up');
  await until("document.querySelector('.folder-full-path').textContent==='/mnt/beegfs/example'");
  holdNextFolderRead=true;
  await click('.folder-breadcrumbs button:nth-of-type(2)');
  for(let i=0;i<40 && !heldFolderResponse;i++) await delay(50);
  assert(heldFolderResponse,'An in-flight folder read is held for the ordering regression');
  await click('#folder-rank');
  await key('Escape');
  await send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',text:'a',windowsVirtualKeyCode:65});
  await send('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65});
  assert.equal(await evaluate("document.querySelector('#folder-rank').value"),'changes');
  await send('Fetch.fulfillRequest',{requestId:heldFolderResponse.requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:'application/json'}],body:Buffer.from(JSON.stringify(heldFolderResponse.body)).toString('base64')});
  heldFolderResponse=null;
  await until("document.querySelector('#table-pool-1-folders tbody tr button')?.textContent.startsWith('analysis')");
  assert.equal(await evaluate("document.querySelector('#table-pool-1-folders thead').textContent.includes('Previous')"),true);
  folderEstimatedFixture=true;
  await click('.folder-breadcrumbs button:nth-of-type(2)');
  await until("document.querySelector('#folder-measurement')?.textContent.includes('480')");
  assert.equal(await evaluate("document.querySelector('.sunburst-center-hint').textContent.includes('estimate')"),true);
  assert.equal(await evaluate("document.querySelector('#table-pool-1-folders thead').textContent.includes('Estimated 7-day change')"),true);
  assert.equal(await evaluate("document.querySelector('#folder-dates-baseline').textContent.includes('Earliest full check')"),true);
  assert.equal(await evaluate("document.querySelector('#folder-dates-current').textContent.includes('Earliest metadata check')"),true);
  await click('#folder-full');
  await delay(150);
  assert(requests.some(r=>r.url.endsWith('/api/folders/scan') && r.method==='POST' && JSON.parse(r.postData || '{}').full===true),'Full verification must be explicitly requested');
  folderRunningFixture=true;
  await click('.folder-breadcrumbs button:nth-of-type(2)');
  await until("document.querySelector('#folder-full').disabled && document.querySelector('#folder-progress-bar').value===12");
  assert.equal(await evaluate("document.querySelector('#folder-progress').textContent.includes('480 reused')"),true);
  await screenshot('folders-sunburst-fixture',true);
  for(const width of [320,768,1024,1440]) {
    await viewport(width,900);
    assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'),true,`Folder map overflow at ${width}`);
  }
  await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:'dark'}]});
  await screenshot('folders-dark-fixture',true);
  await send('Emulation.setEmulatedMedia',{features:[]});
  folderRunningFixture=false;
  folderResumeFixture='waiting';
  await click('.folder-breadcrumbs button:nth-of-type(2)');
  await until("document.querySelector('#folder-progress').textContent.includes('Paused at the two-hour limit')");
  assert.equal(await evaluate("document.querySelector('#folder-scan').textContent"),'Resume deep scan');
  const folderPosts=()=>requests.filter(r=>r.url.endsWith('/api/folders/scan') && r.method==='POST');
  const beforeContinuation=folderPosts().length;
  await evaluate("document.dispatchEvent(new Event('visibilitychange'))");
  await delay(200);
  assert.equal(folderPosts().length,beforeContinuation,'A timeout must wait for a manual request');
  await screenshot('folders-paused-fixture',true);
  assert.equal(await evaluate("document.querySelector('#folder-daily')"),null);
  folderResumeFixture='ready';
  await send('Page.reload');
  await until("document.querySelector('#folder-scan')?.textContent==='Resume deep scan'");
  await click('#refresh');
  await delay(300);
  assert.equal(folderPosts().length,beforeContinuation,'Reload and refresh must leave the deep scan paused');
  await click('#folder-scan');
  await until("document.querySelector('#folder-full').disabled && !document.querySelector('#folder-cancel').hidden && !document.querySelector('#folder-cancel').disabled");
  assert.equal(folderPosts().length,beforeContinuation+1);
  assert.equal(JSON.parse(folderPosts().at(-1).postData).force,true,'Only manual resume requests a scan');
  folderRunningFixture=false;folderResumeFixture='ready';
  await click('#folder-cancel');
  await until("document.querySelector('#folder-progress').textContent.includes('Deep scan paused')");
  assert.equal(folderPosts().length,beforeContinuation+1,'Cancellation must stop continuation');
  folderResumeFixture=null;
  // All background actions remain under the Fetch interceptor installed above.
  {
    const deepBefore=folderPosts().length, levelsBefore=mockedLevelRequests.length;
    const backgroundPayloads=()=>mockedBackgroundRequests.map(request=>JSON.parse(request.postData));
    const continueCount=()=>backgroundPayloads().filter(payload=>payload.continue).length;
    const triggerTick=()=>evaluate("document.dispatchEvent(new Event('visibilitychange'))");
    const releaseSessions=async()=>{
      holdSessionReads=false;
      for(const held of heldSessionResponses.splice(0)) await send('Fetch.fulfillRequest',{
        requestId:held.requestId,responseCode:200,responseHeaders:[{name:'Content-Type',value:'application/json'}],
        body:Buffer.from(JSON.stringify(held.body)).toString('base64')});
    };
    assert.equal(mockedBackgroundRequests.length,0,'Manual deep controls must never opt into background updates');
    await click('#folder-background');
    await until("document.querySelector('#folder-background').checked && !document.querySelector('#folder-background').disabled && document.querySelector('#folder-cancel').textContent==='Stop background updates'");
    assert.deepEqual(backgroundPayloads().at(-1),{enabled:true});
    assert.equal(await evaluate("['folder-recent','folder-levels','folder-scan','folder-full'].every(id=>document.getElementById(id).disabled)"),true);
    projectFixture.refresh={mode:'background',verified_bytes:'1099511627776',cached_bytes:'2199023255552',
      cached_from:new Date(folderFixtureTime-7*86400000).toISOString(),cached_until:new Date(folderFixtureTime).toISOString(),check_gaps:2};
    await click('#refresh');
    await until("document.querySelector('#project-content').textContent.includes('Background estimate')");
    assert.match(await evaluate("document.querySelector('#folder-measurement').textContent"),/1.0 TiB verified.*2.0 TiB from saved readings.*2 check gaps/);
    assert.match(await evaluate("document.querySelector('#project-content').textContent"),/1.0 TiB verified.*2.0 TiB from saved readings.*2 check gaps/);
    backgroundErrorFixture='Fixture: priority check unavailable';
    await triggerTick();
    await until("document.querySelector('#folder-progress').textContent.includes('Background update failed. Fixture: priority check unavailable')");
    await delay(200);
    assert.equal(continueCount(),0,'A waiting background batch must respect next_at');
    backgroundErrorFixture=null;
    await click('#folder-cancel');
    await until("!document.querySelector('#folder-background').checked && !document.querySelector('#folder-levels').disabled");
    assert.deepEqual(backgroundPayloads().at(-1),{enabled:false},'Stop while waiting must revoke opt-in');

    await click('#folder-background');
    await until("document.querySelector('#folder-background').checked && !document.querySelector('#folder-background').disabled");
    backgroundFixture.next_at=new Date(Date.now()-1000).toISOString();
    await triggerTick();
    await until("document.querySelector('#folder-progress-bar')?.value===12 && document.querySelector('#folder-progress').textContent.includes('7 folders checked this batch')");
    assert.equal(continueCount(),1);
    assert.deepEqual(backgroundPayloads().at(-1),{continue:true});
    assert.equal(await evaluate("document.querySelector('#folder-progress-bar').max"),24);
    assert(!/two.hour/i.test(await evaluate("document.querySelector('#folder-progress').textContent")));
    await triggerTick();
    await delay(200);
    assert.equal(continueCount(),1,'A running background batch cannot be started twice');
    await click('#folder-cancel');
    await until("!document.querySelector('#folder-background').checked && !document.querySelector('#folder-levels').disabled");
    assert.deepEqual(backgroundPayloads().at(-1),{enabled:false},'Stop while running must revoke opt-in');

    // A tab can become hidden while its first session token is still loading.
    backgroundFixture={enabled:true,next_at:new Date(Date.now()-1000).toISOString()};
    folderRunningFixture=false;holdSessionReads=true;
    const beforeHidden=continueCount();
    await send('Page.reload');
    await until("document.querySelector('#folder-background')?.checked");
    for(let i=0;i<40 && heldSessionResponses.length<2;i++) await delay(50);
    assert(heldSessionResponses.length>=2,'Hold both dashboard and folder authentication reads');
    const {targetId:hiddenTarget}=await send('Target.createTarget',{url:'about:blank',background:false},null);
    try {
      await send('Target.activateTarget',{targetId:hiddenTarget},null);
      await until('document.hidden');
      await releaseSessions();
      await delay(250);
      assert.equal(continueCount(),beforeHidden,'Authentication completion in a hidden tab must not start a batch');
      await send('Target.activateTarget',{targetId},null);
      await until('!document.hidden');
      await until("document.querySelector('#folder-progress').textContent.includes('7 folders checked this batch')");
      assert.equal(continueCount(),beforeHidden+1,'Persisted opt-in may continue when visible and due');
    } finally {await send('Target.closeTarget',{targetId:hiddenTarget},null);}
    await click('#folder-cancel');
    await until("!document.querySelector('#folder-background').checked && !document.querySelector('#folder-levels').disabled");

    // Stop takes effect locally before a pending continuation obtains auth.
    backgroundFixture={enabled:true,next_at:new Date(Date.now()-1000).toISOString()};
    folderRunningFixture=false;holdSessionReads=true;
    const beforeStop=continueCount();
    await send('Page.reload');
    await until("document.querySelector('#folder-background')?.checked");
    for(let i=0;i<40 && heldSessionResponses.length<2;i++) await delay(50);
    await click('#folder-cancel');
    for(let i=0;i<40 && heldSessionResponses.length<3;i++) await delay(50);
    assert(heldSessionResponses.length>=3,'Stop also waits for its intercepted session token');
    await releaseSessions();
    await until("!document.querySelector('#folder-background').checked && !document.querySelector('#folder-levels').disabled");
    assert.equal(continueCount(),beforeStop,'Stop during auth must invalidate the pending automatic continuation');
    for(const request of mockedBackgroundRequests) {
      assert.equal(request.method,'POST');
      assert.equal(Object.entries(request.headers).find(([name])=>name.toLowerCase()==='x-dashboard-token')?.[1],'browser-fixture-token');
    }
    assert.equal(folderPosts().length,deepBefore,'Background controls must never request a deep scan');
    assert.equal(mockedLevelRequests.length,levelsBefore,'Background controls must never request a level scan');
    folderBackgroundFixture=false;delete projectFixture.refresh;
  }
  folderMissingTreeFixture=true;
  await send('Page.reload');
  await until("document.querySelector('#table-pool-1-folders tbody tr') && !document.querySelector('.sunburst')");
  folderMissingTreeFixture=false;
  folderHistoryFixture=false;
  await send('Page.reload');
  await until("document.querySelector('#folder-history')?.textContent.includes('Building history')");
  assert.equal(await evaluate("document.querySelector('#table-pool-1-folders').textContent.includes('—')"),true);
  folderEmptyFixture=true;
  await send('Page.reload');
  await until("document.querySelector('#folder-results')?.textContent.includes('starts with an inventory')");
  await until("document.querySelector('#project-hints')?.textContent.includes('projects/<img onerror=alert()>')");
  assert.equal(await evaluate("document.querySelectorAll('#project-hints img, #project-content .folder-link').length"),0);
  folderEmptyFixture=false;
  folderHistoryFixture=true;
  await send('Page.reload');
  await until("document.querySelectorAll('.sunburst-sector').length>3");
  fixture.sections.policy.collection_state='error';
  fixture.sections.policy.data=null;
  fixture.sections.policy.diagnostics=['Fixture: policy source unavailable'];
  await click('#refresh');
  await until("document.querySelector('#compute-content').textContent.includes('Personal partition eligibility is unverified')");
  const partial=freshFixture(baseline);
  const old='2000-01-01T00:00:00Z';
  partial.sections.beegfs.collection_state='partial';
  partial.sections.beegfs.last_success_at=old;
  partial.sections.beegfs.diagnostics=['Fixture: management check timed out; retaining observed target fault'];
  partial.sections.beegfs.data.health='degraded';
  partial.sections.beegfs.data.checks.management.state='error';
  partial.sections.beegfs.data.checks.management.last_success_at=old;
  const pool=partial.sections.beegfs.data.pools.find(p=>p.id===1);
  pool.usable_free_bytes=null;
  const target=partial.sections.beegfs.data.targets.find(t=>t.pool_id===1);
  target.reachability='Offline';
  partial.sections.beegfs.data.storage_online_good--;
  partial.sections.beegfs.data.faults=[{kind:'storage',target_id:target.id,node_id:target.node_id,message:'Offline / Good'}];
  partial.sections.beegfs.data.pressure=[{kind:'storage',target_id:target.id,node_id:target.node_id,pool_id:1,metric:'space',level:'critical',free_percent:2}];
  partial.sections.quotas.collection_state='error';
  partial.sections.quotas.last_success_at=old;
  partial.sections.quotas.data.checks.users_1.last_success_at=old;
  const own=partial.sections.quotas.data.pools['1'].you;
  Object.assign(own,{limit_kind:'finite',hard_bytes:String(BigInt(own.used_bytes)-1n),headroom_bytes:'0',over_limit:true});
  partial.sections.compute.data.nodes[0].reason='<img src=x onerror="window.__frceInjection=true">';
  fixture=partial;
  await click('#refresh');
  await until("document.querySelector('#beegfs-health-status').textContent==='Last observed issues'");
  assert.equal(await evaluate("document.querySelector('#overview').textContent.includes('raw target free')"),true);
  assert.equal(await evaluate("document.querySelector('.personal-storage').textContent.includes('cached check')"),true);
  assert.equal(await evaluate("document.querySelector('.personal-storage').textContent.includes('0 B quota headroom')"),true);
  assert.equal(await evaluate("document.querySelectorAll('img').length"),0);
  assert.equal(await evaluate("typeof window.__frceInjection==='undefined'"),true);
  assert.equal(await evaluate("document.querySelector('#node-inventory').textContent.includes('<img src=x')"),true);
  await screenshot('dashboard-failure');

  fixture=freshFixture(baseline);
  fixture.sections.beegfs.collection_state='partial';
  fixture.sections.beegfs.data.health='unknown';
  fixture.sections.beegfs.data.pools=[];
  fixture.sections.beegfs.data.checks.pools={state:'error',last_success_at:null};
  await click('#refresh');
  await until("document.querySelector('#beegfs-health-status').textContent==='Checks incomplete'");
  assert.equal(await evaluate("document.querySelector('.health-tile strong').textContent.endsWith('/ —')"),true);

  fixture=freshFixture(baseline);
  for(const section of Object.values(fixture.sections)) Object.assign(section,{collection_state:'error',data:null,last_success_at:null,diagnostics:['Fixture: host unreachable']});
  await click('#refresh');
  await until("document.querySelector('#compute-content').textContent.includes('No Slurm reading')");
  assert.equal(await evaluate("document.querySelector('#gpu-combined')===null"),true);
  assert.match(await evaluate("document.querySelector('#hardware-inventory-summary').textContent"),/incomplete/);
  await storageTab('locations');
  await click('#trends-fs-scratch');
  assert.match(await evaluate("document.querySelector('#storage-panel').textContent"),/5 TB per user/);
  assert.match(await evaluate("document.querySelector('#metric-cpus-available .metric-value').textContent"),/—/);
  assert.equal(await evaluate("['jobs-personal','jobs-cryosparc'].every(id=>/unavailable/i.test(document.getElementById(id).textContent))"),true,
    'No compute reading must remain unknown for both accounts');
  assert.equal(await evaluate("document.querySelector('#health-content').textContent.includes('not been established')"),true);
  await screenshot('dashboard-no-data');
  assert.match(await evaluate("document.querySelector('#usage-accounts').textContent"),/Account readings unavailable/);
  assert.equal(await evaluate("document.querySelector('#usage-comparison').textContent"),'');
  assert.equal(await evaluate("document.querySelector('#usage-scopes').hidden"),true);
  assert.equal(await evaluate(reportedRows),0);

  fixture=freshFixture(baseline);
  await click('#refresh');
  await until("document.querySelector('#beegfs-health-status')?.textContent==='Healthy checks'");
  offlineFixture=true;
  await click('#refresh');
  await until("document.querySelector('#connection').textContent==='Local service offline'");
  assert.match(await evaluate("document.querySelector('#usage-cached').textContent"),/cached/i);
  await delay(1800);
  assert.equal(await evaluate("document.querySelector('#connection').textContent"),'Local service offline');
  assert.equal(await evaluate("document.querySelector('#notice').textContent.includes('cached')"),true);
  offlineFixture=false;
  fixture=freshFixture(baseline);
  await click('#refresh');
  await until("document.querySelector('#connection').textContent==='Sources current'");

  // Pausing remote refresh keeps a local heartbeat; data changes preserve disclosure focus and scroll.
  await click('#auto-refresh');
  await key(' ', 'Space');
  assert.equal(await evaluate("document.querySelector('#auto-refresh').checked"),true);
  await key(' ', 'Space');
  assert.equal(await evaluate("document.querySelector('#auto-refresh').checked"),false);
  await delay(150);
  await click('#partition-picker-summary');
  await storageTab('overview');
  await click('#health-targets-summary');
  const focus=await evaluate('document.activeElement.id'), scroll=await evaluate('scrollY');
  const posts=requests.filter(r=>r.method==='POST').length;
  folderResumeFixture='ready';
  fixture=freshFixture(baseline);
  fixture.sections.compute.data.own.cpus=123;
  await until("document.querySelector('#jobs-personal').textContent.includes('123')",18000);
  assert.equal(requests.filter(r=>r.method==='POST').length,posts,'Paused auto-refresh must not request remote collection');
  assert.equal(await evaluate('document.activeElement.id'),focus,'Automatic data updates preserve focus');
  assert(Math.abs(await evaluate('scrollY')-scroll)<3,'Automatic data updates preserve scroll');
  assert.equal(await evaluate("document.querySelector('#health-targets').open"),true);
  assert.equal(await evaluate("document.querySelector('#partition-picker').open"),true);

  fixture=freshFixture(baseline);
  fixture.sections.quotas.data.checks.users_1.last_success_at=new Date(Date.now()-59000).toISOString();
  await click('#refresh');
  await until("document.querySelector('#quota-observed')?.textContent==='1m ago'",4000);
  const keyboardPosts=requests.filter(r=>r.method==='POST').length;
  assert.equal(await evaluate('document.activeElement.id'),'refresh');
  await key('Enter');
  await delay(250);
  assert(requests.filter(r=>r.method==='POST').length>keyboardPosts,'Refresh works from the keyboard');

  folderResumeFixture=null;
  await click('#auto-refresh');
  await delay(150);
  const {targetId:backgroundTarget}=await send('Target.createTarget',{url:'about:blank',background:false},null);
  try {
    await send('Target.activateTarget',{targetId:backgroundTarget},null);
    await until('document.hidden');
    folderResumeFixture='ready';
    await delay(150);
    const hiddenRequests=requests.length;
    await delay(16000);
    assert.equal(requests.length,hiddenRequests,'Hidden pages must stop polling and remote refresh requests');
    // The idle server exited while this tab was hidden. Its replacement
    // rejects the old session before accepting any refresh work.
    await evaluate(`(()=>{
      const original=window.fetch, token='browser-session-after-restart';
      window.fetch=async (url,init)=>{
        if(url==='/api/session') return Response.json({token,app_id:'frce-dashboard-v1'});
        if(url!=='/api/refresh') return original(url,init);
        if(new Headers(init.headers).get('X-Dashboard-Token')!==token)
          return Response.json({error:'Refresh requires the local dashboard session'},{status:403});
        const response=await original(url,init);
        window.__wakeAccepted=response.ok;
        return response;
      };
    })()`);
    const beforeReturn=requests.length;
    const foldersBeforeReturn=folderPosts().length;
    await send('Target.activateTarget',{targetId},null);
    await until('!document.hidden');
    await until("window.__wakeAccepted || document.querySelector('#connection').textContent==='Local service offline'",2500);
    assert.notEqual(await evaluate("document.querySelector('#connection').textContent"),'Local service offline',
      'The first refresh after wake must recover from an expired session without waiting for the next poll');
    assert.deepEqual(requests.slice(beforeReturn).filter(r=>r.method==='POST').map(r=>new URL(r.url).pathname),
      ['/api/refresh'],'Wake must refresh once without replaying other actions');
    await until("document.querySelector('#folder-scan').textContent==='Resume deep scan'");
    await delay(250);
    assert.equal(folderPosts().length,foldersBeforeReturn,'Returning to a visible dashboard must not start a scan');
  } finally {await send('Target.closeTarget',{targetId:backgroundTarget},null);}

  // All writes below are intercepted. Never change the user's actual preferences.
  fixture=freshFixture(baseline);
  settingsFixture={setup:false,revision:'browser-fixture',schedule:{supported:false},former_members:[],
    bookmark:{supported:true,enabled:false},
    hosts:{compute:'frce',storage:'frce-xfer'},preferences:structuredClone(fixture.preferences),
    profile:{account:fixture.account,lab_group:'demo',lab_name:'Demo lab',service_account:fixture.service_account,
      beegfs_path:rootPath,home:'/home/demo',scratch:'/scratch/cluster_scratch/demo',
      default_partitions:['norm','gpu'],shares:[],cadence:{compute:60,policy:600,beegfs:120,quotas:300,filesystems:120},
      capacity_thresholds:{warning_free_percent:15,critical_free_percent:5}}};
  await send('Page.navigate',{url:url+'/?settings-check'});
  await until("document.querySelector('#gpu-model')");
  await click('#accounts-cluster');
  await click('#open-settings');
  await until("document.querySelector('#show-cluster')");
  assert.equal(await evaluate("document.getElementById('show-cluster').closest('.order-row').contains(document.getElementById('show-lab'))"),true);
  assert.equal(await evaluate("document.getElementById('move-cluster-1')"),null,'Both views move together');
  assert.equal(await evaluate("document.getElementById('show-planner').closest('.order-row').contains(document.getElementById('show-compute'))"),true);
  assert.equal(await evaluate("document.getElementById('move-planner-1')"),null,'Availability and the planning tools move together');
  await click('#settings-monitor');
  assert.equal(await evaluate("document.querySelector('#bookmark-access')?.textContent"),'Enable bookmark');
  const beforeBookmark=requests.length;
  await click('#bookmark-access');
  await until("document.querySelector('#bookmark-access')?.textContent==='Disable bookmark'");
  assert.equal(await evaluate("document.getElementById('bookmark-address').textContent"),'http://127.0.0.1:8765/');
  await screenshot('bookmark-enabled');
  await click('#bookmark-access');
  await until("document.querySelector('#bookmark-access')?.textContent==='Enable bookmark'");
  assert.deepEqual(requests.slice(beforeBookmark).filter(r=>r.method==='POST' && !r.url.endsWith('/api/refresh'))
    .map(r=>[new URL(r.url).pathname,JSON.parse(r.postData)]),
    [true,false].map(enabled=>['/api/settings/bookmark',{enabled,revision:'browser-fixture'}]),
    'Bookmark access changes independently of sampling, saved preferences and scan settings');
  await viewport(320,900);
  for(const page of ['layout','profile','storage','monitor','defaults','look']) {
    await click('#settings-'+page);
    assert.equal(await evaluate("document.getElementById('settings-content').scrollWidth<=document.getElementById('settings-content').clientWidth"),true,
      'Settings must fit narrow screens on the '+page+' page');
  }
  await click('#pref-theme-dark');
  assert.equal(await evaluate('document.documentElement.dataset.mode'),'dark');
  await key('Escape');
  await until("!document.querySelector('#settings').open && document.documentElement.dataset.mode==='light'");
  await viewport(1440,900);
  await click('#open-settings');
  await until("document.querySelector('#show-cluster')");
  await click('#show-cluster');
  await click('#move-jobs--1');
  await click('#settings-look');
  await click('#pref-theme-dark');
  await click('#pref-accent-indigo');
  await click('#pref-density-compact');
  await click('#settings-save');
  // The static HTML already has a closed dialog and hidden cluster panel.
  // Wait for the first status render before checking restored preferences.
  await until("document.querySelector('#gpu-model') && !document.querySelector('#settings').open && document.querySelector('#cluster-panel').hidden");
  assert.deepEqual(await evaluate("[document.querySelector('main > .panel').id,document.documentElement.dataset.mode,document.documentElement.dataset.accent,document.documentElement.dataset.density]"),
    ['jobs-panel','dark','indigo','compact'],'The saved layout and appearance return on reload');
  assert.equal(settingsFixture.preferences.hidden.includes('cluster'),true);
  assert.equal(await evaluate("!!document.getElementById('lab-panel').offsetWidth && document.getElementById('account-views').hidden"),true,
    'Hiding the active cluster tab on save leaves the lab view visible');
  for(const [hidden,hash,visible] of [
    [['cluster'],'',[true,true,false,false]],
    [['lab'],'',[true,false,true,false]],
    [['lab','cluster'],'',[false,false,false,false]],
    [['lab','cluster'],'#cluster-panel',[true,false,true,false]],
    [['lab'],'#lab-panel',[true,true,false,true]],
    [[], '#cluster-panel',[true,false,true,true]],
    [[], '#accounts-panel',[true,true,false,true]]
  ]) {
    fixture.preferences.hidden=hidden;
    // Give each bookmark a fresh page. A fragment-only change keeps the open tab.
    await send('Page.navigate',{url:url+'/?accounts-layout='+hidden.join('-')+'&view='+hash.slice(1)+hash});
    await until("document.getElementById('cluster-partition')");
    assert.deepEqual(await evaluate("['accounts-panel','lab-panel','cluster-panel','account-views'].map(id=>!!document.getElementById(id).getClientRects().length)"),visible,
      'Account layout with hidden '+hidden.join(',')+' and bookmark '+hash);
    if(hash) await until("Math.abs(document.getElementById('accounts-panel').getBoundingClientRect().top-document.querySelector('.masthead').getBoundingClientRect().bottom)<24");
    if(hash==='#cluster-panel' && !hidden.length) {
      await click('.masthead a[href="#accounts-panel"]');
      await until("location.hash==='#accounts-panel' && !document.getElementById('cluster-panel').hidden");
    }
  }
  for(const [hidden,bookmark,visible] of [
    [['compute'],'',[true,false,true,true]],
    [['planner'],'',[true,true,false,false]],
    [['planner','compute'],'',[false,false,false,false]],
    [['planner','compute'],'#compute-panel',[true,true,false,false]],
    [['planner'],'#planner-panel',[true,true,true,true]],
    [['compute'],'#compute-panel',[true,true,true,true]],
    [[], '&planner=queue#compute-panel',[true,true,true,true]],
    [[], '&planner=queue#planner-panel',[true,false,false,true]]
  ]) {
    fixture.preferences.hidden=hidden;
    await send('Page.navigate',{url:url+'/?planner-layout='+hidden.join('-')+bookmark});
    await until("document.getElementById('gpu-model')");
    assert.deepEqual(await evaluate("['planner-panel','compute-panel','planner-fit','planner-options'].map(id=>!!document.getElementById(id).getClientRects().length)"),
      visible,'Planner layout with hidden '+hidden.join(',')+' and bookmark '+bookmark);
    if(bookmark) await until("Math.abs(document.getElementById('planner-panel').getBoundingClientRect().top-document.querySelector('.masthead').getBoundingClientRect().bottom)<24");
    if(bookmark.endsWith('queue#planner-panel')) assert.equal(await evaluate("document.getElementById('plan-queue').getAttribute('aria-pressed')"),'true');
  }
  // Existing per-chart preferences remain independent after the panels merge.
  for(const [hidden,hash,visible] of [
    [['efficiency'],'',[true,true,false]],
    [['history'],'',[true,false,true]],
    [['history','efficiency'],'',[false,false,false]],
    [['history','efficiency'],'#efficiency-panel',[true,false,true]]
  ]) {
    fixture.preferences.hidden=hidden;
    await send('Page.navigate',{url:url+'/?layout='+hidden.join('-')+(hash ? '-bookmark' : '')+hash});
    await until("document.querySelector('#le-workload')");
    assert.deepEqual(await evaluate("['history-panel','allocation-panel','efficiency-panel'].map(id=>!!document.getElementById(id).getClientRects().length)"),visible);
    if(hash) {
      // A short final pair of sections may fit before the heading reaches the header.
      await until("document.querySelector('.masthead nav a[href=\"#history-panel\"][aria-current]')");
      assert.equal(await evaluate(`(()=>{
        const rect=document.getElementById('history-panel').getBoundingClientRect();
        const header=document.querySelector('.masthead').getBoundingClientRect().bottom;
        return rect.top>=header && (rect.top-header<24 ||
          rect.bottom<=innerHeight && scrollY+innerHeight>=document.documentElement.scrollHeight-2);
      })()`),true,'The target is below the header and aligned or fully visible at the bottom');
    }
  }
  // Older bookmarks reveal the appropriate child, even if the layout hid it.
  const allStorage=['health','pool','usage','inventory','folders','storage','trends'];
  const hiddenBefore=structuredClone(fixture.preferences.hidden);
  for(const [hidden,hash,selected] of [
    [allStorage,'',null],
    [allStorage,'#my-storage','accounts'],
    [allStorage,'#pool-panel','overview'],
    [allStorage,'#health-panel','overview'],
    [allStorage,'#trends-panel','accounts'],
    [allStorage,'#storage-locations','locations'],
    [allStorage,'#folders-panel','folders'],
    [['health','pool'],'','accounts'],
    [['health','pool','usage','trends'],'','folders'],
    [['health','pool','usage','trends','folders'],'','locations']
  ]) {
    fixture.preferences.hidden=hidden;
    await send('Page.navigate',{url:url+'/?storage-layout='+hidden.join('-')+'&view='+hash.slice(1)+hash});
    await until("document.getElementById('gpu-model')");
    assert.equal(await evaluate("document.getElementById('storage-panel').hidden"),!selected);
    assert.equal(await evaluate("document.querySelector('#storage-views [aria-selected=true]')?.id ?? null"),
      selected ? 'storage-tab-'+selected : null,'Storage bookmark '+hash+' with hidden '+hidden.join(','));
    if(hash) assert.equal(await evaluate("!!document.querySelector(location.hash).getClientRects().length"),true);
  }
  fixture.preferences.hidden=hiddenBefore;
  for(const [view,target] of [['runway','#storage-forecast[open]'],['failures','#history-failures[open]'],
    ['alerts','#tool-dialog[open] #alerts'],['reports','#tool-dialog[open] #reports']]) {
    await send('Page.navigate',{url:url+'/?planner='+view+'#planner-panel'});
    await until("document.querySelector('"+target+"')?.offsetHeight>0");
    assert.equal(await evaluate("new URLSearchParams(location.search).has('planner')"),false);
    await closeTool();
  }
  await click('#open-settings');
  await until("document.querySelector('#settings-monitor')");
  await click('#settings-monitor');
  await click('#settings-alerts');
  await until("document.querySelector('#tool-dialog[open] #alerts')");
  await closeTool();
  await click('#open-settings');
  await until("document.querySelector('#settings-monitor')");
  await click('#settings-monitor');
  await click('#settings-sampling');
  await until("document.activeElement.id==='sampling-enabled' && document.querySelector('#plan-availability[aria-pressed=true]')");
  const unexpectedErrors=errors.filter(error=>!error.includes('net::ERR_CONNECTION_REFUSED'));
  assert.deepEqual(unexpectedErrors,[],'Only the deliberate offline fixture may produce network errors');
  const report={result:'passed',observedAt:new Date().toISOString(),buildId:baseline.build_id,widths:[1440,1024,768,320],selectedModel:selected,accessibleControls:true,cachedRenderMs,usageRenderMs,folderSummaryMs,
    fixtures:['first launch','personal profile','optional team, folder and shares','policy unavailable','partial failure','raw target capacity','finite/exceeded quota','literal remote HTML','missing pool inventory','no data','local offline','recovery','pause','focus and scroll preservation','relative time aging','keyboard controls','hidden tab pause and resume','sunburst drill-down','absolute sunburst depth','terminal folder keyboard and click navigation','manual three-level refresh','folder ranking request race','deleted subtree history','folder baseline missing','folder inventory missing','incremental estimates and dates','manual full verification','incremental reuse progress','three folder levels','weekly change and no baseline','manual deep scan only','pause and manual resume','no automatic scan on reload or return','background opt-in and due continuation','background stop while waiting and running','hidden-tab authentication race','stop during continuation authentication','verified and cached background measurements','saved owner reconciliation','personal and CryoSPARC job rows','job GPU devices and folder provenance','literal unsafe job names and paths','keyboard job state filters','empty versus unavailable job readings','job readings without node availability','cached and legacy job readings','responsive jobs layout'],
    historyFixtures:['92 consecutive personal days','three-month and shorter-range hour totals','weekly and daily buckets','one accessible shared date cursor','keyboard date and synchronized resource detail','cached history after failed refresh','unavailable history remains unknown','successful zero-hour reading','narrow weekly and daily graphics'],
    beegfsFixtures:['shared free rings','target map keyboard controls','full quota details','account shares',
      'four storage views','sticky links and account selector','hidden tabs and legacy bookmarks','scan gaps','single inventory request','root comparison through folder and pool changes','no implicit scan','grouped settings'],
    storageHistoryFixtures:['seven Eastern calendar dates and older reading','range-specific first-to-last growth','independent owner and pool scopes','decreasing service usage','network shares','calendar cursor through missing day','cached source retains measured values','missing series stays unknown','320px storage history'],
    labFixtures:['isolated membership','nonduplicated lab compute and quota totals','independent lab history ranges','keyboard member selection','member jobs and history and storage','zero history versus missing member quota','former storage included without stale compute history','former UID selects its reported pool','all-member reset','responsive recovery'],
    clusterFixtures:['synthetic users only','aggregation across partitions','descending CPU sort','search independent totals','partition allocation and pending totals','lab filter independence','no job details in aggregate queue','cached failure and unknown first reading','recovery and 320px layout','account share by roster and selection','keyboard scope switching','saved visibility and account bookmarks'],
    plannerFixtures:['availability and job fit','CPU-only and GPU shortcuts','saved layout and bookmarks','presets and saved settings','keyboard GPU heatmap','observed zero and gaps','model filter','session opt-in and off','storage growth and cached readings','current lab failures by end time','missing reports','responsive layouts'],
    queueEfficiencyFixtures:['queued job fit preview and saved request restoration','pending ages','held request','RAM request','median and 90th percentile','eligibility vs submission','filter persistence','current member coverage','CPU and memory ratios','GPU telemetry gap','cached and absent planning history'],
    alertReportFixtures:['header dialogs','print layout and focus return','opt-in and disable','keyboard activation','threshold and banner','deduplication after clearing','legacy daily gaps','CSV download','monthly totals','storage-only former accounts','month selection'],
    requestFixtures:['per-account capacity','RAM limits below a share threshold','threshold changes','full CPU request','running vs completed','stale node inventory'],
    performance:performanceMetrics.metrics.filter(m=>['TaskDuration','ScriptDuration','LayoutDuration','JSHeapUsedSize'].includes(m.name))};
  await fs.writeFile(path.join(results,'browser-results.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report));
} finally {
  server.stdin.end();
  await send('Target.closeTarget',{targetId},null);
  socket.close();
  if(browser) {
    browser.kill('SIGTERM');
    await new Promise(resolve=>{browser.once('exit',resolve);setTimeout(resolve,1500);});
    if(browser.exitCode==null) browser.kill('SIGKILL');
    await browserLog.close();
    await fs.rm(ownedDirectory,{recursive:true,force:true,maxRetries:4,retryDelay:150});
  }
}

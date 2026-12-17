import {hasService,preferredGpu,profileKey} from './scope.js';
import {el,bytes,count,dateTime,badge,observedTime} from './ui.js';

const GIB=1024n**3n;
export const fitPresets=Object.freeze({
  '2d':{label:'1 GPU · 8 CPUs',gpus:1,cpus:8,memory:64},
  nonuniform:{label:'2 GPUs · 16 CPUs',gpus:2,cpus:16,memory:128},
  large:{label:'4 GPUs · 32 CPUs',gpus:4,cpus:32,memory:256},
  multi:{label:'8 GPUs · 64 CPUs',gpus:8,cpus:64,memory:512}
});
const views=new Map();
let preview;
function requestView(status) {
  const profile=profileKey(status), key='frce-fit-v1-'+profile;
  if(!views.has(profile)) {
    const preferred=preferredGpu(status);
    const partitions=status.default_partitions || [];
    const cpu={cpus:'8',memory:'64',partition:partitions.includes('norm') ? 'norm' : partitions[0] || 'norm'};
    const view={preset:'2d',gpus:'1',cpus:'8',memory:'64',model:preferred==='all' ? 'any' : preferred,
      partition:'gpu',expanded:false,cpuOnly:false,cpu};
    try {
      const saved=JSON.parse(localStorage.getItem(key));
      if(saved && typeof saved==='object') {
        for(const [target,source] of [[view,saved],[cpu,saved.cpu]]) {
          for(const field of ['gpus','cpus','memory']) {
            if(field in target && typeof source?.[field]==='string' && /^\d{1,7}$/.test(source[field])) target[field]=source[field];
          }
          for(const field of ['model','partition']) {
            if(field in target && typeof source?.[field]==='string' && /^[a-z0-9_.-]{1,80}$/i.test(source[field])) target[field]=source[field];
          }
        }
        view.model=view.model.toLowerCase();
        view.cpuOnly=saved.cpuOnly===true;
        if(saved.preset==='custom' || Object.hasOwn(fitPresets,saved.preset)) view.preset=saved.preset;
      }
    } catch { /* Storage is optional. */ }
    views.set(profile,view);
  }
  if(preview?.profile===profile) return {view:preview,save:()=>{preview.job.edited=true;}};
  return {view:views.get(profile),save:()=>{
    try { const {expanded,...request}=views.get(profile);localStorage.setItem(key,JSON.stringify(request)); } catch { /* Keep this profile in memory. */ }
  }};
}

// Only import requests that this single-node, single-model tool can express.
// Older pending rows carried request counts in the ordinary allocation fields.
export function pendingFitRequest(job) {
  if(!job?.pending || job.requested_nodes!==1 || typeof job.partition!=='string' ||
    !/^[a-z0-9_.-]{1,80}$/i.test(job.partition)) return null;
  const field=name=>Object.hasOwn(job,'requested_'+name) ? job['requested_'+name] : job[name];
  const cpus=field('cpus'), gpus=field('gpus'), types=field('gpu_types');
  const ram=job.requested_memory_bytes;
  if(!integer(cpus) || !cpus || cpus>65536 || !integer(gpus) || gpus>64 ||
    !/^[0-9]{1,16}$/.test(String(ram)) || Number(ram)<=0 || Number(ram)>1048576*Number(GIB)) return null;
  const models=Object.entries(types || {});
  if(models.length!==(gpus ? 1 : 0)) return null;
  let model='any';
  if(gpus) {
    const [key,total]=models[0];
    if(!/^[a-z0-9_.-]{1,80}$/i.test(key) || total!==gpus || ['any','unknown'].includes(key.toLowerCase())) return null;
    if(key.toLowerCase()!=='gpu') model=key.toLowerCase();
  }
  // Numbers this small are exact binary fractions in GiB. A 512 MiB
  // request must still match when less than a whole GiB remains.
  return {cpuOnly:!gpus,cpus:String(cpus),gpus:String(gpus),model,partition:job.partition,
    memory:String(Number(ram)/Number(GIB))};
}

// Job previews and edits are tab-local. Never store the job or replace
// either of the user's saved CPU and GPU requests.
export function previewJobFit(status,{request,id,when,personal}) {
  preview=null;
  const {view}=requestView(status);
  const {cpuOnly,partition,cpus,memory,gpus,model}=request;
  preview={...view,profile:profileKey(status),expanded:false,cpuOnly,cpu:{...view.cpu},
    job:{id,when,personal,edited:false}};
  if(cpuOnly) preview.cpu={partition,cpus,memory};
  else Object.assign(preview,{partition,cpus,memory,gpus,model,preset:'custom'});
}

// Availability shortcuts change the request only when the user picks a row.
// Filtering the inventory never changes a request or its saved resource counts.
export function chooseFitResource(status,kind,value) {
  preview=null;
  const {view,save}=requestView(status);
  view.cpuOnly=kind==='partition';
  if(view.cpuOnly) view.cpu.partition=value;
  else view.model=value;
  view.expanded=false;
  save();
}
const integer=value=>typeof value==='number' && Number.isSafeInteger(value) && value>=0;
const cap=value=>integer(value) ? value : null;

function current(check,cadence,online,now) {
  const elapsed=now-Date.parse(check?.last_success_at);
  return !!(online && check?.state==='ok' && Number.isFinite(elapsed) && elapsed>=-60000 &&
    elapsed<=2*(Number(cadence)>0 ? Number(cadence) : 120)*1000);
}

function available(resource) {
  if(!resource || ![resource.total,resource.allocated,resource.candidate].every(integer) ||
    resource.allocated>resource.total || resource.candidate>resource.total-resource.allocated ||
    (resource.unknown ?? 0)!==0) return null;
  return resource.candidate;
}

function memory(node) {
  try {
    if(node.memory_total_bytes==null || node.memory_allocated_bytes==null) return null;
    const total=BigInt(node.memory_total_bytes), used=BigInt(node.memory_allocated_bytes);
    return total>=0n && used>=0n && used<=total ? total-used : null;
  } catch {return null;}
}

// Job fit and availability use the QoS actually assigned to the
// partition. A published hardware specification never supplies a missing cap.
export function partitionLimits(status,name,online,now=Date.now()) {
  const section=status.sections?.policy, data=section?.data;
  const matches=Boolean(status.account && data?.account===status.account);
  const recent=check=>current(check,section?.cadence_seconds,online,now);
  const fresh=matches && recent({state:section.collection_state,last_success_at:section.last_success_at}) &&
    (!data.checks || ['partitions','qos','associations'].every(key=>recent(data.checks[key])));
  const partition=matches ? data.partitions?.find(row=>row.name===name) : null;
  const qos=partition?.qos && Object.hasOwn(data.qos || {},partition.qos) ? data.qos[partition.qos] : null;
  const combined=cap(qos?.gpu_limit);
  const models=Object.entries(qos?.gpu_types || {})
    .filter(([model,value])=>integer(value) && !['gpu','unknown'].includes(model))
    .map(([model,limit])=>({model,limit,ceiling:Math.min(limit,combined ?? limit)}));
  return {fresh,partition,qos,combined,models,observed:matches ? data.checks?.qos?.last_success_at || section.last_success_at : null};
}

function policyFor(status,request,online,now) {
  const {fresh,partition,qos,models,observed}=partitionLimits(status,request.partition,online,now);
  const blockers=[],notes=[];
  if(!fresh) notes.push(status.sections?.policy?.data ? 'Policy is cached or belongs to an unverified account. Earlier limits are reference only.' : 'Account policy is unavailable.');
  if(!partition) notes.push('Partition access and QoS limits are unverified.');
  else {
    if(partition.access!=='visible ACL permits') {
      const message=partition.access==='restricted' ? 'Partition access is restricted for the reported account.' : 'Partition eligibility is unverified.';
      (fresh && partition.access==='restricted' ? blockers : notes).push(message);
    }
    if(!partition.state?.includes('UP')) {
      const message=partition.state?.length ? `Partition state: ${partition.state.join(' + ')}.` : 'Partition state is unverified.';
      (fresh && partition.state?.length ? blockers : notes).push(message);
    }
    if(qos) {
      const limits=[];
      for(const [key,label,wanted] of [['gpu_limit','GPUs',request.gpus],['cpu_limit','CPUs',request.cpus]]) {
        if(request.cpuOnly && key==='gpu_limit') continue;
        const limit=cap(qos[key]);
        if(limit==null) continue;
        limits.push(`${count(limit)} ${label}`);
        if(fresh && wanted>limit) blockers.push(`Request exceeds the reported QoS cap of ${count(limit)} ${label} per user.`);
      }
      notes.push(limits.length ? `Per user · ${limits.join(' · ')}` :
        request.cpuOnly ? 'No CPU cap was reported.' : 'No combined CPU or GPU cap was reported.');
      const typed=models.filter(row=>request.model==='any' || row.model===request.model);
      if(!request.cpuOnly && typed.length) notes.push('Model limits · '+
        typed.map(row=>`${row.model.toUpperCase()} ${count(row.ceiling)}`).join(' · ')+'.');
    } else notes.push('QoS limits are unavailable.');
  }
  return {fresh,observed,verified:!!(fresh && partition?.access==='visible ACL permits' && partition.state?.includes('UP') && qos),
    blockers,notes,typed:fresh ? qos?.gpu_types || {} : {}};
}

export function fitAnalysis(status,request,online,now=Date.now()) {
  const parsed={...request,cpuOnly:request.cpuOnly===true};
  const errors=[];
  for(const [key,label,max] of [['gpus','GPUs',64],['cpus','CPUs',65536],['memory','RAM in GiB',1048576]]) {
    if(parsed.cpuOnly && key==='gpus') {parsed.gpus=0;continue;}
    const value=Number(request[key]);
    if(key==='memory' && request.job && value>0 && value<=max && integer(value*Number(GIB))) {
      parsed.memory=value;
      continue;
    }
    if(String(request[key] ?? '').trim()==='' || !integer(value) || value<1 || value>max) errors.push(`${label} must be a whole number from 1 to ${count(max)}.`);
    parsed[key]=value;
  }
  if(!request.partition || (!parsed.cpuOnly && !request.model)) errors.push(parsed.cpuOnly ? 'Choose a partition.' : 'Choose a partition and GPU model.');
  const section=status.sections?.compute, nodes=section?.data?.nodes, check=section?.data?.checks?.nodes;
  const source={available:Array.isArray(nodes) && nodes.length>0,
    current:section?.collection_state!=='error' && current(check,section?.cadence_seconds,online,now),
    observed:check?.last_success_at || null};
  const policy=request.job && !request.job.personal ?
    {verified:false,blockers:[],notes:[],typed:{},hardwareOnly:true} : policyFor(status,parsed,online,now);
  const result={errors,source,policy,matches:[],unknown:[],blocked:[],hardwareCount:0,considered:0};
  if(errors.length || !source.available) return result;
  const requestedMemory=BigInt(parsed.memory*Number(GIB)), seen=new Set();
  for(const node of nodes) {
    if(!node.name || seen.has(node.name) || !node.partitions?.includes(parsed.partition)) continue;
    seen.add(node.name);result.considered++;
    if(!['idle','mixed'].includes(node.category) || node.state?.some(state=>
      /^(DOWN|DRAIN|FAIL|RESERVED|PLANNED|NO_RESPOND|FUTURE|UNKNOWN|POWERING_DOWN)/.test(state))) continue;
    const cpu=available(node.cpu), gpu=parsed.cpuOnly ? 0 : available(node.gpu), ram=memory(node);
    if(cpu==null || gpu==null || ram==null) {result.unknown.push(node.name);continue;}
    if(cpu<parsed.cpus || gpu<parsed.gpus || ram<requestedMemory) continue;
    if(parsed.cpuOnly) {
      result.hardwareCount++;
      if(policy.blockers.length) result.blocked.push(node.name);
      else result.matches.push({name:node.name,cpus:cpu,memory:ram,gpus:0,models:[],types:[]});
      continue;
    }
    const types=(node.gpus || []).filter(row=>!['gpu','unknown'].includes(row.model) &&
      (parsed.model==='any' || row.model===parsed.model) && available(row)!=null && row.candidate>=parsed.gpus);
    if(!types.length) {
      if(!node.gpus?.length || node.gpus.some(row=>['gpu','unknown'].includes(row.model) || available(row)==null)) result.unknown.push(node.name);
      continue;
    }
    result.hardwareCount++;
    const allowed=types.filter(row=>cap(policy.typed[row.model])==null || parsed.gpus<=policy.typed[row.model]);
    if(policy.blockers.length || !allowed.length) {result.blocked.push(node.name);continue;}
    result.matches.push({name:node.name,cpus:cpu,memory:ram,gpus:Math.min(gpu,Math.max(...allowed.map(row=>row.candidate))),
      models:allowed.map(row=>row.model).sort(),
      types:allowed.map(row=>({model:row.model,gpus:Math.min(gpu,row.candidate)})).sort((a,b)=>a.model.localeCompare(b.model))});
  }
  result.matches.sort((a,b)=>b.gpus-a.gpus || b.cpus-a.cpus || a.name.localeCompare(b.name));
  return result;
}

function resultNodes(analysis,status,view,toggle) {
  const {errors,source,policy,matches,unknown,blocked}=analysis;
  const title=errors.length ? 'Check the requested resources' : !source.available ? 'Node inventory unavailable' :
    (matches.length===1 ? 'matching node' : 'matching nodes')+(source.current ? '' : ' in saved readings');
  const summary=el('div',{id:'fit-summary',class:'fit-summary',role:'status'},
    el('strong',{id:'fit-count'},errors.length || !source.available ? '—' : count(matches.length)),
    el('span',{},title));
  const stamp=el('p',{id:'fit-stamp',class:'help',title:dateTime(source.observed)},source.observed ?
    [source.current ? 'Checked ' : 'Cached ',observedTime(source.observed),' · node availability'] : 'Node availability has not been verified.');
  const messages=errors.map(message=>el('p',{class:'warning-text'},message));
  if(source.available && !source.current) messages.push(el('p',{class:'warning-text'},'These saved readings do not establish current availability.'));
  if(unknown.length) messages.push(el('p',{class:'warning-text'},
    `Excluded ${count(unknown.length)} ${unknown.length===1 ? 'node' : 'nodes'} with incomplete readings.`));
  if(blocked.length) messages.push(el('p',{class:'warning-text'},
    `Slurm limits or access rules exclude ${count(blocked.length)} otherwise matching ${blocked.length===1 ? 'node' : 'nodes'}.`));
  if(source.available && !errors.length && !matches.length && !unknown.length && !blocked.length) messages.push(el('p',{class:'help'},
    analysis.considered ? 'No reported node has all requested resources available together.' : 'No nodes were reported in the selected partition.'));
  const shown=view.expanded ? matches : matches.slice(0,4);
  const headers=view.cpuOnly ? ['Node','Free CPUs','Free RAM'] : ['Node','Free GPUs','Free CPUs','Free RAM'];
  const list=shown.length ? el('div',{class:'fit-list table-scroll',id:'fit-list',tabindex:view.expanded ? '0' : null,
    role:'region','aria-label':'Matching nodes'},
    el('table',{'aria-label':'Free resources on matching nodes'},
      el('thead',{},el('tr',{},headers.map(label=>el('th',{scope:'col'},label)))),
      el('tbody',{id:'fit-nodes'},shown.map(node=>el('tr',{'data-node':node.name},
        el('th',{scope:'row',class:'mono'},node.name),
        !view.cpuOnly && el('td',{},node.types.map(type=>`${count(type.gpus)} ${type.model.toUpperCase()}`).join(' / ')),
        el('td',{},count(node.cpus)),el('td',{},bytes(node.memory))))))) : null;
  const policyNode=policy.hardwareOnly ? el('div',{id:'fit-policy',class:'fit-policy'},
    el('strong',{},'Hardware only'),el('p',{class:'help'},'Slurm access and limits for this account are unverified.')) :
    el('div',{id:'fit-policy',class:'fit-policy'},
    el('div',{},el('strong',{},'Slurm limits · ',status.account || 'account unverified'),
      policy.verified ? el('span',{class:'help'},'Checked ',observedTime(policy.observed)) : badge('Policy unverified','warning')),
    [...policy.blockers,...policy.notes].map(message=>el('p',{class:policy.blockers.includes(message) ? 'warning-text' : 'help'},message)),
    el('p',{class:'help'},'Running jobs count toward your limits. Reservations'+(hasService(status) ? ' and CryoSPARC service access' : '')+' can affect scheduling.'));
  const more=matches.length>4 ? el('button',{id:'fit-more',class:'fit-more',type:'button','aria-controls':'fit-nodes',
    'aria-expanded':String(view.expanded),onclick:()=>{view.expanded=!view.expanded;toggle();}},
    view.expanded ? 'Show fewer' : `Show all ${count(matches.length)}`) : null;
  return [el('div',{class:'fit-total'},summary,more),stamp,...messages,...(list ? [list] : []),policyNode,
    el('p',{class:'help fit-note'},view.cpuOnly ? 'Checks CPUs and scheduler RAM on one node.' :
      'Checks one GPU model, CPUs and scheduler RAM together. GPU memory and software compatibility are unverified.')];
}

export function fitOptions(status,request) {
  const nodes=status.sections?.compute?.data?.nodes || [];
  const partitions=[...new Set(['gpu',request.partition,...nodes.flatMap(node=>node.partitions || []),
    ...(status.sections?.policy?.data?.partitions || []).map(row=>row.name)])].sort();
  const models=[...new Set([request.model,...nodes.flatMap(node=>(node.gpus || []).map(row=>row.model))])]
    .filter(model=>model && !['any','gpu','unknown'].includes(model)).sort();
  return {partitions,models};
}

export function renderFit(status,online,reflectRequest=()=>{}) {
  let {view,save}=requestView(status);
  const root=el('section',{id:'fit-planner',class:'fit-planner','aria-labelledby':'fit-title'});
  function draw() {
    const focused=document.activeElement?.id;
    const {cpuOnly}=view, request=cpuOnly ? view.cpu : view;
    const {partitions,models}=fitOptions(status,request);
    const previewLabel=el('strong',{id:'fit-job-label'});
    const scope=el('p',{id:'fit-scope',class:'help'});
    const results=el('div',{id:'fit-results',class:'fit-results'});
    function update() {
      const values={...request,cpuOnly,job:view.job};
      if(view.job) previewLabel.textContent=(view.job.edited ? 'Edited from job ' : 'Request from job ')+view.job.id;
      scope.textContent=reflectRequest(values) || '';
      const analysis=fitAnalysis(status,values,online);
      results.replaceChildren(...resultNodes(analysis,status,view,()=>{
        update();results.querySelector('#fit-more')?.focus({preventScroll:true});
      }));
    }
    const mode=(cpu,label)=>el('button',{type:'button',id:cpu ? 'fit-cpu' : 'fit-gpu',
      'aria-pressed':String(cpuOnly===cpu),'aria-controls':'fit-controls',onclick:()=>{
        view.cpuOnly=cpu;view.expanded=false;save();draw();
      }},label);
    const preset=el('select',{id:'fit-preset',onchange:event=>{
      view.preset=event.target.value;
      const choice=fitPresets[view.preset];
      if(choice) for(const key of ['gpus','cpus','memory']) view[key]=String(choice[key]);
      save();draw();
    }},Object.entries(fitPresets).map(([value,item])=>el('option',{value},item.label)),el('option',{value:'custom'},'Custom request'));
    preset.value=view.preset;
    const input=(key,label,max)=>{
      const exact=view.job && key==='memory';
      const control=el('input',{id:'fit-'+key,type:'number',min:exact ? 1/Number(GIB) : 1,max,
        step:exact ? 'any' : 1,value:request[key],inputMode:exact ? 'decimal' : 'numeric',
        oninput:event=>{
          request[key]=event.target.value;
          if(!cpuOnly) {view.preset='custom';preset.value='custom';}
          save();update();
        }});
      return el('label',{},el('span',{},label),control);
    };
    const select=(key,label,options)=>{
      const control=el('select',{id:'fit-'+key,onchange:event=>{request[key]=event.target.value;save();update();}},
        options.map(([value,text])=>el('option',{value},text)));
      control.value=request[key];
      return el('label',{class:'fit-'+key+'-field'},el('span',{},label),control);
    };
    root.replaceChildren(el('div',{class:'fit-heading'},el('h3',{id:'fit-title'},'Single-node fit'),
      el('div',{class:'job-options',role:'group','aria-label':'Job type'},mode(false,'GPU job'),mode(true,'CPU only'))),
      ...(view.job ? [el('div',{class:'fit-preview',id:'fit-job',tabIndex:-1,role:'group','aria-labelledby':'fit-job-label'},
        el('div',{},previewLabel,view.job.when && [' · ',observedTime(view.job.when)],
          el('p',{class:'help'},'Preview only. A match does not predict a start time.')),
        el('button',{type:'button',id:'fit-restore',onclick:()=>{
          preview=null;
          ({view,save}=requestView(status));
          draw();
          root.querySelector('#fit-'+(view.cpuOnly?'cpu':'gpu')).focus({preventScroll:true});
        }},'My saved request'))] : []),
      el('div',{class:'fit-controls',id:'fit-controls'},
        !cpuOnly && el('label',{class:'fit-preset-field'},el('span',{},'Preset'),preset),
        !cpuOnly && select('model','GPU model',[['any','Any one model'],...models.map(model=>[model,model.toUpperCase()])]),
        select('partition','Partition',partitions.map(name=>[name,name])),
        !cpuOnly && input('gpus','GPUs',64),input('cpus','CPUs',65536),input('memory','RAM · GiB',1048576)),scope,results);
    update();
    if(focused?.startsWith('fit-')) root.querySelector('#'+focused)?.focus({preventScroll:true});
  }
  draw();
  return root;
}

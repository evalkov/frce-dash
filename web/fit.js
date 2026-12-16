import {el,bytes,count,dateTime,badge,observedTime} from './ui.js';

const GIB=1024n**3n;
export const fitPresets=Object.freeze({
  '2d':{label:'2D classification',gpus:1,cpus:8,memory:64},
  nonuniform:{label:'Nonuniform refinement',gpus:2,cpus:16,memory:128},
  large:{label:'Large refinement',gpus:4,cpus:32,memory:256},
  multi:{label:'Multi-GPU refinement',gpus:8,cpus:64,memory:512}
});
const view={preset:'2d',gpus:'1',cpus:'8',memory:'64',model:'any',partition:'gpu',expanded:false};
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

function policyFor(status,request,online,now) {
  const section=status.sections?.policy, data=section?.data;
  const fresh=current({state:section?.collection_state,last_success_at:section?.last_success_at},section?.cadence_seconds,online,now) &&
    data?.account===status.account;
  const partition=data?.partitions?.find(row=>row.name===request.partition);
  const qos=data?.qos?.[partition?.qos];
  const blockers=[],notes=[];
  if(!fresh) notes.push(data ? 'Policy is cached or belongs to an unverified account. Earlier limits are reference only.' : 'Account policy is unavailable.');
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
        const limit=cap(qos[key]);
        if(limit==null) continue;
        limits.push(`${count(limit)} ${label}`);
        if(fresh && wanted>limit) blockers.push(`Request exceeds the reported QoS cap of ${count(limit)} ${label} per user.`);
      }
      for(const [model,limit] of Object.entries(qos.gpu_types || {})) {
        if(cap(limit)!=null && !['gpu','unknown'].includes(model)) limits.push(`${count(limit)} ${model.toUpperCase()} GPUs`);
      }
      notes.push(`Reported ${partition.qos} per-user caps: ${limits.length ? limits.join(' · ') : 'no finite CPU or GPU caps in this reading'}.`);
    } else notes.push('QoS limits are unavailable.');
  }
  return {fresh,verified:!!(fresh && partition?.access==='visible ACL permits' && partition.state?.includes('UP') && qos),
    blockers,notes,typed:fresh ? qos?.gpu_types || {} : {}};
}

export function fitAnalysis(status,request,online,now=Date.now()) {
  const parsed={...request};
  const errors=[];
  for(const [key,label,max] of [['gpus','GPUs',64],['cpus','CPUs',65536],['memory','RAM in GiB',1048576]]) {
    const value=Number(request[key]);
    if(String(request[key] ?? '').trim()==='' || !integer(value) || value<1 || value>max) errors.push(`${label} must be a whole number from 1 to ${count(max)}.`);
    parsed[key]=value;
  }
  if(!request.partition || !request.model) errors.push('Choose a partition and GPU model.');
  const section=status.sections?.compute, nodes=section?.data?.nodes, check=section?.data?.checks?.nodes;
  const source={available:Array.isArray(nodes) && nodes.length>0,current:current(check,section?.cadence_seconds,online,now),
    observed:check?.last_success_at || section?.last_success_at || null};
  const policy=policyFor(status,parsed,online,now);
  const result={errors,source,policy,matches:[],unknown:[],blocked:[],hardwareCount:0,considered:0};
  if(errors.length || !source.available) return result;
  const requestedMemory=BigInt(parsed.memory)*GIB, seen=new Set();
  for(const node of nodes) {
    if(!node.name || seen.has(node.name) || !node.partitions?.includes(parsed.partition)) continue;
    seen.add(node.name);result.considered++;
    if(!['idle','mixed'].includes(node.category) || node.state?.some(state=>
      /^(DOWN|DRAIN|FAIL|RESERVED|PLANNED|NO_RESPOND|FUTURE|UNKNOWN|POWERING_DOWN)/.test(state))) continue;
    const cpu=available(node.cpu), gpu=available(node.gpu), ram=memory(node);
    if(cpu==null || gpu==null || ram==null) {result.unknown.push(node.name);continue;}
    if(cpu<parsed.cpus || gpu<parsed.gpus || ram<requestedMemory) continue;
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

function resultNodes(analysis,status,toggle) {
  const {errors,source,policy,matches,unknown,blocked}=analysis;
  const title=errors.length ? 'Check the requested resources' : !source.available ? 'Node inventory unavailable' :
    source.current ? 'Hardware matches' : 'Matches in saved readings';
  const summary=el('div',{id:'fit-summary',class:'fit-summary',role:'status'},
    el('strong',{id:'fit-count'},errors.length || !source.available ? '—' : count(matches.length)),
    el('span',{},title));
  const stamp=el('p',{id:'fit-stamp',class:'help',title:dateTime(source.observed)},source.observed ?
    [source.current ? 'Checked ' : 'Cached ',observedTime(source.observed),' · node availability'] : 'Node availability has not been verified.');
  const messages=errors.map(message=>el('p',{class:'warning-text'},message));
  if(source.available && !source.current) messages.push(el('p',{class:'warning-text'},'These saved readings do not establish current availability.'));
  if(unknown.length) messages.push(el('p',{class:'warning-text'},`${count(unknown.length)} eligible nodes have incomplete CPU, GPU model or scheduler RAM readings.`));
  if(blocked.length) messages.push(el('p',{class:'warning-text'},`${count(blocked.length)} hardware matches are excluded by the reported account policy or model-specific QoS cap.`));
  if(source.available && !errors.length && !matches.length && !unknown.length && !blocked.length) messages.push(el('p',{class:'help'},
    analysis.considered ? 'No reported node has all requested resources available together.' : 'No nodes were reported in the selected partition.'));
  const resource=(label,value)=>el('div',{},el('dt',{},label),el('dd',{},value));
  const shown=view.expanded ? matches : matches.slice(0,4);
  const list=el('ul',{id:'fit-nodes',class:'fit-nodes'},shown.map(node=>el('li',{'data-node':node.name},
    el('div',{class:'fit-node-title'},el('strong',{class:'mono'},node.name),
      badge(!source.current ? 'Saved' : policy.verified ? 'Resource match' : 'Policy unverified',source.current && policy.verified ? 'good' : 'warning')),
    el('dl',{},resource('Candidate GPUs',node.types.map(type=>`${count(type.gpus)} ${type.model.toUpperCase()}`).join(' / ')),
      resource('Candidate CPUs',count(node.cpus)),resource('Scheduler RAM',bytes(node.memory))))));
  const policyNode=el('div',{id:'fit-policy',class:'fit-policy'},
    el('strong',{},`Policy reference · ${status.account || 'account unverified'}`),
    [...policy.blockers,...policy.notes].map(message=>el('p',{class:policy.blockers.includes(message) ? 'warning-text' : 'help'},message)),
    el('p',{class:'help'},'Existing allocations may consume per-user caps. Association rules, reservations and CryoSPARC service-account access are not verified.'));
  const more=matches.length>4 ? el('button',{id:'fit-more',class:'fit-more',type:'button','aria-controls':'fit-nodes',
    'aria-expanded':String(view.expanded),onclick:()=>{view.expanded=!view.expanded;toggle();}},
    view.expanded ? 'Show fewer nodes' : `Show all ${count(matches.length)} nodes`) : null;
  return [summary,stamp,...messages,list,...(more ? [more] : []),policyNode,
    el('p',{class:'help fit-note'},'This checks candidate GPUs of one model, CPUs and scheduler RAM on the same eligible node. Presets are starting points. GPU VRAM, software compatibility and a start time are not established.')];
}

export function fitOptions(status,request) {
  const nodes=status.sections?.compute?.data?.nodes || [];
  const partitions=[...new Set(['gpu',request.partition,...nodes.flatMap(node=>node.partitions || []),
    ...(status.sections?.policy?.data?.partitions || []).map(row=>row.name)])].sort();
  const models=[...new Set([request.model,...nodes.flatMap(node=>(node.gpus || []).map(row=>row.model))])]
    .filter(model=>!['any','gpu','unknown'].includes(model)).sort();
  return {partitions,models};
}

export function renderFit(status,online) {
  const root=el('section',{id:'fit-planner',class:'fit-planner','aria-labelledby':'fit-title'});
  function draw() {
    const focused=document.activeElement?.id;
    const {partitions,models}=fitOptions(status,view);
    const results=el('div',{id:'fit-results',class:'fit-results'});
    const update=()=>results.replaceChildren(...resultNodes(fitAnalysis(status,view,online),status,()=>{
      update();results.querySelector('#fit-more')?.focus({preventScroll:true});
    }));
    const preset=el('select',{id:'fit-preset',onchange:event=>{
      view.preset=event.target.value;
      const choice=fitPresets[view.preset];
      if(choice) for(const key of ['gpus','cpus','memory']) view[key]=String(choice[key]);
      draw();
    }},Object.entries(fitPresets).map(([value,item])=>el('option',{value},item.label)),el('option',{value:'custom'},'Custom request'));
    preset.value=view.preset;
    const input=(key,label,max)=>{
      const control=el('input',{id:'fit-'+key,type:'number',min:1,max,step:1,value:view[key],inputMode:'numeric',
        'aria-describedby':'fit-request-help',oninput:event=>{
          view[key]=event.target.value;view.preset='custom';preset.value='custom';update();
        }});
      return el('label',{class:key==='memory' ? 'fit-memory-field' : ''},el('span',{},label),control);
    };
    const select=(key,label,options)=>{
      const control=el('select',{id:'fit-'+key,onchange:event=>{view[key]=event.target.value;update();}},
        options.map(([value,text])=>el('option',{value},text)));
      control.value=view[key];
      return el('label',{},el('span',{},label),control);
    };
    root.replaceChildren(el('div',{class:'fit-heading'},el('h3',{id:'fit-title'},'Single-node fit'),
      el('p',{id:'fit-request-help',class:'help'},'Edit a CryoSPARC preset to match your job.')),
      el('div',{class:'fit-controls'},el('label',{class:'fit-preset-field'},el('span',{},'Preset'),preset),
        input('gpus','GPUs',64),input('cpus','CPUs',65536),input('memory','RAM · GiB',1048576),
        select('model','GPU model',[['any','Any one model'],...models.map(model=>[model,model.toUpperCase()])]),
        select('partition','Partition',partitions.map(name=>[name,name]))),results);
    update();
    if(focused?.startsWith('fit-')) root.querySelector('#'+focused)?.focus({preventScroll:true});
  }
  draw();
  return root;
}

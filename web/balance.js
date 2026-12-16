import {filteredBuckets,planningData} from './insights.js';
import {labModel} from './lab.js';

const GIB=1024n**3n;
export const balanceRatios=Object.freeze([1,1.25,1.5,2]);
const count=n=>Number.isSafeInteger(n) && n>=0;
const positive=n=>count(n) && n>0;
const bytes=n=>typeof n==='string' && /^\d{1,40}$/.test(n) ? BigInt(n) : null;
const name=n=>typeof n==='string' && /^[A-Za-z0-9_.+-]{1,128}$/.test(n);
const sum=values=>values.every(count) && count(values.reduce((a,b)=>a+b,0)) ? values.reduce((a,b)=>a+b,0) : null;
const fraction=(a,b)=>Number(a*1000000n/b)/1000000;

function check(section,key,online,now) {
  const source=section?.data?.checks?.[key], when=source?.last_success_at || null;
  const at=Date.parse(when), interval=Number(section?.cadence_seconds || 120)*2000;
  return {when,cached:!(online && ['ok','partial'].includes(section?.collection_state) &&
    source?.state==='ok' && Number.isFinite(at) && now>=at && now-at<=interval)};
}

function inventory(status,online,now) {
  const section=status.sections?.compute, raw=section?.data?.nodes;
  const stamp=check(section,'nodes',online,now), hosts=new Map(), duplicates=new Set();
  for(const node of Array.isArray(raw) ? raw : []) {
    if(!name(node?.name)) continue;
    if(hosts.has(node.name)) {duplicates.add(node.name);continue;}
    const cpus=node.cpu?.total,gpus=node.gpu?.total,memory=bytes(node.memory_total_bytes), types=node.gpus;
    const homogeneous=Array.isArray(types) && types.length===1 && name(types[0].model) &&
      !['gpu','unknown','mixed','cpu'].includes(types[0].model) && types[0].total===gpus;
    hosts.set(node.name,positive(cpus) && positive(gpus) && memory>0n && homogeneous ?
      {cpus,gpus,memory_bytes:String(memory),model:types[0].model.toLowerCase(),partitions:node.partitions} : null);
  }
  for(const key of duplicates) hosts.set(key,null);
  return {available:Array.isArray(raw) && raw.length>0,...stamp,hosts};
}

function efficiency(value,jobs) {
  if(!value || value.completed!==jobs) return null;
  const keys=['completed','cpu_jobs','cpu_seconds','cpu_allocated_seconds','memory_jobs','peak_kib',
    'memory_allocated_kib','gpu_jobs','gpu_telemetry_jobs','gpu_seconds'];
  const result={};
  for(const key of keys) {
    const n=value[key];
    if(typeof n!=='number' || !Number.isFinite(n) || n<0 || (key.endsWith('_jobs') && (!count(n) || n>jobs))) return null;
    result[key]=n;
  }
  if(result.cpu_seconds>result.cpu_allocated_seconds || result.peak_kib>result.memory_allocated_kib ||
    result.gpu_telemetry_jobs>result.gpu_jobs) return null;
  return result;
}

function profile(raw,bucket,member,hosts,ratio,live=false) {
  const host=hosts.get(raw.node), memory=bytes(raw.memory_bytes), allocatedMemory=bytes(raw.allocated_memory_bytes);
  const gpus=bucket.gpus, cpus=raw.cpus, grantedCpu=raw.allocated_cpus, grantedGpu=raw.allocated_gpus;
  if(!host) return {reason:'Host capacity is missing, mixed-model or ambiguous.'};
  if(!Array.isArray(host.partitions) || !host.partitions.includes(bucket.partition))
    return {reason:'The current host is not verified in the recorded partition.'};
  if(!name(bucket.model) || ['mixed','unknown','cpu'].includes(bucket.model) ||
    (bucket.model!=='gpu' && bucket.model.toLowerCase()!==host.model)) return {reason:'The GPU request model is incompatible with current host evidence.'};
  if(!positive(raw.jobs) || !positive(cpus) || !positive(gpus) || memory==null || memory<=0n ||
    !positive(grantedCpu) || !positive(grantedGpu) || allocatedMemory==null || allocatedMemory<=0n)
    return {reason:'Requested or granted CPU, GPU or RAM amounts are missing.'};
  const hostMemory=BigInt(host.memory_bytes);
  if(cpus>host.cpus || gpus>host.gpus || memory>hostMemory || grantedCpu>host.cpus ||
    grantedGpu>host.gpus || allocatedMemory>hostMemory || cpus>grantedCpu || gpus>grantedGpu || memory>allocatedMemory)
    return {reason:'Requested and granted resources do not fit the same current host.'};
  const C=BigInt(cpus),G=BigInt(gpus),HC=BigInt(host.cpus),HG=BigInt(host.gpus), scale=BigInt(ratio*4);
  const high={cpu:C*HG*4n>HC*G*scale,memory:memory*HG*4n>hostMemory*G*scale};
  const partialGpu=gpus<host.gpus;
  const partial_gpu_all={cpu:partialGpu && cpus===host.cpus,memory:partialGpu && memory===hostMemory};
  const fit={gpu:Math.floor(host.gpus/gpus),cpu:Math.floor(host.cpus/cpus),memory:Number(hostMemory/memory)};
  fit.combined=Math.min(fit.gpu,fit.cpu,fit.memory);fit.limited=fit.combined<fit.gpu;
  const proportionalMemory=hostMemory*G/HG, wholeMemory=proportionalMemory/GIB;
  const cpuBenchmark=HC*G/HG;
  const measured=efficiency(raw.efficiency,raw.jobs);
  const peak=positive(raw.max_peak_kib) && BigInt(raw.max_peak_kib)*1024n<=allocatedMemory ? raw.max_peak_kib : null;
  const {partitions,...hostValues}=host;
  return {account:member.name,label:member.label || member.name,partition:bucket.partition,model:bucket.model,
    model_basis:'requested',node:raw.node,jobs:raw.jobs,elapsed_seconds:count(raw.elapsed_seconds) ? raw.elapsed_seconds : null,
    ...(live ? {id:count(raw.id) ? raw.id : null,array_task_id:count(raw.array_task_id) ? raw.array_task_id : null} : {}),
    requested:{cpus,gpus,memory_bytes:String(memory)},
    allocated:{cpus:grantedCpu,gpus:grantedGpu,memory_bytes:String(allocatedMemory)},host:hostValues,
    shares:{cpu:100*fraction(C,HC),memory:100*fraction(memory,hostMemory),gpu:100*fraction(G,HG)},
    allocated_shares:{cpu:100*fraction(BigInt(grantedCpu),HC),memory:100*fraction(allocatedMemory,hostMemory),gpu:100*fraction(BigInt(grantedGpu),HG)},
    multiples:{cpu:fraction(C*HG,HC*G),memory:fraction(memory*HG,hostMemory*G)},high,partial_gpu_all,fit,
    benchmark:{cpus:Math.max(1,Number(cpuBenchmark)),memory_gib:Number(wholeMemory),memory_bytes:String(wholeMemory*GIB),
      proportional_memory_bytes:String(proportionalMemory),rounded:'down'},efficiency:measured,max_peak_kib:peak};
}

function counts(profiles,total,unknown=0) {
  const n=predicate=>sum(profiles.filter(predicate).map(p=>p.jobs));
  const checked_jobs=n(()=>true);
  return {total_jobs:total,checked_jobs,unverified_jobs:total!=null && checked_jobs!=null ? Math.max(0,total-checked_jobs) : null,
    unknown_request_jobs:unknown,high_jobs:n(p=>p.high.cpu || p.high.memory),cpu_high_jobs:n(p=>p.high.cpu),
    memory_high_jobs:n(p=>p.high.memory),all_cpu_jobs:n(p=>p.partial_gpu_all.cpu),all_memory_jobs:n(p=>p.partial_gpu_all.memory),
    partial_gpu_all_jobs:n(p=>p.partial_gpu_all.cpu || p.partial_gpu_all.memory),fit_limited_jobs:n(p=>p.fit.limited)};
}
function collect(members,available,cached,partial,when,totals,profiles,unknown,gaps) {
  profiles.sort((a,b)=>Number(b.fit.limited)-Number(a.fit.limited) ||
    Number(b.high.cpu || b.high.memory)-Number(a.high.cpu || a.high.memory) || b.jobs-a.jobs || a.label.localeCompare(b.label) || a.node.localeCompare(b.node));
  const rows=members.map(m=>{
    const selected=profiles.filter(p=>p.account===m.name), total=totals.get(m.name);
    return {name:m.name,label:m.label || m.name,...counts(selected,total,unknown.get(m.name) || 0),profiles:selected};
  });
  const total=available ? sum(rows.map(r=>r.total_jobs)) : null;
  const summary=counts(profiles,total,sum([...unknown.values()]));
  return {available,cached,partial:partial || summary.unverified_jobs!==0 || summary.unknown_request_jobs>0,
    when,...summary,rows,profiles,gaps};
}

function history(data,members,filters,hosts,ratio) {
  const selected=members.filter(m=>!filters.account || m.name===filters.account), byName=new Map(selected.map(m=>[m.name,m]));
  const totals=new Map(selected.map(m=>[m.name,data.available ? 0 : null])), unknown=new Map(), profiles=[],gaps=[];
  let partial=data.partial || (!!filters.account && !byName.has(filters.account));
  for(const bucket of filteredBuckets(data,filters)) {
    const member=byName.get(bucket.account);if(!member) continue;
    const completed=bucket.efficiency?.completed;
    if(bucket.gpus===0) continue;
    if(!positive(bucket.gpus)) {
      unknown.set(member.name,sum([unknown.get(member.name) || 0,count(completed) ? completed : 0]));partial=true;continue;
    }
    const previous=totals.get(member.name);
    totals.set(member.name,previous!=null && count(completed) ? sum([previous,completed]) : null);
    if(!count(completed) || !Array.isArray(bucket.balance) ||
      bucket.balance.some(p=>!positive(p?.jobs)) || sum(bucket.balance.map(p=>p.jobs))==null || sum(bucket.balance.map(p=>p.jobs))>completed) {
      partial=true;gaps.push({account:member.name,jobs:count(completed) ? completed : null,reason:'Completed request profiles are incomplete or inconsistent.'});continue;
    }
    for(const raw of bucket.balance) {
      const row=profile(raw,bucket,member,hosts,ratio);
      if(row.reason) gaps.push({account:member.name,jobs:raw.jobs,reason:row.reason});else profiles.push(row);
    }
  }
  if(filters.account && !byName.has(filters.account)) return collect([],false,data.cached,true,data.when,totals,profiles,unknown,gaps);
  return collect(selected,data.available && selected.length>0,data.cached,partial,data.when,totals,profiles,unknown,gaps);
}

// Apply the same fit rules to validated daily summaries and rolling weekly requests.
export function dailyBalance(status,data,online,now) {
  const nodes=inventory(status,online,now);
  const result=history(data,data.members,{},nodes.hosts,1.5);
  result.cached ||= nodes.cached;
  return result;
}

function requestedModel(job) {
  const types=job.requested_gpu_types;
  if(!types || typeof types!=='object' || Array.isArray(types)) return 'unknown';
  const entries=Object.entries(types);
  if(!entries.length || !entries.every(([model,n])=>name(model) && positive(n)) ||
    sum(entries.map(([,n])=>n))!==job.requested_gpus) return 'unknown';
  if(entries.length!==1) return 'mixed';
  return name(entries[0][0]) ? entries[0][0].toLowerCase() : 'unknown';
}

function currentMembers(status,fallback=[]) {
  const source={...status,sections:{compute:{data:null},quotas:{data:null},history:{data:null},...status.sections}};
  let members;
  try {members=labModel(source).rows;} catch {members=[];}
  return members.length ? members : fallback.map(m=>({...m,jobs:null}));
}

export function liveChoices(status) {
  const choices=new Map();
  for(const member of currentMembers(status)) {
    const group=member.jobs;
    if(!Array.isArray(group?.rows) || group.account!==member.name || (group.id!=null && group.id!==member.id)) continue;
    for(const job of group.rows) {
      const model=requestedModel(job);
      if(job.state!=='RUNNING' || job.pending || !positive(job.requested_gpus) || !name(job.partition) || model==='unknown') continue;
      const choice={model,partition:job.partition,gpus:job.requested_gpus};
      choices.set(JSON.stringify(choice),choice);
    }
  }
  return [...choices.values()].sort((a,b)=>a.partition.localeCompare(b.partition) || a.model.localeCompare(b.model) || a.gpus-b.gpus);
}

function live(status,members,filters,hosts,ratio,online,now) {
  const section=status.sections?.compute, selected=members.filter(m=>!filters.account || m.name===filters.account);
  const profiles=[],gaps=[],totals=new Map(),unknown=new Map(), times=[];let known=0,cached=false,partial=false;
  for(const member of selected) {
    const key=member.name===status.account ? 'jobs' : member.name===status.service_account ? 'cryosparc_jobs' : 'lab_jobs';
    const stamp=check(section,key,online,now), group=member.jobs;
    if(!Array.isArray(group?.rows) || group.account!==member.name || (group.id!=null && group.id!==member.id)) {
      totals.set(member.name,null);partial=true;continue;
    }
    known++;cached ||= stamp.cached;if(stamp.when) times.push(stamp.when);
    let total=0,unclassified=0;
    const requests=group.rows.filter(j=>j.state==='RUNNING' && !j.pending).map(job=>({job,account:member.name,
      partition:job.partition || 'unknown',model:requestedModel(job),gpus:job.requested_gpus}));
    for(const bucket of filteredBuckets({buckets:requests},filters)) {
      const job=bucket.job;
      if(job.requested_gpus===0 && job.gpus===0) continue;
      if(!positive(job.requested_gpus) && !positive(job.gpus)) {unclassified++;continue;}
      total++;
      if(job.requested_nodes!==1 || !name(job.nodes)) {
        gaps.push({account:member.name,jobs:1,reason:'A single requested and allocated node is not verified.'});continue;
      }
      const row=profile({node:job.nodes,jobs:1,cpus:job.requested_cpus,memory_bytes:job.requested_memory_bytes,
        allocated_cpus:job.cpus,allocated_gpus:job.gpus,allocated_memory_bytes:job.allocated_memory_bytes,
        id:job.id,array_task_id:job.array_task_id},bucket,member,hosts,ratio,true);
      if(row.reason) gaps.push({account:member.name,jobs:1,reason:row.reason});else profiles.push(row);
    }
    totals.set(member.name,total);unknown.set(member.name,unclassified);
  }
  partial ||= !selected.length || !Array.isArray(section?.data?.lab?.members);
  return collect(selected,known>0,cached,partial,times.sort()[0] || null,totals,profiles,unknown,gaps);
}

// This is a resource-shape comparison against current host totals. It does not
// infer CPU/GPU utilization, wasted GPUs, or whether another job can start now.
export function balanceModel(status,filters={},online=true,ratio=1.5,now=Date.now()) {
  const selection=Object.fromEntries(['account','partition','model','gpus'].map(k=>[k,filters[k]==null ? '' : String(filters[k])]));
  const chosen=balanceRatios.includes(Number(ratio)) ? Number(ratio) : 1.5;
  const data=planningData(status,online,now), nodes=inventory(status,online,now);
  const members=currentMembers(status,data.members);
  const identities=new Map(members.filter(m=>!m.former).map(m=>[m.name,m]));
  const allowed=new Set(data.members.filter(m=>identities.get(m.name)?.id===m.id).map(m=>m.name));
  const scoped={...data,members:data.members.filter(m=>allowed.has(m.name)),buckets:data.buckets.filter(b=>allowed.has(b.account))};
  const historical=history(scoped,scoped.members,selection,nodes.hosts,chosen);
  const running=live(status,[...identities.values()],selection,nodes.hosts,chosen,online,now);
  historical.cached ||= nodes.cached;running.cached ||= nodes.cached;
  historical.inventory_when=nodes.when;running.inventory_when=nodes.when;
  return {filters:selection,ratio:chosen,inventory:{available:nodes.available,cached:nodes.cached,when:nodes.when},history:historical,live:running};
}

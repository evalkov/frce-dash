import {badge, bytes, count, el, empty, observedTime} from './ui.js';
import {filteredBuckets, planningData, planningFilters} from './insights.js';

const state={account:'',partition:'',model:''};
const validCount=n=>Number.isSafeInteger(n) && n>=0;
const amount=n=>Number.isFinite(n) && n>=0;
const ratioFormat=new Intl.NumberFormat(undefined,{maximumFractionDigits:1});
const hourFormat=new Intl.NumberFormat(undefined,{maximumFractionDigits:2});
const hours=n=>n==null ? '—' : n>0 && n<36 ? '<0.01' : hourFormat.format(n/3600);
const pct=n=>n==null ? '—' : n>0 && n<0.1 ? '<0.1%' : ratioFormat.format(n)+'%';
const memory=kib=>bytes(BigInt(Math.round(kib*1024)));
const of=(a,b)=>count(a)+' of '+count(b);

function measured(records,key,numerator,denominator) {
  // Check the pair in each bucket before summing. This prevents a missing
  // measurement on one account from borrowing capacity from another.
  let jobs=0,used=0,allocated=0,invalid=false;
  for(const record of records) {
    const n=record[key],a=record[numerator],b=record[denominator];
    if(n===0) continue;
    if(!validCount(n) || n>record.completed || !amount(a) || !amount(b) || !a || a>b) {
      invalid=true;
      continue;
    }
    jobs+=n;
    used+=a;
    allocated+=b;
  }
  return {jobs,used,allocated,invalid,pct:jobs ? 100*used/allocated : null};
}

function aggregate(buckets) {
  const records=buckets.map(b=>b.efficiency).filter(r=>validCount(r?.completed));
  const completed=buckets.length && !records.length ? null : records.reduce((n,r)=>n+r.completed,0);
  const cpu=measured(records,'cpu_jobs','cpu_seconds','cpu_allocated_seconds');
  const memory=measured(records,'memory_jobs','peak_kib','memory_allocated_kib');
  const gpu={jobs:0,telemetry:0,seconds:0};
  for(const {completed,gpu_jobs:n,gpu_seconds:s,gpu_telemetry_jobs:t} of records) {
    if(!validCount(n) || n>completed) {
      gpu.jobs=gpu.seconds=gpu.telemetry=null;
      break;
    }
    if(!n) continue;
    gpu.jobs+=n;
    gpu.seconds=gpu.seconds!=null && amount(s) ? gpu.seconds+s : null;
    gpu.telemetry=gpu.telemetry!=null && validCount(t) && t<=n ? gpu.telemetry+t : null;
  }
  const partial=records.length!==buckets.length || cpu.invalid || memory.invalid ||
    gpu.seconds==null || gpu.telemetry==null;
  return {completed,cpu,memory,gpu,partial};
}

export function efficiencySummary(data,filters={account:'',partition:'',model:''}) {
  if(!data.available) return {completed:null,rows:[]};
  const groups=new Map(data.members.map(m=>[m.name,[]]));
  for(const bucket of filteredBuckets(data,filters)) groups.get(bucket.account)?.push(bucket);
  const selected=[...groups.values()].flat();
  const total=aggregate(selected);
  if(!selected.length && (data.partial || (filters.account && !groups.has(filters.account)))) {
    total.completed=null;
  }
  const rows=data.members.map(({name,label})=>({name,label:label || name,...aggregate(groups.get(name))}))
    .filter(row=>row.completed!==0)
    .sort((a,b)=>(b.completed ?? -1)-(a.completed ?? -1) || a.label.localeCompare(b.label));
  return {...total,rows,partial:data.partial || total.partial};
}

function bar(value) {
  return el('div',{class:'efficiency-bar'+(value==null ? ' missing' : ''),'aria-hidden':'true'},
    value==null ? null : el('span',{style:{width:Math.min(100,value)+'%'}}));
}

function usage(row,key,compact=false) {
  const cpu=key==='cpu';
  const {jobs,used,allocated,invalid,pct:value}=row[key];
  const sample=invalid && !jobs ? 'Coverage unknown' : of(jobs,row.completed)+' jobs measured';
  const amounts=cpu ? hours(used)+' / '+hours(allocated)+' CPU-hours' :
    memory(used)+' / '+memory(allocated)+' allocated';
  return el('div',{id:compact ? null : 'efficiency-'+key,class:'efficiency-'+key},
    el('span',{class:'efficiency-label'},cpu ? 'CPU time used' : 'Memory peak ratio'),
    el('strong',{},pct(value)),bar(value),
    compact ? null : el('span',{},jobs ? amounts : 'No comparable readings'),
    el('small',{},sample));
}

function telemetry({gpu},compact=false) {
  const {jobs,telemetry,seconds}=gpu;
  const coverage=jobs==null || telemetry==null ? 'Coverage unknown' : !jobs ? 'No GPU readings' : of(telemetry,jobs);
  const allocation=seconds==null ? 'Allocation unknown' : hours(seconds)+' GPU-hours allocated';
  return el('div',{id:compact ? null : 'efficiency-gpu',class:'efficiency-gpu'},
    el('span',{class:'efficiency-label'},'GPU jobs with telemetry'),
    el('strong',{},coverage),bar(jobs && telemetry!=null ? 100*telemetry/jobs : null),
    jobs===0 ? null : el(compact ? 'small' : 'span',{},allocation),
    compact ? null : el('small',{},'Utilization unavailable'));
}

function members(rows) {
  return el('div',{id:'efficiency-members'},
    el('div',{class:'efficiency-columns','aria-hidden':'true'},
      ['Account','CPU time used','Memory peak ratio','GPU jobs with telemetry'].map(label=>el('span',{},label))),
    el('ul',{'aria-label':'Allocation efficiency by account'},rows.map(row=>
      el('li',{},el('div',{class:'efficiency-name'},
        el('strong',{title:row.name},row.label),
        el('small',{},row.completed==null ? 'No measurements' :
          count(row.completed)+(row.completed===1 ? ' completed job' : ' completed jobs'))),
        row.completed==null ? null : [usage(row,'cpu',true),usage(row,'memory',true),telemetry(row,true)]))));
}

function results(data,online) {
  const model=efficiencySummary(data,state);
  const {completed,partial,rows}=model;
  const stamp=el('span',{id:'efficiency-stamp'},
    online ? null : badge('Offline','warning'),
    data.available && data.cached ? badge('Cached','warning') : null,
    partial ? badge('Partial','warning') : null,
    data.when ? el('span',{},'Checked ',observedTime(data.when)) : null);
  const heading=el('div',{class:'efficiency-count'},
    el('div',{},el('strong',{id:'efficiency-completed'},count(completed)),
      completed===1 ? ' completed job' : ' completed jobs'),stamp);
  if(!completed) return [heading,empty(completed==null ? 'Efficiency measurements are unavailable.' :
    'No completed jobs reported for this selection.')];
  return [heading,
    el('div',{id:'efficiency-summary'},usage(model,'cpu'),usage(model,'memory'),telemetry(model)),
    members(rows),
    el('p',{class:'help efficiency-method'},
      'CPU time is divided by allocated cores × elapsed time across measured jobs. ',
      'Memory compares summed batch peaks (MaxRSS) with summed allocations for single-node jobs with one single-task batch step. ',
      'Peaks can overstate sustained memory use. GPU-hours show allocated time only.')];
}

export function renderEfficiency(status,online) {
  const data=planningData(status,online);
  const body=el('div',{id:'efficiency-results','aria-live':'polite'});
  const draw=()=>body.replaceChildren(...results(data,online));
  // Updating just the results keeps keyboard focus on the selected filter.
  const filters=data.available ? planningFilters(data,state,draw,'efficiency') : null;
  draw();
  return el('section',{id:'efficiency','aria-labelledby':'efficiency-title'},
    el('h3',{id:'efficiency-title'},'Allocation efficiency'),
    el('p',{class:'help'},'Last 7 days by job end time · Current lab members and CryoSPARC jobs with a verified lab folder. ',
      'GPU models reflect requests.'),filters,body);
}

import {planningData} from './insights.js';
import {allocationTotals} from './efficiency.js';
import {dailyBalance} from './balance.js';
import {requestPatterns,requestPatternKey} from './request_view.js';

export const workloads={
  all:'All workloads',gpu:'All GPU jobs',single:'1 GPU',multi:'2+ GPUs',cpu:'CPU only'
};

const dayMs=86400000;
const count=n=>Number.isSafeInteger(n) && n>=0;
const day=d=>/^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isFinite(Date.parse(d)) &&
  new Date(d).toISOString().slice(0,10)===d;
const share=(n,total)=>total && n!=null ? 100*n/total : null;

function matches(bucket,workload) {
  const n=bucket.gpus;
  if(workload==='all') return true;
  if(!count(n)) return false;
  if(workload==='cpu') return n===0;
  return workload==='single' ? n===1 : workload==='multi' ? n>1 : n>0;
}

function summarize(buckets) {
  const usage=allocationTotals(buckets);
  const sum=key=>buckets.every(b=>count(b[key])) ? buckets.reduce((n,b)=>n+b[key],0) : null;
  const failed=sum('failed'),timeouts=sum('timeouts'),oom=sum('oom');
  const attempts=usage.completed!=null && failed!=null ? usage.completed+failed : null;
  const review=sum('cpu_review_seconds');
  const potential=usage.cpu.jobs && review!=null && review<=usage.cpu.allocated-usage.cpu.used+0.00001 ?
    review/3600 : null;
  const gpuHours=usage.gpu.jobs && usage.gpu.seconds!=null ? usage.gpu.seconds/3600 : null;
  return {...usage,attempts,failed,timeouts,oom,review:potential,gpuHours,
    failureRate:share(failed,attempts),timeoutRate:share(timeouts,attempts)};
}

function actionPatterns(balance,previous,lookback) {
  const patterns=requestPatterns(balance.profiles).filter(p=>p.fit.limited || p.high.cpu || p.high.memory ||
    p.partial_gpu_all.cpu || p.partial_gpu_all.memory);
  // Guard short-window advice with comparable historical peaks. Keep both
  // the primary totals and the trend strictly within the selected dates.
  if(patterns.length && previous) {
    const older=new Map(requestPatterns(previous.profiles).map(p=>[requestPatternKey(p),p]));
    for(const p of patterns) {
      const other=older.get(requestPatternKey(p));
      if(other?.max_peak_kib>(p.max_peak_kib || 0))
        p.historyPeak={kib:other.max_peak_kib,days:lookback};
    }
  }
  return patterns;
}

// Build a fresh calendar from the observed ET date. UTC arithmetic on date-only
// keys preserves intervening DST transitions without assuming 24 hours of work.
export function efficiencyReport(status,selection={},online=true,now=Date.now()) {
  const section=status.sections?.planning;
  const archive=section?.data?.efficiency_history;
  const days=selection.dates?.length || ([7,30,90].includes(selection.days) ? selection.days : 7);
  const workload=Object.hasOwn(workloads,selection.workload) ? selection.workload : 'gpu';
  const base=planningData(status,online,now);
  const unavailable={...base,available:false,days,workload};
  if(!base.available || !Array.isArray(archive?.buckets) || !day(archive.start_date) ||
      !day(archive.end_date) || archive.start_date>archive.end_date) return unavailable;

  // The shared calendar may extend past either end of a cached 90-day archive.
  const dates=selection.dates?.length ? selection.dates : Array.from({length:days},(_,i)=>new Date(Date.parse(archive.end_date)-
    (days-1-i)*dayMs).toISOString().slice(0,10));
  const covered=dates.filter(d=>d>=archive.start_date && d<=archive.end_date);
  const members=base.members,account=selection.account || '';
  // Apply the planner's live name + UID match even when only archived records exist.
  const data=planningData(status,online,now,archive.buckets);
  const known=new Map(members.map(m=>[m.name,[]]));
  const buckets=[],earlier=[];
  let omitted=0,invalid=false;
  for(const b of data.buckets) {
    if(!day(b.date) || b.date>archive.end_date || b.date<archive.start_date) {invalid=true;continue;}
    if(b.date>dates.at(-1)) continue;
    if(b.date<dates[0]) {
      if(b.gpus>0 && (!account || account===b.account) && matches(b,workload)) earlier.push(b);
      continue;
    }
    if(!count(b.efficiency?.completed) || !count(b.failed) || !count(b.timeouts) ||
        !count(b.oom) || b.timeouts+b.oom>b.failed) {invalid=true;continue;}
    if(!matches(b,workload)) {
      if(!count(b.gpus)) omitted+=b.efficiency.completed+b.failed;
      continue;
    }
    known.get(b.account).push(b);
    buckets.push(b);
  }
  const comparison=dailyBalance(status,{...data,buckets},online,now);
  const byAccount=new Map(comparison.rows.map(row=>[row.name,row]));
  const rows=members.map(({name,label})=>({name,label:label || name,...summarize(known.get(name)),
    balance:byAccount.get(name)})).filter(r=>r.attempts>0)
    .sort((a,b)=>b.cpu.allocated-a.cpu.allocated || b.attempts-a.attempts || a.label.localeCompare(b.label));
  const lab={name:'',label:status.personal_only ? 'My account' : 'Whole lab',...summarize(buckets),balance:comparison};
  const selected=account ? known.get(account) || [] : buckets;
  const focus=account ? rows.find(row=>row.name===account) : lab;
  const prior=earlier.length && focus?.balance.fit_limited_jobs ?
    dailyBalance(status,{...data,buckets:earlier},online,now) : null;
  const lookback=1+(Date.parse(archive.end_date)-Date.parse(archive.start_date))/dayMs;
  const byDate=new Map(dates.map(d=>[d,[]]));
  for(const b of selected) byDate.get(b.date).push(b);
  const points=dates.map(date=>{
    const s=summarize(byDate.get(date));
    return {date,cpu:s.cpu.pct,memory:s.memory.pct,failures:s.failureRate,gpuHours:s.gpuHours,
      completed:date>=archive.start_date && date<=archive.end_date ? s.completed : null};
  });
  return {available:true,days,workload,when:data.when,cached:data.cached,members,lab,rows,focus,points,
    start:covered[0],end:covered.at(-1),coverage:covered.length,omitted,
    partial:invalid || data.partial || lab.partial || Boolean(archive.skipped) ||
      covered.length<days || (archive.partial && archive.start_date<=dates[0] && days>=90),
    hardwareCached:comparison.cached,patterns:focus ? actionPatterns(focus.balance,prior,lookback) : []};
}

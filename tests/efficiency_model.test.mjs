import test from 'node:test';
import assert from 'node:assert/strict';
import {efficiencyReport} from '../web/efficiency_model.js';

const at='2026-11-04T18:00:00Z',now=Date.parse(at);
const roster=[{name:'a',label:'Amelia',id:1},{name:'svc',id:2},{name:'b',id:3}];
const gib=2**30;
function bucket(account='a',date='2026-11-04',gpus=1,used=10,allocated=100) {
  const efficiency={completed:1,cpu_jobs:1,cpu_seconds:used,cpu_allocated_seconds:allocated,memory_jobs:1,
    peak_kib:64*2**20,memory_allocated_kib:128*2**20,gpu_jobs:gpus?1:0,gpu_seconds:gpus*3600,gpu_telemetry_jobs:0};
  const profile={cpus:10,memory_bytes:String(128*gib),allocated_cpus:10,allocated_gpus:gpus,
    allocated_memory_bytes:String(128*gib),jobs:1,node:'node01',elapsed_seconds:3600,max_peak_kib:efficiency.peak_kib,efficiency};
  return {date,account,partition:gpus?'gpu':'norm',model:gpus?'l40s':'cpu',gpus,efficiency,
    failed:0,timeouts:0,oom:0,cpu_review_seconds:0,balance:gpus?[profile]:[]};
}
function failed(account='b') {
  const b=bucket(account);
  b.failed=3;b.oom=1;b.timeouts=2;b.balance=[];
  for (const k of Object.keys(b.efficiency)) b.efficiency[k]=0;
  return b;
}
function fixture(...buckets) {
  const archive={start_date:'2026-08-07',end_date:'2026-11-04',buckets,skipped:0,partial:false};
  const planning={collection_state:'ok',cadence_seconds:3600,data:{observed_at:at,members:roster,buckets:[],efficiency_history:archive}};
  const compute={collection_state:'ok',cadence_seconds:60,data:{lab:{members:structuredClone(roster)},
    checks:{nodes:{state:'ok',last_success_at:at}},
    nodes:[{name:'node01',partitions:['gpu'],cpu:{total:64},gpu:{total:4},
      gpus:[{model:'l40s',total:4}],memory_total_bytes:String(503*gib)}]}};
  return {account:'a',service_account:'svc',sections:{planning,compute}};
}
const read=(v,filters={})=>efficiencyReport(v,filters,true,now);

test('Lab totals use paired, weighted measurements, outcomes include failed-only users and timeout subsets',()=>{
  const a=bucket(),svc=bucket('svc','2026-11-04',2,90,900);
  a.cpu_review_seconds=50;
  svc.efficiency.memory_jobs=0;
  svc.efficiency.peak_kib=svc.efficiency.memory_allocated_kib=0;
  const r=read(fixture(a,svc,failed()));
  assert.equal(r.available,true);
  assert.equal(r.partial,false);
  assert.equal(r.lab.cpu.pct,10);
  assert.equal(r.lab.memory.pct,50);
  assert.equal(r.lab.memory.jobs,1);
  assert.equal(r.lab.gpuHours,3);
  assert.equal(r.lab.review,50/3600);
  assert.equal(r.lab.failureRate,60);
  assert.equal(r.lab.timeoutRate,40);
  assert.equal(r.lab.balance.fit_limited_jobs,1);
  assert.equal(r.lab.balance.checked_jobs,2);
  assert.equal(r.lab.gpu.telemetry,0);
  assert.equal(r.lab.gpu.pct,undefined);
  assert.equal(r.rows.find(r=>r.name==='svc').label,'CryoSPARC');
  const b=r.rows.find(r=>r.name==='b');
  assert.equal(b.failureRate,100);
  assert.equal(b.review,null);
  assert.equal(b.gpuHours,null);
  assert.equal(b.memory.pct,null);
  assert.equal(r.points.at(-1).failures,60);
  assert.equal(r.points[0].cpu,null);
});

test('7 / 30 / 90 Eastern dates preserve DST, lab comparison and account workload boundaries',()=>{
  const v=fixture(bucket(),bucket('svc','2026-11-03',2),bucket('a','2026-10-29',0),
    bucket('a','2026-10-28'),bucket('a','2026-10-06'),bucket('a','2026-10-05'),bucket('a','2026-08-07'));
  const focused=read(v,{account:'svc'});
  assert.equal(focused.start,'2026-10-29');
  assert.equal(focused.lab.completed,2);
  assert.equal(focused.focus.completed,1);
  assert.equal(focused.points.at(-1).gpuHours,null);
  assert.equal(focused.points.at(-2).gpuHours,2);
  assert.equal(focused.points.length,7);
  assert.equal(read(v,{days:30}).lab.completed,4);
  assert.equal(read(v,{days:90}).lab.completed,6);
  assert.equal(read(v,{days:90,workload:'all'}).lab.completed,7);
  assert.equal(read(v,{workload:'single'}).lab.completed,1);
  assert.equal(read(v,{workload:'multi'}).lab.gpuHours,2);
  assert.equal(read(v,{workload:'cpu'}).lab.gpuHours,null);
  assert.equal(read(v,{workload:'cpu'}).lab.completed,1);
  assert.equal(read(v,{account:'gone'}).focus,undefined);
});

test('the shared calendar preserves uncovered dates and excludes work outside the selection',()=>{
  const v=fixture(bucket(),bucket('a','2026-11-03'),bucket('a','2026-11-01'));
  const archive=v.sections.planning.data.efficiency_history;
  archive.start_date='2026-11-02';
  const dates=['2026-11-01','2026-11-02','2026-11-03','2026-11-04','2026-11-05'];
  const report=read(v,{dates});
  assert.equal(report.days,5);
  assert.equal(report.coverage,3);
  assert.equal(report.partial,true);
  assert.deepEqual(report.points.map(r=>r.completed),[null,0,1,1,null]);
  assert.equal(read(v,{dates:dates.slice(0,3)}).lab.completed,1);
  assert.equal(read(v,{dates:dates.slice(-1)}).coverage,0);
});

test('Historical memory guard matches full resource patterns without leaking other users or changing period totals',()=>{
  const higher=bucket('a','2026-09-12');
  higher.balance[0].max_peak_kib=127*2**20;
  const different=bucket('a','2026-09-12');
  different.balance[0].cpus=8;
  different.balance[0].max_peak_kib=128*2**20;
  const other=bucket('b','2026-09-11');
  other.balance[0].max_peak_kib=128*2**20;
  const v=fixture(bucket(),higher,other,different);
  const r=read(v);
  assert.equal(r.patterns.length,1);
  assert.equal(r.patterns[0].jobs,1);
  assert.deepEqual(r.patterns[0].historyPeak,{kib:127*2**20,days:90});
  assert.equal(r.patterns[0].benchmark.memory_gib,125);
  assert.equal(r.patterns[0].max_peak_kib,64*2**20);
  assert.equal(read(v,{days:90}).patterns[0].historyPeak,undefined);
});

test('Live identity and coverage checks exclude stale, former and unknown accounts',()=>{
  const v=fixture(bucket(),bucket('b'),bucket('other'),bucket('svc'));
  v.sections.compute.data.lab.members[0].id=10;
  v.sections.compute.data.lab.members[2].former=true;
  const r=read(v);
  assert.equal(r.partial,true);
  assert.deepEqual(r.rows.map(r=>r.name),['svc']);
  assert.equal(r.lab.cpu.jobs,1);
  assert.equal(r.lab.balance.checked_jobs,1);
  assert.equal(efficiencyReport(v,{},false,now).cached,true);
  const archive=v.sections.planning.data.efficiency_history;
  archive.start_date='2026-10-30';
  const short=read(v,{days:30});
  assert.equal(short.coverage,6);
  assert.equal(short.points[0].completed,null);
  assert.equal(short.points.at(-2).completed,0);
  delete v.sections.planning.data.efficiency_history;
  assert.equal(read(v).available,false);
});

test('Unknown GPU counts and invalid records are never quietly classified as CPU jobs or successful attempts',()=>{
  const a=bucket(),b=bucket('b'),c=failed();
  a.gpus=null;
  b.cpu_review_seconds=200;
  c.timeouts=4;
  const v=fixture(a,b,c);
  const r=read(v);
  assert.equal(r.omitted,1);
  assert.equal(r.lab.completed,1);
  assert.equal(r.lab.review,null);
  assert.equal(r.lab.failed,0);
  assert.equal(r.partial,true);
  assert.equal(read(v,{workload:'cpu'}).lab.attempts,0);
  assert.equal(read(v,{workload:'all'}).lab.attempts,2);
});

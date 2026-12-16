import test from 'node:test';
import assert from 'node:assert/strict';
import {balanceModel,balanceRatios,liveChoices} from '../web/balance.js';

const NOW=Date.parse('2026-12-16T19:00:00Z'), AT=new Date(NOW).toISOString(), GIB=1024n**3n;
const members=[{name:'owner',id:1},{name:'service',id:2},{name:'member',id:3}], former={name:'former',id:4,former:true};
const host=(name='cn001',changes={})=>({name,partitions:['gpu'],cpu:{total:64},gpu:{total:4},
  gpus:[{model:'l40s',total:4}],memory_total_bytes:String(503n*GIB),...changes});
const metrics=n=>({completed:n,cpu_jobs:n,cpu_seconds:n*100,cpu_allocated_seconds:n*36000,
  memory_jobs:n,peak_kib:n*64*1024**2,memory_allocated_kib:n*128*1024**2,
  gpu_jobs:n,gpu_telemetry_jobs:0,gpu_seconds:n*3600});
const raw=(jobs=1,changes={})=>({node:'cn001',cpus:10,memory_bytes:String(128n*GIB),
  allocated_cpus:10,allocated_gpus:1,allocated_memory_bytes:String(128n*GIB),
  jobs,elapsed_seconds:jobs*3600,efficiency:metrics(jobs),max_peak_kib:64*1024**2,...changes});
const bucket=(account='owner',rows=[raw()],changes={})=>({account,partition:'gpu',model:'l40s',gpus:1,
  efficiency:{completed:rows.reduce((sum,r)=>sum+r.jobs,0)},balance:rows,...changes});
const job=(id=99,changes={})=>({id,state:'RUNNING',pending:false,partition:'gpu',nodes:'cn001',requested_nodes:1,
  requested_cpus:10,requested_gpus:1,requested_gpu_types:{l40s:1},requested_memory_bytes:String(128n*GIB),
  cpus:10,gpus:1,gpu_types:{l40s:1},allocated_memory_bytes:String(128n*GIB),...changes});
function fixture(buckets=[bucket('owner',[raw(102)])]) {
  const check={state:'ok',last_success_at:AT}, common={collection_state:'ok',cadence_seconds:120,last_success_at:AT};
  return {account:'owner',service_account:'service',sections:{
    compute:{...common,data:{nodes:[host()],checks:Object.fromEntries(['nodes','jobs','cryosparc_jobs','lab_jobs'].map(k=>[k,{...check}])),
      own:{account:'owner',rows:[job()]},cryosparc:{account:'service',rows:[]},lab:{members,accounts:[{account:'member',id:3,rows:[]}]}}},
    planning:{...common,cadence_seconds:3600,data:{members:[...members,former],observed_at:AT,buckets}},
    history:{data:null},lab_history:{data:{members:[...members,former],accounts:[]}},
    quotas:{data:{members_1:{members:[...members,former],rows:[]}}}
  }};
}
const model=(s,filters={},online=true,ratio=1.5,now=NOW)=>balanceModel(s,filters,online,ratio,now);
const clone=x=>JSON.parse(JSON.stringify(x));

test('small proportional excess can reduce theoretical packing without reaching the 1.5 threshold',()=>{
  const result=model(fixture()), history=result.history,p=history.profiles[0];
  assert.equal(history.total_jobs,102);assert.equal(history.checked_jobs,102);assert.equal(history.high_jobs,0);
  assert.equal(history.fit_limited_jobs,102);assert.equal(history.rows[0].fit_limited_jobs,102);
  assert.deepEqual(p.fit,{gpu:4,cpu:6,memory:3,combined:3,limited:true});
  assert.equal(p.shares.gpu,25);assert.equal(p.shares.cpu,15.625);
  assert(Math.abs(p.multiples.memory-512/503)<0.000001);
  assert.deepEqual(p.host,{cpus:64,gpus:4,memory_bytes:String(503n*GIB),model:'l40s'});
  assert.equal(p.benchmark.cpus,16);assert.equal(p.benchmark.memory_gib,125);
  assert.equal(p.benchmark.proportional_memory_bytes,String(503n*GIB/4n));
  assert.equal(p.max_peak_kib,64*1024**2);assert.equal(p.efficiency.completed,102);
  assert.equal(result.live.profiles[0].id,99);assert.equal(result.live.fit_limited_jobs,1);
});

test('counts use requests, preserve larger grants, and count CPU/RAM overlap only once',()=>{
  const all=raw(3,{cpus:64,memory_bytes:String(503n*GIB),allocated_cpus:64,allocated_memory_bytes:String(503n*GIB)});
  const rounded=raw(2,{cpus:16,memory_bytes:String(125n*GIB),allocated_cpus:64,allocated_gpus:4,allocated_memory_bytes:String(503n*GIB)});
  const result=model(fixture([bucket('owner',[all,rounded])])).history;
  assert.equal(result.checked_jobs,5);assert.equal(result.high_jobs,3);
  assert.equal(result.cpu_high_jobs,3);assert.equal(result.memory_high_jobs,3);
  assert.equal(result.all_cpu_jobs,3);assert.equal(result.all_memory_jobs,3);assert.equal(result.partial_gpu_all_jobs,3);
  const p=result.profiles.find(p=>p.jobs===2);
  assert.equal(p.requested.gpus,1);assert.equal(p.allocated.gpus,4);
  assert.equal(p.shares.cpu,25);assert.equal(p.allocated_shares.cpu,100);assert.equal(p.high.cpu,false);
});

test('the strict chosen ratio and near-boundary RAM comparisons are exact',()=>{
  assert.deepEqual(balanceRatios,[1,1.25,1.5,2]);
  const s=fixture([bucket('owner',[raw(1,{cpus:24,allocated_cpus:24,memory_bytes:String(100n*GIB)})])]);
  assert.equal(model(s).history.cpu_high_jobs,0);
  assert.equal(model(s,{},true,1.25).history.cpu_high_jobs,1);
  assert.equal(model(s,{},true,2).history.cpu_high_jobs,0);
  assert.equal(model(s,{},true,'bad').ratio,1.5);
  const huge=2n**65n;s.sections.compute.data.nodes[0].memory_total_bytes=String(huge);
  const r=s.sections.planning.data.buckets[0].balance[0];r.memory_bytes=String(huge*3n/8n);r.allocated_memory_bytes=String(huge);
  assert.equal(model(s).history.memory_high_jobs,0);
  r.memory_bytes=String(huge*3n/8n+1n);
  assert.equal(model(s).history.memory_high_jobs,1);
});

test('historical totals expose missing profiles and reject incompatible host or request evidence',()=>{
  for(const change of [
    s=>{delete s.sections.planning.data.buckets[0].balance;},
    s=>{s.sections.planning.data.buckets[0].balance[0].node='cn[001-002]';},
    s=>{s.sections.planning.data.buckets[0].balance[0].memory_bytes=null;},
    s=>{s.sections.planning.data.buckets[0].balance[0].allocated_memory_bytes=null;},
    s=>{s.sections.planning.data.buckets[0].balance[0].allocated_cpus=8;},
    s=>{s.sections.planning.data.buckets[0].balance[0].cpus=65;},
    s=>{s.sections.compute.data.nodes[0].gpus=[{model:'l40s',total:2},{model:'a100',total:2}];},
    s=>{s.sections.compute.data.nodes[0].gpus=[{model:'a100',total:4}];},
    s=>{s.sections.compute.data.nodes[0].partitions=['norm'];},
    s=>{s.sections.compute.data.nodes.push(host());},
    s=>{s.sections.planning.data.buckets[0].balance[0].jobs=103;}
  ]) {
    const s=fixture();change(s);const result=model(s).history;
    assert.equal(result.total_jobs,102);assert.equal(result.checked_jobs,0);assert.equal(result.unverified_jobs,102);assert.equal(result.partial,true);
    assert.equal(result.profiles.length,0);
  }
  const s=fixture();s.sections.planning.data.buckets[0].efficiency.completed=103;
  assert.equal(model(s).history.unverified_jobs,1);
});

test('current identities and requested hardware filters exclude former/reused accounts and separate GPU counts',()=>{
  const s=fixture([bucket('owner'),bucket('service'),bucket('member'),bucket('former'),
    bucket('owner',[raw(2,{allocated_gpus:2})],{gpus:2,model:'gpu'})]);
  const result=model(s);assert.equal(result.history.total_jobs,5);assert(!result.history.rows.some(r=>r.name==='former'));
  assert.equal(result.history.rows.find(r=>r.name==='service').label,'CryoSPARC');
  const generic=model(s,{gpus:'2',model:'gpu'}).history;assert.equal(generic.total_jobs,2);assert.equal(generic.profiles[0].host.model,'l40s');
  assert.equal(model(s,{account:'owner',partition:'gpu',model:'l40s',gpus:'1'}).history.total_jobs,1);
  assert.equal(model(s,{partition:'absent'}).history.total_jobs,0);
  s.sections.compute.data.lab.members=[members[0],{...members[1],id:22},{...members[2],former:true}];
  assert.equal(model(s).history.total_jobs,3);
  assert.equal(model(s,{account:'former'}).history.available,false);
});

test('running live profiles use requests and their specific source time, excluding pending and unsupported multi-node jobs',()=>{
  const s=fixture();s.sections.compute.data.own.rows=[job(1),job(2,{state:'PENDING',pending:true}),
    job(3,{state:'COMPLETING'}),job(4,{nodes:'cn001,cn002',requested_nodes:2}),job(5,{requested_gpu_types:{a100:1}})];
  s.sections.compute.data.cryosparc.rows=[job(6,{requested_gpu_types:{gpu:1}})];
  s.sections.compute.data.checks.cryosparc_jobs={state:'error',last_success_at:new Date(NOW-5000).toISOString()};
  const result=model(s).live;
  assert.equal(result.total_jobs,4);assert.equal(result.checked_jobs,2);assert.equal(result.unverified_jobs,2);
  assert.equal(result.cached,true);assert.equal(result.when,new Date(NOW-5000).toISOString());
  assert.deepEqual(result.profiles.map(p=>p.id).sort((a,b)=>a-b),[1,6]);
  assert.equal(model(s,{account:'owner'}).live.cached,false);
  const filtered=model(s,{model:'gpu'}).live;assert.equal(filtered.total_jobs,1);assert.equal(filtered.profiles[0].account,'service');
  assert(filtered.profiles.every(p=>p.model_basis==='requested'));
});

test('missing live request fields never fall back to allocations and unknown GPU classification stays explicit',()=>{
  const s=fixture();s.sections.compute.data.own.rows=[job(1,{requested_cpus:null}),
    job(2,{requested_memory_bytes:null}),job(3,{requested_gpu_types:undefined}),job(4,{requested_gpus:null,gpus:null})];
  const result=model(s).live;
  assert.equal(result.total_jobs,3);assert.equal(result.checked_jobs,0);assert.equal(result.unverified_jobs,3);
  assert.equal(result.unknown_request_jobs,1);assert.equal(result.partial,true);
  s.sections.compute.data.own.rows=[job(1,{requested_gpus:0,gpus:0,requested_gpu_types:{}})];
  assert.equal(model(s).live.total_jobs,0);
});

test('live choices are unique requested-hardware combinations from current running identities',()=>{
  const s=fixture();s.sections.compute.data.own.rows=[job(1),job(2),job(3,{state:'PENDING',pending:true}),
    job(4,{requested_gpus:2,requested_gpu_types:{gpu:2}})];
  s.sections.compute.data.cryosparc.rows=[job(5,{requested_gpu_types:{a100:1}})];
  s.sections.compute.data.own.rows.push(job(7,{requested_gpu_types:{l40s:1,a100:1}}));
  s.sections.compute.data.lab.accounts.push({account:'former',id:4,rows:[job(6,{partition:'secret'})]});
  assert.deepEqual(liveChoices(s),[{model:'a100',partition:'gpu',gpus:1},{model:'gpu',partition:'gpu',gpus:2},{model:'l40s',partition:'gpu',gpus:1}]);
});

test('stale or missing history and inventory preserve honest coverage rather than new zeroes',()=>{
  const s=fixture();const offline=model(s,{},false);
  assert.equal(offline.history.cached,true);assert.equal(offline.live.cached,true);assert.equal(offline.history.checked_jobs,102);
  s.sections.compute.data.checks.nodes.state='error';assert.equal(model(s).history.cached,true);
  s.sections.planning.collection_state='partial';assert.equal(model(s).history.partial,true);
  delete s.sections.compute.data.nodes;assert.equal(model(s).history.checked_jobs,0);assert.equal(model(s).inventory.available,false);
  delete s.sections.planning;assert.equal(model(s).history.available,false);assert.equal(model(s).history.total_jobs,null);
  delete s.sections.compute.data.own;assert.equal(model(s,{account:'owner'}).live.total_jobs,null);
});

test('a missing denominator and incompatible efficiency do not invent measurements',()=>{
  const s=fixture();s.sections.planning.data.buckets[0].efficiency.completed=null;
  assert.equal(model(s).history.total_jobs,null);assert.equal(model(s).history.checked_jobs,0);
  const clean=fixture();clean.sections.planning.data.buckets[0].balance[0].efficiency.cpu_seconds=Infinity;
  clean.sections.planning.data.buckets[0].balance[0].max_peak_kib=999*1024**2;
  const p=model(clean).history.profiles[0];assert.equal(p.efficiency,null);assert.equal(p.max_peak_kib,null);assert.equal(p.jobs,102);
});

test('profile output and filters are serializable and source data is unchanged',()=>{
  const s=fixture(), original=clone(s), filters={account:'owner',gpus:1};
  const result=model(s,filters);assert.deepEqual(s,original);assert.deepEqual(filters,{account:'owner',gpus:1});
  assert.doesNotThrow(()=>JSON.stringify(result));
  assert(!JSON.stringify(result).includes('wasted'));
});

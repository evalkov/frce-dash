import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultRules,normalizeRules,quietActive,evaluateAlerts} from '../web/alert_rules.js';

const NOW=Date.parse('2026-12-16T17:00:00Z'), SECOND=Math.floor(NOW/1000), GIB=1024n**3n;
const members=[{name:'fixture-owner',id:12345},{name:'fixture-service',id:23456},{name:'fixture-member',id:34567}];
const former={name:'fixture-former',id:45678,former:true};
const resource=(total,candidate=total)=>({total,allocated:total-candidate,candidate,unknown:0});
const node=(name='n1',changes={})=>({name,partitions:['gpu'],category:'idle',state:['IDLE'],
  cpu:resource(64),gpu:resource(4),gpus:[{model:'l40s',...resource(4)}],
  memory_total_bytes:String(256n*GIB),memory_allocated_bytes:'0',...changes});
const iso=at=>new Date(at).toISOString();
const history=(member,at,recent=[])=>({account:member.name,id:member.id,observed_at:iso(at),skipped:0,
  days:[{date:iso(at).slice(0,10),cpu_seconds:1,gpu_seconds:1,models:{l40s:1}}],
  failures:{recent,undated:0}});
function snapshot(at=NOW,recent=[[],[],[]]) {
  const check={state:'ok',last_success_at:iso(at)}, common={collection_state:'ok',last_success_at:iso(at),cadence_seconds:120};
  return {account:members[0].name,service_account:members[1].name,sections:{
    compute:{...common,data:{nodes:[node()],checks:{nodes:{...check},lab_jobs:{...check}},lab:{members,accounts:[]}}},
    policy:{...common,cadence_seconds:3600,data:{account:members[0].name,
      partitions:[{name:'gpu',state:['UP'],access:'visible ACL permits',qos:'gpu'}],
      qos:{gpu:{gpu_limit:8,cpu_limit:128,gpu_types:{l40s:8}}}}},
    beegfs:{...common,data:{checks:Object.fromEntries(['pools','storage_targets','mirrors'].map(k=>[k,{...check}])),
      pools:[1,2,3].map(id=>({id,complete:true,capacity_scope:'reported target capacity',expected_count:2,reported_count:2,
        total_bytes:'1000',used_bytes:id===1 ? '950' : '500',usable_free_bytes:id===1 ? '50' : '500'}))}},
    history:{...common,cadence_seconds:3600,data:history(members[0],at,recent[0])},
    lab_history:{...common,cadence_seconds:3600,data:{members:[...members,former],observed_at:iso(at),
      accounts:[history(members[1],at,recent[1]),history(members[2],at,recent[2]),history(former,at,[[Math.floor(at/1000)-1,99]])]}},
    quotas:{data:{members_1:{members:[...members,former],rows:[]},members_2:{members:[...members,former],rows:[]}}}
  }};
}
function settings(...enabled) {
  const rules=defaultRules();for(const key of enabled) rules[key].enabled=true;return rules;
}
const run=(status,rules,state,now=NOW,online=true)=>evaluateAlerts(status,online,rules,state,now);
const clone=value=>JSON.parse(JSON.stringify(value));

test('all rules default off, settings normalize without silently lowering invalid requests',()=>{
  const a=defaultRules(),b=defaultRules();a.gpu.gpus=8;assert.equal(b.gpu.gpus,1);
  assert.equal(run(snapshot(),defaultRules()).events.length,0);
  const rules=normalizeRules({gpu:{enabled:'true',gpus:65,cpus:'16',memory:'bad',model:'l40s',partition:'gpu'},
    pool:{enabled:true,pool:3,percent:'95.25'},quiet:{enabled:true,start:'25:00',end:'08:00'},extra:'ignored'});
  assert.deepEqual(rules.gpu,{enabled:false,gpus:null,cpus:16,memory:null,model:'l40s',partition:'gpu'});
  assert.deepEqual(rules.pool,{enabled:true,pool:'3',percent:95.25});
  assert.equal(rules.quiet.start,'');assert.equal(rules.extra,undefined);
  for(const value of [true,'',-1,0,Infinity,{},'1.2','0x4']) assert.equal(normalizeRules({gpu:{gpus:value}}).gpu.gpus,null);
  assert.equal(normalizeRules({pool:{percent:90.001}}).pool.percent,null);
});

test('quiet hours use Eastern wall time, including midnight, boundaries, summer and DST repetition',()=>{
  const quiet={enabled:true,start:'22:00',end:'08:00'};
  for(const at of ['2026-12-17T03:00:00Z','2026-12-17T12:59:59Z','2026-07-17T02:00:00Z','2026-11-01T05:30:00Z','2026-11-01T06:30:00Z'])
    assert.equal(quietActive(quiet,Date.parse(at)),true,at);
  for(const at of ['2026-12-17T02:59:59Z','2026-12-17T13:00:00Z','2026-07-17T12:00:00Z'])
    assert.equal(quietActive(quiet,Date.parse(at)),false,at);
  assert.equal(quietActive({enabled:true,start:'09:00',end:'17:00'},NOW),true);
  assert.equal(quietActive({enabled:true,start:'08:00',end:'08:00'},NOW),true);
  assert.equal(quietActive({enabled:false,start:'broken'},NOW),false);
  assert.equal(quietActive(quiet,1e50),true);
  const rules=settings('gpu');rules.quiet={enabled:true,start:'08:00',end:'08:00'};
  const result=run(snapshot(),rules);assert.equal(result.events.length,0);assert.equal(result.readings.gpu.valid,false);
});

test('GPU matching requires simultaneous verified resources, eligible policy and complete readings',()=>{
  const rules=settings('gpu');rules.gpu={...rules.gpu,gpus:2,cpus:16,memory:128};
  let status=snapshot();status.sections.compute.data.nodes=[
    node('gpu-only',{cpu:resource(64,8)}),node('cpu-only',{gpu:resource(4,1)}),
    node('short-ram',{memory_allocated_bytes:String(200n*GIB)})];
  assert.equal(run(status,rules).events.length,0);
  status.sections.compute.data.nodes.push(node('fit'));
  const result=run(status,rules);assert.equal(result.events.length,1);assert.equal(result.readings.gpu.matches,1);
  for(const mutate of [
    s=>{s.sections.compute.collection_state='partial';},
    s=>{s.sections.compute.data.checks.nodes.state='error';},
    s=>{delete s.sections.compute.data.checks.nodes;},
    s=>{s.sections.policy.collection_state='error';},
    s=>{s.sections.policy.data.account='someone-else';},
    s=>{s.sections.compute.data.nodes.push(node('unknown',{memory_allocated_bytes:null}));}
  ]) {const data=clone(status);mutate(data);const out=run(data,rules);assert.equal(out.events.length,0);assert.equal(out.readings.gpu.current,false);}
  const blocked=clone(status);blocked.sections.policy.data.qos.gpu.gpu_limit=1;
  assert.equal(run(blocked,rules).readings.gpu.active,false);
});

test('GPU and pool alert once, preserve latches through outages and clear only on newer verified recovery',()=>{
  const rules=settings('gpu','pool');let result=run(snapshot(),rules);
  assert.deepEqual(result.events.map(e=>e.rule),['gpu','pool']);
  const original=clone(result.state);assert.equal(run(snapshot(),rules,result.state).events.length,0);assert.deepEqual(result.state,original);
  let recovery=snapshot(NOW+1000);recovery.sections.compute.data.nodes=[node('busy',{gpu:resource(4,0)})];
  recovery.sections.beegfs.data.pools[0].used_bytes='400';recovery.sections.beegfs.data.pools[0].usable_free_bytes='600';
  result=run(recovery,rules,result.state,NOW+1000,false);
  assert.equal(result.events.length,0);assert.equal(result.state.rules.gpu.latched,true);assert.equal(result.state.rules.pool.latched,true);
  result=run(recovery,rules,result.state,NOW+1000);
  assert.equal(result.state.rules.gpu.latched,false);assert.equal(result.state.rules.pool.latched,false);
  result=run(snapshot(NOW+2000),rules,result.state,NOW+2000);
  assert.equal(result.events.length,2);
});

test('identical and out-of-order timestamps cannot manufacture recovery or repeat an alert',()=>{
  const rules=settings('pool');let result=run(snapshot(),rules);
  const recovery=snapshot();recovery.sections.beegfs.data.pools[0].used_bytes='400';recovery.sections.beegfs.data.pools[0].usable_free_bytes='600';
  result=run(recovery,rules,result.state);assert.equal(result.state.rules.pool.latched,true);assert.equal(result.readings.pool.active,true);
  result=run(snapshot(NOW-1000),rules,result.state);assert.equal(result.events.length,0);assert.equal(result.readings.pool.current,false);
  assert.equal(result.state.rules.pool.latched,true);
  const mixed=snapshot(NOW+1000);mixed.sections.beegfs.data.checks.storage_targets.last_success_at=iso(NOW-1000);
  assert.equal(run(mixed,rules,result.state,NOW+1000).readings.pool.current,false);
});

test('pool threshold uses exact byte comparison and actual membership, target and mirror checks',()=>{
  const rules=settings('pool'), data=snapshot();
  const pool=data.sections.beegfs.data.pools[0], total=10n**24n;
  pool.total_bytes=String(total);pool.used_bytes=String(total*9n/10n-1n);pool.usable_free_bytes=String(total-BigInt(pool.used_bytes));
  assert.equal(run(data,rules).readings.pool.active,false);
  pool.used_bytes=String(total*9n/10n);pool.usable_free_bytes=String(total-BigInt(pool.used_bytes));
  assert.equal(run(data,rules).events.length,1);
  for(const mutate of [
    s=>{s.sections.beegfs.data.checks.storage_targets.last_success_at=iso(NOW-241000);},
    s=>{s.sections.beegfs.data.checks.pools.state='error';},
    s=>{s.sections.beegfs.data.checks.mirrors.state='error';},
    s=>{s.sections.beegfs.data.pools[0].complete=false;},
    s=>{s.sections.beegfs.data.pools[0].reported_count=1;},
    s=>{s.sections.beegfs.data.pools[0].usable_free_bytes=null;},
    s=>{s.sections.beegfs.data.pools[0].usable_free_bytes='0';},
    s=>{s.sections.beegfs.collection_state='partial';}
  ]) {const changed=clone(data);mutate(changed);assert.equal(run(changed,rules).readings.pool.current,false);}
  rules.pool.pool='3';rules.pool.percent=50;
  assert.equal(run(data,rules).events.length,1);
});

test('changing one rule or disabling it resets only its own latch',()=>{
  const rules=settings('gpu','pool');let result=run(snapshot(),rules);
  rules.gpu.gpus=2;result=run(snapshot(),rules,result.state);
  assert.deepEqual(result.events.map(e=>e.rule),['gpu']);assert.equal(result.state.rules.pool.latched,true);
  rules.gpu.enabled=false;result=run(snapshot(),rules,result.state);
  assert.equal(result.state.rules.gpu.latched,false);assert.equal(result.readings.gpu.enabled,false);
  rules.gpu.enabled=true;assert.equal(run(snapshot(),rules,result.state).events.length,1);
});

test('quiet conditions deliver once after quiet hours only while still active and fresh',()=>{
  const before=Date.parse('2026-12-17T12:59:00Z'), after=before+60000;
  const rules=settings('gpu','pool');rules.quiet={enabled:true,start:'22:00',end:'08:00'};
  let result=run(snapshot(before),rules,undefined,before);
  assert.equal(result.events.length,0);assert.equal(result.readings.pool.deferred,true);
  result=run(snapshot(before),rules,result.state,after);
  assert.equal(result.events.length,2);assert(result.events.every(e=>e.deferred));
  assert.equal(run(snapshot(before),rules,result.state,after).events.length,0);
  result=run(snapshot(before),rules,undefined,before);
  const recovered=snapshot(after);recovered.sections.compute.data.nodes=[node('busy',{gpu:resource(4,0)})];
  recovered.sections.beegfs.data.pools[0].used_bytes='400';recovered.sections.beegfs.data.pools[0].usable_free_bytes='600';
  assert.equal(run(recovered,rules,result.state,after).events.length,0);
  assert.equal(run(snapshot(before),rules,result.state,after+3600000).events.length,0);
});

test('failure enabling primes current accounts, excludes former members, then emits new multiplicities only',()=>{
  const rules=settings('failures'), old=SECOND-100;
  let result=run(snapshot(NOW,[[[old,2]],[],[[old,3]]]),rules);
  assert.equal(result.events.length,0);assert.equal(result.readings.failures.recent_count,5);
  const stateText=JSON.stringify(result.state);
  for(const member of [...members,former]) {assert(!stateText.includes(member.name));assert(!stateText.includes(String(member.id)));}
  const next=snapshot(NOW+1000,[[[old,3]],[[SECOND,2]],[[old,3]]]);
  result=run(next,rules,result.state,NOW+1000);
  assert.equal(result.events.length,1);assert.equal(result.events[0].count,3);assert.equal(result.readings.failures.new_count,3);
  assert.equal(run(next,rules,result.state,NOW+1000).events.length,0);
  const text=JSON.stringify(result.events);for(const member of members) assert(!text.includes(member.name));
  assert(!text.includes('job'));assert(!text.includes('/'));
});

test('failure timestamp watermarks ignore old, same-time, and corrected repeats without losing late records',()=>{
  const rules=settings('failures'), second=SECOND-100;
  let result=run(snapshot(NOW,[[[second,2]],[],[]]),rules);
  result=run(snapshot(NOW+1000,[[[second,3]],[],[]]),rules,result.state,NOW+1000);
  assert.equal(result.events[0].count,1);
  result=run(snapshot(NOW+1000,[[[second,9]],[],[]]),rules,result.state,NOW+1000);assert.equal(result.events.length,0);
  result=run(snapshot(NOW,[[[second,10]],[],[]]),rules,result.state,NOW+1000);assert.equal(result.events.length,0);
  assert.equal(result.readings.failures.current,false);
  result=run(snapshot(NOW+2000,[[[second,1]],[],[]]),rules,result.state,NOW+2000);assert.equal(result.events.length,0);
  result=run(snapshot(NOW+3000,[[[second-1,1],[second,3]],[],[]]),rules,result.state,NOW+3000);
  assert.equal(result.events.length,1);assert.equal(result.events[0].count,1);
});

test('incomplete, stale or invalid failure evidence cannot prime, emit or consume new failures',()=>{
  const rules=settings('failures'), baseline=run(snapshot(),rules), next=snapshot(NOW+1000,[[[SECOND,1]],[],[]]);
  for(const mutate of [
    s=>{s.sections.history.collection_state='partial';},
    s=>{s.sections.lab_history.data.accounts.pop();s.sections.lab_history.data.accounts.pop();},
    s=>{s.sections.history.data.observed_at=iso(NOW-3*3600000);},
    s=>{s.sections.history.data.failures.recent=null;},
    s=>{s.sections.history.data.failures.recent=[[SECOND,1],[SECOND,1]];},
    s=>{s.sections.history.data.failures.recent=[[SECOND+50,1]];},
    s=>{s.sections.history.data.failures.undated=1;},
    s=>{s.sections.history.data.skipped=1;},
    s=>{s.sections.compute.data.checks.lab_jobs.state='error';}
  ]) {
    const changed=clone(next);mutate(changed);const result=run(changed,rules,baseline.state,NOW+1000);
    assert.equal(result.events.length,0);assert.equal(result.readings.failures.current,false);
    assert.deepEqual(result.state,baseline.state);
    assert.equal(run(next,rules,result.state,NOW+1000).events[0].count,1);
  }
});

test('newly added accounts are primed and former accounts disappear from pending alerts',()=>{
  const rules=settings('failures'), extra={name:'new-current',id:56789};
  let result=run(snapshot(),rules);
  const next=snapshot(NOW+1000);next.sections.compute.data.lab.members=[...members,extra];
  next.sections.lab_history.data.accounts.push(history(extra,NOW+1000,[[SECOND,4]]));
  result=run(next,rules,result.state,NOW+1000);assert.equal(result.events.length,0);assert.equal(result.readings.failures.recent_count,4);
  rules.failures.enabled=false;result=run(next,rules,result.state,NOW+1000);
  rules.failures.enabled=true;assert.equal(run(next,rules,result.state,NOW+1000).events.length,0);
});

test('quiet failures combine new counts but drop corrected or expired pending evidence',()=>{
  const before=Date.parse('2026-12-17T12:58:00Z'), second=Math.floor(before/1000)-10, after=before+120000;
  const rules=settings('failures');rules.quiet={enabled:true,start:'22:00',end:'08:00'};
  let result=run(snapshot(before),rules,undefined,before);
  result=run(snapshot(before+1000,[[[second,2]],[],[]]),rules,result.state,before+1000);
  assert.equal(result.events.length,0);assert.equal(result.readings.failures.pending_count,2);
  result=run(snapshot(after,[[[second,3]],[],[]]),rules,result.state,after);
  assert.equal(result.events[0].count,3);assert.equal(result.events[0].deferred,true);
  assert.equal(run(snapshot(after,[[[second,3]],[],[]]),rules,result.state,after).events.length,0);
  result=run(snapshot(before),rules,undefined,before);
  result=run(snapshot(before+1000,[[[second,2]],[],[]]),rules,result.state,before+1000);
  assert.equal(run(snapshot(after),rules,result.state,after).events.length,0);
  assert.equal(run(snapshot(after+86400000),rules,result.state,after+86400000).events.length,0);
});

test('saved state is JSON-safe, corrupt records reset safely and inputs remain unchanged',()=>{
  const data=snapshot(), rules=settings('gpu','pool','failures'), original=clone(data), rulesBefore=clone(rules);
  const result=run(data,rules);assert.deepEqual(data,original);assert.deepEqual(rules,rulesBefore);
  const saved=clone(result.state);assert.equal(run(data,rules,saved).events.length,0);assert.deepEqual(saved,result.state);
  for(const broken of [{version:99,rules:result.state.rules},{version:1,rules:{gpu:{spec:'bad'}}},null,[],{}])
    assert.doesNotThrow(()=>JSON.stringify(run(data,rules,broken)));
  const corrupt=clone(result.state);corrupt.rules.failures.accounts.bad={at:NOW,recent:'bad',seen:[],pending:[]};
  assert.equal(run(snapshot(NOW+1000,[[[SECOND,1]],[],[]]),rules,corrupt,NOW+1000).events.length,0);
  assert.doesNotThrow(()=>run({},rules));
});

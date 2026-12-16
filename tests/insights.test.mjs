import test from 'node:test';
import assert from 'node:assert/strict';
import {filteredBuckets, planningData, requestLabel} from '../web/insights.js';
import {duration, pendingRequests, waitStats} from '../web/queue.js';

const at='2026-12-16T13:30:00Z', now=Date.parse(at);
const members=[{name:'owner',id:1},{name:'service',id:2},{name:'member',id:3}];
const bucket=(account,gpus,waits)=>({account,partition:'gpu',gpus,model:'l40s',waits,
  started:waits.reduce((n,[,count])=>n+count,0)});
function fixture() {
  const planning={collection_state:'ok',cadence_seconds:3600,data:{members,observed_at:at,buckets:[
    bucket('owner',1,[[5,3],[15,2]]),bucket('service',4,[[40,1]]),bucket('member',4,[[150,2]])]}};
  return {account:'owner',service_account:'service',sections:{planning,compute:{data:{lab:{members}}}}};
}

test('percentiles combine histograms across accounts and preserve zero waits',()=>{
  const rows=[bucket('alice',1,[[0,3],[10,1]]),bucket('bob',1,[[15,2],[60,1],[600,1],[3600,1],[21600,1]])];
  const stats=waitStats(rows);
  assert.deepEqual(stats,{n:10,starts:10,median:15,p90:3600,bins:[6,1,1,1,1]});
  assert.equal(waitStats([bucket('alice',1,[[0,1],[1,1]])]).median,0.5);
  assert.equal(waitStats([bucket('alice',1,[[0,10]])]).p90,0);
  assert.equal(duration(0),'0s');
  assert.equal(duration(null),'—');
  assert.equal(duration(86460),'1d 0h');
});

test('incomplete, malformed and unobserved timings are excluded without a fictitious zero',()=>{
  const stats=waitStats([{started:5,waits:[[40,2]]},{started:1,waits:[[-1,1]]},
    {started:0,waits:[]},{started:1,waits:[[30,2]]},{started:3}]);
  assert.equal(stats.starts,10);
  assert.equal(stats.n,2);
  assert.equal(stats.median,40);
  assert.equal(waitStats([]).median,null);
  assert.equal(waitStats([{started:2,waits:[]}]).p90,null);
  assert.equal(waitStats([{started:1,waits:[[1,1]],submission_waits:[[71,1]]}],'submission_waits').p90,71);
});

test('selection includes only matching account identities on the current roster',()=>{
  const s=fixture();
  const data=planningData(s,true,now);
  assert.equal(data.available,true);
  assert.equal(data.cached,false);
  assert.equal(data.partial,false);
  assert.equal(data.members[1].label,'CryoSPARC');
  assert.equal(filteredBuckets(data,{gpus:'4'}).length,2);
  assert.equal(filteredBuckets(data,{gpus:'4',account:'member',model:'l40s',partition:'gpu'}).length,1);
  assert.equal(filteredBuckets(data,{model:'cpu'}).length,0);
  assert.equal(requestLabel('l40s'),'L40S');
  s.sections.compute.data.lab.members=[members[0],{...members[1],id:42},{...members[2],former:true}];
  const next=planningData(s,true,now);
  assert.equal(next.partial,true);
  assert.deepEqual(next.buckets.map(b=>b.account),['owner']);
  assert.equal(next.members.length,2);
});

test('failed, offline, partial and old reports retain the observed timestamp',()=>{
  const s=fixture();
  assert.equal(planningData(s,false,now).cached,true);
  assert.equal(planningData(s,true,now+7201*1000).cached,true);
  s.sections.planning.collection_state='partial';
  assert.equal(planningData(s,true,now).partial,true);
  s.sections.planning.collection_state='error';
  const data=planningData(s,true,now);
  assert.equal(data.cached,true);
  assert.equal(data.when,at);
  delete s.sections.planning;
  assert.equal(planningData(s,true,now).available,false);
});

test('pending records retain separate check ages, eligibility and source coverage',()=>{
  const s=fixture(), compute=s.sections.compute;
  const job={pending:true,reason:'Resources',submit_time:now/1000-125,eligible_time:now/1000-65,
    partition:'gpu',gpu_types:{l40s:4},gpus:4};
  compute.cadence_seconds=60;
  compute.data.own={account:'owner',rows:[job,{pending:false}]};
  compute.data.cryosparc={account:'service',rows:[{...job,reason:'Dependency'}]};
  compute.data.checks={jobs:{state:'ok',last_success_at:at},
    cryosparc_jobs:{state:'error',last_success_at:new Date(now-5000).toISOString()}};
  const live=pendingRequests(s,members,false);
  assert.deepEqual(live.requests.map(r=>[r.submitted,r.eligible]),[[125,65],[120,null]]);
  assert.equal(live.accounts[2].known,false);
  assert.equal(live.requests[0].model,'l40s');
});

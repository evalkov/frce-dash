import test from 'node:test';
import assert from 'node:assert/strict';
import {allocationLabel, deviceLabels, jobOverview, jobRows, readingStatus, runtime} from '../web/jobs.js';
import {computeSummary, modelAvailability} from '../web/compute.js';

const active={id:8,state:'RUNNING',cpus:6,gpus:2,gpu_types:{v100:2},nodes:'node8',
  devices:[{node:'node8',model:'v100',indices:[0,3]}],pending:false};
const pending={id:7,state:'PENDING',cpus:40,gpus:4,gpu_types:{a100:4},pending:true};
const group={cpus:6,gpus:2,running_records:1,pending_records:1,rows:[pending,active]};

test('summary keeps requests separate from assigned resources and preserves incomplete data',()=>{
  assert.deepEqual(jobOverview({own:group,cryosparc:group}),{active:2,pending:2,cpus:12,gpus:4});
  assert.equal(jobOverview({own:group}),null);
  assert.equal(jobOverview({own:group,cryosparc:{...group,cpus:null}}).cpus,null);
  assert.deepEqual(jobRows(group,'all'),[active,pending]);
  assert.deepEqual(jobRows(group,'pending'),[pending]);
  assert.deepEqual(jobRows(group,'active'),[active]);
  assert.equal(group.rows[0],pending);
});

test('GPU counts and assigned devices are independent, and a pending request cannot show devices',()=>{
  assert.equal(allocationLabel(active),'2 × V100');
  assert.equal(allocationLabel({...active,gpu_types:{gpu:2}}),'2 GPUs');
  assert.equal(allocationLabel({...active,gpus:0}),'CPU only');
  assert.equal(allocationLabel({...active,gpus:null}),'Unknown');
  assert.deepEqual(deviceLabels(active),['node8 · GPUs 0, 3']);
  assert.deepEqual(deviceLabels({...active,...pending}),[]);
  assert.deepEqual(deviceLabels({...active,devices:[]}),['node8 · GPU IDs unavailable']);
  assert.deepEqual(deviceLabels({...active,nodes:'node[8-9]',devices:[
    {node:'node8',model:'v100',indices:[1]},{node:'node9',model:'v100',indices:[0]}]}),
    ['node8 · GPU 1','node9 · GPU 0']);
});

test('queue timestamps can be fresher than the node snapshot and clock time does not advance cached jobs',()=>{
  const now=Date.now(), time=new Date(now).toISOString();
  const check={last_success_at:time,state:'ok'};
  const section={collection_state:'partial',cadence_seconds:60,data:{checks:{jobs:check,cryosparc_jobs:{...check,state:'error'}}}};
  assert.equal(readingStatus(section,'jobs',true).fresh,true);
  assert.equal(readingStatus(section,'jobs',false).fresh,false);
  assert.equal(readingStatus(section,'cryosparc_jobs',true).fresh,false);
  assert.equal(readingStatus(section,'nodes',true).fresh,false);
  check.last_success_at=new Date(now-180000).toISOString();
  assert.equal(readingStatus(section,'jobs',true).fresh,false);
  assert.equal(runtime(now/1000-3900,time),'1h 05m');
  assert.equal(runtime(null,time),null);
  assert.equal(runtime(now/1000+90,time),null);
});

test('cluster summary counts shared nodes once, per-model peak measures one node and preserves unknowns',()=>{
  const resource=(n,c)=>({total:n,candidate:c,allocated:n-c,unavailable:0,unknown:0});
  const nodes=[4,3,0].map((c,i)=>({name:'cn'+i,category:'mixed',partitions:['a','b'],cpu:resource(10,5),
    gpu:resource(8,c),gpus:[{model:'v100',...resource(8,c)}]}));
  const snapshot={sections:{compute:{data:{nodes}}}};
  const view={partitions:new Set(['a','b'])};
  const summary=computeSummary(snapshot,view);
  assert.equal(summary.cpu.candidate,15);
  assert.equal(summary.gpu.candidate,7);
  const model=modelAvailability(nodes,'v100');
  assert.equal(model.candidate,7);
  assert.equal(model.peak,4);
  assert.equal(model.peakNode,'cn0');
  assert.equal(modelAvailability([nodes[2]],'v100').peakNode,null);
  assert.equal(model.availableNodes,2);
  assert.equal(model.total,24);
  snapshot.sections.compute.data.nodes=null;
  assert.equal(computeSummary(snapshot,view),null);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {requestPatterns} from '../web/request_view.js';

function sample(node,changes={}) {
  const requested={cpus:10,gpus:1,memory_bytes:String(128*2**30)};
  return {account:'alice',label:'Alice',partition:'gpu',model:'model1',node,jobs:2,
    requested,allocated:{...requested},host:{model:'model1',cpus:64,gpus:4,memory_bytes:String(503*2**30)},
    high:{cpu:false,memory:false},fit:{limited:true},partial_gpu_all:{cpu:false,memory:false},
    max_peak_kib:1200,efficiency:{cpu_seconds:120,cpu_allocated_seconds:600,cpu_jobs:2,memory_jobs:1},
    ...changes};
}

test('a repeated request pools equivalent hosts, preserves missing peaks and weights CPU by allocated time',()=>{
  const a=sample('node1'), b=sample('node2',{jobs:3,max_peak_kib:4500,
    efficiency:{cpu_seconds:10,cpu_allocated_seconds:400,cpu_jobs:3,memory_jobs:2}});
  const c=sample('node3',{max_peak_kib:null,efficiency:null});
  const [combined]=requestPatterns([a,b,c]);
  assert.equal(combined.nodes.size,3);
  assert.equal(combined.jobs,7);
  assert.equal(combined.cpuJobs,5);
  assert.equal(combined.cpuSeconds/combined.cpuAllocated,.13);
  assert.equal(combined.memoryJobs,3);
  assert.equal(combined.max_peak_kib,4500);
  assert.equal(a.jobs,2);
  const [missing]=requestPatterns([c]);
  assert.equal(missing.max_peak_kib,null);
  assert.equal(missing.memoryJobs,0);
});

test('different accounts, grants, requests, host capacity and partitions are separate patterns',()=>{
  const a=sample('one');
  const rows=[a,sample('two',{account:'bob'}),sample('three',{allocated:{...a.allocated,cpus:11}}),
    sample('four',{requested:{...a.requested,cpus:8}}),sample('five',{host:{...a.host,cpus:128}}),
    sample('six',{partition:'gpu2'}),sample('seven',{model:'gpu'})];
  assert.equal(requestPatterns(rows).length,rows.length);
});

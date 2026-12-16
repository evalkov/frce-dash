import test from 'node:test';
import assert from 'node:assert/strict';
import {clusterModel, allocationParts, selectUsers} from '../web/cluster.js';

const row=(user,partition,cpus,gpus,pending=0)=>({user,partition,cpus,gpus,
  running:cpus ? 1 : 0, pending,pending_cpus:pending*8,pending_gpus:pending*2,
  models:gpus ? {l40s:gpus} : {}});
const resource=(total,allocated,unavailable=0)=>({total,allocated,unavailable,unknown:0,candidate:total-allocated-unavailable});
function fixture() {
  const nodes=[
    {name:'a',partitions:['gpu','shared'],category:'mixed',cpu:resource(32,32),gpu:resource(8,6,2),
      gpus:[{model:'l40s',...resource(8,6,2)}],memory_total_bytes:'100',memory_free_bytes:'25'},
    {name:'b',partitions:['norm','shared'],category:'idle',cpu:resource(64,16),gpu:resource(0,0),
      gpus:[],memory_total_bytes:'200',memory_free_bytes:'50'},
    {name:'c',partitions:[],category:'maintenance',cpu:resource(12,0),gpu:resource(0,0),gpus:[]}
  ];
  const rows=[row('alex','gpu',12,4,1),row('bea','gpu',20,2),row('bea','norm',16,0),
    row('cam','gpu,norm',0,0,3)];
  return {cluster:{rows,other_records:0},nodes};
}

test('all visible partitions count each shared node and queue record once',()=>{
  const model=clusterModel(fixture(),'all',['norm','gpu']);
  assert.deepEqual(model.partitions,['gpu','norm','shared']);
  const {queue,capacity}=model;
  assert.equal(queue.users.length,3);
  assert.equal(queue.users.find(r=>r.user==='bea').cpus,36);
  assert.deepEqual([queue.cpus,queue.gpus,queue.running,queue.pending],[48,6,3,4]);
  assert.equal(queue.pending_gpus,8);
  assert.equal(queue.pending_cpus,32);
  assert.equal(capacity.nodes,2);
  assert.equal(capacity.cpu.total,96);
  assert.equal(capacity.memory.used,225n);
  assert.equal(capacity.memory.total,300n);
  assert.equal(capacity.saturated,2);
  assert.equal(capacity.models[0].allocated,6);
  assert.equal(capacity.models[0].candidate,0);
});

test('job partition filter is distinct from node membership, multi-partition requests count once per scope',()=>{
  const {queue,capacity}=clusterModel(fixture(),'gpu');
  assert.equal(queue.running,2);
  assert.equal(queue.pending,4);
  assert.equal(queue.gpus,6);
  assert.equal(queue.cpus,32);
  assert.equal(capacity.nodes,1);
  const defaults=clusterModel(fixture(),'default',['norm','gpu']);
  assert.equal(defaults.queue.pending,4);
  const shared=clusterModel(fixture(),'shared');
  assert.equal(shared.queue.users.length,0);
  assert.equal(shared.queue.cpus,0);
  assert.equal(shared.capacity.cpu.allocated,48);
  assert.equal(allocationParts(shared.queue.users,shared.capacity.cpu,'cpus').unattributed,48);
});

test('stacked segments count devices and never rescale users to fit an unrelated node total',()=>{
  const {queue,capacity}=clusterModel(fixture());
  const layer=allocationParts(queue.users,capacity.models[0],'l40s');
  assert.deepEqual(layer.parts.map(p=>[p.user,p.value]),[['alex',4],['bea',2]]);
  assert.equal(layer.unattributed,0);
  const extra=allocationParts(queue.users,resource(8,7),'gpus');
  assert.equal(extra.unattributed,1);
  const skew=allocationParts(queue.users,resource(8,5),'gpus');
  assert.equal(skew.mismatch,true);
  assert.deepEqual(skew.parts,[]);
  assert.equal(skew.unattributed,5);
});

test('unavailable readings stay distinct from an empty queue or measured zero',()=>{
  const data=fixture();
  assert.equal(clusterModel({nodes:data.nodes}).queue,null);
  assert.equal(clusterModel({cluster:data.cluster}).capacity,null);
  assert.equal(clusterModel({cluster:{rows:[]}}).queue.gpus,0);
  data.cluster.rows[0].cpus=null;
  data.cluster.rows[1].gpus=null;
  data.nodes[1].memory_free_bytes=null;
  const {queue,capacity}=clusterModel(data);
  assert.equal(queue.cpus,null);
  assert.equal(queue.gpus,null);
  assert.equal(capacity.memory.used,null);
  assert.equal(queue.running,3);
});

test('case-insensitive user search and sorting retain the full queue and split model counts',()=>{
  const data=fixture();
  data.cluster.rows.push({...row('alex','norm',1,2),models:{a100:2}});
  const {queue}=clusterModel(data);
  const options={sort:'cpus',descending:true,search:''};
  assert.equal(selectUsers(queue.users,options)[0].user,'bea');
  const filtered=selectUsers(queue.users,{...options,search:'ALeX'});
  assert.equal(filtered.length,1);
  assert.equal(filtered[0].models.a100,2);
  assert.equal(filtered[0].models.l40s,4);
  assert.equal(queue.users.length,3);
  assert.equal(queue.gpus,8);
});

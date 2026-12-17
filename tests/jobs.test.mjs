import test from 'node:test';
import assert from 'node:assert/strict';
import {allocationLabel, deviceLabels, folderLabel, jobOverview, jobRows, readingStatus, runtime,queueTiming,queueReason,renderJobs} from '../web/jobs.js';
import {computeSummary, modelAvailability} from '../web/compute.js';

const active={id:8,state:'RUNNING',cpus:6,gpus:2,gpu_types:{v100:2},nodes:'node8',
  devices:[{node:'node8',model:'v100',indices:[0,3]}],pending:false};
const pending={id:7,state:'PENDING',cpus:40,gpus:4,gpu_types:{a100:4},pending:true};
const group={cpus:6,gpus:2,running_records:1,pending_records:1,rows:[pending,active]};

test('summary keeps requests separate from assigned resources and preserves incomplete data',()=>{
  const shared={account:'owner',service_account:'worker'};
  assert.deepEqual(jobOverview({own:group,cryosparc:group},shared),{active:2,pending:2,cpus:12,gpus:4});
  assert.equal(jobOverview({own:group},shared),null);
  assert.deepEqual(jobOverview({own:group}),{active:1,pending:1,cpus:6,gpus:2});
  assert.equal(jobOverview({own:group,cryosparc:{...group,cpus:null}},shared).cpus,null);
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

test('queue timing keeps submission and eligibility separate at the supplied observation time',()=>{
  const observed=1797445363, when=new Date(observed*1000).toISOString();
  const job={...pending,reason:'Resources',submit_time:observed-7200,eligible_time:observed-900,start_time:observed+86400};
  assert.deepEqual(queueTiming(job,when),{submitted:7200,eligible:900});
  assert.deepEqual(queueTiming(job,new Date((observed+60)*1000).toISOString()),{submitted:7260,eligible:960});
  assert.deepEqual(queueTiming({...job,start_time:observed-86400},when),{submitted:7200,eligible:900},'Start estimates never measure pending age');
  assert.deepEqual(queueTiming({...job,eligible_time:null},when),{submitted:7200,eligible:null});
  assert.deepEqual(queueTiming({...job,submit_time:null},when),{submitted:null,eligible:900});
  assert.deepEqual(queueTiming({...job,eligible_time:observed+1},when),{submitted:7200,eligible:null});
  assert.deepEqual(queueTiming({...job,eligible_time:observed-8000},when),{submitted:7200,eligible:null});
  assert.deepEqual(queueTiming({...job,submit_time:observed+1},when),{submitted:null,eligible:null});
  assert.deepEqual(queueTiming({...job,pending:false,state:'RUNNING'},when),{submitted:null,eligible:null});
  assert.deepEqual(queueTiming(job,null),{submitted:null,eligible:null});
  assert.deepEqual(queueTiming(job,'invalid'),{submitted:null,eligible:null});
});

test('held, dependent and future-begin requests do not acquire eligible ages from stale timestamps',()=>{
  const observed=1797445363, when=new Date(observed*1000).toISOString();
  for(const reason of ['JobHeldUser','JobHeldAdmin','Dependency','DependencyNeverSatisfied','InvalidDependency','BeginTime','(Dependency)','REQUEUE_HOLD']) {
    assert.deepEqual(queueTiming({...pending,reason,submit_time:observed-7200,eligible_time:observed-3600},when),
      {submitted:7200,eligible:null},reason);
  }
  for(const value of [0,-1,NaN,Infinity,'1797440000',{},2**54]) {
    assert.deepEqual(queueTiming({...pending,submit_time:value,eligible_time:value},when),{submitted:null,eligible:null});
  }
});

test('queue explanations preserve scheduling distinctions without inventing an ETA',()=>{
  assert.match(queueReason('Resources'),/resources.*together/);
  assert.match(queueReason('Priority'),/Higher-priority/);
  assert.match(queueReason('JobHeldUser'),/Held by the user/);
  assert.match(queueReason('JobHeldAdmin'),/administrator/);
  assert.match(queueReason('Dependency'),/dependency/);
  assert.match(queueReason('DependencyNeverSatisfied'),/cannot currently/);
  assert.match(queueReason('BeginTime'),/earliest start/);
  assert.match(queueReason('QOSMaxGRESPerUser'),/QoS.*limit/);
  assert.match(queueReason('AssocGrpCpuLimit'),/account association limit/);
  assert.match(queueReason('ReqNodeNotAvail, UnavailableNodes:cn001'),/nodes.*unavailable/);
  assert.match(queueReason(null),/did not report/);
  assert.match(queueReason('NewUnrecognizedReason'),/Further scheduler detail is unavailable/);
});

function withDocument(run) {
  class Element {
    constructor(tag){this.tag=tag;this.id='';this.className='';this.children=[];this.attributes={};this.listeners={};}
    setAttribute(key,value){this.attributes[key]=String(value);}
    append(...children){this.children.push(...children);}
    addEventListener(key,callback){this.listeners[key]=callback;}
    get textContent(){return this.text ?? this.children.map(child=>child.textContent).join('');}
  }
  const old={document:globalThis.document,Node:globalThis.Node};
  globalThis.Node=Element;
  globalThis.document={createElement:tag=>new Element(tag),createTextNode:text=>Object.assign(new Element('#text'),{text:String(text)})};
  try {run();} finally {
    for(const key of ['document','Node']) if(old[key]===undefined) delete globalThis[key];else globalThis[key]=old[key];
  }
}
function descendants(node){return [node,...node.children.flatMap(descendants)];}

test('short job folder labels retain context without changing the source path',()=>{
  assert.equal(folderLabel({}), '');
  assert.equal(folderLabel({folder:'/'}), '/');
  assert.equal(folderLabel({folder:'/work/project/resolution-test/'}),'resolution-test');
  assert.equal(folderLabel({folder:'/data/results/J144'}),'results/J144');
  const output={folder:'/data/group/experiment/subrun-29',folder_source:'output'};
  assert.equal(folderLabel(output),'experiment/subrun-29');
  assert.equal(output.folder,'/data/group/experiment/subrun-29');
});

test('filter counts follow the account and omit incomplete totals, preserving saved summaries',()=>withDocument(()=>{
  const owner={...group,account:'demo'};
  const member={name:'team',label:'Team account',jobs:{...group,account:'team',rows:[active]}};
  const status={account:'demo',sections:{compute:{data:{own:owner,checks:{}}}}};
  const render=(filter='all',selected=null)=>descendants(renderJobs(status,{jobs:filter},()=>{},{rows:[member]},selected,null));
  const counts=nodes=>nodes.filter(n=>n.className==='job-filter-count').map(n=>n.textContent);
  assert.deepEqual(counts(render()),['3','2','1']);
  assert.deepEqual(counts(render('pending')),['3','2','1']);
  assert(!render('pending').some(n=>n.id==='jobs-member-team'));
  assert.deepEqual(counts(render('all',member)),['1','1','0']);
  assert(!render('all',member).some(n=>n.id==='jobs-personal'));
  const noMatches=render('pending',member);
  assert(noMatches.some(n=>n.id==='jobs-member-team-stamp'));
  assert(noMatches.some(n=>n.textContent==='No pending jobs.'));
  member.jobs=null;
  assert.deepEqual(counts(render()),[]);
  assert(render().some(n=>n.textContent.includes('Other member queues are unavailable')));
  member.jobs={...group,rows:null};
  assert.deepEqual(counts(render()),[]);
  assert(render().some(n=>n.textContent.includes('1 active · 1 pending. Job details unavailable')));
  member.jobs={...group,rows:[],running_records:0,pending_records:0};
  assert.deepEqual(counts(render('all',member)),['0','0','0']);
  assert(render('all',member).some(n=>n.textContent==='No active or pending jobs.'));
}));

test('separate ranges of a pending job array have independent disclosures',()=>withDocument(()=>{
  const rows=['1-10%2','12,15-17'].map(array_task_string=>({...pending,array_job_id:7,array_task_string}));
  const own={account:'demo',rows,running_records:0,pending_records:2};
  const status={account:'demo',sections:{compute:{data:{own,checks:{}}}}};
  const nodes=descendants(renderJobs(status,{jobs:'pending'},()=>{},{rows:[]},null,null));
  assert.deepEqual(nodes.filter(n=>n.className==='job-number').map(n=>n.textContent),['#7_1-10%2','#7_12,15-17']);
  const ids=nodes.map(n=>n.id).filter(Boolean);
  assert.equal(new Set(ids).size,ids.length);
}));

test('pending rows use each account source time and show only verified request fields',()=>withDocument(()=>{
  const observed=1797445363, at=offset=>new Date((observed+offset)*1000).toISOString();
  const queued={...pending,name:'Queued fixture',reason:'Resources',submit_time:observed-3600,eligible_time:observed-600,
    requested_memory_bytes:String(480n*1024n**3n),requested_nodes:2};
  const jobs=job=>({...group,rows:[job]});
  const status={account:'fixture',service_account:'service',sections:{compute:{last_success_at:at(9999),data:{
    own:jobs(queued),cryosparc:jobs({...queued,id:8}),lab:{},
    checks:{jobs:{last_success_at:at(0)},cryosparc_jobs:{last_success_at:at(120)},lab_jobs:{last_success_at:at(300)}}}}}};
  const model={rows:[{name:'demo',label:'Demo',jobs:jobs({...queued,id:9})}]};
  let root=renderJobs(status,{jobs:'all'},()=>{},model,null,null);
  let nodes=descendants(root);
  const byId=id=>nodes.find(node=>node.id===id);
  for(const [group,id,offset] of [['personal',7,0],['cryosparc',8,120],['member-demo',9,300]]) {
    assert.equal(byId(`job-${group}-${id}-main-submitted`).attributes['data-seconds'],String(3600+offset));
    assert.equal(byId(`job-${group}-${id}-main-eligible`).attributes['data-seconds'],String(600+offset));
    assert.equal(byId(`job-${group}-${id}-main-queue`).attributes['data-observed-at'],at(offset));
  }
  assert.match(root.textContent,/Requested\s*2 nodes · 480.0 GiB RAM/);
  assert.match(root.textContent,/Resources/);
  assert.match(root.textContent,/requested resources to be available together/);
  delete status.sections.compute.data.checks.jobs;
  status.sections.compute.data.own.rows=[{...queued,requested_memory_bytes:null,requested_nodes:null,reason:'<img onerror=alert(1)>'}];
  root=renderJobs(status,{jobs:'all'},()=>{},model,null,null);
  nodes=descendants(root);
  assert.equal(byId('job-personal-7-main-submitted').attributes['data-seconds'],undefined);
  assert.match(root.textContent,/Submission time unknown/);
  assert.match(root.textContent,/RAM request not reported/);
  assert.match(root.textContent,/Node count not reported/);
  assert(root.textContent.includes('<img onerror=alert(1)>'));
  assert(!nodes.some(node=>node.tag==='img'));
}));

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


test('no-service profiles have complete owner-only totals and no service section',()=>withDocument(()=>{
  const own={...group,account:'me'};
  const status={account:'me',service_account:'',lab_name:'Example lab',sections:{compute:{data:{own,cryosparc:null,checks:{}}}}};
  assert.deepEqual(jobOverview(status.sections.compute.data,status),{active:1,pending:1,cpus:6,gpus:2});
  const root=renderJobs(status,{jobs:'all'},()=>{},{rows:[{name:'me',owner:true,jobs:own}]},null,null);
  assert(root.textContent.includes('Example lab jobs'));
  assert(!root.textContent.includes('CryoSPARC'));
  assert(!root.textContent.includes('Other member queues'));
  assert(!descendants(root).some(n=>n.id==='jobs-cryosparc'));
  const duplicate={...status,service_account:'me'};
  assert.deepEqual(jobOverview({own,cryosparc:own,lab:{accounts:[own]}},duplicate),{active:1,pending:1,cpus:6,gpus:2});
}));

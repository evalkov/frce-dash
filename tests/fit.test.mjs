import test from 'node:test';
import assert from 'node:assert/strict';
import {fitAnalysis,fitPresets,renderFit,partitionLimits,chooseFitResource,pendingFitRequest,previewJobFit} from '../web/fit.js';

const NOW=Date.now(), GIB=1024n**3n;
const resource=(total,candidate=total)=>({total,allocated:total-candidate,candidate,unknown:0,unavailable:0});
const node=(name='cn001',changes={})=>({name,partitions:['gpu'],category:'idle',state:['IDLE'],
  cpu:resource(64),gpu:resource(4),gpus:[{model:'l40s',...resource(4)}],
  memory_total_bytes:String(256n*GIB),memory_allocated_bytes:'0',memory_free_bytes:'0',...changes});
const request={gpus:2,cpus:16,memory:128,model:'any',partition:'gpu'};
function snapshot(nodes=[node()]) {
  const at=new Date(NOW).toISOString();
  return {account:'fixture',sections:{
    compute:{cadence_seconds:120,collection_state:'ok',last_success_at:at,
      data:{nodes,checks:{nodes:{state:'ok',last_success_at:at}}}},
    policy:{cadence_seconds:3600,collection_state:'ok',last_success_at:at,
      data:{account:'fixture',partitions:[{name:'gpu',state:['UP'],access:'visible ACL permits',qos:'gpu'}],
        qos:{gpu:{cpu_limit:128,gpu_limit:8,gpu_types:{l40s:8,a100:8}}}}}
  }};
}
const analyze=(status,changes={},online=true)=>fitAnalysis(status,{...request,...changes},online,NOW);

test('GPU presets define editable whole-node resource requests',()=>{
  assert.deepEqual(Object.values(fitPresets).map(({gpus,cpus,memory})=>[gpus,cpus,memory]),
    [[1,8,64],[2,16,128],[4,32,256],[8,64,512]]);
});

test('fit requires CPUs, GPUs and RAM together on one eligible node',()=>{
  const data=snapshot([
    node('gpu-only',{cpu:resource(64,8)}),
    node('cpu-only',{gpu:resource(4,1),gpus:[{model:'l40s',...resource(4,1)}]}),
    node('ram-short',{memory_allocated_bytes:String(200n*GIB)}),
    node('fits')
  ]);
  assert.deepEqual(analyze(data).matches.map(row=>row.name),['fits']);
  assert.equal(analyze(snapshot(data.sections.compute.data.nodes.slice(0,3))).matches.length,0);
});

test('CPU-only fit checks the chosen partition, free CPUs and scheduler RAM independently of GPU readings',()=>{
  const cpu=(name,changes={})=>node(name,{partitions:['norm'],gpu:null,gpus:[],...changes});
  const both=cpu('both',{partitions:['norm','gpu']});
  const s=snapshot([cpu('cpu-short',{cpu:resource(64,8)}),cpu('memory-short',{memory_allocated_bytes:String(129n*GIB)}),
    both,both,cpu('busy',{category:'maintenance'}),node('wrong partition'),cpu('unmeasured',{memory_total_bytes:null})]);
  const result=fitAnalysis(s,{cpuOnly:true,cpus:16,memory:128,partition:'norm'},true,NOW);
  assert.equal(result.considered,5);
  assert.deepEqual(result.matches.map(row=>row.name),['both']);
  assert.deepEqual(result.matches[0].types,[]);
  assert.deepEqual(result.unknown,['unmeasured']);
  assert.equal(result.policy.verified,false);
  assert.equal(analyze(s,{partition:'norm'}).matches.length,0,'The GPU mode still requires a measured GPU model');
  for(const value of ['',0,-2,1.5,65537]) assert(analyze(s,{cpuOnly:true,cpus:value}).errors.length);
});

test('CPU-only fit enforces fresh CPU and access limits without GPU ceilings',()=>{
  const s=snapshot(),policy=s.sections.policy.data;
  policy.qos.gpu={gpu_limit:0,gpu_types:{l40s:0},cpu_limit:16};
  const check=()=>analyze(s,{cpuOnly:true});
  assert.equal(check().matches.length,1);
  assert.doesNotMatch(check().policy.notes.join(' '),/GPU|L40S/);
  policy.qos.gpu.cpu_limit=4;
  assert.equal(check().matches.length,0);
  assert.deepEqual(check().blocked,['cn001']);
  policy.qos.gpu.cpu_limit=16;
  policy.partitions[0].access='restricted';
  assert.equal(check().matches.length,0);
  s.sections.policy.collection_state='error';
  assert.equal(check().policy.verified,false);
  assert.equal(check().matches.length,1);
});

test('scheduler RAM uses exact total minus allocation, never the OS free reading',()=>{
  const data=snapshot([node('exact',{memory_total_bytes:String(256n*GIB),memory_allocated_bytes:String(128n*GIB),memory_free_bytes:'0'})]);
  assert.equal(analyze(data).matches[0].memory,128n*GIB);
  data.sections.compute.data.nodes[0].memory_allocated_bytes=String(128n*GIB+1n);
  data.sections.compute.data.nodes[0].memory_free_bytes=String(999n*GIB);
  assert.equal(analyze(data).matches.length,0);
});

test('GPU models are matched separately, with no sum across types or nodes',()=>{
  const mixed=node('mixed',{gpu:resource(2),gpus:[{model:'l40s',...resource(1)},{model:'a100',...resource(1)}]});
  assert.equal(analyze(snapshot([mixed])).matches.length,0);
  const typed=node('typed',{gpu:resource(3),gpus:[{model:'l40s',...resource(1)},{model:'a100',...resource(2)}]});
  assert.equal(analyze(snapshot([typed]),{model:'l40s'}).matches.length,0);
  assert.deepEqual(analyze(snapshot([typed]),{model:'a100'}).matches[0].models,['a100']);
  const uneven=node('uneven',{gpu:resource(6),gpus:[{model:'l40s',...resource(4)},{model:'a100',...resource(2)}]});
  assert.deepEqual(analyze(snapshot([uneven])).matches[0].types,[{model:'a100',gpus:2},{model:'l40s',gpus:4}]);
});

test('drained, reserved and planned nodes are excluded even if old candidate counts remain',()=>{
  for(const changes of [{category:'maintenance'},{category:'reserved'},{state:['IDLE','PLANNED']},{state:['IDLE','DRAIN']},{state:['DOWN']}]) {
    assert.equal(analyze(snapshot([node('blocked',changes)])).matches.length,0);
  }
});

test('partition filtering and repeated memberships do not duplicate a node',()=>{
  const dual=node('dual',{partitions:['gpu','norm']});
  assert.deepEqual(analyze(snapshot([dual,dual,node('other',{partitions:['norm']})])).matches.map(row=>row.name),['dual']);
  assert.equal(analyze(snapshot([dual]),{partition:'absent'}).considered,0);
});

test('missing or inconsistent capacities remain unknown rather than fitting',()=>{
  for(const changes of [
    {memory_allocated_bytes:null},
    {memory_total_bytes:'broken'},
    {memory_allocated_bytes:String(257n*GIB)},
    {cpu:{...resource(64),candidate:65}},
    {cpu:{...resource(64),unknown:4}},
    {gpu:{...resource(4),allocated:null}},
    {gpus:[{model:'unknown',...resource(4)}]}
  ]) {
    const result=analyze(snapshot([node('unknown',changes)]));
    assert.equal(result.matches.length,0);
    assert.deepEqual(result.unknown,['unknown']);
  }
  assert.equal(analyze(snapshot(null)).source.available,false);
  assert.equal(analyze(snapshot([])).source.available,false);
});

test('node freshness is independent of other compute failures and retains stale results explicitly',()=>{
  const data=snapshot();
  data.sections.compute.collection_state='partial';
  data.sections.compute.data.checks.jobs={state:'error'};
  assert.equal(analyze(data).source.current,true);
  assert.equal(analyze(data,{},false).source.current,false);
  data.sections.compute.data.checks.nodes.last_success_at=new Date(NOW-3600000).toISOString();
  assert.equal(analyze(data).source.current,false);
  assert.equal(analyze(data).matches.length,1);
  data.sections.compute.data.checks.nodes={state:'error',last_success_at:new Date(NOW).toISOString()};
  assert.equal(analyze(data).source.current,false);
  delete data.sections.compute.data.checks.nodes;
  assert.equal(analyze(data).source.current,false);
});

test('fresh policy excludes restricted partitions, down partitions and exceeded overall QoS caps',()=>{
  for(const change of [
    data=>{data.partitions[0].access='restricted';},
    data=>{data.partitions[0].state=['DOWN'];},
    data=>{data.qos.gpu.gpu_limit=1;data.qos.gpu.gpu_types.l40s=8;},
    data=>{data.qos.gpu.cpu_limit=8;}
  ]) {
    const status=snapshot();change(status.sections.policy.data);
    const result=analyze(status);
    assert.equal(result.matches.length,0);
    assert.deepEqual(result.blocked,['cn001']);
    assert(result.policy.blockers.length>0);
  }
});

test('typed QoS caps apply alongside overall limits and can leave another model eligible',()=>{
  const data=snapshot([node('mixed',{gpu:resource(4),gpus:[{model:'l40s',...resource(2)},{model:'a100',...resource(2)}]})]);
  data.sections.policy.data.qos.gpu.gpu_types.l40s=1;
  assert.deepEqual(analyze(data).matches[0].models,['a100']);
  assert.equal(analyze(data,{model:'l40s'}).matches.length,0);
  data.sections.policy.data.qos.gpu.gpu_limit=1;
  assert.equal(analyze(data).matches.length,0);
});

test('cached, missing and different-account policies do not masquerade as current eligibility',()=>{
  for(const change of [
    status=>{status.sections.policy.collection_state='error';},
    status=>{status.sections.policy.last_success_at=new Date(NOW-86400000).toISOString();},
    status=>{status.sections.policy.data.account='different-account';},
    status=>{status.sections.policy.data=null;}
  ]) {
    const status=snapshot();status.sections.policy.data.qos.gpu.gpu_limit=1;change(status);
    const result=analyze(status);
    assert.equal(result.matches.length,1);
    assert.equal(result.policy.verified,false);
    assert(result.policy.notes.length>0);
  }
});

test('invalid editing values produce an explicit request error',()=>{
  for(const changes of [{gpus:''},{gpus:0},{gpus:65},{cpus:-1},{cpus:Infinity},{memory:1.5},{memory:'invalid'},{partition:''}]) {
    const result=analyze(snapshot(),changes);
    assert(result.errors.length>0);
    assert.equal(result.matches.length,0);
  }
});

function withDocument(run) {
  class Element {
    constructor(tag){this.tag=tag;this.children=[];this.attributes={};this.listeners={};this.style={};this.id='';this.value='';this.className='';}
    setAttribute(key,value){this.attributes[key]=String(value);}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.children=[];this.append(...children);}
    addEventListener(key,callback){this.listeners[key]=callback;}
    querySelector(selector){return walk(this).find(node=>node.id===selector.slice(1)) || null;}
    focus(){globalThis.document.activeElement=this;}
    get textContent(){return this.text ?? this.children.map(child=>child.textContent).join('');}
    set textContent(value){this.text=String(value);}
  }
  const prior={document:globalThis.document,Node:globalThis.Node};
  globalThis.Node=Element;
  globalThis.document={activeElement:null,createElement:tag=>new Element(tag),
    createTextNode:text=>Object.assign(new Element('#text'),{text:String(text)})};
  try {run();} finally {
    for(const key of ['document','Node']) if(prior[key]===undefined) delete globalThis[key];else globalThis[key]=prior[key];
  }
}
function walk(node){return [node,...node.children.flatMap(walk)];}

test('local controls, expanded results and custom edits persist across dashboard rerenders',()=>withDocument(()=>{
  const status=snapshot(Array.from({length:6},(_,index)=>node('cn00'+index)));
  let root=renderFit(status,true);
  const control=id=>root.querySelector('#fit-'+id);
  const change=(id,value,event='change')=>{const input=control(id);input.value=value;input.listeners[event]({target:input});};
  assert.equal(control('partition').value,'gpu');
  assert.equal(control('count').textContent,'6');
  assert.equal(control('nodes').children.length,4);
  assert(walk(control('stamp')).some(node=>node.tag==='time' && 'data-relative-time' in node.attributes));
  control('more').listeners.click();
  assert.equal(control('nodes').children.length,6);
  root=renderFit(status,true);
  assert.equal(control('nodes').children.length,6);
  control('more').listeners.click();
  assert.equal(control('nodes').children.length,4);
  control('preset').focus();
  change('preset','nonuniform');
  assert.deepEqual(['gpus','cpus','memory'].map(id=>control(id).value),['2','16','128']);
  assert.equal(document.activeElement.id,'fit-preset');
  const cpuInput=control('cpus');
  change('cpus','20','input');
  assert.equal(control('cpus'),cpuInput,'Typing updates results without replacing the active field');
  assert.equal(control('preset').value,'custom');
  root=renderFit(status,false);
  assert.equal(control('cpus').value,'20');
  assert.match(control('stamp').textContent,/Cached/);
  assert.match(control('summary').textContent,/saved/);
  change('cpus','','input');
  assert.equal(control('count').textContent,'—');
  assert.match(control('results').textContent,/CPUs must be a whole number/);
  change('preset','2d');
  const ids=walk(root).map(node=>node.id).filter(Boolean);
  assert.equal(new Set(ids).size,ids.length,'Planner controls have unique IDs');
}));

test('model and partition choices survive disappearance, and remote names remain text',()=>withDocument(()=>{
  const status=snapshot([node('a100-node',{partitions:['gpu','alternate'],gpus:[{model:'a100',...resource(4)}]})]);
  let root=renderFit(status,true);
  for(const [id,value] of [['model','a100'],['partition','alternate']]) {
    const control=root.querySelector('#fit-'+id);control.value=value;control.listeners.change({target:control});
  }
  root=renderFit(snapshot(),true);
  assert.equal(root.querySelector('#fit-model').value,'a100');
  assert.equal(root.querySelector('#fit-partition').value,'alternate');
  assert.equal(root.querySelector('#fit-count').textContent,'0');
  for(const [id,value] of [['model','any'],['partition','gpu']]) {
    const control=root.querySelector('#fit-'+id);control.value=value;control.listeners.change({target:control});
  }
  const name='<img src=x onerror=alert(1)>';
  root=renderFit(snapshot([node(name)]),true);
  assert(root.textContent.includes(name));
  assert.equal(walk(root).some(node=>node.tag==='img'),false);
  root=renderFit(snapshot(null),true);
  assert.equal(root.querySelector('#fit-count').textContent,'—');
  assert.match(root.textContent,/Node inventory unavailable/);
}));

test('capacity shortcuts and job modes preserve separate requests across redraws and profiles',()=>withDocument(()=>{
  const s={...snapshot(),profile_id:'fit-toggle',default_partitions:['norm','gpu']};
  let root=renderFit(s,true);
  const control=id=>root.querySelector('#fit-'+id);
  function change(key,value) {
    const target=control(key);
    target.value=value;
    target.listeners.input({target});
  }
  change('cpus','28');
  chooseFitResource(s,'partition','norm');
  root=renderFit(s,true);
  assert.equal(control('gpus'),null);
  assert.equal(control('partition').value,'norm');
  assert.equal(control('cpus').value,'8');
  change('cpus','32');
  change('memory','72');
  chooseFitResource(s,'model','l40s');
  root=renderFit(s,true);
  assert.equal(control('cpus').value,'28');
  assert.equal(control('model').value,'l40s');
  assert.equal(control('partition').value,'gpu');
  control('cpu').focus();
  control('cpu').listeners.click();
  assert.equal(document.activeElement.id,'fit-cpu');
  assert.equal(control('memory').value,'72');
  assert.equal(control('cpus').value,'32');
  root=renderFit({...s,profile_id:'fit-toggle-other'},true);
  assert.equal(control('model').value,'any');
  assert.equal(control('cpus').value,'8');
}));

test('per-user ceilings follow the assigned QoS and include the combined GPU cap',()=>{
  const s=snapshot(),data=s.sections.policy.data;
  data.partitions[0].qos='assigned';
  data.qos.assigned={gpu_limit:22,gpu_types:{l40s:26,h200:4,a100:0,gpu:22,unknown:5}};
  const read=()=>partitionLimits(s,'gpu',true,NOW);
  assert.deepEqual(read().models,[
    {model:'l40s',limit:26,ceiling:22},{model:'h200',limit:4,ceiling:4},{model:'a100',limit:0,ceiling:0}]);
  assert.equal(read().combined,22);
  assert.match(analyze(s).policy.notes.join(' '),/L40S 22/);
  data.qos.assigned.gpu_limit=0;
  assert.equal(read().models[0].ceiling,0);
  assert(analyze(s).policy.blockers.length>0);
  delete data.qos.assigned.gpu_limit;
  assert.equal(read().combined,null);
  assert.equal(read().models[0].ceiling,26);
  delete data.qos.assigned;
  assert.equal(read().combined,null);
  assert.equal(read().qos,null);
  assert.deepEqual(read().models,[]);
});

test('QoS requires the right account, complete current checks and a connected service',()=>{
  const s=snapshot(),policy=s.sections.policy;
  const good={state:'ok',last_success_at:policy.last_success_at};
  policy.data.checks={partitions:good,associations:good,qos:good};
  policy.data.qos.gpu.gpu_limit=1;
  const read=()=>partitionLimits(s,'gpu',true,NOW);
  assert.equal(read().fresh,true);
  assert.equal(partitionLimits(s,'gpu',false,NOW).fresh,false);
  assert.equal(partitionLimits(s,'gpu',true,NOW+7200001).fresh,false);
  for(const check of [{...good,state:'error'},null,{...good,last_success_at:new Date(NOW-7200001).toISOString()}]) {
    policy.data.checks.qos=check;
    assert.equal(read().fresh,false);
    assert.equal(analyze(s).matches.length,1);
    assert.equal(analyze(s).policy.verified,false);
  }
  policy.data.checks.qos=good;
  policy.data.account='other';
  assert.equal(read().fresh,false);
  assert.equal(read().qos,null);
  assert.equal(read().observed,null);
});

test('a successful unrelated compute check cannot timestamp missing node observations',()=>{
  const s=snapshot();
  delete s.sections.compute.data.checks.nodes;
  assert.equal(analyze(s).source.observed,null);
});


test('fit requests use lowercase initial preferences and keep saved edits private to each profile',()=>withDocument(()=>{
  const descriptor=Object.getOwnPropertyDescriptor(globalThis,'localStorage'), saved=new Map();
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:key=>saved.get(key),setItem:(key,value)=>saved.set(key,value)}});
  try {
    const a={...snapshot(),profile_id:'fit-profile-a',preferences:{gpu:'L40S'},service_account:''};
    let root=renderFit(a,true);
    assert.equal(root.querySelector('#fit-model').value,'l40s');
    assert(!root.textContent.includes('CryoSPARC'));
    const cpu=root.querySelector('#fit-cpus');cpu.value='27';cpu.listeners.input({target:cpu});
    assert.equal(JSON.parse(saved.get('frce-fit-v1-fit-profile-a')).cpus,'27');
    const b={...snapshot(),profile_id:'fit-profile-b',preferences:{gpu:'A100'}};
    saved.set('frce-fit-v1-fit-profile-b',JSON.stringify({model:'v100',cpus:'12',gpus:'2',memory:'128',partition:'gpu',preset:'custom'}));
    root=renderFit(b,true);
    assert.equal(root.querySelector('#fit-model').value,'v100');
    assert.equal(root.querySelector('#fit-cpus').value,'12');
    root=renderFit({...a,preferences:{gpu:'H200'}},true);
    assert.equal(root.querySelector('#fit-model').value,'l40s');
    assert.equal(root.querySelector('#fit-cpus').value,'27');
  } finally {
    if(descriptor) Object.defineProperty(globalThis,'localStorage',descriptor);else delete globalThis.localStorage;
  }
}));

const queued={pending:true,requested_nodes:1,requested_cpus:5,requested_gpus:2,
  requested_gpu_types:{l40s:2},partition:'gpu',requested_memory_bytes:String(3n*GIB/2n)};

test('queued requests use the requested CPU, GPU, partition and exact RAM including sub-GiB values',()=>{
  const values=pendingFitRequest({...queued,cpus:100,gpus:9,gpu_types:{a100:9}});
  assert.deepEqual(values,{cpuOnly:false,cpus:'5',gpus:'2',model:'l40s',partition:'gpu',memory:'1.5'});
  const generic=pendingFitRequest({...queued,requested_gpu_types:{gpu:2}});
  assert.equal(generic.model,'any');
  const legacy=pendingFitRequest({pending:true,requested_nodes:1,cpus:2,gpus:0,partition:'norm',
    requested_memory_bytes:String(GIB/2n)});
  assert.equal(legacy.cpuOnly,true);
  assert.equal(legacy.memory,'0.5');
  const data=snapshot([node('enough',{memory_total_bytes:queued.requested_memory_bytes}),
    node('short',{memory_total_bytes:String(3n*GIB/2n-1n)})]);
  const fit=personal=>fitAnalysis(data,{...values,job:{personal}},true,NOW);
  assert.deepEqual(fit(true).matches.map(n=>n.name),['enough']);
  data.sections.policy.data.qos.gpu.cpu_limit=1;
  assert.deepEqual(fit(true).blocked,['enough']);
  assert.equal(fit(false).policy.hardwareOnly,true);
  assert.equal(fit(false).matches.length,1,'Other users do not inherit personal Slurm policy');
});

test('job fit never guesses missing values or simplifies multi-node and mixed-model requests',()=>{
  for(const fields of [{pending:false},{requested_nodes:2},{requested_nodes:undefined},{requested_cpus:null,cpus:1},
    {requested_memory_bytes:0},{requested_memory_bytes:'invalid'},{partition:'gpu,norm'},
    {partition:''},{requested_gpu_types:{}},{requested_gpu_types:{l40s:1,a100:1}},
    {requested_gpu_types:{l40s:3}},{requested_gpu_types:{unknown:2}},{requested_gpus:null,gpus:0},
    {requested_gpus:0},{requested_memory_bytes:null},{requested_cpus:0}]) {
    assert.equal(pendingFitRequest({...queued,...fields}),null,JSON.stringify(fields));
  }
});

test('inspecting and editing a queued job leaves both manual requests untouched',()=>withDocument(()=>{
  const status={...snapshot(),profile_id:'pending-fit'};
  const writes=[];
  const saved=globalThis.localStorage;
  globalThis.localStorage={getItem:()=>null,setItem:(...value)=>writes.push(value)};
  try {
    let root=renderFit(status,true);
    const control=id=>root.querySelector('#fit-'+id);
    control('cpus').listeners.input({target:{value:'11'}});
    const before=writes.length;
    for(const item of [queued,{...queued,requested_gpus:0,requested_gpu_types:{},partition:'norm'}]) {
      previewJobFit(status,{request:pendingFitRequest(item),id:'#42',personal:true});
      root=renderFit(status,true);
      assert.equal(control('cpus').value,'5');
      assert.equal(control('memory').value,'1.5');
      assert.equal(control('partition').value,item.partition);
      assert.equal(Boolean(control('gpus')),Boolean(item.requested_gpus));
      control('cpus').listeners.input({target:{value:'14'}});
      root=renderFit(status,true);
      assert.equal(control('cpus').value,'14');
      assert.match(control('job').textContent,/Edited from job #42/);
      assert.equal(writes.length,before);
      assert.equal(renderFit({...status,profile_id:'separate'},true).querySelector('#fit-job'),null);
      control('restore').listeners.click();
      assert.equal(control('job'),null);
      assert.equal(control('cpus').value,'11');
    }
    assert.equal(writes.length,before);
  } finally {
    if(saved) globalThis.localStorage=saved;
    else delete globalThis.localStorage;
  }
}));

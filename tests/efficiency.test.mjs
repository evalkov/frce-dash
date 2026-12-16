import assert from 'node:assert/strict';
import test from 'node:test';
import {efficiencySummary, renderEfficiency} from '../web/efficiency.js';

const members=[{name:'alice',id:10,label:'Alice'},{name:'svc',id:11,label:'CryoSPARC'}];
const metric={completed:4,cpu_jobs:3,cpu_seconds:90.25,cpu_allocated_seconds:100,
  memory_jobs:2,peak_kib:512,memory_allocated_kib:1024,
  gpu_jobs:3,gpu_telemetry_jobs:0,gpu_seconds:5400};
const bucket=(account,partition,model,changes={})=>({account,partition,model,started:1,waits:[10],
  efficiency:{...metric,...changes}});
const samples=()=>[bucket('alice','norm','cpu',{gpu_jobs:0,gpu_seconds:0}),
  bucket('alice','gpu','l40s',{cpu_seconds:9.75,cpu_allocated_seconds:900,
    memory_jobs:1,peak_kib:256,memory_allocated_kib:2048}),
  bucket('svc','gpu','l40s',{gpu_telemetry_jobs:1})];
const summary=buckets=>efficiencySummary({available:true,members,buckets});

test('CPU time and batch peak memory use matched aggregate denominators, with per-account coverage',()=>{
  const stats=summary(samples());
  assert.equal(stats.completed,12);
  assert.equal(stats.cpu.jobs,9);
  assert.equal(stats.memory.jobs,5);
  const alice=stats.rows.find(row=>row.name==='alice');
  assert.equal(alice.cpu.pct,10);
  assert.equal(alice.memory.pct,25);
  assert.equal(alice.gpu.seconds,5400);
  assert.equal(stats.gpu.jobs,6);
  assert.equal(stats.gpu.telemetry,1);
  assert.equal(stats.gpu.seconds,10800);
  assert.equal(stats.gpu.pct,undefined);
  assert.deepEqual(stats.rows.map(r=>r.label),['Alice','CryoSPARC']);
});

test('missing metrics, unpaired counters and invalid counts cannot create percentages',()=>{
  const a=bucket('alice','gpu','gpu',{cpu_seconds:null,memory_allocated_kib:0,gpu_telemetry_jobs:12});
  const b=bucket('alice','norm','cpu',{cpu_allocated_seconds:0,memory_jobs:5,gpu_jobs:0,gpu_seconds:0});
  const bad=summary([a,b]);
  assert.equal(bad.partial,true);
  assert.equal(bad.cpu.pct,null);
  assert.equal(bad.memory.pct,null);
  assert.equal(bad.gpu.telemetry,null);
  assert.equal(bad.gpu.seconds,5400);
  const some=summary([a,b,samples()[0]]);
  assert.equal(some.cpu.pct,90.25);
  assert.equal(some.cpu.jobs,3);
  assert.equal(some.memory.pct,50);
  const zero=summary([bucket('alice','gpu','l40s',{cpu_jobs:0,cpu_seconds:0,cpu_allocated_seconds:0,memory_jobs:0,
    peak_kib:0,memory_allocated_kib:0})]);
  assert.equal(zero.cpu.pct,null);
  assert.equal(zero.memory.pct,null);
  assert.equal(zero.gpu.telemetry,0);
  const impossible=summary([bucket('alice','gpu','l40s',{cpu_seconds:0,peak_kib:4096})]);
  assert.equal(impossible.cpu.pct,null);
  assert.equal(impossible.memory.pct,null);
  assert.equal(summary([{account:'alice'}]).completed,null);
  assert.equal(summary([]).completed,0);
  assert.equal(efficiencySummary({available:true,members,buckets:[],partial:true}).completed,null);
  assert.equal(efficiencySummary({available:false,members:[],buckets:[]}).completed,null);
});

test('the same requested model with different GPU counts contributes all measured jobs once',()=>{
  const b=bucket('svc','gpu','l40s');
  const {completed,cpu,gpu,rows}=summary([{...b,gpus:1},{...b,gpus:2}]);
  assert.equal(completed,8);
  assert.equal(cpu.jobs,6);
  assert.equal(gpu.seconds,10800);
  assert.equal(rows.length,1);
  assert.equal(rows[0].gpu.telemetry,0);
});

function fixture() {
  const observed_at=new Date().toISOString();
  return {account:'alice',service_account:'svc',sections:{
    compute:{data:{lab:{members}}},planning:{cadence_seconds:3600,last_success_at:observed_at,
      collection_state:'ok',data:{observed_at,members,buckets:samples()}}}};
}

function documentFixture(t) {
  class Element {
    constructor(tag,text=''){this.tag=tag;this.text=text;this.children=[];this.id='';this.value='';this.style={};}
    setAttribute(k,v){this[k]=String(v);}
    addEventListener(event,fn){this[event]=fn;}
    replaceChildren(...nodes){this.children=nodes;}
    append(...nodes){this.children.push(...nodes);}
    focus(){document.activeElement=this;}
    get textContent(){return this.text+this.children.map(n=>n.textContent).join('');}
    get all(){return [this,...this.children.flatMap(n=>n.all)];}
    querySelector(selector){return this.all.find(n=>n.id===selector.slice(1));}
  }
  globalThis.Node=Element;
  globalThis.document={activeElement:null,createElement:tag=>new Element(tag),
    createTextNode:text=>new Element('#text',text)};
  t.after(()=>{delete globalThis.document;delete globalThis.Node;});
}

test('rendering separates telemetry coverage and GPU hours from utilization and preserves local filters',t=>{
  documentFixture(t);
  const status=fixture();
  let panel=renderEfficiency(status,true);
  const find=id=>panel.querySelector('#efficiency-'+id);
  assert.equal(find('history')['aria-pressed'],'true');
  find('all').click();
  assert.equal(find('completed').textContent,'12');
  assert.match(find('members').textContent,/CryoSPARC/);
  assert.match(find('gpu').textContent,/1 of 6/);
  assert.doesNotMatch(find('gpu').textContent,/%/);
  assert.ok(find('stamp').all.some(n=>n.tag==='time'));
  const change=(id,value)=>{
    const select=find(id);
    select.focus();
    select.value=value;
    select.change({target:select});
    assert.equal(document.activeElement,find(id));
  };
  change('account','alice');
  assert.equal(find('completed').textContent,'8');
  assert.doesNotMatch(find('members').textContent,/CryoSPARC/);
  assert.match(find('cpu').textContent,/10%/);
  assert.match(find('gpu').textContent,/0 of 3/);
  change('partition','gpu');
  change('model','l40s');
  status.sections.planning.collection_state='partial';
  panel=renderEfficiency(status,false);
  assert.equal(find('completed').textContent,'4');
  assert.match(find('stamp').textContent,/Cached/);
  assert.match(find('stamp').textContent,/Partial/);
  assert.match(find('stamp').textContent,/Offline/);
  const ids=panel.all.map(n=>n.id).filter(Boolean);
  assert.equal(new Set(ids).size,ids.length);
  for(const id of ['model','partition','account']) change(id,'');
  status.sections.planning.data.observed_at=new Date(Date.now()-3*3600000).toISOString();
  panel=renderEfficiency(status,true);
  assert.match(find('stamp').textContent,/Cached/);
  status.sections.planning.data=null;
  panel=renderEfficiency(status,true);
  assert.match(panel.textContent,/unavailable/i);
  assert.doesNotMatch(panel.textContent,/0%/);
});

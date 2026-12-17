import test from 'node:test';
import assert from 'node:assert/strict';
import {storageDates, storageSeries, storageAxis, trendStamp, dayDetail} from '../web/trends.js';

const day=(date,used,first=used,count=1)=>({
  date,used_bytes:String(used),first_bytes:String(first),count,
  min_bytes:String(first<used ? first : used),max_bytes:String(first>used ? first : used),
  first_at:date+'T12:00:00Z',observed_at:date+(count>1 ? 'T14:00:00Z' : 'T12:00:00Z')
});

test('periods use the current Eastern date, including DST and clamped month ends',()=>{
  assert.deepEqual(storageDates('7d','2026-11-03T04:30:00Z'),[
    '2026-10-27','2026-10-28','2026-10-29','2026-10-30','2026-10-31','2026-11-01','2026-11-02']);
  assert.equal(storageDates('30d','2026-03-15T18:30:00Z').length,30);
  assert.equal(storageDates('3m','2024-05-31T20:00:00Z')[0],'2024-02-29');
  assert.equal(storageDates('3m','2026-01-01T12:00:00Z')[0],'2025-10-01');
});

test('24 hourly positions preserve both Eastern 1 AM observations during fall back',()=>{
  const hours=storageDates('24h','2026-11-01T06:59:59Z');
  assert.equal(hours.length,24);
  assert.equal(hours[0],'2026-10-31T07:00:00Z');
  assert.deepEqual(hours.slice(-2),['2026-11-01T05:00:00Z','2026-11-01T06:00:00Z']);
  const series=storageSeries([day(hours.at(-2),200),day(hours.at(-1),180)],hours);
  assert.equal(series.change,-20n);
  assert.equal(series.last.delta,-20n);
});

test('daily closes and fluctuations are independent of missing days and out-of-range samples',()=>{
  const dates=storageDates('7d','2026-12-16T16:00:00Z');
  const old=2n**61n;
  const series=storageSeries([day('2026-12-09',1n),day('2026-12-10',old+4n,old,2),
    day('2026-12-15',old+7n),day('2026-12-16',old-5n)],dates);
  assert.equal(series.days.length,3);
  assert.equal(series.points.length,7);
  assert.equal(series.points[1],null);
  assert.equal(series.days[0].delta,null);
  assert.equal(series.days[1].delta,3n);
  assert.equal(series.days[2].delta,-12n);
  assert.equal(series.change,-5n);
  assert.equal(series.last.used_bytes,String(old-5n));
});

test('a genuine zero, a single sample and no readings are distinct',()=>{
  const dates=['2026-12-16'];
  assert.equal(storageSeries([],dates).change,null);
  assert.equal(storageSeries([day(dates[0],0)],dates).change,null);
  assert.equal(storageSeries([day(dates[0],0,0,3)],dates).change,0n);
  assert.equal(storageSeries([day(dates[0],0,200,2)],dates).change,-200n);
});

test('a single measured day expands to its own hours without filling gaps or changing totals',()=>{
  const dates=storageDates('7d','2026-12-16T16:00:00Z');
  const dayRow=day(dates.at(-1),19,10,4);
  const series=storageSeries([dayRow],dates);
  const hours=[{...dayRow,date:dayRow.first_at,count:2,observed_at:dayRow.first_at,used_bytes:'12'},
    {...dayRow,date:dayRow.observed_at,count:2,first_at:dayRow.observed_at,first_bytes:'17'}];
  const detail=dayDetail(series,hours);
  assert.equal(detail.change,series.change);
  assert.equal(detail.points.length,3);
  assert.equal(detail.points[1],null);
  assert.equal(detail.last.delta,7n);
  assert.equal(dayDetail(series,hours.slice(1)),null);
  assert.equal(dayDetail(series,[hours[0],{...hours[1],count:1}]),null);
  assert.equal(dayDetail(series,[hours[0],{...hours[1],used_bytes:'20'}]),null);
  assert.equal(dayDetail(storageSeries([day(dates[0],4),dayRow],dates),hours),null);
  assert.equal(dayDetail(storageSeries([],dates),hours),null);
});

test('scale covers all daily extremes and never divides by zero',()=>{
  for(const [low,high] of [[0,0],[1,1],[0,10],[2**50,2**50+1],[99,2000000000000000],[400,490]]) {
    const {y,ticks}=storageAxis([day('2026-12-12',high,low,2)]);
    assert(y(low)<=100 && y(high)>=0 && y(high)<=y(low));
    assert.equal(ticks.length,new Set(ticks).size);
  }
});

test('per-source staleness, failed and offline reads are visible',()=>{
  const observed_at=new Date().toISOString();
  const section={collection_state:'partial',cadence_seconds:120,data:{checks:{scratch:{state:'ok'}}}};
  assert.match(trendStamp(section,'scratch',observed_at,true),/Updated/);
  assert.match(trendStamp(section,'scratch',observed_at,false),/Cached/);
  assert.match(trendStamp(section,'scratch','2020-01-01T00:00:00Z',true),/Cached/);
  section.data.checks.scratch.state='error';
  assert.match(trendStamp(section,'scratch',observed_at,true),/Cached/);
  assert.match(trendStamp(section,'scratch',null,true),/No readings/);
});


function storageDom(t) {
  class Element {
    constructor(tag,text=''){this.tag=tag;this.text=text;this.children=[];this.id='';this.className='';this.style={};this.classList={toggle(){}};}
    setAttribute(key,value){this[key]=String(value);}
    append(...nodes){this.children.push(...nodes);}
    replaceChildren(...nodes){this.children=nodes;}
    addEventListener(key,listener){this[key]=listener;}
    get all(){return [this,...this.children.flatMap(n=>n.all)];}
    get textContent(){return this.text+this.children.map(n=>n.textContent).join('');}
    set textContent(value){this.text=value;this.children=[];}
  }
  const oldNode=globalThis.Node,oldDocument=globalThis.document;
  t.after(()=>{
    if(oldNode===undefined) delete globalThis.Node;else globalThis.Node=oldNode;
    if(oldDocument===undefined) delete globalThis.document;else globalThis.document=oldDocument;
  });
  const root=new Element('section');
  for(const key of ['scope','content','stamp','warning','24h','7d','30d','3m']) root.append(Object.assign(new Element('div'),{id:'trends-'+key}));
  const id=key=>root.all.find(n=>n.id==='trends-'+key);
  globalThis.Node=Element;
  globalThis.document={activeElement:null,querySelectorAll:()=>[],getElementById:key=>root.all.find(n=>n.id===key),
    createElement:tag=>new Element(tag),createTextNode:text=>new Element('#text',text)};
  return {root,id};
}

test('storage preferences and optional ownership controls stay scoped to each profile',async t=>{
  const {id}=storageDom(t);
  const {renderTrends}=await import('../web/trends.js');
  const a={profile_id:'trends-a',service_account:'',preferences:{storage_range:'30d'},sections:{filesystems:{data:{}},quotas:{data:{}}}};
  const model={storageRows:[]};
  renderTrends(a,model,null);
  assert.equal(id('30d')['aria-pressed'],'true');
  assert.equal(id('service'),undefined);
  id('7d').onclick();
  renderTrends({...a,profile_id:'trends-b',service_account:'svc',preferences:{storage_range:'24h'}},model,null);
  assert.equal(id('24h')['aria-pressed'],'true');
  assert(id('service'));
  renderTrends(a,model,null);
  assert.equal(id('7d')['aria-pressed'],'true');
  assert.equal(id('service'),undefined);
});

test('one location list respects the saved capacity and history visibility choices',async t=>{
  const {root,id}=storageDom(t);
  const {renderTrends}=await import('../web/trends.js');
  const local={id:'local',label:'Local scratch',path:'/tmp',state:'ok',filesystem_type:'xfs',
    host:'transfer',total_bytes:'1000',used_bytes:'200',available_bytes:'800',readable:true,searchable:true,writable:true};
  const network={...local,id:'network',label:'Team export',path:'/network',filesystem_type:'nfs'};
  const sections={filesystems:{data:{locations:[local,network]}},quotas:{data:{}}};
  const {showTrendView}=await import('../web/trends.js');
  const render=hidden=>{
    renderTrends({profile_id:'storage-test',sections,preferences:{hidden}},{storageRows:[]},null);
    showTrendView(true,false,!hidden.includes('trends'),!hidden.includes('storage'));
  };
  render(['trends']);
  assert.equal(id('pool-1'),undefined);
  assert.equal(id('fs-local')['aria-pressed'],'true');
  assert.match(id('fs-local')['aria-label'],/Writable, 20% used, 800 B available/);
  assert.equal(id('change'),undefined);
  assert.equal(document.getElementById('copy-local').textContent,'Copy path');
  render(['storage']);
  assert.equal(id('pool-1'),undefined);
  showTrendView(false,false,true,false);
  assert.equal(id('pool-1')['aria-pressed'],'true');
  assert.equal(id('fs-network'),undefined);
  showTrendView(true,false,true,false);
  assert.equal(id('fs-local'),undefined);
  assert.equal(document.getElementById('copy-local'),undefined);
  assert.doesNotMatch(id('fs-network').textContent,/800 B/);
  render([]);
  assert.equal(root.all.filter(n=>n.id==='trends-fs-network').length,1);
  assert.equal(root.all.filter(n=>n.className.includes('capacity-meter')).length,2);
  assert.match(id('fs-local')['aria-label'],/No history/);
  assert.match(id('fs-network')['aria-label'],/Needs two readings/);
  renderTrends({profile_id:'first-check',storage_locations:[{id:'scratch',path:'/scratch',label:'Scratch'}],
    sections:{filesystems:{data:null},quotas:{data:{}}}}, {storageRows:[]},null);
  assert.match(id('fs-scratch')['aria-label'],/Usage unknown, Available space unknown, Needs two readings/);
});

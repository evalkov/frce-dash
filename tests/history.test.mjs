import assert from 'node:assert/strict';
import test from 'node:test';
import {historySeries, hours, chartCeiling, historyStamp, renderHistory} from '../web/history.js';

function period(size) {
  return Array.from({length:size},(_,index)=>({
    date:new Date(Date.UTC(2026,8,16+index)).toISOString().slice(0,10),
    gpu_seconds:3600*(index+1),cpu_seconds:7200*(index+1),
    models:{v100:2700*(index+1),l40s:900*(index+1)}
  }));
}

test('three months preserve hours in Monday weeks and mark partial endpoints',()=>{
  const days=period(92), series=historySeries(days,'3m');
  assert.equal(series.points.length,14);
  const first=series.points[0],last=series.points.at(-1);
  assert.deepEqual([first.start,first.end],['2026-09-16','2026-09-20']);
  assert.equal(first.gpu_seconds,15*3600);
  assert.equal(first.partial,true);
  assert.equal(series.points[1].partial,false);
  assert.deepEqual([last.start,last.end],['2026-12-14','2026-12-16']);
  assert.equal(last.partial,true);
  assert.equal(series.total.gpu_seconds,4278*3600);
  assert.equal(series.total.cpu_seconds,8556*3600);
  assert.equal(series.total.models.v100,4278*2700);
  assert.equal(days[0].models.v100,2700);
  for(const row of series.points) assert.equal(Object.values(row.models).reduce((a,b)=>a+b,0),row.gpu_seconds);
});

test('short ranges end at the reported date, even with cached data and zero days',()=>{
  const days=period(92);
  const lastMonth=historySeries(days,'30d');
  assert.equal(lastMonth.points.length,30);
  assert.equal(lastMonth.total.gpu_seconds,2325*3600);
  const week=historySeries(days,'7d');
  assert.equal(week.points.length,7);
  assert.equal(week.total.gpu_seconds,623*3600);
  assert.equal(week.points.at(-1).partial,true);
  assert.equal(week.points.at(-1).start,'2026-12-16');
  days.at(-1).gpu_seconds=0;
  days.at(-1).models={};
  const reduced=historySeries(days,'7d');
  assert.equal(reduced.total.gpu_days,6);
  assert.equal(reduced.total.cpu_days,7);
  assert.equal(reduced.points.at(-1).gpu_seconds,0);
  assert.equal(historySeries([],'7d').points.length,0);
});

test('the shared calendar distinguishes an absent allocation reading from a day with no jobs',()=>{
  const days=period(7),dates=days.map(day=>day.date);
  const zero={...days[1],gpu_seconds:0,cpu_seconds:0,models:{}};
  const series=historySeries([zero,...days.slice(2,6)],'7d',dates);
  assert.deepEqual(series.points.map(p=>p.start),dates);
  assert.deepEqual(series.points.map(p=>p.reported),[0,1,1,1,1,1,0]);
  assert.equal(series.total.reported,5);
  assert.equal(series.total.gpu_seconds,18*3600);
  assert.equal(series.points[1].gpu_seconds,0);
  assert.equal(series.shown.at(-1).missing,true);
});

test('periods never round away tiny jobs and independent scales always contain the peak',()=>{
  assert.equal(hours(0),'0');
  assert.equal(hours(1),'<0.01');
  assert.equal(hours(7200),'2');
  for(const peak of [0,1/3600,0.9,2,5,11,999.1,15873]) {
    const max=chartCeiling(peak);
    assert(max>0 && max>=peak && Number.isFinite(max));
  }
});

test('per-account history distinguishes failed or stale cached data from successful zero usage',()=>{
  const data={observed_at:new Date().toISOString(),days:period(2)};
  const section={data,cadence_seconds:3600,collection_state:'ok',last_success_at:data.observed_at};
  assert.match(historyStamp(section,true),/Updated/);
  assert.match(historyStamp(section,false),/Cached/);
  assert.match(historyStamp({...section,collection_state:'error'},true),/Cached/);
  assert.match(historyStamp({...section,data:null,collection_state:'error'},true),/unavailable/i);
  assert.match(historyStamp({...section,data:{...data,observed_at:'2025-03-01T05:00:00Z'}},true),/Cached/);
});

test('history defaults to totals and preserves model detail, selection and focus across refreshes',async t=>{
  class Element {
    constructor(tag,text='') {
      this.tag=tag; this.text=text; this.children=[]; this.id=''; this.className=''; this.dataset={};
      this.style={setProperty(){}}; this.classList={toggle(){}};
    }
    setAttribute(key,value){this[key]=String(value);}
    addEventListener(key,listener){this[key]=listener;}
    append(...nodes){this.children.push(...nodes);}
    insertBefore(node,before){this.children.splice(this.children.indexOf(before),0,node);}
    replaceChildren(...nodes){this.children=nodes.filter(n=>n instanceof Element);}
    get all(){return [this,...this.children.flatMap(child=>child.all)];}
    querySelectorAll(selector){return this.all.filter(n=>n.className.split(' ').includes(selector.slice(1)));}
    contains(node){return this.all.includes(node);}
    focus(){document.activeElement=this;}
    get textContent(){return this.text+this.children.map(child=>child.textContent).join('');}
    set textContent(value){this.text=value;}
  }
  const saved=Object.getOwnPropertyDescriptor(globalThis,'sessionStorage');
  const prefs=new Map();
  Object.defineProperty(globalThis,'sessionStorage',{configurable:true,
    value:{getItem:key=>prefs.get(key),setItem:(key,value)=>prefs.set(key,value)}});
  const root=new Element('section');
  const id=key=>root.all.find(n=>n.id==='history-'+key);
  const add=(parent,key)=>parent.append(Object.assign(new Element('div'),{id:'history-'+key}));
  for(const name of ['scope','controls','content','interval','by-model','breakdown']) add(root,name);
  for(const name of ['7d','30d','3m','stamp']) add(id('controls'),name);
  globalThis.Node=Element;
  globalThis.document={activeElement:null,createElement:tag=>new Element(tag),
    createTextNode:text=>new Element('#text',text),getElementById:key=>root.all.find(n=>n.id===key)};
  t.after(()=>{
    delete globalThis.Node; delete globalThis.document;
    if(saved) Object.defineProperty(globalThis,'sessionStorage',saved); else delete globalThis.sessionStorage;
  });
  const data={account:'lab',days:period(7)};
  renderHistory({data},'lab');
  id('7d').onclick();
  const bars=()=>root.querySelectorAll('.hist-bar');
  const totals=()=>[id('gpu-total').textContent,id('cpu-total').textContent];
  assert.deepEqual(totals(),['28','56']);
  assert.equal(id('by-model')['aria-pressed'],'false');
  assert.equal(bars().length,14);
  assert.ok(bars().every(bar=>bar.children.length===1 && bar.children[0].className==='hist-usage'));
  assert.equal(root.querySelectorAll('.hist-legend').length,0);
  id('cursor').value=1;
  id('cursor').input();
  assert.match(id('detail').textContent,/V100.*L40S/);
  assert.match(id('cursor')['aria-valuetext'],/V100/);
  id('days').open=true;
  id('by-model').focus();
  id('by-model').onclick();
  assert.equal(document.activeElement,id('by-model'));
  assert.equal(id('by-model')['aria-pressed'],'true');
  assert.equal(root.querySelectorAll('.hist-legend').length,1);
  assert.deepEqual(bars()[0].children.map(n=>n.className),['hist-color-2','hist-color-0']);
  assert.equal(bars().at(-1).children[0].className,'hist-usage');
  id('cursor').focus();
  renderHistory({data:{...data,observed_at:'2026-09-22T23:00:00Z'}},'lab');
  assert.equal(document.activeElement,id('cursor'));
  assert.equal(id('days').open,true);
  assert.equal(id('detail').dataset.date,data.days[1].date);
  assert.equal(id('by-model')['aria-pressed'],'true');
  assert.deepEqual(totals(),['28','56']);
  const reloaded=await import('../web/history.js?after-reload');
  reloaded.renderHistory({data},'lab');
  assert.equal(id('by-model')['aria-pressed'],'true');
  id('by-model').onclick();
  assert.equal(id('by-model')['aria-pressed'],'false');
  assert.equal(root.querySelectorAll('.hist-legend').length,0);
  renderHistory({data},'lab',{profile_id:'history-a',preferences:{range:'30d'}});
  assert.equal(id('30d')['aria-pressed'],'true');
  assert.equal(id('by-model')['aria-pressed'],'false');
  id('7d').onclick();id('by-model').onclick();
  renderHistory({data},'lab',{profile_id:'history-b',preferences:{range:'3m'}});
  assert.equal(id('3m')['aria-pressed'],'true');
  assert.equal(id('by-model')['aria-pressed'],'false');
  renderHistory({data},'lab',{profile_id:'history-a',preferences:{range:'3m'}});
  assert.equal(id('7d')['aria-pressed'],'true');
  assert.equal(id('by-model')['aria-pressed'],'true');
  assert.equal(prefs.get('frce.history.byModel-history-a'),'true');

  const last=data.days.at(-1).date;
  const advanced={profile_id:'later-efficiency',preferences:{range:'7d'},
    sections:{planning:{data:{efficiency_history:{end_date:last}}}}};
  let link;
  renderHistory({data:{...data,days:data.days.slice(0,-1)}},'lab',advanced,(dates,inspection)=>{
    assert.deepEqual(dates,data.days.map(day=>day.date));
    link=inspection;
  });
  assert.deepEqual(totals(),['21','42']);
  assert.equal(id('detail').dataset.date,last);
  assert.match(id('cursor')['aria-valuetext'],/No allocation reading/);
  link.showDay(data.days[1].date);
  assert.equal(id('detail').dataset.date,data.days[1].date);
  link.showDay(last);
  assert.match(id('detail').textContent,/No allocation reading/);
});

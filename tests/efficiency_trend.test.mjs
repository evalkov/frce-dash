import test from 'node:test';
import assert from 'node:assert/strict';
import {efficiencyTrend} from '../web/efficiency_trend.js';

function withDocument(run) {
  class Element {
    constructor(tag,text='') {
      this.tag=tag;this.text=text;this.children=[];this.attributes={};this.listeners={};
      this.id='';this.value='';this.className='';this.style={};this.dataset={};
      this.classList={toggle:(name,active)=>{
        const classes=new Set(this.className.split(' ').filter(Boolean));
        if(active) classes.add(name);else classes.delete(name);
        this.className=[...classes].join(' ');
      }};
    }
    setAttribute(key,value){this.attributes[key]=String(value);}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.text='';this.children=[];this.append(...children);}
    addEventListener(key,callback){this.listeners[key]=callback;}
    getBoundingClientRect(){return {left:10,width:200};}
    get textContent(){return this.text+this.children.map(child=>child.textContent).join('');}
  }
  const previous={Node:globalThis.Node,document:globalThis.document};
  globalThis.Node=Element;
  globalThis.document={createElement:tag=>new Element(tag),createElementNS:(namespace,tag)=>new Element(tag),
    createTextNode:text=>new Element('#text',String(text))};
  try {run();} finally {
    for(const key of Object.keys(previous)) if(previous[key]===undefined) delete globalThis[key];else globalThis[key]=previous[key];
  }
}
const walk=node=>[node,...node.children.flatMap(walk)];
const byId=(root,id)=>walk(root).find(node=>node.id==='efficiency-trend-'+id);
const byClass=(root,name)=>walk(root).filter(node=>(node.className || node.attributes.class || '').split(' ').includes(name));
const fixture=(n=7)=>Array.from({length:n},(_,i)=>({date:new Date(Date.UTC(2026,9,1+i)).toISOString().slice(0,10),
  cpu:i*10,memory:41.7,failures:3.2,gpuHours:123.5,completed:42}));
const inspect=(root,i)=>{const cursor=byId(root,'cursor');cursor.value=i;cursor.listeners.input();};

test('daily percentages have a zero baseline, endpoints and honest accessible selected values',()=>withDocument(()=>{
  const points=fixture(),before=structuredClone(points),root=efficiencyTrend(points);
  assert.equal(byId(root,'metric').value,'cpu');
  assert.equal(byId(root,'value').textContent,'60%');
  assert.equal(byId(root,'detail').dataset.date,'2026-10-07');
  assert.match(byId(root,'cursor').attributes['aria-valuetext'],/October 7, 2026.*CPU efficiency: 60%.*42 completed/);
  assert.equal(byId(root,'cursor').attributes['aria-describedby'],'efficiency-trend-help');
  assert.equal(byClass(root,'eff-trend-dates')[0].textContent,'Oct 1Oct 7');
  assert.deepEqual(byClass(root,'eff-trend-grid').map(node=>node.textContent),['100%','50%','0%']);
  assert.equal(byClass(root,'eff-trend-dot').length,7);
  assert.match(root.textContent,/CPU efficiency recorded on 7 days/);
  assert.deepEqual(points,before);
  const ids=walk(root).map(n=>n.id).filter(Boolean);
  assert.equal(new Set(ids).size,ids.length);
}));

test('null metrics and omitted calendar dates break the line without false zeroes or connecting fills',()=>withDocument(()=>{
  const points=fixture();points[2].cpu=null;points[4].cpu=null;
  const root=efficiencyTrend(points);
  assert.equal(byClass(root,'eff-trend-line').length,2);
  assert.equal(byClass(root,'eff-trend-area').length,2);
  assert.equal(byClass(root,'eff-trend-dot').length,5);
  inspect(root,2);
  assert.equal(byId(root,'value').textContent,'No reading');
  assert.match(byClass(root,'eff-trend-guide')[0].className,/missing/);
  assert.equal(byClass(root,'eff-trend-dot').some(node=>node.className.includes('selected')),false);
  inspect(root,0);
  assert.equal(byId(root,'value').textContent,'0%');
  assert.equal(byClass(root,'eff-trend-dot')[0].style.top,'100%');
  const omitted=efficiencyTrend([points[0],points[3],points[5]]);
  assert.equal(byClass(omitted,'eff-trend-line').length,0);
  assert.equal(byClass(omitted,'eff-trend-dot').length,3);
  inspect(root,6);
}));

test('range input, mouse hover and touch select dates and preserve the selected date across metric changes',()=>withDocument(()=>{
  const points=fixture(),changes=[],root=efficiencyTrend(points,'cpu',metric=>changes.push(metric));
  inspect(root,1);
  assert.equal(byId(root,'detail').dataset.date,'2026-10-02');
  assert.match(byId(root,'cursor').attributes['aria-valuetext'],/10%/);
  const cursor=byId(root,'cursor');
  cursor.listeners.pointermove({pointerType:'mouse',buttons:0,clientX:110});
  assert.equal(byId(root,'detail').dataset.date,'2026-10-04');
  cursor.listeners.pointerdown({pointerType:'touch',buttons:1,clientX:10});
  assert.equal(byId(root,'detail').dataset.date,'2026-10-01');
  const select=byId(root,'metric');select.value='memory';select.listeners.change({target:select});
  assert.deepEqual(changes,['memory']);
  const changed=efficiencyTrend(points,'memory');
  assert.equal(byId(changed,'detail').dataset.date,'2026-10-01');
  assert.equal(byId(changed,'value').textContent,'41.7%');
  assert.match(byId(changed,'cursor').attributes['aria-valuetext'],/Peak RAM ratio/);
  inspect(changed,6);
  const extended=efficiencyTrend(fixture(8),'failures');
  assert.equal(byId(extended,'detail').dataset.date,'2026-10-08');
  assert.equal(byId(extended,'value').textContent,'3.2%');
}));

test('a selected allocation week highlights its daily interval without feeding back into the bars',()=>withDocument(()=>{
  const days=[],link={showDay:date=>days.push(date)};
  const rows=fixture(15);
  const root=efficiencyTrend(rows,'cpu',()=>{},false,link);
  const [band]=byClass(root,'eff-trend-band');
  link.showPeriod(rows[2].date,rows[8].date);
  assert.equal(band.hidden,false);
  assert.equal(byId(root,'detail').dataset.date,rows[8].date);
  assert.deepEqual(days,[]);
  inspect(root,3);
  assert.equal(band.hidden,true);
  assert.deepEqual(days,[rows[3].date]);
  link.showPeriod(rows[1].date,rows[1].date);
  assert.equal(band.hidden,true);
  assert.equal(byId(root,'detail').dataset.date,rows[1].date);
}));

test('GPU-hours use an independent finite scale and tiny positive values are not shown as zero',()=>withDocument(()=>{
  const points=fixture(30),root=efficiencyTrend(points,'gpuHours');
  assert.equal(byId(root,'value').textContent,'123.5 h');
  assert.deepEqual(byClass(root,'eff-trend-grid').map(node=>node.textContent),['200 h','100 h','0 h']);
  assert.equal(byClass(root,'eff-trend-dot').length,30);
  for(const node of byClass(root,'eff-trend-dot')) {
    assert.ok(parseFloat(node.style.left)>=0 && parseFloat(node.style.left)<=100);
    assert.ok(parseFloat(node.style.top)>=0 && parseFloat(node.style.top)<=100);
  }
  const tiny=efficiencyTrend([{...points[0],gpuHours:0.001}],'gpuHours');
  assert.equal(byId(tiny,'value').textContent,'<0.1 h');
  assert.equal(byClass(tiny,'eff-trend-dot')[0].style.left,'50%');
  assert.equal(byId(tiny,'cursor').attributes.max,'0');
  assert.deepEqual(byClass(tiny,'eff-trend-grid').map(node=>node.textContent),['0.001 h','0.0005 h','0 h']);
}));

test('90-day data stays daily, and unusually large readings never overflow chart coordinates',()=>withDocument(()=>{
  const points=fixture(90);points.at(-1).cpu=Number.MAX_VALUE;
  const root=efficiencyTrend(points);
  assert.equal(byClass(root,'eff-trend-dot').length,90);
  assert.equal(byId(root,'cursor').attributes.max,'89');
  assert(byClass(root,'eff-trend-plot')[0].className.includes('dense'));
  for(const path of byClass(root,'eff-trend-line')) assert.doesNotMatch(path.attributes.d,/NaN|Infinity/);
  for(const node of byClass(root,'eff-trend-dot')) {
    assert.ok(Number.isFinite(parseFloat(node.style.top)));
    assert.ok(parseFloat(node.style.top)>=0 && parseFloat(node.style.top)<=100);
  }
}));

test('unknown and empty readings have clear states and never imply zero use or completions',()=>withDocument(()=>{
  const points=fixture().map(point=>({...point,cpu:null,completed:null}));
  const root=efficiencyTrend(points);
  assert.equal(byId(root,'value').textContent,'No reading');
  assert.match(byId(root,'detail').textContent,/Completions unavailable/);
  assert.match(root.textContent,/No readings in this period/);
  assert.match(root.textContent,/CPU efficiency recorded on 0 days/);
  assert.equal(byClass(root,'eff-trend-line').length,0);
  assert.equal(byClass(root,'eff-trend-dot').length,0);
  const failedOnly=efficiencyTrend([{...points[0],completed:0,failures:100}],'failures');
  assert.equal(byId(failedOnly,'value').textContent,'100%');
  assert.match(byId(failedOnly,'detail').textContent,/0 completed/);
  const empty=efficiencyTrend([],'invalid');
  assert.match(empty.textContent,/No daily readings/);
  assert.equal(byId(empty,'metric').value,'cpu');
  assert.equal(byId(empty,'cursor'),undefined);
  const invalid=efficiencyTrend([{date:'<img src=x>',cpu:30},{date:'2026-02-30',cpu:20}]);
  assert.match(invalid.textContent,/No daily readings/);
  assert.equal(walk(invalid).some(node=>node.tag==='img'),false);
}));

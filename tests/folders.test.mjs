import test from 'node:test';
import assert from 'node:assert/strict';
import {sunburstLayout, arcPath, signedBytes, renderSunburst, accountSunburstLayout, renderAccountSunburst} from '../web/sunburst.js';
import {measurementSummary} from '../web/folders.js';

test('sunburst includes direct files and preserves parent proportions', () => {
  const tree={path:'/lab',bytes:'100',direct_bytes:'20',children:[
    {path:'/lab/a',name:'a',bytes:'50',direct_bytes:'50',children:[]},
    {path:'/lab/b',name:'b',bytes:'30',direct_bytes:'30',children:[]} ]};
  const arcs=sunburstLayout(tree);
  const first=arcs.filter(a=>a.depth===1);
  assert.equal(first.length,3);
  assert(Math.abs(first.reduce((sum,a)=>sum+a.end-a.start,0)-2*Math.PI)<1e-8);
  assert(Math.abs((first[0].end-first[0].start)/Math.PI-1)<1e-8);
  assert.equal(first.at(-1).node.name,'Files in this folder');
});

test('zero and huge byte values produce finite bounded chart geometry', () => {
  assert.deepEqual(sunburstLayout({bytes:'0',children:[]}),[]);
  const arcs=sunburstLayout({bytes:String(2n**60n),direct_bytes:'0',children:[
    {path:'/a',bytes:String(2n**60n),children:[]}]});
  assert.equal(arcs.length,1);
  const path=arcPath(arcs[0]);
  assert(!/NaN|Infinity/.test(path));
  assert.equal((path.match(/ A /g)||[]).length,4,'Full circles require paired arcs');
});

function deepTree(level=0) {
  const tree={path:'/lab',level,bytes:'100',direct_bytes:'0',children:[]};
  let parent=tree;
  for(let i=1;i<=6;i++) {
    const child={path:parent.path+'/child',name:'child',bytes:'100',direct_bytes:'0',children:[]};
    parent.children.push(child);
    parent=child;
  }
  return tree;
}

test('cold previews open successive rings, preserving child totals and absolute depth limits',()=>{
  for(const rings of [1,2,3]) {
    const arcs=sunburstLayout({...deepTree(),rings});
    assert.deepEqual(arcs.map(a=>a.level),Array.from({length:rings},(_,i)=>i+1));
    assert(arcs.every(a=>a.rings===rings));
    assert.equal(arcs.at(-1).end,2*Math.PI);
  }
  assert.equal(sunburstLayout({...deepTree(2),rings:3}).length,1);
});

test('a new leading branch does not change existing sector colors',()=>{
  const colors=new Map();
  const folder=(name,n)=>({path:'/lab/'+name,name,bytes:String(n),children:[]});
  const tree={path:'/lab',bytes:'100',children:[folder('a',55),folder('b',45)]};
  const before=sunburstLayout(tree,colors);
  const after=sunburstLayout({...tree,bytes:'200',children:[folder('z',100),...tree.children]},colors);
  assert.deepEqual(after.slice(1).map(a=>a.color),before.map(a=>a.color));
  assert.equal(new Set(after.map(a=>a.color)).size,3);
});

test('recent checks report fresh and saved amounts without implying a full pass',()=>{
  const reading={mode:'recent',checked_folders:17,verified_bytes:'1024',cached_bytes:'2048',
    cached_from:'2026-01-10T12:00:00Z',check_gaps:2,timed_out:true};
  const summary=measurementSummary(reading);
  assert.match(summary,/Recent scan.*17 folders checked.*1.0 KiB verified.*2.0 KiB from saved readings.*2 scan gaps/);
  assert.doesNotMatch(summary,/through level 3|undefined/);
  assert.match(measurementSummary({...reading,verified_bytes:'0'}),/0 B verified/);
});

test('a partial ring describes the share of mapped bytes and separates checked and cached data',()=>{
  const reading={mode:'preview',checked_folders:12,verified_bytes:'1024',cached_bytes:'2048',
    pending_folders:7,check_gaps:2};
  assert.match(measurementSummary(reading),/1.0 KiB verified.*2.0 KiB.*saved.*7 pending.*2 .*gaps/);
  assert.match(measurementSummary({...reading,cached_from:'2026-01-10T12:00:00Z'}),/saved readings \([^)]+\)/);
  withDocument(()=>{
    const figure=renderSunburst({...deepTree(),preview:true,estimated:true},()=>{},()=>{});
    const svg=figure.children.find(n=>n.tag==='svg');
    assert.equal(svg.children.find(n=>n.attributes.class==='sunburst-center-hint').textContent,'mapped so far');
    const path=svg.children.find(n=>n.tag==='path');
    assert.match(path.attributes['aria-label'],/100.0% of mapped bytes/);
  });
});

test('zooming preserves the absolute third-level limit despite deeper supplied children', () => {
  for(const level of [0,1,2]) {
    const arcs=sunburstLayout(deepTree(level));
    assert.deepEqual(arcs.map(arc=>arc.level),Array.from({length:3-level},(_,i)=>level+i+1));
    assert.equal(arcs.at(-1).level,3);
    assert.equal(arcs.at(-1).node.path, '/lab'+'/child'.repeat(3-level));
  }
});

test('terminal folders expose neither child arcs nor synthetic direct-file slices', () => {
  const terminal={level:3,bytes:'100',direct_bytes:'100',get children(){throw new Error('Deeper children must not be read');}};
  assert.deepEqual(sunburstLayout(terminal),[]);
  const parent={level:2,path:'/lab/a/b',bytes:'100',children:[terminal]};
  const arcs=sunburstLayout(parent);
  assert.equal(arcs.length,1);
  assert.equal(arcs[0].level,3);
  assert.equal(arcs[0].node,terminal);
  assert.equal(arcs[0].node.direct,undefined);
  for(const level of [-1,4,1.5,'2',null,NaN]) assert.deepEqual(sunburstLayout({...deepTree(),level}),[]);
});

test('one and two remaining rings fill the available radius with finite geometry', () => {
  const radius=path=>280-Number(path.match(/^M 280,([\d.]+)/)[1]);
  const root=sunburstLayout(deepTree());
  for(const level of [1,2]) {
    const arcs=sunburstLayout(deepTree(level));
    assert.equal(arcs.length,3-level);
    assert(radius(arcPath(arcs[0]))>radius(arcPath(root[0])));
    assert.equal(radius(arcPath(arcs.at(-1))),249);
    assert(arcs.every(arc=>!/NaN|Infinity/.test(arcPath(arc))));
  }
});

function withDocument(run) {
  class Element {
    constructor(tag) {this.tag=tag;this.attributes={};this.children=[];this.listeners={};}
    setAttribute(name,value) {this.attributes[name]=String(value);}
    append(...children) {this.children.push(...children);}
    addEventListener(name,callback) {this.listeners[name]=callback;}
  }
  const oldDocument=globalThis.document, oldNode=globalThis.Node;
  globalThis.Node=Element;
  globalThis.document={createElement:tag=>new Element(tag),createElementNS:(_,tag)=>new Element(tag),
    createTextNode:text=>Object.assign(new Element('#text'),{textContent:text})};
  try {
    run();
  } finally {
    if(oldDocument===undefined) delete globalThis.document;else globalThis.document=oldDocument;
    if(oldNode===undefined) delete globalThis.Node;else globalThis.Node=oldNode;
  }
}

test('level-three sectors retain accessible selection and explain the limit', () => {
  withDocument(()=>{
    const selected=[];
    const figure=renderSunburst(deepTree(2),path=>selected.push(path),()=>assert.fail('Unexpected Other selection'));
    const svg=figure.children.find(node=>node.tag==='svg');
    const sectors=svg.children.filter(node=>node.tag==='path');
    assert.equal(sectors.length,1);
    const sector=sectors[0];
    assert.equal(sector.attributes['data-level'],'3');
    assert.equal(sector.attributes.role,'button');
    assert.equal(sector.attributes.tabindex,'0');
    assert.match(sector.attributes['aria-label'],/stops at level 3 below the lab root/);
    sector.listeners.focus();
    assert.match(figure.children.at(-1).textContent,/earlier measurements from deeper folders/);
    sector.listeners.keydown({key:'Enter',preventDefault(){}});
    assert.deepEqual(selected,['/lab/child']);
  });
});

test('account shares reconcile to their exact reported subtotal in one ring', () => {
  const sizes=[2n**54n+123n,2n**53n+17n,42n];
  const total=sizes.reduce((sum,size)=>sum+size,0n);
  const rows=sizes.map((size,index)=>({name:`Account ${index}`,used_bytes:String(size)}));
  rows.push({name:'Zero',used_bytes:'0'});
  const arcs=accountSunburstLayout(rows,String(total));
  assert.equal(arcs.length,3);
  assert.equal(arcs.reduce((sum,arc)=>sum+BigInt(arc.node.used_bytes),0n),total);
  assert.equal(arcs[0].start,0);
  assert.equal(arcs.at(-1).end,2*Math.PI);
  for(let i=0;i<arcs.length;i++) {
    assert.equal(arcs[i].depth,1);
    assert.equal(arcs[i].rings,1);
    assert.equal(arcs[i].color,i%8);
    assert(Math.abs((arcs[i].end-arcs[i].start)/(2*Math.PI)-Number(sizes[i])/Number(total))<1e-11);
    assert(!/NaN|Infinity/.test(arcPath(arcs[i])));
  }
  assert(Math.abs(arcs.reduce((sum,arc)=>sum+arc.end-arc.start,0)-2*Math.PI)<1e-12);
});

test('account geometry uses the supplied subtotal without normalizing a subset', () => {
  const arcs=accountSunburstLayout([{name:'A',used_bytes:'40'},{name:'B',used_bytes:'10'}],'100');
  assert.equal(arcs.at(-1).end,Math.PI);
  assert.deepEqual(accountSunburstLayout([{name:'Zero',used_bytes:'0'}],'0'),[]);
  const many=accountSunburstLayout(Array.from({length:9},(_,i)=>({name:String(i),used_bytes:'10'})),'90');
  assert.deepEqual(many.map(arc=>arc.color),[0,1,2,3,4,5,6,7,0]);
});

test('account sectors expose quota shares to keyboard focus without folder navigation', () => {
  withDocument(()=>{
    const figure=renderAccountSunburst([
      {name:'CryoSPARC',used_bytes:'60'},{name:'Lab member',used_bytes:'40'},{name:'Zero',used_bytes:'0'}],'100');
    const svg=figure.children.find(node=>node.tag==='svg');
    const center=className=>svg.children.find(node=>node.attributes.class===className).textContent;
    assert.equal(center('sunburst-center-name'),'Pool 1');
    assert.equal(center('sunburst-center-value'),'100 B');
    assert.equal(center('sunburst-center-hint'),'reported accounts');
    const sectors=svg.children.filter(node=>node.tag==='path');
    assert.equal(sectors.length,2);
    assert.deepEqual(sectors.map(node=>node.attributes['data-account']),['CryoSPARC','Lab member']);
    assert.equal(sectors[0].attributes.class,'account-sector folder-color-0');
    for(const sector of sectors) {
      assert.equal(sector.attributes.role,'img');
      assert.equal(sector.attributes.tabindex,'0');
      assert.equal(sector.attributes['data-folder-path'],undefined);
      assert.equal(sector.listeners.click,undefined);
      assert.equal(sector.listeners.keydown,undefined);
    }
    sectors[0].listeners.focus();
    assert.match(figure.children.at(-1).textContent,/CryoSPARC.*60.0% of reported subtotal/);
    assert.match(sectors[0].attributes['aria-label'],/60.0% of reported subtotal/);
    sectors[1].listeners.pointerenter();
    assert.match(figure.children.at(-1).textContent,/Lab member.*40.0% of reported subtotal/);
  });
});

test('signed growth formats reductions without treating them as negative raw bytes', () => {
  assert.equal(signedBytes(null),'—');
  assert.equal(signedBytes('0'),'0 B');
  assert.equal(signedBytes('1024'),'+1.0 KiB');
  assert.equal(signedBytes('-1024'),'−1.0 KiB');
});

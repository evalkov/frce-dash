import test from 'node:test';
import assert from 'node:assert/strict';
import {amount,inventoryLayout,leafLayout,share} from '../web/inventory_chart.js';
import {arcPath} from '../web/sunburst.js';

const leaf=(id,size,files)=>({id,name:'sample'+id,files,size:String(size),own:String(size),own_files:files,descendants:0});
const example=()=>({
  id:1,name:'lab',size:'1000',files:200,own:'50',own_files:1,descendants:7,
  children:[
    {id:2,name:'a',size:'700',files:50,own:'100',own_files:5,descendants:2,
      children:[leaf(3,400,15),leaf(4,200,30)]},
    leaf(5,200,120)
  ],other:{count:3,offset:2,size:'50',files:29}
});

test('sunburst conserves both bytes and file counts with grouped and direct slices',()=>{
  for(const metric of ['size','files']) {
    const tree=example();
    const arcs=inventoryLayout(tree,metric);
    const first=arcs.filter(a=>a.depth===1);
    assert.deepEqual(first.map(a=>a.node.id || a.node.kind),[2,5,'other','own']);
    assert.equal(first[2].node.offset,2);
    assert.equal(first.at(-1).end,2*Math.PI);
    const second=arcs.filter(a=>a.depth===2);
    assert.equal(second.at(-1).node.kind,'own');
    assert.equal(second.at(-1).end,first[0].end);
    assert(second.every(a=>a.color===first[0].color && a.branch===2));
    for(const arc of arcs) {
      assert.ok(arc.end>arc.start);
      assert.ok(Math.abs((arc.end-arc.start)/(2*Math.PI)-Number(arc.node[metric])/Number(tree[metric]))<1e-12);
    }
  }
});

test('an empty or very large selection and full-circle paths render safely',()=>{
  assert.deepEqual(inventoryLayout(leaf(8,0,0),'size'),[]);
  assert.deepEqual(inventoryLayout(leaf(8,100,0),'files'),[]);
  const tree=leaf(4,2n**58n+1n,1);
  const [arc]=inventoryLayout(tree,'size');
  assert.equal(arc.node.kind,'own');
  assert.equal(arc.end,2*Math.PI);
  assert(!/NaN|Infinity/.test(arcPath(arc)));
  assert.equal(amount(leaf(1,2n**40n,0),'size'),'1.00 TiB');
  assert.equal(share(1,90000),'<0.1%');
  assert.equal(share(999999,1000000),'>99.9%');
  assert.equal(share(1,0),'—');
});

test('switching between file count and space keeps sibling colors stable',()=>{
  const tree=example(), palette=new Map();
  const before=inventoryLayout(tree,'size',palette).filter(a=>a.depth===1);
  tree.children.reverse();
  const after=inventoryLayout(tree,'files',palette).filter(a=>a.depth===1);
  assert.equal(before[0].color,after[1].color);
  assert.equal(before[1].color,after[0].color);
  assert.notEqual(before[0].color,before[1].color);
});

test('a folder keeps its color across pool snapshots with different IDs',()=>{
  const tree=example(), palette=new Map();
  const first=inventoryLayout(tree,'size',palette).filter(a=>a.depth===1);
  tree.children.reverse();
  [tree.children[0].id,tree.children[1].id]=[2,5];
  const next=inventoryLayout(tree,'size',palette).filter(a=>a.depth===1);
  assert.equal(first[0].color,next[1].color);
  assert.equal(first[1].color,next[0].color);
  assert.notEqual(next[0].color,next[1].color);
});

test('a terminal folder compares its own allocation with the rest of its parent',()=>{
  const parent=example(), selected=parent.children[1];
  const arcs=leafLayout(selected,parent,'files');
  assert.equal(arcs[1].node.files,80);
  assert.equal(arcs[1].node.size,'800');
  assert.equal(arcs[0].end/(2*Math.PI),0.6);
  assert.equal(arcs[1].end,2*Math.PI);
  assert.equal(leafLayout(selected,parent,'size')[0].end/(2*Math.PI),0.2);
  assert.deepEqual(leafLayout(leaf(2,0,0),leaf(1,0,0),'files'),[]);
});

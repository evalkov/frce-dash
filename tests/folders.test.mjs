import test from 'node:test';
import assert from 'node:assert/strict';
import {sunburstLayout, arcPath, signedBytes} from '../web/sunburst.js';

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

test('signed growth formats reductions without treating them as negative raw bytes', () => {
  assert.equal(signedBytes(null),'—');
  assert.equal(signedBytes('0'),'0 B');
  assert.equal(signedBytes('1024'),'+1.0 KiB');
  assert.equal(signedBytes('-1024'),'−1.0 KiB');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {runwayModel} from '../web/runway.js';

const day=86400000;
const now=Date.parse('2026-12-16T12:00:00Z');
const at=ms=>new Date(ms).toISOString();
function status(samples=[[4,300],[1,450],[0,500]],total=1000) {
  const days=samples.map(([ago,used])=>{
    const observed_at=at(now-ago*day);
    return {date:observed_at.slice(0,10),first_at:observed_at,observed_at,first_bytes:String(used),
      used_bytes:String(used),total_bytes:String(total),count:1};
  });
  const pool={id:1,complete:true,state:'complete',capacity_scope:'reported target capacity',
    total_bytes:String(total),used_bytes:days.at(-1).used_bytes,
    usable_free_bytes:String(BigInt(total)-BigInt(days.at(-1).used_bytes))};
  const checks=Object.fromEntries(['storage_targets','pools','mirrors'].map(k=>
    [k,{state:'ok',last_success_at:at(now)}]));
  return {capacity_thresholds:{critical_free_percent:5},storage_history:{'capacity-pool-1':days},
    sections:{beegfs:{collection_state:'ok',cadence_seconds:120,data:{pools:[pool],checks}}}};
}
const row=(s,online=true,clock=now)=>runwayModel(s,online,clock).rows[0];

test('runway uses actual elapsed time across gaps and the configured free threshold',()=>{
  const s=status();
  const reading=row(s);
  assert.equal(reading.state,'growing');
  assert.equal(reading.days,3);
  assert.equal(reading.gaps,true);
  assert.equal(reading.rate,50n);
  assert.equal(reading.etaDays,9);
  s.capacity_thresholds.critical_free_percent=10;
  assert.equal(row(s).etaDays,8);
});

test('only comparable shared history from the past seven Eastern days can support an estimate',()=>{
  const s=status([[7,200],[1,300],[0,400]]);
  s.storage_history['1-members']=status().storage_history['capacity-pool-1'];
  assert.equal(row(s).state,'building');
  assert.equal(row(s).days,2);
  const short=status([[1.9,200],[1,300],[0,400]]);
  assert.equal(row(short).days,3);
  assert.equal(row(short).state,'building');
  const changed=status();
  changed.storage_history['capacity-pool-1'][0].total_bytes='999';
  assert.equal(row(changed).state,'building');
  delete s.storage_history['capacity-pool-1'];
  assert.equal(row(s).days,0);
  assert.equal(row(s).etaDays,null);
});

test('use the first actual reading, preserve large integer precision, distinguish declining and flat usage',()=>{
  const s=status([[1.9,200],[1,300],[0,400]]);
  Object.assign(s.storage_history['capacity-pool-1'][0],{first_at:at(now-2*day),first_bytes:'100'});
  assert.equal(row(s).rate,150n);
  const big=2n**64n;
  assert.equal(row(status([[2,big],[1,big+1n],[0,big+2n]],2n*big)).rate,1n);
  for(const [current,state] of [[300,'steady'],[200,'falling'],[950,'reached']]) {
    const reading=row(status([[2,300],[1,350],[0,current]]));
    assert.equal(reading.state,state);
    assert.equal(reading.etaDays,null);
  }
});

test('small changes within BeeGFS target rounding precision do not imply a growth rate',()=>{
  const gib=1024**3;
  const s=status([[4,310*gib],[1,311*gib],[0,312*gib]],500*gib);
  const pool=s.sections.beegfs.data.pools[0];
  pool.reported_count=39;
  assert.equal(row(s).state,'rounded');
  assert.equal(row(s).etaDays,null);
  pool.reported_count=2;
  assert.equal(row(s).state,'growing');
});

test('offline, stale, mismatched or failed inventory must not drive projections',()=>{
  const s=status();
  assert.equal(row(s,false).state,'cached');
  assert.equal(row(s,true,now+241000).state,'cached');
  s.sections.beegfs.data.checks.mirrors.state='error';
  assert.equal(row(s).state,'cached');
  s.sections.beegfs.data.checks.mirrors.state='ok';
  s.storage_history_errors=['beegfs'];
  assert.equal(row(s).etaDays,null);
  s.storage_history_errors=[];
  s.storage_history['capacity-pool-1'].at(-1).used_bytes='499';
  assert.equal(row(s).etaDays,null);
  s.sections.beegfs.data.pools[0].complete=false;
  assert.equal(row(s).state,'unverified');
  assert.deepEqual(runwayModel({sections:{}},true,now).rows,[]);
});

test('shared filesystems exclude reserved blocks, duplicate aliases, home, host scratch and global BeeGFS',()=>{
  const s=status();
  const locations=['home','scratch','alias','local','beegfs'].map(id=>({
    id,label:id,state:'ok',filesystem_type:id==='local' ? 'xfs' : id==='beegfs' ? 'beegfs' : 'nfs4',
    backend:'server:/share',mountpoint:'/share',same_filesystem_as:id==='alias' ? 'scratch' : null,
    observed_at:at(now),used_bytes:'500',available_bytes:'500',total_bytes:'1100',reserved_bytes:'100'}));
  const checks=Object.fromEntries(locations.map(l=>[l.id,{state:'ok',last_success_at:at(now)}]));
  s.sections.filesystems={collection_state:'partial',cadence_seconds:120,data:{locations,checks}};
  s.storage_history['fs-scratch']=s.storage_history['capacity-pool-1'];
  assert.equal(runwayModel(s,true,now).rows[1].state,'building');
  s.storage_history['capacity-fs-scratch']=s.storage_history['capacity-pool-1'];
  const {rows}=runwayModel(s,true,now);
  assert.deepEqual(rows.map(r=>r.id),['pool-1','fs-scratch']);
  assert.equal(rows[1].total,1000n);
  assert.equal(rows[1].etaDays,9);
});

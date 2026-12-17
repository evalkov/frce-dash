import test from 'node:test';
import assert from 'node:assert/strict';
import {quotaLabel, healthPresentation, poolCapacityLabel, usageDifference, ownerReconciliation} from '../web/storage.js';
import {backgroundDue,measurementSummary} from '../web/folders.js';
import {age, ageKey, bytes, fresh, isRecent, percent, sumResource} from '../web/ui.js';
import {readingStatus} from '../web/jobs.js';
import {historyStamp} from '../web/history.js';

test('readings tolerate one minute of skew and expire after two polling intervals',()=>{
  const now=Date.parse('2026-01-01T00:00:00Z');
  const recent=delta=>isRecent(new Date(now+delta).toISOString(),120,now);
  assert.equal(recent(60000),true);
  assert.equal(recent(60001),false);
  assert.equal(recent(-240000),true);
  assert.equal(recent(-240001),false);
  assert.equal(isRecent('unavailable',120,now),false);
  assert.equal(isRecent(new Date(now).toISOString(),0,now),false);
});

test('a clock correction cannot label a future snapshot as live',()=>{
  const later=new Date(Date.now()+86400000).toISOString();
  const section={collection_state:'ok',cadence_seconds:120,last_success_at:later,
    data:{observed_at:later,checks:{nodes:{state:'ok',last_success_at:later}}}};
  assert.equal(fresh(section),false);
  assert.equal(readingStatus(section,'nodes',true).fresh,false);
  assert.match(historyStamp(section,true),/^Cached/);
  assert.match(age(later),/clock/i);
  const status={sections:{compute:section}};
  const previous=ageKey(status,true,['compute']);
  section.data.checks.nodes.last_success_at=new Date().toISOString();
  assert.notEqual(ageKey(status,true,['compute']),previous);
});

test('byte formatter preserves unknown and handles values above 2^53', () => {
  assert.equal(bytes(null), '—');
  assert.equal(bytes('0'), '0 B');
  assert.equal(bytes('1099511627776'), '1.0 TiB');
  assert.equal(bytes(4n * 1024n**4n + 256n * 1024n**3n), '4.25 TiB');
  assert.match(bytes('11847705391267841'), /PiB$/);
  assert.equal(percent('50', '0'), null);
});

test('comparing unlike storage scopes never treats missing values as zero or assigns a difference to paths', () => {
  assert.equal(usageDifference(null, '50'), '');
  assert.equal(usageDifference('50', undefined), '');
  assert.equal(usageDifference('9007199254740993', '9007199254740992'), 'Accounts report 1 B more.');
  assert.equal(usageDifference('0', '1024'), 'The folder map shows 1.0 KiB more.');
  assert.equal(usageDifference('1024', '1024'), 'Both totals are equal.');
});

test('saved ownership matches numeric reported UIDs without assigning an accounting difference', () => {
  const ownership={owner_bytes:{'123':'9007199254740993','456':'2048','789':'4096',legacy:'8192'},unknown_owner_bytes:'1024'};
  assert.deepEqual(ownerReconciliation(ownership,[{id:123},{id:'00123'},{id:'789'},{id:'service',name:'456'}]),
    {mapped_bytes:'9007199254745089',other_bytes:'2048',unknown_bytes:'9216'});
  assert.deepEqual(ownerReconciliation(ownership,[]),
    {mapped_bytes:'0',other_bytes:'9007199254747137',unknown_bytes:'9216'});
  assert.equal(ownerReconciliation(undefined,[{id:123}]),null);
  assert.equal(ownerReconciliation({owner_bytes:{}},[]),null);
});

test('background continuation requires persisted opt-in, a due date and idle scan controls', () => {
  const now=Date.parse('2026-12-16T12:00:00Z');
  const data={background:{enabled:true,next_at:'2026-12-16T11:59:59Z'},scan:{running:false}};
  assert.equal(backgroundDue(data,now),true);
  assert.equal(backgroundDue({...data,background:{...data.background,enabled:false}},now),false);
  assert.equal(backgroundDue({...data,scan:{running:true}},now),false);
  assert.equal(backgroundDue({...data,level_check:{running:true}},now),false);
  for(const next_at of [null,undefined,'invalid','2026-12-16T12:00:01Z']) {
    assert.equal(backgroundDue({...data,background:{enabled:true,next_at}},now),false);
  }
  assert.equal(backgroundDue({scan:{state:'partial',resume_at:0}},now),false);
});

test('background measurement disclosure retains verified, cached and gap evidence without claiming a full scan', () => {
  const reading={mode:'background',verified_bytes:'1024',cached_bytes:'2048',cached_from:'2026-12-01T12:00:00Z',
    cached_until:'2026-12-14T12:00:00Z',check_gaps:2};
  const summary=measurementSummary(reading);
  assert.match(summary,/Background estimate.*1.0 KiB verified.*2.0 KiB from saved readings.*2 check gaps/);
  assert(!/undefined|null|level 3|full|two.hour/i.test(summary));
  assert.match(measurementSummary({...reading,checked_folders:7} ),/7 folders checked/);
  assert.match(measurementSummary({...reading,cached_bytes:'0'}),/0 B from saved readings/);
  assert(!measurementSummary({...reading,cached_from:null}).includes('null'));
});

test('resource aggregation preserves unknown allocation', () => {
  const total = sumResource([{total:4,allocated:2,candidate:2,unavailable:0,unknown:0},
    {total:4,allocated:null,candidate:0,unavailable:0,unknown:4}]);
  assert.equal(total.total, 8);
  assert.equal(total.allocated, null);
  assert.equal(total.knownAllocated, 2);
  assert.equal(total.unknown, 4);
});
test('quota messages distinguish unlimited, finite and missing limits', () => {
  assert.equal(quotaLabel(null), 'Quota unavailable');
  assert.equal(quotaLabel({limit_kind:'unlimited'}), 'No finite byte quota');
  assert.equal(quotaLabel({limit_kind:'finite',headroom_bytes:'0'}), '0 B quota headroom');
  assert.equal(quotaLabel({limit_kind:'unknown'}), 'Byte quota unknown');
});

test('healthy requires a fresh complete observation; old faults remain visible', () => {
  const section = {collection_state:'ok',last_success_at:new Date().toISOString(),cadence_seconds:120,data:{health:'healthy'}};
  assert.equal(healthPresentation(section).tone, 'good');
  assert.equal(healthPresentation({...section,collection_state:'partial'}).label, 'Checks incomplete');
  assert.equal(healthPresentation({...section,last_success_at:'2000-01-01T00:00:00Z'}).label, 'Checks are stale');
  assert.equal(healthPresentation({...section,collection_state:'error',data:{health:'degraded'}}).label, 'Last observed issues');
});

test('raw target free space is labeled when usable capacity is unverified', () => {
  assert.equal(poolCapacityLabel({free_bytes:'100',usable_free_bytes:'100'}),'shared free');
  assert.equal(poolCapacityLabel({free_bytes:'100',usable_free_bytes:null}),'raw target free');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {quotaLabel, healthPresentation, poolCapacityLabel} from '../web/storage.js';
import {bytes, percent, sumResource} from '../web/ui.js';

test('byte formatter preserves unknown and handles values above 2^53', () => {
  assert.equal(bytes(null), '—');
  assert.equal(bytes('0'), '0 B');
  assert.equal(bytes('1099511627776'), '1.0 TiB');
  assert.equal(bytes(4n * 1024n**4n + 256n * 1024n**3n), '4.25 TiB');
  assert.match(bytes('11847705391267841'), /PiB$/);
  assert.equal(percent('50', '0'), null);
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

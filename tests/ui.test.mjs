import test from 'node:test';
import assert from 'node:assert/strict';
import {bytes, percent, sumResource} from '../web/ui.js';

test('byte formatter preserves unknown and handles values above 2^53', () => {
  assert.equal(bytes(null), '—');
  assert.equal(bytes('0'), '0 B');
  assert.equal(bytes('1099511627776'), '1.0 TiB');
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

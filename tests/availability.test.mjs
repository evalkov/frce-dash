import test from 'node:test';
import assert from 'node:assert/strict';
import {summarize, intensity} from '../web/availability.js';

test('free GPU intensity distinguishes missing hours from measured zero',()=>{
  const data=summarize([{day:0,hour:7,n:4,total:0,days:1},{day:6,hour:23,n:4,total:3,days:1}]);
  assert.equal(data.samples,8);
  assert.equal(data.coverage,2);
  assert.equal(data.best,null);
  assert.equal(intensity(data.slots[0],data.step),'missing');
  assert.equal(intensity(data.slots[7],data.step),'zero');
  assert.equal(intensity(data.slots[167],data.step),4);
  const {step}=summarize([{day:1,hour:13,n:1,total:58,days:1}]);
  assert.equal(step,12);
  assert.deepEqual([2,16,30,48,58].map(average=>intensity({average},step)),[1,2,3,4,5]);
});

test('a peak requires two observation dates and uses a mean weighted by samples',()=>{
  const cells=[{day:0,hour:12,total:220,n:4,days:1},{day:1,hour:11,total:24,n:3,days:2},
    {day:2,hour:10,total:25,n:5,days:2},{day:8,hour:1,total:8,n:1,days:1},
    {day:2,hour:11,total:2,n:0,days:1}];
  const result=summarize(cells);
  assert.equal(result.samples,12);
  assert.equal(result.coverage,3);
  assert.equal(result.best.index,35);
  assert.equal(result.best.average,8);
  assert.equal(summarize([]).coverage,0);
});

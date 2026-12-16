import assert from 'node:assert/strict';
import test from 'node:test';
import {historySeries, hours, chartCeiling, historyStamp} from '../web/history.js';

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

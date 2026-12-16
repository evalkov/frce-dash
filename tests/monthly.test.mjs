import assert from 'node:assert/strict';
import test from 'node:test';
import {monthlyReport, reportCsv, reportMonths} from '../web/monthly.js';

const when='2026-12-03T16:00:00Z';
const now=Date.parse(when);
const member=(name,id,label,former=false)=>({name,id,label,former});
const members=[member('owner',73221,'Alice'),member('service',73222,'Service'),
  member('bob',73223,'Bob'),member('former',73224,'Retired',true)];
const day=(date,cpu,gpu,failures={})=>({date,cpu_seconds:cpu,gpu_seconds:gpu,models:{},failures});
const sample=(date,size,final=size)=>({date,first_at:date+'T12:00:00Z',observed_at:date+'T16:00:00Z',
  first_bytes:String(size),used_bytes:String(final),count:final===size ? 1 : 2});
const checks=(...keys)=>Object.fromEntries(keys.map(k=>[k,{state:'ok',last_success_at:when}]));
const big=2n**62n;

function fixture() {
  const section=data=>({collection_state:'ok',cadence_seconds:3600,last_success_at:when,data});
  const reading=(i,days)=>({account:members[i].name,id:members[i].id,days,observed_at:when,
    failures:{'24h':{FAILED:999},'7d':{FAILED:1000},undated:0}});
  const rows=members.map(m=>({...m,used_bytes:'200'}));
  return {account:'owner',service_account:'service',sections:{
    compute:section({lab:{members:members.slice(0,3),accounts:[]},own:{rows:[{id:111111,folder:'/private/jobs'}]}}),
    history:section(reading(0,[day('2026-11-30',50,40,{FAILED:5}),day('2026-12-01',120,60),
      day('2026-12-02',30,10,{FAILED:1}),day('2026-12-03',60,20,{TIMEOUT:2})])),
    lab_history:section({members,accounts:[reading(1,[day('2026-12-02',20,4,{OUT_OF_MEMORY:1})]),
      reading(2,[day('2026-12-01',0,0)]),reading(3,[day('2026-12-03',9000,9000,{FAILED:99})])]}),
    quotas:section({checks:checks('members_1','members_2'),members_1:{members,rows},members_2:{members,rows},
      pools:{'2':{you:rows[0]}}}),
    filesystems:section({checks:checks('scratch'),locations:[
      {id:'scratch',label:'Shared scratch',filesystem_type:'nfs4',path:'/private/share'},
      {id:'tmp',label:'Local SSD',filesystem_type:'xfs'}]})
  },storage_history:{
    '1-members':[sample('2026-11-30',100),sample('2026-12-01',big,big+1n),sample('2026-12-03',big+5n,big+9n)],
    'member-1-73221':[sample('2026-12-01',big,big-2n)],
    'member-1-73224':[sample('2026-12-02',20)],
    '2-you':[sample('2026-12-01',55),sample('2026-12-02',80)],
    'member-2-73221':[sample('2026-12-02',64),sample('2026-12-03',65)],
    'fs-scratch':[sample('2026-12-01',300),sample('2026-12-03',280)]
  }};
}
const report=status=>monthlyReport(status,'2026-12',true,now);

test('Eastern months roll over locally, include leap day, and stop at today',()=>{
  assert.deepEqual(reportMonths(Date.parse('2027-01-01T04:59:59Z')),['2026-12','2026-11','2026-10','2026-09']);
  assert.deepEqual(reportMonths(Date.parse('2027-01-01T05:00:00Z')),['2027-01','2026-12','2026-11','2026-10']);
  const feb=monthlyReport(fixture(),'2024-02',true,Date.parse('2024-03-15T08:00Z'));
  assert.deepEqual([feb.start,feb.end,feb.days,feb.current],['2024-02-01','2024-02-29',29,false]);
  const december=report(fixture());
  assert.deepEqual([december.start,december.end,december.days,december.current],['2026-12-01','2026-12-03',3,true]);
  assert.throws(()=>monthlyReport(fixture(),'2026-13',true,now),RangeError);
});

test('only matching current lab accounts count, with daily failures independent of allocation time and rolling windows',()=>{
  const {totals,accounts,partial}=report(fixture());
  assert.deepEqual(accounts.map(r=>r.label),['Alice','CryoSPARC','Bob']);
  assert.equal(totals.cpu,230);
  assert.equal(totals.gpu,94);
  assert.equal(totals.failures,4);
  assert.deepEqual(totals.causes,{FAILED:1,TIMEOUT:2,OUT_OF_MEMORY:1});
  assert.deepEqual([totals.days,totals.failureDays,totals.expectedDays,totals.measured],[5,5,9,3]);
  assert.equal(accounts[2].failures,0);
  assert.equal(accounts[2].cpu,0);
  assert.equal(accounts[0].partial,false);
  assert.equal(accounts[0].cached,false);
  assert.equal(partial,true);
  const status=fixture();
  status.sections.lab_history.data.accounts[0].id=999;
  const changed=report(status);
  assert.equal(changed.accounts[1].gpu,null);
  assert.equal(changed.totals.gpu,90);
  assert.equal(changed.totals.measured,2);
});

test('missing daily failures remain unknown and skipped jobs, estimates and stale reports are disclosed',()=>{
  const status=fixture();
  const reading=status.sections.history.data;
  for(const point of reading.days) delete point.failures;
  reading.skipped=1;
  reading.estimated=1;
  const current=report(status).accounts[0];
  assert.equal(current.failures,null);
  assert.equal(current.failureDays,0);
  assert.equal(current.partial,true);
  assert.ok(current.estimated);
  assert.equal(report(status).totals.failures,1);
  status.sections.history.collection_state='error';
  assert.ok(report(status).accounts[0].cached);
  status.sections.history.collection_state='ok';
  reading.observed_at='2026-12-03T12:00:00Z';
  assert.ok(report(status).accounts[0].cached);
  const old=monthlyReport(status,'2026-11',false,now);
  assert.equal(old.cached,true);
  assert.equal(old.totals.failures,null);
  assert.equal(old.totals.cpu,50);
  const empty=report({sections:{}});
  assert.equal(empty.totals.cpu,null);
  assert.equal(empty.totals.failures,null);
  assert.equal(empty.partial,true);
});

test('pool changes use exact first/last matched samples, with prior pair days, former accounts and shared usage separate',()=>{
  const {storage}=report(fixture());
  const row=(pool,label)=>storage.find(r=>r.pool===pool && r.label===label);
  const group=row('1','Lab accounts');
  assert.equal(group.scope,'cohort');
  assert.deepEqual([group.first,group.last,group.change,group.days],[big,big+9n,9n,2]);
  assert.equal(group.from,'2026-12-01T12:00:00Z');
  assert.equal(group.at,'2026-12-03T16:00:00Z');
  assert.equal(group.partial,true);
  assert.equal(row('1','Alice').change,-2n);
  assert.equal(row('1','Retired').former,true);
  assert.equal(row('1','Retired').change,null);
  assert.equal(row('2','Lab accounts').change,null);
  assert.equal(row('2','Alice').change,10n);
  assert.equal(row('2','Alice').partial,false);
  assert.equal(row(null,'Shared scratch · whole filesystem').change,-20n);
  assert.equal(storage.some(s=>s.label==='Local SSD'),false);
});

test('source failures and stale values remain local, and a past month is not stale simply because it ended',()=>{
  const status=fixture();
  const group=(report,pool)=>report.storage.find(r=>r.scope==='cohort' && r.pool===pool);
  assert.equal(group(monthlyReport(status,'2026-11',true,now),'1').cached,false);
  assert.equal(group(report(status),'1').cached,false);
  status.sections.quotas.data.checks.members_1.state='error';
  const result=report(status);
  assert.equal(group(result,'1').cached,true);
  assert.equal(result.storage.find(r=>r.scope==='filesystem').cached,false);
  assert.equal(result.storage.find(r=>r.former && r.pool==='1').cached,true);
  status.sections.quotas.data.checks.members_1.state='ok';
  assert.equal(report(status).storage.find(r=>r.former && r.pool==='1').cached,true);
});

test('conflicting or unknown pool identities cannot inherit another user’s history',()=>{
  const status=fixture();
  status.sections.quotas.data.members_1.members=[member('other',73221,'Other'),member('unresolved',null,'No ID',true)];
  const {storage}=report(status);
  assert.equal(storage.find(r=>r.label==='Alice' && r.pool==='1').last,null);
  assert.ok(!storage.some(r=>r.label==='No ID'));
});

test('a missing quota account makes even a fully sampled month a partial lab subtotal',()=>{
  const status=fixture();
  const quota=status.sections.quotas.data.members_1;
  quota.rows=quota.rows.slice(0,3);
  status.storage_history['1-members']=[1,2,3].map(day=>sample('2026-12-0'+day,200));
  const group=report(status).storage.find(r=>r.scope==='cohort' && r.pool==='1');
  assert.deepEqual([group.days,group.reported,group.requested,group.partial],[3,3,4,true]);
  assert.match(reportCsv(report(status)),/true,3,4\r\n/);
});

test('the oldest month uses the same three-month boundary as the latest lab accounting result',()=>{
  const status=fixture();
  const service=status.sections.lab_history.data.accounts[0];
  service.days=[day('2026-09-02',90,80,{FAILED:2}),day('2026-09-03',10,5,{TIMEOUT:1}),day('2026-12-02',10,5)];
  const {totals}=monthlyReport(status,'2026-09',true,now);
  assert.deepEqual([totals.days,totals.cpu,totals.gpu,totals.failures],[1,10,5,1]);
});

test('CSV is rectangular and formula-safe, preserves exact bytes and excludes job IDs, raw UIDs and paths',()=>{
  const status=fixture();
  status.sections.compute.data.lab.members[0].label=' \t=bad("x")\n';
  status.sections.filesystems.data.locations[0].label='Shared, "storage"';
  const text=reportCsv(report(status));
  assert.match(text,/'=bad\(""x""\)/);
  assert.match(text,/"Shared, ""storage"" · whole filesystem"/);
  assert.ok(text.includes(String(big+9n)));
  assert.match(text,/,-20,/);
  assert.doesNotMatch(text,/\b7322[1-4]\b|\b111111\b|private|undefined|\bnull\b|NaN/);
  const rows=text.trimEnd().split('\r\n');
  const widths=rows.map(r=>r.replace(/"(?:[^"]|"")*"/g,'').split(',').length);
  assert.ok(rows.length>6);
  assert.equal(new Set(widths).size,1);
});


test('reports and CSV carry the configured lab label safely and record optional service scope',()=>{
  const status=fixture();status.lab_name='=Example lab';status.service_account='';
  const result=report(status);
  assert.equal(result.lab_name,'=Example lab');
  assert.equal(result.service_enabled,false);
  const csv=reportCsv(result);
  assert(csv.startsWith('lab,month,'));
  assert(csv.includes('"\'=Example lab"'));
  assert(!csv.includes('My account'));
});

test('a personal export excludes group totals, other accounts, and former members',()=>{
  const status=fixture();
  status.personal_only=true;
  status.service_account='';
  status.sections.quotas.data.checks=checks('users_1','users_2');
  const result=report(status);
  assert.deepEqual(result.accounts.map(r=>r.label),['owner']);
  assert.deepEqual(result.storage.filter(r=>r.pool).map(r=>r.scope),['member','member']);
  assert.equal(result.storage.find(r=>r.pool==='2').last,65n);
  assert.doesNotMatch(reportCsv(result),/Lab accounts|Lab total|Retired|Service|Bob/);
});

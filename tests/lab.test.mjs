import test from 'node:test';
import assert from 'node:assert/strict';
import {labModel,chartHistory} from '../web/lab.js';
import {jobOverview} from '../web/jobs.js';
import {storageDates} from '../web/trends.js';

const members=['me','service','current','former'].map((name,i)=>({name,id:i+1,former:i===3}));
const dates=storageDates('7d');
const size=2n**61n;
const sample=(date,bytes)=>({date,first_at:date+'T15:00:00Z',observed_at:date+'T15:00:00Z',
  first_bytes:String(bytes),used_bytes:String(bytes),count:1});
const queue=(account,id,n)=>({account,id,running_records:n,pending_records:1,gpus:n,cpus:2*n,rows:[]});
const history=(m,n)=>({account:m.name,id:m.id,records:n,allocations:n,observed_at:dates.at(-1)+'T15:00:00Z',
  days:dates.map(date=>({date,gpu_seconds:n,cpu_seconds:2*n,models:n ? {l40s:n} : {}}))});

function fixture() {
  const rows=members.map((m,i)=>({...m,used_bytes:String([size,0n,100n,20n][i])}));
  const data={own:queue('me',1,1),cryosparc:queue('service',2,2),
    lab:{members:members.slice(0,3),accounts:[queue('current',3,3)]}};
  return {account:'me',service_account:'service',sections:{
    compute:{data},history:{data:history(members[0],1),collection_state:'ok'},
    lab_history:{collection_state:'ok',data:{members,accounts:members.slice(1).map((m,i)=>history(m,i+2))}},
    quotas:{data:{members_1:{members,rows:rows.slice(0,3)},members_2:{members,rows:[rows[0],rows[3]]},
      pools:{'2':{you:rows[0]}}}}
  },storage_history:{
    '1-members':[sample(dates[0],size+101n),sample(dates[6],size+100n)],
    '2-you':[sample(dates[0],size-4n),sample(dates[6],size-2n)],
    'member-2-1':[sample(dates[6],size)],
    'member-2-4':[sample(dates[6],20n)]
  }};
}

test('even cached former account records stay out of jobs, compute totals and history coverage',()=>{
  const status=fixture();
  const model=labModel(status,'7d');
  assert.deepEqual(model.rows.map(r=>r.name),['me','service','current']);
  assert.equal(model.measured,3);
  assert.deepEqual(model.totals.jobs,{running_records:6,pending_records:3,gpus:6,cpus:12});
  assert.deepEqual(jobOverview(status.sections.compute.data,status),{active:6,pending:3,gpus:6,cpus:12});
  assert.equal(model.totals.cpu,84);
  assert.equal(model.totals.gpu,42);
  const chart=chartHistory(status,model);
  assert.equal(chart.data.days[0].models.l40s,6);
  assert.equal(chart.collection_state,'ok');
  assert.equal(chart.data.coverage,'');
  assert.equal(chart.data.days.length,7);
  assert.equal(chartHistory(status,model,model.rows.at(-1)).data.days[0].gpu_seconds,3);
  assert.equal(chartHistory(status,model,model.rows[0]),status.sections.history);
});

test('byte totals stay exact, real zeroes count and missing quota readings stay unknown',()=>{
  const status=fixture();
  const {storageRows:rows,totals}=labModel(status);
  assert.equal(rows.length,4);
  assert.equal(rows[3].former,true);
  assert.equal(rows[3].reading,undefined);
  assert.equal(rows[3].jobs,undefined);
  assert.equal(totals.pools[0].reported,3);
  assert.equal(totals.pools[0].used,size+100n);
  assert.equal(totals.pools[0].change,-1n);
  assert.equal(totals.pools[1].used,size+20n);
  assert.equal(rows[1].pools[0].used,0n);
  assert.equal(rows[3].pools[0].used,null);
  assert.equal(rows[3].pools[1].change,null);
  assert.equal(rows[0].pools[1].change,4n);
  status.sections.quotas.data.pools[2].you={name:'me',id:77};
  assert.equal(labModel(status).rows[0].pools[1].change,null);
});

test('a failed lookup stays distinct from a successful empty response',()=>{
  const status=fixture();
  const accounts=status.sections.lab_history.data.accounts;
  accounts[1]=history(members[2],0);
  assert.equal(labModel(status).rows[2].gpu,0);
  accounts.splice(1,1);
  const model=labModel(status);
  assert.equal(model.rows[2].gpu,undefined);
  assert.equal(chartHistory(status,model,model.rows[2]).data,null);
  assert.equal(chartHistory(status,model).collection_state,'partial');
  assert.match(chartHistory(status,model).data.coverage,/2 of 3/);
});

test('a stale history across midnight uses the same seven dates as the lab chart',()=>{
  const status=fixture();
  const {days}=status.sections.history.data;
  days.pop();
  days.unshift({...days[0],date:storageDates('30d').at(-8),gpu_seconds:100});
  status.sections.history.collection_state='error';
  const model=labModel(status,'7d');
  const chart=chartHistory(status,model);
  assert.equal(model.totals.gpu,41);
  assert.equal(chart.collection_state,'error');
  assert.equal(chart.data.days.slice(-7).reduce((total,d)=>total+d.gpu_seconds,0),41);
});

test('verified IDs fill missing roster entries, conflicting identities never contribute twice',()=>{
  const status=fixture();
  status.sections.compute.data.lab.members=members.slice(0,3).map(m=>({...m,id:null}));
  assert.equal(labModel(status).rows.at(-1).id,3);
  status.sections.compute.data.lab.members.push({name:'new',id:4});
  const changed=labModel(status);
  assert.equal(changed.storageRows.some(r=>r.former),false);
  assert.equal(changed.totals.pools[1].used,size);
  assert.equal(changed.totals.gpu,42);
  assert.equal(changed.totals.jobs.gpus,null);
});

test('quota-only fallback keeps former storage separate when Slurm is offline',()=>{
  const status=fixture();
  status.sections.compute.data=null;
  status.sections.lab_history.data=null;
  const model=labModel(status);
  assert.equal(model.rows.length,3);
  assert.equal(model.storageRows.length,4);
  assert.equal(model.storageRows.at(-1).pools[1].used,20n);
  assert.equal(model.totals.pools[1].reported,2);
  assert.match(chartHistory(status,model).data.coverage,/1 of 3/);
});


test('owner-only profiles do not need service or lab-history readings for complete history',()=>{
  const status=fixture();
  status.service_account='';
  status.sections.compute.data={own:status.sections.compute.data.own,cryosparc:null,lab:{members:[members[0]],accounts:[]}};
  status.sections.lab_history={collection_state:'error',data:null};
  for(const id of ['1','2']) status.sections.quotas.data['members_'+id]={members:[members[0]],rows:[{...members[0],used_bytes:'10'}]};
  const model=labModel(status,'7d');
  assert.equal(model.rows.length,1);
  assert.equal(model.rows[0].service,false);
  assert.equal(model.totals.jobs.gpus,1);
  assert.equal(chartHistory(status,model).collection_state,'ok');
  assert.equal(chartHistory(status,model).data.coverage,'');
});

test('personal dashboards show only the verified owner, even before the queue loads',()=>{
  const status=fixture();
  status.personal_only=true;
  status.service_account='';
  const quotas=status.sections.quotas.data;
  quotas.pools[1]={you:quotas.members_1.rows[0]};
  delete quotas.members_1;
  delete quotas.members_2;
  const model=labModel(status);
  assert.deepEqual(model.rows.map(r=>r.name),['me']);
  assert.equal(model.rows[0].pools[0].used,size);
  assert.equal(chartHistory(status,model),status.sections.history);
  assert.equal(jobOverview(status.sections.compute.data,status).active,1);
  status.sections.compute.data=null;
  const [owner]=labModel(status).storageRows;
  assert.equal(owner.pools[0].used,size);
  assert.equal(owner.pools[1].change,4n);
  quotas.pools[2].you={name:'someone-else',id:5,used_bytes:'123'};
  assert.equal(labModel(status).storageRows[0].pools[1].used,null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {accountShare,clusterAccounts} from '../web/accounts.js';
import {clusterModel,selectUsers} from '../web/cluster.js';

const row=(user,partition,running,gpus,cpus)=>({user,partition,running,gpus,cpus,models:{},
  pending:1,pending_gpus:8,pending_cpus:64});
const rows=[row('owner','gpu,norm',1,2,12),row('owner','gpu',1,1,4),
  row('service','gpu',2,4,32),row('former','norm',1,0,8),row('other','gpu',1,1,8)];
const status={account:'owner',sections:{compute:{data:{cluster:{rows},lab:{
  members:[{name:'owner'},{name:'service'},{name:'former',former:true},{name:'idle'}]}}}}};

test('account shares use one all-partition queue and ignore pending demand',()=>{
  const names=clusterAccounts(status);
  assert.deepEqual(names,['owner','service','idle']);
  assert.deepEqual(accountShare(rows,names),{
    gpus:{used:7,total:8},cpus:{used:48,total:64},running:{used:4,total:6}
  });
  const personal=clusterAccounts({...status,personal_only:true});
  assert.deepEqual(personal,['owner']);
  assert.deepEqual(accountShare(rows,personal),{
    gpus:{used:3,total:8},cpus:{used:16,total:64},running:{used:2,total:6}
  });
  assert.deepEqual(accountShare(rows,['service','service']).gpus,{used:4,total:8});
  assert.deepEqual(accountShare(rows,['idle']).cpus,{used:0,total:64});
});

test('missing queue, missing roster, unknown allocations and measured zero stay distinct',()=>{
  assert.equal(accountShare(null,['owner']),null);
  assert.equal(accountShare(rows,[]),null);
  assert.deepEqual(accountShare([],['owner']).running,{used:0,total:0});
  const partial=accountShare([...rows,row('missing','gpu',2,null,16)],['owner']);
  assert.deepEqual(partial.gpus,{used:3,total:null});
  assert.deepEqual(partial.cpus,{used:16,total:80});
  assert.deepEqual(partial.running,{used:2,total:8});
  assert.deepEqual(accountShare([row('owner','norm',1,0,null)],['owner']).cpus,{used:null,total:null});
});

test('the cluster lab filter selects only current accounts with visible jobs and preserves partition totals',()=>{
  const {queue}=clusterModel(status.sections.compute.data);
  const members=new Set(clusterAccounts(status));
  const list=search=>selectUsers(queue.users,{filter:'scope:lab',members,search}).map(r=>r.user);
  assert.deepEqual(list(''),['service','owner']);
  assert.deepEqual(list('own'),['owner']);
  assert.deepEqual(list('former'),[]);
  assert.equal(queue.users.length,4);
  assert.equal(queue.gpus,8);
});

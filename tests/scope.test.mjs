import test from 'node:test';
import assert from 'node:assert/strict';
import {labName,labRoot,hasService,profileKey,preferredGpu,preferredRange} from '../web/scope.js';

test('legacy defaults are centralized and explicit profiles supply their own scope',()=>{
  assert.equal(labName(),'Valkov lab');
  assert.equal(labRoot(),'/mnt/beegfs/valkov');
  assert.equal(hasService(),true);
  const status={lab_name:'Example lab',beegfs_path:'/mnt/beegfs/example/',account:'me',service_account:'',profile_id:'one',config_id:'config'};
  assert.equal(labName(status),'Example lab');
  assert.equal(labRoot(status),'/mnt/beegfs/example');
  assert.equal(hasService(status),false);
  assert.equal(profileKey(status),'one');
  assert.equal(profileKey({config_id:'config'}),'config');
  assert.equal(hasService({...status,service_account:'me'}),false);
  assert.equal(hasService({...status,service_account:'service'}),true);
});

test('initial preferences accept supported ranges and normalize GPU names',()=>{
  const status={preferences:{range:'30d',storage_range:'24h',gpu:'L40S'}};
  assert.equal(preferredGpu(status),'l40s');
  assert.equal(preferredRange(status,'range','3m',['7d','30d','3m']),'30d');
  assert.equal(preferredRange(status,'storage_range','7d',['24h','7d']),'24h');
  assert.equal(preferredRange({preferences:{range:'bad'}},'range','3m',['7d','30d','3m']),'3m');
});

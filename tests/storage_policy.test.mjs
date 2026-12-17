import test from 'node:test';
import assert from 'node:assert/strict';
import {locationSummary,locationDetails,policySource,renderPool,renderHealth,renderUsage,setFolderTotal,updateScratchAge} from '../web/storage.js';

class Element {
  constructor(tag,text='') {this.tag=tag;this.text=text;this.children=[];this.style={};}
  setAttribute(key,value) {this[key]=String(value);}
  addEventListener() {}
  append(...children) {this.children.push(...children);}
  replaceChildren(...children) {
    this.children=children.map(child=>child instanceof Element ? child : new Element('#text',String(child)));
  }
  querySelectorAll(selector) {
    assert.equal(selector,'tbody tr');
    return this.find('tbody').children;
  }
  set textContent(text) {this.text=text;this.children=[];}
  get textContent() {return this.text+this.children.map(c=>c.textContent).join(' ');}
  find(tag) {return this.tag===tag ? this : this.children.map(c=>c.find(tag)).find(Boolean);}
  byClass(name) {return this.className?.split(' ').includes(name) ? this : this.children.map(c=>c.byClass(name)).find(Boolean);}
  byId(id) {return this.id===id ? this : this.children.map(c=>c.byId(id)).find(Boolean);}
}

function view(t,row,scratch=null) {
  globalThis.Node=Element;
  globalThis.document={createElement:tag=>new Element(tag),createTextNode:text=>new Element('#text',text)};
  t.after(()=>{delete globalThis.document;delete globalThis.Node;});
  const data=row ? {locations:[row]} : null;
  const snapshot={account:'alice',scratch,sections:{filesystems:{data}}};
  const result=new Element('section');
  if(row) {
    const {accessNote,usage,capacity}=locationSummary(snapshot,row);
    result.append(accessNote,usage,capacity);
  }
  result.append(locationDetails(snapshot,row),policySource());
  document.getElementById=id=>result.byId(id);
  return result;
}

const gib=n=>String(BigInt(n)*1024n**3n);
const home={id:'home',path:'/home/alice',resolved_path:'/home/alice',host:'transfer',account:'alice',
  label:'Home',state:'ok',backend:'nfs.example:/shared-home',mountpoint:'/home',filesystem_type:'nfs',
  total_bytes:gib(256),available_bytes:gib(56),used_bytes:gib(200),quota:{state:'unavailable'}};
const scratch={...home,id:'scratch',path:'/scratch/cluster_scratch/alice',label:'Cluster scratch',
  resolved_path:'/scratch/cluster_scratch/alice',owner_uid:731,
  backend:'nfs.example:/cluster_scratch',total_bytes:gib(250*1024),available_bytes:gib(50*1024)};

const reading={account:'alice',owner_uid:731,path:scratch.path,bytes:'214870000000',owned_bytes:'47260000000',
  entries:27,gaps:0,job_id:'12345',node:'compute09',observed_at:new Date(Date.now()-120000).toISOString()};

test('location summary shows access and available space, with path and mount in the selected details',t=>{
  const content=view(t,{...home,available_bytes:gib(46),reserved_bytes:gib(10),writable:false,searchable:true,readable:true});
  assert.equal(content.byId('copy-home').textContent,'Copy path');
  assert.match(content.byClass('storage-access').textContent,/Read only/i);
  assert.match(content.byClass('storage-available').textContent,/46\.0 GiB/);
  assert.match(content.textContent,/10\.0 GiB reserved/);
  assert.doesNotMatch(content.byClass('storage-info').textContent,/nfs\.example|traverse/i);
  assert.match(content.byId('location-home').textContent,/nfs\.example/);
  const meter=content.byClass('capacity-meter');
  assert.equal(meter.children.length,1);
  assert.equal(meter.children[0].className,'segment allocated');
  assert.equal(meter.children[0].style.width,'78.125%','Bar represents the used share');
  assert.match(content.byClass('storage-used').textContent,/78%/);
  assert.match(meter['aria-label'],/200\.0 GiB used.*46\.0 GiB available.*10\.0 GiB reserved/);
  const missing=view(t,{...home,available_bytes:null});
  assert.match(missing.byClass('capacity-meter')['aria-label'],/Available space unknown/);
  assert.equal(missing.byClass('storage-available').textContent,'Unknown');
  assert.equal(view(t,{...home,used_bytes:null}).byClass('capacity-meter'),undefined);
});

function usageView(t,rows,total) {
  view(t,null);
  const panel=new Element('section');
  for(const id of ['usage-summary','usage-distribution','usage-title','usage-stamp','usage-comparison','usage-scopes','usage-owners','project-hints','project-column']) {
    panel.append(Object.assign(new Element('div'),{id}));
  }
  document.getElementById=id=>panel.byId(id);
  setFolderTotal('1024');
  const usage_1={rows,used_bytes:total,source:'members_1',requested:4,observed_at:new Date().toISOString()};
  renderUsage({account:'alice',beegfs_path:'/mnt/beegfs/example',pool1_scan:{state:'idle'},
    sections:{quotas:{data:{usage_1}}}});
  return panel;
}

test('compact account shares use all reported bytes and keep small nonzero amounts visible',t=>{
  const panel=usageView(t,[{name:'alice',used_bytes:String(2n**54n)},
    {name:'bob',used_bytes:String(2n**53n)},{name:'other',used_bytes:'1'}],String(3n*2n**53n+1n));
  assert.match(panel.byId('usage-summary').textContent,/3 of 4 accounts reported/);
  assert.deepEqual(panel.find('tbody').children.map(row=>row.byClass('usage-share').textContent.trim()),
    ['66.7%','33.3%','<0.1%']);
  const band=panel.byClass('bee-band');
  assert.equal(band.children.length,3);
  assert.ok(band.children[2].title.includes('<0.1%'));
  assert.ok(Math.abs(band.children.reduce((sum,item)=>sum+parseFloat(item.style.width),0)-100)<1e-8);
  assert.equal(panel.byId('usage-scopes').hidden,false);
  assert.equal(panel.byId('usage-show-all'),undefined);
});

test('an observed zero remains visible with no undefined percentage or invented change',t=>{
  const panel=usageView(t,[{name:'alice',used_bytes:'0',delta:null}],'0');
  assert.match(panel.byId('usage-summary').textContent,/0 B.*alice \(you\)/);
  assert.equal(panel.find('table'),undefined,'A single reported owner needs no duplicate row');
  assert.equal(panel.byClass('bee-band'),undefined);
  assert.equal(panel.byId('project-column').hidden,true);
  assert.equal(panel.byId('usage-comparison').textContent,'The folder map shows 1.0 KiB more.');
});

test('missing account readings retain the coverage count and suppress the comparison',t=>{
  const panel=usageView(t,[],null);
  assert.match(panel.byId('usage-summary').textContent,/—.*0 of 4 accounts reported.*No account readings/);
  assert.equal(panel.find('table'),undefined);
  assert.equal(panel.byId('usage-scopes').hidden,true);
  assert.equal(panel.byId('usage-comparison').textContent,'');
});

test('the quota line omits personal bytes only when the visible breakdown already shows them',t=>{
  view(t,null);
  const you={name:'alice',id:731,used_bytes:gib(11),limit_kind:'finite',hard_bytes:gib(10),over_limit:true};
  const usage_1={used_bytes:gib(11),rows:[you]};
  const snapshot={account:'alice',sections:{beegfs:{data:null},quotas:{data:{pools:{'1':{you}},usage_1}}}};
  const line=()=>renderPool(snapshot).byClass('personal-storage').textContent;
  assert.doesNotMatch(line(),/11.0 GiB/);
  assert.match(line(),/Over quota/);
  snapshot.preferences={hidden:['usage']};
  assert.match(line(),/11.0 GiB/);
  snapshot.preferences.hidden=[];
  usage_1.rows=[{...you,used_bytes:String(BigInt(you.used_bytes)+1024n)}];
  assert.doesNotMatch(line(),/11.0 GiB/,'Independent readings can round to the same value');
  usage_1.rows=[{...you,id:843}];
  assert.match(line(),/11.0 GiB/,'A different UID is a separate account');
  usage_1.rows=[{...you,used_bytes:gib(12)}];
  assert.match(line(),/11.0 GiB/);
  usage_1.rows=[you,...Array.from({length:6},(_,i)=>({name:'member'+i,used_bytes:gib(12)}))];
  usage_1.used_bytes=gib(83);
  assert.match(line(),/11.0 GiB/,'An account beyond the first six is initially collapsed');
});

test('a zero change and a missing comparison remain distinct in the account legend',t=>{
  const panel=usageView(t,[{name:'alice',used_bytes:'8',delta:'0'},{name:'bob',used_bytes:'4',delta:null}],'12');
  const changes=panel.find('tbody').children.map(row=>row.children.at(-1).textContent.trim());
  assert.deepEqual(changes,['No change','—']);
});

test('Pool 1 raw capacity labels the free fraction and keeps faults and quota warnings visible',t=>{
  view(t,null);
  const pool={id:1,complete:true,total_bytes:gib(100),free_bytes:gib(32),used_bytes:gib(68),usable_free_bytes:null,
    expected_count:1,reported_count:1,capacity_scope:'reported target capacity',free_percent:32};
  const data={pools:[pool],targets:[],health:'degraded',metadata:[],faults:[{kind:'Storage',target_id:7,message:'Offline'}],
    pressure:[{kind:'Storage',target_id:7,pool_id:1,metric:'space',level:'critical',free_percent:2}]};
  const you={limit_kind:'finite',hard_bytes:gib(10),headroom_bytes:'0',used_bytes:gib(11),over_limit:true};
  const snapshot={account:'alice',sections:{beegfs:{data},quotas:{data:{pools:{'1':{you}}}}},
    capacity_thresholds:{warning_free_percent:15,critical_free_percent:5}};
  const result=renderPool(snapshot);
  const meter=result.byClass('bee-gauge');
  assert.match(meter.style.backgroundImage,/32%/);
  assert.match(meter['aria-label'],/raw target capacity.*32.0% free/i);
  assert.match(result.textContent,/Usable capacity unknown/);
  assert.match(result.byClass('personal-storage').textContent,/Over quota.*0 B quota headroom/);
  assert.ok(result.byId('quota-observed'));
  const health=renderHealth(snapshot);
  assert.equal(health.byId('beegfs-health-status').textContent,'Last observed issues');
  assert.match(health.byClass('fault-list').textContent,/Offline/);
  assert.match(health.byClass('health-intro').textContent,/1 capacity alert/);
  assert.match(health.byId('health-targets').textContent,/15%.*5%/);
});

test('pool rings distinguish shared, empty, incomplete and exhausted capacity',t=>{
  view(t,null);
  const pools=[
    {id:1,complete:true,free_bytes:'12',total_bytes:'16',usable_free_bytes:'12',used_bytes:'4'},
    {id:2,complete:true,free_bytes:'0',total_bytes:'0',state:'empty'},
    {id:3,complete:false,reported_count:1,expected_count:2,reported_free_bytes:'999'},
    {id:4,complete:true,free_bytes:'0',total_bytes:'16',usable_free_bytes:'0',used_bytes:'16',pressure:'critical'}
  ];
  const result=renderPool({sections:{beegfs:{data:{pools}},quotas:{data:null}}});
  const [shared,empty,partial,full]=result.byClass('bee-capacity').children;
  assert.match(shared.byClass('bee-gauge')['aria-label'],/Shared capacity.*75.0% free/);
  assert.match(empty.textContent,/No targets/);
  assert.equal(empty.byClass('bee-gauge').style.backgroundImage,'none');
  assert.equal(partial.byClass('bee-gauge').style.backgroundImage,'none');
  assert.match(partial.textContent,/Capacity unknown.*1 of 2 targets/);
  assert.doesNotMatch(partial.textContent,/999/);
  assert.match(full.textContent,/0.0%.*Low free space/);
  assert.ok(full.byClass('critical'));
});

test('target map keeps storage and metadata independent and selects the least known free space',t=>{
  view(t,null);
  const target=(id,free_percent,pool_id=1)=>({id,node_id:100+id,pool_id,free_percent,
    reachability:'Online',consistency:'Good',inode_free_percent:30});
  const data={health:'unknown',pools:[],faults:[],
    targets:[target(1,null),target(3,70),target(2,10)],metadata:[target(2,60,null)],
    pressure:[{kind:'storage',target_id:2,pool_id:1,level:'warning',metric:'space',free_percent:10},
      {kind:'metadata',target_id:2,level:'critical',metric:'inodes',free_percent:2},
      {kind:'metadata',target_id:2,level:'warning',metric:'space',free_percent:10}]};
  const health=renderHealth({sections:{beegfs:{data}},capacity_thresholds:{warning_free_percent:15,critical_free_percent:5}});
  assert.match(health.byId('bee-target-1-1')['aria-label'],/Space unknown/);
  assert.match(health.byId('bee-target-1-2').className,/warning/);
  assert.equal(health.byId('bee-target-1-2')['aria-pressed'],'true');
  assert.equal(health.byId('bee-target-1-3')['aria-pressed'],'false');
  assert.match(health.byId('bee-target-metadata-2').className,/critical/);
  assert.match(health.byClass('bee-target-reading').textContent,/Target 2.*10.0% free/);
  assert.match(health.byClass('health-intro').textContent,/3 capacity alerts/);
});

test('profiles without a service account omit service quota placeholders',t=>{
  view(t,null);
  const you={name:'alice',used_bytes:'12',limit_kind:'unlimited'};
  const status={account:'alice',service_account:'',sections:{beegfs:{data:null},
    quotas:{data:{pools:{'1':{you,lab:{...you,name:'example'},service:null},'2':{you,service:null}}}}}};
  const result=renderPool(status);
  assert.match(result.textContent,/Lab group/);
  assert.doesNotMatch(result.textContent,/CryoSPARC/);
  assert.doesNotMatch(result.byId('quota-detail').textContent,/service/i);
});

test('daily scratch shows decimal owned usage against the default, distinct from the shared export',t=>{
  const content=view(t,scratch,{reading});
  const summary=content.byClass('storage-info');
  assert.match(content.byClass('storage-available').textContent,/50\.0 TiB/);
  assert.match(summary.textContent,/Shared export/);
  assert.equal(summary.byId('scratch-owned').textContent,'47.26 GB');
  assert.equal(summary.byId('scratch-percent').textContent,'0.95%');
  assert.equal(summary.byId('scratch-remaining').textContent,'≈4.95 TB left');
  assert.match(summary.byId('scratch-estimate').textContent,/this folder/i);
  assert.match(summary.byId('scratch-estimate-stamp').textContent,/2m ago/);
  assert.doesNotMatch(summary.textContent,/hard limit|remaining unknown/i);
  const details=content.byId('location-scratch').byId('scratch-measurement');
  assert.match(details.textContent,/214\.87 GB/);
  assert.match(details.textContent,/12345.*compute09/);
  assert.match(details.textContent,/27 top-level/);
  assert.match(details.textContent,/elsewhere/i);
  assert.equal(details.find('time').dateTime,reading.observed_at);
});

test('incomplete scratch measurements use conservative bounds and report coverage gaps',t=>{
  const result=view(t,scratch,{reading:{...reading,gaps:3,bytes:'214879000000',owned_bytes:'47269999000'}});
  assert.equal(result.byId('scratch-owned').textContent,'≥47.26 GB');
  assert.equal(result.byId('scratch-percent').textContent,'≥0.94%');
  assert.equal(result.byId('scratch-remaining').textContent,'≤4.96 TB left');
  assert.match(result.byId('scratch-estimate').textContent,/3 coverage gaps/i);
  assert.match(result.byId('scratch-measurement').textContent,/≥214\.87 GB/);
  const over=view(t,scratch,{reading:{...reading,owned_bytes:'5500000000000',bytes:'5700000000000'}});
  assert.equal(over.byId('scratch-percent').textContent,'110.00%');
  assert.doesNotMatch(over.byId('scratch-remaining').textContent,/-/);
  assert.match(over.byId('scratch-remaining').textContent,/0\.00 TB left/);
});

test('a known zero or tiny allocation is different from a missing measurement',t=>{
  const noUid={...scratch,owner_uid:null};
  const empty=view(t,noUid,{reading:{...reading,owned_bytes:'0'}});
  assert.equal(empty.byId('scratch-owned').textContent,'0.00 GB');
  assert.equal(empty.byId('scratch-remaining').textContent,'≈5.00 TB left');
  const small=view(t,noUid,{reading:{...reading,owned_bytes:'4096'}});
  assert.equal(small.byId('scratch-owned').textContent,'<0.01 GB');
  assert.equal(small.byId('scratch-percent').textContent,'<0.01%');
});

test('scratch estimates require matching identities, paths, usable counts and no explicit quota',t=>{
  for(const change of [{owner_uid:77},{account:'bob'},{path:scratch.path+'2'},{resolved_path:'/other'},
    {quota:{state:'finite',hard_bytes:gib(40)}},{quota:{state:'finite',soft_bytes:gib(12)}},
    {quota:{state:'finite',soft_files:400}},{quota:{state:'unlimited',used_bytes:'0'}}]) {
    assert.equal(view(t,{...scratch,...change},{reading}).byId('scratch-estimate'),undefined);
  }
  for(const change of [{owner_uid:74},{account:'bob'},{path:scratch.path+'2'},{owned_bytes:'-42'},
    {owned_bytes:'NaN'},{bytes:'0'},{gaps:-1},{entries:null},{observed_at:'invalid'}]) {
    const viewText=view(t,scratch,{reading:{...reading,...change}}).textContent;
    assert.match(viewText,/Personal space remaining unknown/);
    assert.doesNotMatch(viewText,/compute09|47\.26 GB/);
  }
});

test('scratch age tracks stale, offline, running and failed checks without discarding the last reading',t=>{
  const old={...reading,observed_at:new Date(Date.now()-31*3600000).toISOString()};
  const result=view(t,scratch,{reading:old});
  const stamp=result.byId('scratch-estimate-stamp');
  assert.match(stamp.textContent,/stale/i);
  updateScratchAge({scratch:{reading:old}},false);
  assert.match(stamp.textContent,/offline/i);
  updateScratchAge({scratch:{reading:old,running:true}},true);
  assert.match(stamp.textContent,/checking/i);
  const failed=view(t,scratch,{reading,error:'private diagnostic'});
  assert.match(failed.byId('scratch-estimate-stamp').textContent,/failed/i);
  assert.match(failed.textContent,/47\.26 GB/);
  assert.doesNotMatch(failed.textContent,/private diagnostic/);
  const none=view(t,scratch,{reading:null,running:true});
  assert.match(none.textContent,/Personal space remaining unknown/);
  assert.match(none.textContent,/checking/i);
});

test('home directory counters remain independent of the published home policy',t=>{
  const row=view(t,home);
  const info=row.byClass('storage-info').textContent;
  assert.match(info,/Home directory/i);
  assert.match(info,/256\.0 GiB total/);
  assert.match(row.byClass('storage-available').textContent,/56\.0 GiB/);
  assert.match(info,/256 GB/);
  assert.match(info,/cannot be expanded/i);
  assert.match(info,/snapshots.{0,20}30 days/i);
  const changed=view(t,{...home,total_bytes:gib(512)}).byClass('storage-info').textContent;
  assert.match(changed,/512\.0 GiB total/);
  assert.doesNotMatch(changed,/256\.0 GiB/);
  for(const change of [{account:'other'},{backend:'nfs.example:/different'},{resolved_path:'/home/shared'}]) {
    assert.doesNotMatch(view(t,{...home,...change}).textContent,/Home directory/i);
  }
});

test('shared scratch default never becomes measured usage or quota headroom',t=>{
  const row=view(t,scratch);
  const info=row.byClass('storage-info').textContent;
  assert.match(info,/Shared export/);
  assert.match(row.byClass('storage-available').textContent,/50\.0 TiB/);
  assert.match(info,/5 TB per user/);
  assert.match(info,/default/i);
  assert.match(info,/no data protection/i);
  assert.match(info,/personal space remaining unknown/i);
  assert.doesNotMatch(info,/5 TiB|quota headroom/i);
  const quota={state:'finite',used_bytes:gib(20),hard_bytes:gib(20),headroom_bytes:'0'};
  const measured=view(t,{...scratch,quota}).byClass('storage-info').textContent;
  assert.match(measured,/0 B/);
  assert.match(measured,/20\.0 GiB/);
  assert.doesNotMatch(measured,/remaining unknown/i);
  const soft=view(t,{...scratch,quota:{state:'finite',soft_bytes:gib(12)}}).byClass('storage-info').textContent;
  assert.match(soft,/12\.0 GiB/);
  assert.doesNotMatch(soft,/hard quota headroom/i);
  const legacy=view(t,{...scratch,quota:{state:'finite',headroom_bytes:'0'}}).byClass('storage-info').textContent;
  assert.match(legacy,/0 B to hard limit/);
  assert.doesNotMatch(legacy,/file limit/i);
});

test('node-local, BeeGFS and network shares retain their own scopes',t=>{
  const local=view(t,{...home,id:'local',path:'/tmp',filesystem_type:'xfs',host:'transfer'});
  assert.match(local.textContent,/\/tmp/);
  assert.match(local.textContent,/no quota beyond disk capacity/i);
  assert.match(local.textContent,/no data protection/i);
  assert.match(local.textContent,/transfer/);
  const pool=view(t,{...home,id:'beegfs',filesystem_type:'beegfs',quota:{state:'pool_quotas'}});
  assert.equal(pool.find('a').href,'#pool-panel');
  assert.match(pool.textContent,/all pools/i);
  const lab=view(t,{...home,id:'example-network',path:'/mnt/work/lab',quota:{state:'unlimited',used_bytes:'0'}});
  assert.match(lab.textContent,/Shared export/);
  assert.match(lab.textContent,/No finite quota reported/);
  assert.doesNotMatch(lab.textContent,/5 TB|256 GB/);
});

test('dated, static FRCE guidance remains available when no measurements are available',t=>{
  const content=view(t,null);
  const link=content.find('a');
  assert.equal(link.href,'https://ncifrederick.cancer.gov/staff/FRCE/Documentation/SystemInformation/StorageFRCE');
  assert.equal(link.rel,'noreferrer');
  assert.match(content.textContent,/Dec 16, 2026/);
  assert.match(content.textContent,/256 GB/);
  assert.match(content.textContent,/5 TB/);
  assert.doesNotMatch(content.textContent,/GiB|TiB/);
});

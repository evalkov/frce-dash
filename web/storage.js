import {hasService,labRoot} from './scope.js';
import {el, bytes, count, percent, fresh, badge, empty, muted, table, disclosure, observedTime, dateTime, shortDate, age} from './ui.js';
import {renderAccountSunburst, signedBytes} from './sunburst.js';

export function updateUsageAge(section, online) {
  const checks=section.data?.checks;
  const source=section.data?.usage_1?.source;
  for(const [id,key] of [['usage-cached',source],['account-cached',source],['hints-cached','project_hints']]) {
    const label=document.getElementById(id), check=checks?.[key];
    if(!label) continue;
    const current=online && section.collection_state!=='error' && check?.state==='ok' &&
      Date.now()-Date.parse(check.last_success_at)<=2000*section.cadence_seconds;
    label.textContent=current || !key ? '' : 'Cached · ';
  }
}

export function usageDifference(accounts,folders) {
  if(accounts==null || folders==null) return '';
  const difference=BigInt(accounts)-BigInt(folders);
  if(!difference) return 'Both totals are equal.';
  return difference>0n ? `Accounts report ${bytes(difference)} more.` : `The folder map shows ${bytes(-difference)} more.`;
}

export function ownerReconciliation(ownership,rows) {
  if(!ownership?.owner_bytes || ownership.unknown_owner_bytes==null) return null;
  const uid=value=>/^[0-9]+$/.test(String(value)) ? BigInt(value).toString() : null;
  const reported=new Set((rows || []).map(row=>uid(row.id)).filter(value=>value!==null));
  let mapped=0n, other=0n, unknown=BigInt(ownership.unknown_owner_bytes);
  for(const [owner,value] of Object.entries(ownership.owner_bytes)) {
    const id=uid(owner), amount=BigInt(value);
    if(id===null) unknown+=amount;
    else if(reported.has(id)) mapped+=amount;
    else other+=amount;
  }
  return {mapped_bytes:String(mapped),other_bytes:String(other),unknown_bytes:String(unknown)};
}

function ownerSummary(rows) {
  const coverage=ownerReconciliation(folderOwnership,rows);
  return el('p',{id:'account-owner-reconciliation',class:'help owner-reconciliation'},coverage ?
    `Mapped to reported owners ${bytes(coverage.mapped_bytes)} · other owners ${bytes(coverage.other_bytes)} · owner unknown ${bytes(coverage.unknown_bytes)}. `+
      'This covers only the subset measured in saved path data. No quota difference is assigned to folders.' :
    'Owner details are unavailable for this saved path snapshot. No quota difference is assigned to folders.');
}

// The map and the quota subtotal cover overlapping sets of files. Keep the
// original totals independent even while the folder view is zoomed in.
let accountSnapshot=null, folderTotal=null, folderOwnership=null, chartSignature='';
function compareUsage() {
  const accounts=accountSnapshot?.sections.quotas.data?.usage_1?.used_bytes;
  document.getElementById('account-total').textContent=bytes(accounts);
  document.getElementById('folder-total').textContent=bytes(folderTotal);
  document.getElementById('usage-comparison').textContent=usageDifference(accounts,folderTotal);
}

export function setFolderTotal(value,ownership) {
  folderTotal=value;folderOwnership=ownership ?? null;
  compareUsage();
  renderAccountView();
}

export function renderPool1Folders(data,openFolder,unavailable=false) {
  const section=document.getElementById('project-content');
  const stamp=document.getElementById('folders-stamp');
  const header=el('div',{class:'usage-heading'},el('h2',{},'Pool 1 · Folders'));
  const link=el('a',{href:'#pool1-inventory'},data ? 'Explore Pool 1 folders' : 'Open Pool 1 map');
  setFolderTotal(data?.tree.size ?? null);
  if(!data) {
    stamp.textContent=unavailable ? 'Snapshot unavailable' : 'No saved map';
    section.replaceChildren(header,muted(unavailable ? 'Could not load the saved Pool 1 scan.' :
      'The first Pool 1 scan will show which folders use the most space.'),link);
    return;
  }
  const {tree,snapshot,rows}=data;
  const ageLabel=()=>observedTime(snapshot.finished);
  stamp.replaceChildren(snapshot.partial?'Partial map · ':'Saved map · ',ageLabel());
  header.append(el('span',{class:'source-stamp'},ageLabel()));
  const top=rows.slice(0,6).map(row=>[
    el('button',{type:'button',class:'folder-link',onclick:()=>openFolder(row.id)},row.name),
    el('div',{class:'usage-number'},el('span',{class:'usage-bar','aria-hidden':'true'},
      el('span',{style:{width:(percent(row.size,tree.size) || 0)+'%'}})),bytes(row.size)),
    count(row.files)]);
  section.replaceChildren(header,el('div',{class:'usage-totals'},el('strong',{},bytes(tree.size)),
    badge(tree.gaps ? count(tree.gaps)+(tree.gaps===1?' gap':' gaps') : 'Saved map',tree.gaps ? 'warning' : 'neutral')),
    muted(count(tree.files)+' files under '+snapshot.root),
    ...(top.length ? [table(['Folder','Used','Files'],top,'Largest Pool 1 folders')] : []),
    el('p',{class:'help usage-source-note'},link));
}

export function showUsageView(accounts) {
  if(accountSnapshot && (!labRoot(accountSnapshot) || accountSnapshot.pool1_scan)) accounts=true;
  const content=document.getElementById('account-content');
  content.hidden=!accounts;
  document.getElementById('folders-content').hidden=accounts;
  document.getElementById('view-accounts').setAttribute('aria-pressed',String(accounts));
  document.getElementById('view-folders').setAttribute('aria-pressed',String(!accounts));
  if(accounts) renderAccountView();
  else {
    content.replaceChildren();
    chartSignature='';
  }
}

export function startUsageViews() {
  const sync=()=>showUsageView(location.hash==='#account-sunburst');
  for(const [id,hash] of [['view-accounts','#account-sunburst'],['view-folders','#folders-panel']]) {
    document.getElementById(id).addEventListener('click',()=>{
      if(id==='view-folders' && accountSnapshot?.pool1_scan) {
        location.hash='#pool1-inventory';
        document.getElementById('inventory-panel').hidden=false;
        document.getElementById('inventory-panel').scrollIntoView();
        return;
      }
      history.replaceState(history.state,'',hash);
      sync();
    });
  }
  window.addEventListener('hashchange',()=>{
    if(['#account-sunburst','#folders-panel'].includes(location.hash)) sync();
  });
  sync();
}

function ownerName(row,service,account) {
  return row.name===account ? `${row.name} (you)` : service && row.name===service ? 'CryoSPARC' : row.name;
}

function usageCoverage(usage,status) {
  if(status?.personal_only) return badge('Your account','neutral');
  return usage.source==='users_1' ? badge(hasService(status) ? 'Personal + service only' : 'Personal account only','warning') :
    badge(`${usage.rows.length} of ${usage.requested} accounts reported`,usage.rows.length<usage.requested ? 'warning' : 'neutral');
}

function renderAccountView() {
  const content=document.getElementById('account-content');
  if(content.hidden) return;
  const section=accountSnapshot?.sections.quotas;
  const usage=section?.data?.usage_1;
  const service=hasService(accountSnapshot) ? section?.data?.pools?.['1']?.service?.name : null;
  const account=accountSnapshot?.account;
  const signature=JSON.stringify([usage,account,service,folderOwnership,usage ? null : section?.refreshing]);
  if(signature===chartSignature) return;
  chartSignature=signature;
  if(usage?.used_bytes==null || !usage.rows.length) {
    content.replaceChildren(muted(!section || section.refreshing ? 'Checking account usage…' :
      'No account readings available.'));
    return;
  }
  const {used_bytes,rows,baseline_at}=usage;
  const owners=rows.map(row=>({...row,name:ownerName(row,service,account)}))
    .sort((a,b)=>Number(BigInt(b.used_bytes)-BigInt(a.used_bytes)));
  const heading=el('div',{class:'folder-ranking-heading'},el('h3',{},'Reported accounts'),usageCoverage(usage,accountSnapshot));
  const ranking=el('div',{class:'folder-ranking'},heading,
    muted(`BeeGFS account usage across Pool 1 · ${dateTime(usage.observed_at)}`),
    table(['Account','Used','Share',baseline_at ? `Since ${shortDate(baseline_at)}` : 'Change'],
      owners.map((row,i)=>[
        el('span',{},el('span',{class:'account-key','aria-hidden':'true',style:{backgroundColor:`var(--folder-${i%8})`}}),row.name),
        el('strong',{},bytes(row.used_bytes)),
        BigInt(used_bytes)>0n ? `${percent(row.used_bytes,used_bytes).toFixed(1)}%` : '—',
        signedBytes(row.delta)
      ]),'Pool 1 usage by reported account'),
    labRoot(accountSnapshot) && !accountSnapshot.pool1_scan ? ownerSummary(rows) : null,
    accountSnapshot.personal_only ? null : muted('Only accounts with readings contribute to the total. The group quota overlaps these accounts and is excluded.'),
    labRoot(accountSnapshot) ? el('p',{class:'folder-history'},accountSnapshot.pool1_scan ?
      el('a',{href:'#pool1-inventory'},'Explore Pool 1 by folder') :
      'Choose By folder to explore three levels of saved measurements.') : null);
  const chart=BigInt(used_bytes)>0n ? renderAccountSunburst(owners,used_bytes) : muted('Reported usage is zero.');
  content.replaceChildren(el('div',{class:'folder-explorer'},chart,ranking));
}

function projectHints(data) {
  const hints=data?.project_hints;
  if(!hints) return data?.checks?.project_hints?.state==='error' ? 'Directory activity unavailable.' : '';
  const entries=hints.rows.slice(0,3).map(row=>el('span',{title:row.path},
    row.path.slice(hints.root.length+1),' (',observedTime(row.modified_at),')'));
  return el('div',{},el('strong',{},'Sampled directory changes · all pools'),hints.partial ? ' · partial' : '',
    ' · ',el('span',{id:'hints-cached',class:'warning-text'}),'checked ',observedTime(data.checks.project_hints?.last_success_at),
    el('div',{class:'hint-paths'},entries.length ? entries : 'No recent directory changes in the sample.'));
}

export function renderUsage(snapshot) {
  const section=snapshot.sections.quotas, data=section.data, usage=data?.usage_1;
  const accounts=document.getElementById('usage-accounts');
  const stamp=document.getElementById('usage-stamp');
  accountSnapshot=snapshot;
  const folders=Boolean(labRoot(snapshot));
  const modern=Boolean(snapshot.pool1_scan);
  document.getElementById('usage-title').textContent=snapshot.personal_only ? 'Pool 1 · My account' : 'Pool 1 · Lab accounts';
  document.getElementById('view-folders').hidden=!folders;
  document.getElementById('view-folders').setAttribute('aria-controls',modern ? 'inventory-panel' : 'folders-content');
  document.getElementById('folders-title').textContent=modern ? 'Pool 1 by account' : 'Pool 1 explorer';
  if(modern) showUsageView(true);
  document.getElementById('usage-root').closest('p').hidden=!folders;
  if(!folders) {
    showUsageView(true);
    document.getElementById('project-content').replaceChildren(el('h2',{},'Folder sizes'),
      muted('Add a BeeGFS folder in Settings → Profile & lab to explore storage by folder.'));
  }
  compareUsage();
  const time=document.getElementById('account-time');
  if(usage) {
    const coverage=usage.source==='users_1' ? hasService(snapshot) ? 'Personal + service' : 'Personal account' : `${usage.rows.length} of ${usage.requested} reported`;
    time.replaceChildren(coverage,' · ',observedTime(usage.observed_at));
  } else time.textContent=section.refreshing ? 'Checking accounts…' : 'Unavailable';
  renderAccountView();
  document.getElementById('project-hints').replaceChildren(modern ? '' : projectHints(data));
  stamp.replaceChildren();
  if(!usage) {
    accounts.replaceChildren(muted(section.refreshing ? 'Checking BeeGFS account usage…' :
      'Account readings unavailable. See collection details for the latest checks.'));
    return;
  }
  stamp.replaceChildren(el('span',{id:'usage-cached',class:'warning-text'}),observedTime(usage.observed_at,{id:'usage-time'}));
  const {rows,used_bytes,baseline_at,matched,delta}=usage;
  const service=hasService(snapshot) ? data.pools['1']?.service?.name : null;
  const since=baseline_at ? `Since ${shortDate(baseline_at)}` : 'Change';
  const totals=el('div',{class:'usage-totals'},el('strong',{},bytes(used_bytes)),usageCoverage(usage,snapshot));
  const change=delta!=null ? el('p',{class:'usage-change',title:dateTime(baseline_at)},
    el('strong',{},signedBytes(delta)),` net since ${shortDate(baseline_at)} across ${matched} matched account${matched===1 ? '' : 's'}`) :
    muted(usage.history_error ? 'Account history unavailable.' : 'Waiting for comparable account readings.');
  const view=rows.slice(0,6).map(row=>[
    el('span',{title:row.name},ownerName(row,service,snapshot.account)),
    el('div',{class:'usage-number'},el('span',{class:'usage-bar','aria-hidden':'true'},
      el('span',{style:{width:`${percent(row.used_bytes,used_bytes) || 0}%`}})),bytes(row.used_bytes)),
    el('span',{class:BigInt(row.delta || 0)>0n ? 'usage-increase' : '',title:row.delta==null ? 'No comparable reading' : dateTime(baseline_at)},signedBytes(row.delta))]);
  accounts.replaceChildren(totals,change,
    ...(view.length ? [table(['Account','Used',since],view,'Pool 1 account usage')] : []),
    muted((rows.length>view.length ? 'Top six shown. ' : '')+'Usage by owner across Pool 1. Missing readings are unknown.'),
    el('p',{class:'help usage-source-note'},el('a',{href:'#account-sunburst'},'View account sunburst'),
      modern ? [' · ',el('a',{href:'#pool1-inventory'},'View Pool 1 sunburst')] :
      folders ? [' · Refresh checks accounts. ',el('a',{href:'#folders-panel',id:'manual-scan-link'},'Scan 3 levels'),' updates the folder map.'] : null));
}

export function poolSummary(snapshot) {
  return {pool: snapshot.sections.beegfs.data?.pools.find(p => p.id === 1),
    own: snapshot.sections.quotas.data?.pools['1']?.you};
}

export function poolCapacityLabel(pool) {
  return pool && pool.usable_free_bytes == null ? 'raw target free' : 'shared free';
}

export function quotaLabel(quota) {
  if (!quota) return 'Quota unavailable';
  if (quota.limit_kind === 'unlimited') return 'No finite byte quota';
  if (quota.limit_kind === 'finite') return `${bytes(quota.headroom_bytes)} quota headroom`;
  return 'Byte quota unknown';
}

export function healthPresentation(section) {
  if (!section?.data) return {label:'Not checked', tone:'neutral'};
  if (section.data.health === 'degraded') return {label:fresh(section) ? 'Issues observed' : 'Last observed issues', tone:'critical'};
  if (section.data.health === 'healthy' && fresh(section)) return {label:'Healthy checks', tone:'good'};
  return {label:section.collection_state === 'ok' ? 'Checks are stale' : 'Checks incomplete', tone:'warning'};
}

function capacityBar(total, used, available, label, reserved) {
  const share=percent(used,total);
  if(!Number.isFinite(share)) return null;
  const freeLabel=reserved===undefined ? 'free' : 'available';
  const figures=[label,`${bytes(used)} used (${share.toFixed(1)}%)`,
    available==null ? 'Free space unknown' : `${bytes(available)} ${freeLabel}`,`${bytes(total)} total`];
  if(reserved!==undefined) figures.push(reserved==null ? 'Reserved space unknown' : bytes(reserved)+' reserved or unavailable');
  const description=figures.join(' · ');
  return el('div',{class:'meter capacity-meter',role:'img','aria-label':description,title:description},
    el('span',{class:'segment allocated',style:{width:`${share}%`}}));
}

function quotaDetails(quota) {
  if (!quota) return 'No successful quota reading';
  const byteLimit = quota.limit_kind === 'finite' ? bytes(quota.hard_bytes) : quota.limit_kind ?? 'unknown';
  const chunkLimit = quota.chunk_limit_kind === 'finite' ? count(quota.hard_chunks) : quota.chunk_limit_kind ?? 'unknown';
  return el('div', {}, el('p', {}, `Byte limit ${byteLimit} · Chunk limit ${chunkLimit}`),
    el('p', {}, `${count(quota.used_chunks)} chunks owned${quota.chunk_headroom != null ? ` · ${count(quota.chunk_headroom)} chunk headroom` : ''}`),
    quota.over_limit || quota.over_chunk_limit ? badge('Reported limit exceeded', 'critical') : null);
}

function ownerRow(label, quota) {
  return [el('strong', {title:quota?.name}, label),
    el('strong', {class:'numeric'}, bytes(quota?.used_bytes)),
    el('span', {class:'help'}, quotaLabel(quota),
      quota?.over_limit || quota?.over_chunk_limit ? [' ',badge('Over quota','critical')] : null)];
}

function poolTargetTable(pool, targets) {
  const rows = targets.filter(t => t.pool_id === pool.id).sort((a,b) => (a.free_percent ?? -1) - (b.free_percent ?? -1));
  return table(['Target / node','State','Free / total','Free','Inodes free'], rows.map(target => [
    el('span', {class:'mono'}, `${target.id} / ${target.node_id}`),
    `${target.reachability} · ${target.consistency}`,
    `${bytes(target.free_bytes)} / ${bytes(target.total_bytes)}`,
    target.free_percent == null ? 'Unknown' : `${target.free_percent.toFixed(1)}%`,
    target.inode_free_percent == null ? 'Unknown' : `${target.inode_free_percent}%`]), `Pool ${pool.id} targets`);
}

export function renderPool(snapshot) {
  const {pool, own} = poolSummary(snapshot);
  const section = snapshot.sections.beegfs;
  const quotas = snapshot.sections.quotas;
  const owners = quotas.data?.pools['1'];
  const content = el('div', {});
  if (pool) {
    const raw=pool.usable_free_bytes==null;
    content.append(el('h3', {},raw ? 'Raw target capacity' : 'Shared by all users'),
      el('div', {class:'capacity-headline'}, el('strong', {},pool.free_bytes==null ? '—' : `≈ ${bytes(pool.free_bytes)}`),
        el('span', {},pool.free_percent==null ? 'free' : `free · ${pool.free_percent.toFixed(1)}%`)),
      el('div',{},capacityBar(pool.total_bytes,pool.used_bytes,pool.free_bytes,raw ? 'Pool 1 raw targets' : 'Shared Pool 1')),
      el('div', {class:'capacity-figures'}, el('span', {}, `${bytes(pool.used_bytes)} used`), el('span', {}, `${bytes(pool.total_bytes)} total`)),
      el('div', {class:'help capacity-caption'}, `${count(pool.reported_count)} of ${count(pool.expected_count)} targets reported`,
        !pool.complete ? [' · ',badge('Incomplete coverage','warning')] : null,
        raw ? el('span',{class:'block warning-text'},'Usable capacity unknown',
          pool.capacity_scope?.includes('mirroring') ? ' · '+pool.capacity_scope.split('; ').pop() : '') : null,
        ['warning','critical'].includes(pool.pressure) ? [' ',badge('Low free space',pool.pressure)] : null));
  } else content.append(empty(section.refreshing ? 'Checking shared SSD capacity…' : 'No Pool 1 capacity reading available.'));

  content.append(el('div', {class:'personal-storage'},
    el('div', {class:'subheading'}, el('h3', {}, 'Your usage'),
      own?.over_limit || own?.over_chunk_limit ? badge('Over quota','critical') : null),
    el('div', {class:'personal-usage'}, el('strong', {}, bytes(own?.used_bytes)), el('span', {}, snapshot.account)),
    el('p', {class:'quota-message'}, quotaLabel(own),
      own?.limit_kind === 'finite' ? ` · ${bytes(own.hard_bytes)} hard limit` : null),
    own?.chunk_limit_kind === 'finite' ? muted(`${count(own.chunk_headroom)} chunks remaining`) : null,
    el('p', {class:'help'}, 'Quota · ', observedTime(quotas.data?.checks?.users_1?.last_success_at, {id:'quota-observed'}),
      el('span', {id:'quota-age-qualifier'}, fresh(quotas) ? '' : ' · incomplete or cached check'))));

  if(!snapshot.personal_only) content.append(el('div', {class:'context-heading'},
    table(['Pool 1 owner','Used','Quota'], [ownerRow('Lab group', owners?.lab), ...(hasService(snapshot) ? [ownerRow('CryoSPARC', owners?.service)] : [])], 'Separate Pool 1 ownership scopes'),
    muted('Account and group totals overlap across Pool 1.')));
  const others = section.data?.pools.filter(p => p.id !== 1) || [];
  if (others.length) content.append(el('div', {class:'other-pools'}, others.map(p => el('div', {class:'pool-context'},
    el('span', {}, `Pool ${p.id} · ${snapshot.pool_labels[p.id] || p.name}`),
    el('strong', {}, p.state === 'empty' ? 'No targets' : p.free_bytes==null ? 'Capacity unknown' :
      `≈ ${bytes(p.free_bytes)} ${poolCapacityLabel(p)}`)))));

  const quotaRows = Object.entries(quotas.data?.pools || {}).flatMap(([identifier, scopes]) => Object.entries(scopes).filter(([scope])=>
    scope==='you' || (scope==='lab' && !snapshot.personal_only) || (scope==='service' && hasService(snapshot))).map(([scope, quota]) => [
    el('span',{},`Pool ${identifier} · ${scope === 'you' ? 'You' : scope === 'lab' ? 'Lab group' : 'CryoSPARC'}`,
      quota?.name ? el('small',{class:'block mono'},quota.name) : null),
    bytes(quota?.used_bytes), quotaDetails(quota)]));
  content.append(disclosure('quota-detail', 'Quota details for all pools',
    table(['Scope','Used','Reported limits'], quotaRows, 'BeeGFS byte and chunk quotas'),
    muted('Free space is shared. Actual writes also depend on group and project limits. BeeGFS counts chunks on storage targets, so one file can use several chunks.')));
  if (pool) content.append(disclosure('ssd-targets', `Pool 1 targets · ${pool.reported_count} reported`,
    muted(`Capacity uses rounded readings. Target with the least free space · ${pool.least_free_target?.id ?? 'unknown'}`),
    poolTargetTable(pool, section.data.targets)));
  return content;
}

// Published guidance is independent of each path's measured capacity and UID quota.
const storagePolicy = {
  home:'256 GB quota · Cannot be expanded · Snapshots for 30 days',
  scratch:'5 TB per user by default · No data protection',
  local:'Node-local scratch · /tmp alias · No quota beyond disk capacity · No data protection'
};

function policySource() {
  return el('p',{class:'help',id:'storage-policy-source'},
    el('a',{href:'https://ncifrederick.cancer.gov/staff/FRCE/Documentation/SystemInformation/StorageFRCE',
      target:'_blank',rel:'noreferrer'},'FRCE storage guide ↗'),' · Reviewed Dec 16, 2026');
}

function policyFor(row) {
  if(row.id==='home' && /^\/home\/[^/]+$/.test(row.path)) return storagePolicy.home;
  if(row.id==='scratch' && /^\/scratch\/cluster_scratch\/[^/]+$/.test(row.path)) return storagePolicy.scratch;
  if(row.id==='local' && ['/scratch/local','/tmp'].includes(row.path)) return storagePolicy.local;
  return null;
}

function homeReport(row,account) {
  return row.id==='home' && row.state==='ok' && row.total_bytes!=null && account &&
    row.account===account && row.path==='/home/'+account && row.resolved_path===row.path &&
    row.mountpoint==='/home' && ['nfs','nfs4'].includes(row.filesystem_type) &&
    row.backend?.endsWith(':/shared-home');
}

function capacityScope(row,account) {
  if(row.filesystem_type==='beegfs') return 'BeeGFS · all pools';
  if(row.id==='home') return homeReport(row,account) ? 'Home directory' : 'Home path · scope unverified';
  if(['nfs','nfs4','cifs'].includes(row.filesystem_type)) return 'Shared export';
  if(row.id==='local' && row.filesystem_type==='xfs') return 'Local disk on '+row.host;
  return 'Reported at this path';
}

function setScratchStamp(stamp,scratch,online) {
  const when=scratch.reading?.observed_at;
  const stale=when && Date.now()-Date.parse(when)>30*3600000;
  const state=!online ? 'Offline' : scratch.running ? 'Checking…' : scratch.error ? 'Check failed' : '';
  stamp.textContent=[when && 'Daily estimate',state,stale && 'Stale',when && age(when)].filter(Boolean).join(' · ');
  stamp.className='block '+(!online || scratch.error || stale ? 'warning-text' : 'help');
  stamp.title=dateTime(when || scratch.last_attempt_at);
}

export function updateScratchAge(snapshot,online) {
  const stamp=document.getElementById('scratch-estimate-stamp');
  if(stamp && snapshot.scratch) setScratchStamp(stamp,snapshot.scratch,online);
}

// The policy uses decimal units. With gaps, round lower bounds down and upper bounds up.
function scratchAmount(value,unit,suffix,partial,remaining=false) {
  const offset=partial ? (remaining ? unit-1n : 0n) : unit/2n;
  const scaled=(value*100n+offset)/unit;
  if(value>0n && !scaled) return (partial ? '>0' : '<0.01')+suffix;
  const prefix=partial ? (remaining ? '≤' : '≥') : remaining ? '≈' : '';
  return prefix+(scaled/100n).toLocaleString()+'.'+String(scaled%100n).padStart(2,'0')+suffix;
}

function locationLink(row,target,label,id) {
  return el('a',{id,href:'#'+target,'aria-label':`${label} for ${row.label}`,onclick:()=>{
    document.getElementById('location-details').open=true;
    document.getElementById('location-'+row.id).open=true;
  }},label);
}

function scratchDisplay(row,snapshot) {
  const {account,scratch}=snapshot;
  if(!row || !scratch || !account || row.path!=='/scratch/cluster_scratch/'+account ||
    (row.account!=null && row.account!==account) || (row.resolved_path!=null && row.resolved_path!==row.path) ||
    ![undefined,null,'unavailable','unsupported','unknown'].includes(row.quota?.state)) return null;
  const reading=scratch.reading;
  const stamp=el('small',{id:'scratch-estimate-stamp'});
  if(!reading) {
    if(!scratch.error && !scratch.running) return null;
    setScratchStamp(stamp,scratch,true);
    return {summary:[filesystemQuota(row,snapshot),stamp]};
  }
  const validCount=n=>Number.isSafeInteger(n) && n>=0;
  const validSize=n=>typeof n==='string' && /^\d{1,24}$/.test(n);
  if(reading.account!==account || reading.path!==row.path || !validCount(reading.owner_uid) ||
    (row.owner_uid!=null && row.owner_uid!==reading.owner_uid) || !validCount(reading.entries) ||
    !validCount(reading.gaps) || !validSize(reading.bytes) || !validSize(reading.owned_bytes) ||
    !Number.isFinite(Date.parse(reading.observed_at))) return null;
  const owned=BigInt(reading.owned_bytes), readable=BigInt(reading.bytes);
  if(owned>readable) return null;
  setScratchStamp(stamp,scratch,true);
  const gb=1000000000n, tb=1000n*gb, allowance=5n*tb;
  const remaining=owned>=allowance ? 0n : allowance-owned;
  const partial=reading.gaps>0, gaps=count(reading.gaps)+' coverage '+(reading.gaps===1 ? 'gap' : 'gaps');
  return {
    summary:el('div',{id:'scratch-estimate',class:'scratch-estimate'},
      el('div',{},el('strong',{id:'scratch-owned'},scratchAmount(owned,gb,' GB',partial)),' you own in this folder'),
      el('div',{},el('span',{id:'scratch-percent'},scratchAmount(owned,allowance/100n,'%',partial)),' of default · ',
        el('strong',{id:'scratch-remaining'},scratchAmount(remaining,tb,' TB left',partial,true))),
      el('small',{class:'block'},partial ? el('span',{class:'warning-text'},gaps+' · ') : null,
        locationLink(row,'scratch-measurement','Measurement details','scratch-details-link')),stamp),
    details:el('div',{id:'scratch-measurement',tabIndex:-1},
      el('p',{class:'help'},'Daily scratch measurement · ',el('time',{dateTime:reading.observed_at},dateTime(reading.observed_at)),
        ` · Job ${reading.job_id} on ${reading.node}`),
      muted(`${scratchAmount(readable,gb,' GB',partial)} readable across all owners · ${count(reading.entries)} top-level entries · ${gaps}`),
      partial ? muted('Gaps include unreadable paths, directory changes or parts of the tree the scan could not finish.') : null,
      muted('The estimate subtracts allocated space you own in this folder from the 5 TB default. It excludes inaccessible files and files you own elsewhere.'))
  };
}

function filesystemQuota(row,snapshot) {
  const quota = row.quota;
  if (quota?.state === 'pool_quotas') {
    const section=snapshot.sections.quotas;
    const records=['1','2'].flatMap(id=>['you','lab','service'].map(key=>section?.data?.pools?.[id]?.[key]));
    const unlimited=records.every(item=>item?.limit_kind==='unlimited' && item.chunk_limit_kind==='unlimited');
    return el('div',{},el('a',{href:'#pool-panel',onclick:()=>{document.getElementById('quota-detail').open=true;}},
      'Usage by pool ↑'),
      unlimited ? el('small',{class:'block'},'Pools 1 and 2 · No finite byte or chunk limits reported · ',
        observedTime(section.last_success_at)) : null);
  }
  if (quota?.state === 'finite') {
    const limit=quota.hard_bytes!=null ? bytes(quota.hard_bytes)+' hard limit' :
      quota.soft_bytes!=null ? bytes(quota.soft_bytes)+' soft limit' :
      quota.hard_files!=null || quota.soft_files!=null ? 'File limit reported' : 'Finite quota reported';
    return el('div',{},el('strong',{},quota.headroom_bytes==null ? limit : bytes(quota.headroom_bytes)+' to hard limit'),
      quota.headroom_bytes!=null && quota.hard_bytes!=null ? el('small',{class:'block'},limit) : null,
      quota.over_hard_limit ? badge('Over hard limit','critical') : quota.over_soft_limit ? badge('Over soft limit','warning') : null);
  }
  if (quota?.state === 'unlimited') return el('div', {}, 'No finite quota reported', el('small', {class:'block'}, `${bytes(quota.used_bytes)} owned`));
  if (homeReport(row,snapshot.account)) return null;
  return el('span', {class:'help', title:quota?.reason}, row.id==='scratch' ? 'Personal space remaining unknown' :
    quota?.state === 'unsupported' ? 'User quota not reported' : 'User quota unavailable');
}

function copyPath(row) {
  return el('button', {id:`copy-${row.id}`, class:'copy-button', type:'button', 'aria-label':`Copy ${row.label} path`, onclick:async event => {
    const button = event.currentTarget;
    try { await navigator.clipboard.writeText(row.path); button.textContent='Copied'; }
    catch { button.textContent='Copy unavailable'; }
    setTimeout(() => { button.textContent='Copy path'; }, 2500);
  }}, 'Copy path');
}

function accessLabel(row) {
  if(row.state!=='ok') return 'Unavailable';
  if(row.read_only || row.writable===false) return row.readable && row.searchable ? 'Read only' : 'Restricted';
  if(row.searchable===false || row.readable===false) return 'Restricted';
  return row.writable && row.searchable ? 'Writable' : 'Unverified';
}

export function renderStorage(snapshot) {
  const section = snapshot.sections.filesystems;
  if (!section.data?.locations?.length) return el('div',{},
    empty(section.refreshing ? 'Checking configured storage locations…' : 'No storage locations could be checked.'),
    policySource(), muted('Home · '+storagePolicy.home), muted('Cluster scratch · '+storagePolicy.scratch), muted(storagePolicy.local));
  const locations = section.data.locations;
  const scratch=scratchDisplay(locations.find(row=>row.id==='scratch'),snapshot);
  const rows = locations.map(row => {
    const check = section.data.checks?.[row.id];
    const policy = policyFor(row);
    const access=accessLabel(row);
    const scope=capacityScope(row,snapshot.account);
    const shared=locations.find(r=>r.id===row.same_filesystem_as);
    const capacity = row.state === 'ok' ? el('div',{class:'filesystem-capacity'},
      el('strong',{},row.available_bytes==null ? 'Available space unknown' : `${bytes(row.available_bytes)} available`),
      capacityBar(row.total_bytes,row.used_bytes,row.available_bytes,`${row.label} · ${scope}`,row.reserved_bytes ?? null),
      el('small',{class:'block'},`${bytes(row.used_bytes)} used / ${bytes(row.total_bytes)} total`),
      el('span',{class:'help'},scope,Number(row.reserved_bytes)>0 ? ' · '+bytes(row.reserved_bytes)+' reserved' : null),
      shared ? el('span',{class:'help block'},'Same filesystem as '+shared.label) : null
    ) : el('span',{class:'help'},'No capacity reading');
    return [el('div',{class:'location-cell'},
      el('div',{class:'location-heading'},el('strong',{},row.label),copyPath(row)),
      el('span',{class:'mono block location-path'},row.path)),
      capacity,el('div',{class:'storage-quota'},row.id==='scratch' && scratch ? scratch.summary : filesystemQuota(row,snapshot),
        policy ? el('small',{class:'block',id:'storage-policy-'+row.id},'Policy · ',policy) : null),
      el('div',{class:'storage-check'},
        el('span',{class:access==='Writable' ? 'block' : 'block warning-text'},access),
        observedTime(check?.last_success_at,{class:'block help'}),
        check?.state==='error' ? el('span',{class:'block warning-text'},check.last_success_at ? 'Cached · Check failed' : 'Check failed') : null,
        locationLink(row,`location-${row.id}-summary`,'Details',`location-${row.id}-link`))];
  });
  const permission=value=>value==null ? 'unknown' : value ? 'yes' : 'no';
  const details = locations.map(row => disclosure(`location-${row.id}`, `${row.label} · ${row.host}`,
    el('p', {class:'mono'}, row.path), muted(`Resolved path · ${row.resolved_path || 'unknown'} · Mount · ${row.mountpoint || 'unknown'}`),
    muted(`Backend · ${row.backend || 'unknown'} · ${row.filesystem_type || 'type unknown'}`),
    muted(`Read ${permission(row.readable)} · Write ${permission(row.writable)} · Traverse ${permission(row.searchable)}`),
    row.scope ? muted(row.scope) : null,
    muted(`Aliases · ${row.aliases?.join(', ') || 'none configured'}`),
    muted(`${count(row.inodes_available)} / ${count(row.inodes_total)} inodes available · ${bytes(row.reserved_bytes)} reserved or unavailable`),
    el('p', {class:'help'}, 'User quota · ', row.quota?.reason || row.quota?.state || 'unavailable',
      row.quota?.observed_at ? [' · Checked ',observedTime(row.quota.observed_at)] : null),
    row.id==='scratch' && scratch?.details,
    row.quota?.state === 'finite' ? muted(`${bytes(row.quota.used_bytes)} owned · Soft byte limit ${bytes(row.quota.soft_bytes)} · Hard byte limit ${bytes(row.quota.hard_bytes)}${row.quota.grace_expires_at ? ` · Grace expires ${new Date(row.quota.grace_expires_at*1000).toLocaleString()}` : ''}`) : null,
    row.quota?.state === 'finite' ? muted(`File limits · Soft ${row.quota.soft_files ?? 'no finite limit'} · Hard ${row.quota.hard_files ?? 'no finite limit'} · ${count(row.quota.used_files)} files owned`) : null,
    row.error ? el('p', {class:'diagnostic'}, row.error) : null));
  return el('div', {}, table(['Location','Capacity','Your quota & policy','Access / check'], rows, 'Storage locations and capacity'),
    policySource(),
    disclosure('location-details','Paths, mounts and permissions',
      muted('Shared export totals cover everyone on the share. BeeGFS reports ownership by pool. Access applies to each path shown.'),...details));
}

export function renderHealth(snapshot) {
  const section = snapshot.sections.beegfs;
  const data = section.data;
  if (!data) return empty(section.refreshing ? 'Checking BeeGFS targets and client mount…' : 'BeeGFS health has not been established.');
  const presentation = healthPresentation(section);
  const managementUp = data.management?.filter(n=>n.reachable).length;
  const expectedStorage = data.checks?.pools?.last_success_at ? data.pools.reduce((sum,p)=>sum+p.expected_count,0) : null;
  const mountOk = data.mount?.state === 'ok' && data.mount.filesystem_type === 'beegfs' && data.mount.readable && data.mount.searchable;
  const tile = (label, value) => el('div', {class:'health-tile'}, el('span', {class:'help'}, label), el('strong', {}, value));
  const exceptions = data.faults.map(fault => el('li', {}, `${fault.kind}${fault.target_id ? ` target ${fault.target_id}` : ''}${fault.node_id ? ` · node ${fault.node_id}` : ''} · ${fault.message}`));
  const pressureRows = data.pressure.map(p => [badge(p.level,p.level), `${p.kind} ${p.target_id}`, p.pool_id ?? 'Metadata', p.metric, `${p.free_percent.toFixed(1)}% free`]);
  const targets = [...data.targets.map(t=>({...t,kind:'Storage'})), ...data.metadata.map(t=>({...t,kind:'Metadata'}))]
    .sort((a,b) => Number(b.reachability !== 'Online' || b.consistency !== 'Good') - Number(a.reachability !== 'Online' || a.consistency !== 'Good') || (a.free_percent ?? -1) - (b.free_percent ?? -1));
  const targetRows = targets.map(t => [t.kind, el('span', {class:'mono'}, `${t.id} / ${t.node_id}`), t.pool_id ?? '—',
    el('span', {}, `${t.reachability} / ${t.consistency}`), `${bytes(t.free_bytes)} / ${bytes(t.total_bytes)}`,
    `${t.inodes_free_reported} / ${t.inodes_total_reported}${t.inode_free_percent == null ? '' : ` (${t.inode_free_percent}% free)`}`]);
  return el('div', {}, el('div', {class:'health-intro'}, el('span', {id:'beegfs-health-status',class:`badge ${presentation.tone}`}, presentation.label),
      pressureRows.length ? badge(`${pressureRows.length} capacity alert${pressureRows.length===1 ? '' : 's'}`,
        data.pressure.some(p=>p.level==='critical') ? 'critical' : 'warning') :
        muted(fresh(section) && data.health!=='unknown' ? 'No reported capacity alerts' : 'Capacity checks incomplete or cached')),
    el('div', {class:'health-grid'}, tile('Healthy storage targets',`${count(data.storage_online_good)} / ${count(expectedStorage)}`),
      tile('Healthy metadata targets',`${count(data.metadata_online_good)} / ${count(data.expected_metadata_count)}`),
      tile('Management nodes reachable',data.management ? `${managementUp} / ${data.management.length}` : 'Unknown'),
      tile('Client access',mountOk ? 'Readable' : 'Unverified')),
    exceptions.length ? el('ul', {class:'fault-list'}, exceptions) : null,
    pressureRows.length ? table(['Level','Target','Pool','Metric','Remaining'], pressureRows, 'Target space and inode pressure') : null,
    disclosure('health-targets', `Target details and alert thresholds · ${targets.length} targets`,
      muted(`Free space and inodes · Warning below ${snapshot.capacity_thresholds.warning_free_percent}% · Critical below ${snapshot.capacity_thresholds.critical_free_percent}%`),
      muted('Healthy targets are online and consistent. Counts compare storage with expected targets and metadata with registered targets. Client access checks read and traversal permissions.'),
      muted('BeeGFS rounds capacities. Inodes use the reported units. Collection details include the original timestamps for cached readings.'),
      table(['Type','Target / node','Pool','Observed state','Free / total','Inodes free / total'], targetRows, 'BeeGFS storage and metadata target observations')));
}

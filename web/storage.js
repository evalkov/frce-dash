import {hasService,labRoot} from './scope.js';
import {el, bytes, count, percent, badge, empty, muted, table, disclosure, observedTime, dateTime, shortDate, age} from './ui.js';
import {signedBytes} from './sunburst.js';
import {folderPreview,share,quantity} from './inventory_chart.js';
export {poolSummary,poolCapacityLabel,quotaLabel,healthPresentation,renderPool,renderHealth} from './beegfs.js';

export function updateUsageAge(section, online) {
  const checks=section.data?.checks;
  const source=section.data?.usage_1?.source;
  for(const [id,key] of [['usage-cached',source],['hints-cached','project_hints']]) {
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
let accountUsage=null, folderTotal=null, folderOwnership=null;
function compareUsage() {
  const difference=usageDifference(accountUsage?.used_bytes,folderTotal);
  document.getElementById('usage-scopes').hidden=!difference;
  document.getElementById('usage-comparison').textContent=difference;
  document.getElementById('usage-owners').replaceChildren(
    ...(difference && folderOwnership ? [ownerSummary(accountUsage.rows)] : []));
}

export function setFolderTotal(value,ownership) {
  folderTotal=value;folderOwnership=ownership ?? null;
  compareUsage();
}

export function renderPool1Folders(data,openFolder,{unavailable=false,palette}={}) {
  const section=document.getElementById('project-content');
  const header=el('div',{class:'usage-heading'},el('h3',{},'Pool 1 · Folders'));
  const link=el('a',{href:'#pool1-inventory'},data ? 'Explore Pool 1 sunburst →' : 'Open Pool 1 map');
  setFolderTotal(data?.tree.size ?? null);
  if(!data) {
    section.replaceChildren(header,muted(unavailable ? 'Could not load the saved Pool 1 scan.' :
      'The first Pool 1 scan will show which folders use the most space.'),link);
    return;
  }
  const {tree,snapshot}=data;
  header.append(el('span',{class:'source-stamp'},'Scanned ',observedTime(snapshot.finished)));
  link.addEventListener('click',event=>{
    if(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openFolder(tree.id);
  });
  section.replaceChildren(header,el('div',{class:'usage-totals'},el('strong',{},bytes(tree.size)),
    tree.gaps ? el('button',{type:'button',class:'badge warning bee-gaps',onclick:()=>openFolder(tree.id,true),
      title:'Open scan details to see which paths could not be checked'},quantity(tree.gaps,'gap')) :
      badge('Saved map','neutral')),
    muted(quantity(tree.files,'file')+' under '+snapshot.root),
    folderPreview(data,openFolder,palette),el('p',{class:'help usage-source-note'},link));
}

function ownerName(row,service,account) {
  return row.name===account ? `${row.name} (you)` : service && row.name===service ? 'CryoSPARC' : row.name;
}

function usageCoverage(usage,status) {
  if(status?.personal_only) return badge('Your account','neutral');
  return usage.source==='users_1' ? badge(hasService(status) ? 'Personal + service only' : 'Personal account only','warning') :
    badge(`${usage.rows.length} of ${usage.requested} accounts reported`,usage.rows.length<usage.requested ? 'warning' : 'neutral');
}

function accountBreakdown(usage,account,service) {
  const {used_bytes,baseline_at}=usage;
  const since=baseline_at ? el('span',{title:'Since '+dateTime(baseline_at)},
    el('span',{class:'bee-since'},'Since '+shortDate(baseline_at)),el('span',{class:'bee-change'},'Change')) : 'Change';
  const rows=[...usage.rows].sort((a,b)=>Number(BigInt(b.used_bytes)-BigInt(a.used_bytes)));
  // Show each major account at its true share of the reported subtotal.
  // A shared final shade groups the tail, including rows below Show all.
  const band=el('div',{class:'bee-band',role:'img','aria-label':'Share of reported Pool 1 usage by account'});
  const segments=[];
  const grid=table(['Account','Used','Share',since],rows.map((row,index)=>{
    const ratio=percent(row.used_bytes,used_bytes);
    const name=ownerName(row,service,account);
    const label=share(row.used_bytes,used_bytes);
    const color='var(--bee-owner-'+Math.min(index,6)+')';
    if(ratio) {
      const segment=el('span',{title:name+' · '+bytes(row.used_bytes)+' · '+label,
        class:ratio>=1?'wide':'',style:{width:ratio+'%',backgroundColor:color}});
      band.append(segment);
      segments.push([segment,index]);
    }
    return [
      el('span',{class:'bee-owner',title:row.name},
        el('span',{class:'bee-key','aria-hidden':'true',style:{backgroundColor:color}}),name),
      bytes(row.used_bytes),el('span',{class:'usage-share'},label),
      el('span',{class:BigInt(row.delta || 0)>0n ? 'usage-increase' : '',
        title:row.delta==null ? 'No comparable reading' : dateTime(baseline_at)},signedBytes(row.delta))
    ];
  }),'Pool 1 account usage');
  const lines=[...grid.querySelectorAll('tbody tr')];
  for(const [segment,index] of segments) {
    const row=lines[index];
    for(const element of [segment,row]) {
      element.addEventListener('pointerenter',()=>{
        segment.classList.add('is-linked');
        row.classList.add('is-linked');
      });
      element.addEventListener('pointerleave',()=>{
        segment.classList.remove('is-linked');
        row.classList.remove('is-linked');
      });
    }
  }
  const content=BigInt(used_bytes) && rows.length>1 ? [band,grid] : [grid];
  const extra=lines.slice(6);
  if(!extra.length) return content;
  const more=el('button',{id:'usage-show-all',type:'button',class:'folder-link','aria-controls':grid.id});
  function expand(open) {
    for(const row of extra) row.hidden=!open;
    more.setAttribute('aria-expanded',String(open));
    more.textContent=open ? 'Show fewer accounts' : `Show all ${rows.length} accounts`;
  }
  expand(document.getElementById(more.id)?.getAttribute('aria-expanded')==='true');
  more.addEventListener('click',()=>expand(more.getAttribute('aria-expanded')!=='true'));
  return [...content,more];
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
  const folders=Boolean(labRoot(snapshot));
  const modern=Boolean(snapshot.pool1_scan);
  document.getElementById('usage-title').textContent=snapshot.personal_only ? 'Pool 1 · My account' : 'Pool 1 · Lab accounts';
  if(!folders) {
    document.getElementById('project-content').replaceChildren(el('h3',{},'Folder sizes'),
      muted('Add a BeeGFS folder in Settings → Profile & lab to explore storage by folder.'));
  }
  accountUsage=usage;
  compareUsage();
  document.getElementById('project-hints').replaceChildren(modern ? '' : projectHints(data));
  stamp.replaceChildren();
  if(usage) stamp.append(el('span',{id:'usage-cached',class:'warning-text'}),observedTime(usage.observed_at,{id:'usage-time'}));
  if(!usage) {
    accounts.replaceChildren(muted(section.refreshing ? 'Checking BeeGFS account usage…' :
      'Account readings unavailable. See collection details for the latest checks.'));
    return;
  }
  const {used_bytes,baseline_at,matched,delta}=usage;
  const service=hasService(snapshot) ? data.pools['1']?.service?.name : null;
  const totals=el('div',{class:'usage-totals'},el('strong',{},bytes(used_bytes)),usageCoverage(usage,snapshot));
  if(used_bytes==null || !usage.rows.length) {
    accounts.replaceChildren(totals,muted('No account readings available.'));
    return;
  }
  const change=delta!=null ? el('p',{class:'usage-change',title:dateTime(baseline_at)},
    el('strong',{},signedBytes(delta)),` net since ${shortDate(baseline_at)} across ${matched} matched account${matched===1 ? '' : 's'}`) :
    muted(usage.history_error ? 'Account history unavailable.' : 'Waiting for comparable account readings.');
  accounts.replaceChildren(totals,change,...accountBreakdown(usage,snapshot.account,service),
    muted('Shares include only accounts with a Pool 1 reading.'),
    ...(folders && !modern ? [el('p',{class:'help usage-source-note'},'Refresh checks accounts. ',
      el('a',{href:'#folders-panel',id:'manual-scan-link'},'Scan 3 levels'),' updates the folder map.')] : []));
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

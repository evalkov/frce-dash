import {el, bytes, count, percent, fresh, badge, empty, muted, table, disclosure, observedTime, dateTime, shortDate} from './ui.js';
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

export function showUsageView(accounts) {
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
  return row.name===service ? 'CryoSPARC' : row.name===account ? `${row.name} (you)` : row.name;
}

function usageCoverage(usage) {
  return usage.source==='users_1' ? badge('Personal + service only','warning') :
    badge(`${usage.rows.length} of ${usage.requested} accounts reported`,usage.rows.length<usage.requested ? 'warning' : 'neutral');
}

function renderAccountView() {
  const content=document.getElementById('account-content');
  if(content.hidden) return;
  const section=accountSnapshot?.sections.quotas;
  const usage=section?.data?.usage_1;
  const service=section?.data?.pools?.['1']?.service?.name;
  const account=accountSnapshot?.account;
  const signature=JSON.stringify([usage,account,service,folderOwnership,usage ? null : section?.refreshing]);
  if(signature===chartSignature) return;
  chartSignature=signature;
  if(usage?.used_bytes==null || !usage.rows.length) {
    content.replaceChildren(muted(!section || section.refreshing ? 'Checking account usage…' :
      'No account readings available. Choose By folder to explore saved measurements.'));
    return;
  }
  const {used_bytes,rows,baseline_at}=usage;
  const owners=rows.map(row=>({...row,name:ownerName(row,service,account)}))
    .sort((a,b)=>Number(BigInt(b.used_bytes)-BigInt(a.used_bytes)));
  const heading=el('div',{class:'folder-ranking-heading'},el('h3',{},'Reported accounts'),usageCoverage(usage));
  const ranking=el('div',{class:'folder-ranking'},heading,
    muted(`BeeGFS account usage across Pool 1 · ${dateTime(usage.observed_at)}`),
    table(['Account','Used','Share',baseline_at ? `Since ${shortDate(baseline_at)}` : 'Change'],
      owners.map((row,i)=>[
        el('span',{},el('span',{class:'account-key','aria-hidden':'true',style:{backgroundColor:`var(--folder-${i%8})`}}),row.name),
        el('strong',{},bytes(row.used_bytes)),
        BigInt(used_bytes)>0n ? `${percent(row.used_bytes,used_bytes).toFixed(1)}%` : '—',
        signedBytes(row.delta)
      ]),'Pool 1 usage by reported account'),
    ownerSummary(rows),
    muted('Only accounts with readings contribute to the total. The group quota overlaps these accounts and is excluded.'),
    el('p',{class:'folder-history'},'Account readings do not identify storage paths. Choose By folder to explore three levels of saved measurements.'));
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
  compareUsage();
  const time=document.getElementById('account-time');
  if(usage) {
    const coverage=usage.source==='users_1' ? 'Personal + service' : `${usage.rows.length} of ${usage.requested} reported`;
    time.replaceChildren(coverage,' · ',observedTime(usage.observed_at));
  } else time.textContent=section.refreshing ? 'Checking accounts…' : 'Unavailable';
  renderAccountView();
  document.getElementById('project-hints').replaceChildren(projectHints(data));
  stamp.replaceChildren();
  if(!usage) {
    accounts.replaceChildren(muted(section.refreshing ? 'Checking BeeGFS account usage…' :
      'Lab account readings unavailable. See collection details for the latest checks.'));
    return;
  }
  stamp.replaceChildren(el('span',{id:'usage-cached',class:'warning-text'}),observedTime(usage.observed_at,{id:'usage-time'}));
  const {rows,used_bytes,baseline_at,matched,delta}=usage;
  const service=data.pools['1']?.service?.name;
  const since=baseline_at ? `Since ${shortDate(baseline_at)}` : 'Change';
  const totals=el('div',{class:'usage-totals'},el('strong',{},bytes(used_bytes)),usageCoverage(usage));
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
    muted((rows.length>view.length ? 'Top six shown. ' : '')+'Subtotal by owner across Pool 1. Files can be outside the lab folder. Missing readings are unknown.'),
    el('p',{class:'help usage-source-note'},el('a',{href:'#account-sunburst'},'View account sunburst'),
      ' · Refresh checks accounts. ',el('a',{href:'#folders-panel',id:'manual-scan-link'},'Scan 3 levels'),' updates the folder map.'));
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

function capacityBar(total, used, available, label, reserved='0') {
  return el('div', {class:'meter capacity-meter', role:'img', 'aria-label':`${label}: ${bytes(used)} used, ${bytes(available)} available, ${bytes(total)} total`},
    el('span', {class:'segment allocated', style:{width:`${percent(used,total) ?? 0}%`}}),
    el('span', {class:'segment candidate', style:{width:`${percent(available,total) ?? 0}%`}}),
    el('span', {class:'segment unavailable', style:{width:`${percent(reserved,total) ?? 0}%`}}));
}

function quotaDetails(quota) {
  if (!quota) return 'No successful quota reading';
  const byteLimit = quota.limit_kind === 'finite' ? bytes(quota.hard_bytes) : quota.limit_kind;
  const chunkLimit = quota.chunk_limit_kind === 'finite' ? count(quota.hard_chunks) : quota.chunk_limit_kind;
  return el('div', {}, el('p', {}, `Byte hard limit: ${byteLimit} · chunk hard limit: ${chunkLimit}`),
    el('p', {}, `${count(quota.used_chunks)} chunks owned${quota.chunk_headroom != null ? ` · ${count(quota.chunk_headroom)} chunk headroom` : ''}`),
    quota.over_limit || quota.over_chunk_limit ? badge('Reported limit exceeded', 'critical') : null);
}

function ownerRow(label, quota) {
  return [el('div', {}, el('strong', {}, label), el('small', {class:'block'}, quota?.name ?? 'Not checked')),
    el('strong', {class:'numeric'}, bytes(quota?.used_bytes)),
    el('span', {class:'help'}, quotaLabel(quota))];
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
    const capacityLabel = poolCapacityLabel(pool);
    content.append(el('p', {class:'help'}, capacityLabel === 'shared free' ? 'Shared by all users · reported target capacity' : 'Raw target capacity · effective shared capacity unverified'),
      el('div', {class:'capacity-headline'}, el('strong', {}, `≈ ${bytes(pool.free_bytes)}`), el('span', {}, 'free')),
      capacityBar(pool.total_bytes, pool.used_bytes, pool.free_bytes, 'Shared Pool 1'),
      el('div', {class:'capacity-figures'}, el('span', {}, `${bytes(pool.used_bytes)} used`), el('span', {}, `${bytes(pool.total_bytes)} total`)),
      el('p', {class:'help capacity-caption'}, `${count(pool.reported_count)} / ${count(pool.expected_count)} targets reported${pool.free_percent == null ? '' : ` · ${pool.free_percent.toFixed(1)}% free`}`));
    if (!pool.complete) content.append(badge('Incomplete target coverage — full capacity unknown', 'warning'));
    if (pool.capacity_scope !== 'reported target capacity') content.append(el('p', {class:'diagnostic'}, `${pool.capacity_scope}. Effective usable capacity is unknown.`));
    else if (capacityLabel === 'raw target free') content.append(el('p', {class:'warning-text help'}, 'Raw target free space is not a verified usable allowance; check target health and source status.'));
    if (['warning','critical'].includes(pool.pressure)) content.append(badge('Low shared free space', pool.pressure));
  } else content.append(empty(section.refreshing ? 'Checking shared SSD capacity…' : 'No Pool 1 capacity reading available.'));

  content.append(el('div', {class:'personal-storage'},
    el('div', {class:'subheading'}, el('h3', {}, 'Your Pool 1 usage'), badge(own?.over_limit ? 'Over quota' : 'UID owned', own?.over_limit ? 'critical' : 'neutral')),
    el('div', {class:'personal-usage'}, el('strong', {}, bytes(own?.used_bytes)), el('span', {}, snapshot.account)),
    el('p', {class:'quota-message'}, quotaLabel(own)),
    own?.limit_kind === 'unlimited' ? muted('No finite quota reported; free space is shared, not reserved for you.') :
      own?.limit_kind === 'finite' ? muted(`Of a ${bytes(own.hard_bytes)} byte hard limit. Shared capacity and other applicable limits still apply.`) : muted('A personal writable allowance cannot be established.'),
    own?.chunk_limit_kind === 'finite' ? muted(`${count(own.chunk_headroom)} chunks remain under the reported chunk limit.`) : null,
    el('p', {class:'help'}, 'Quota observed ', observedTime(quotas.data?.checks?.users_1?.last_success_at, {id:'quota-observed'}),
      el('span', {id:'quota-age-qualifier'}, fresh(quotas) ? '' : ' · incomplete or cached check'))));

  content.append(el('h3', {class:'context-heading'}, 'Other ownership scopes'),
    table(['Owner','Used','Quota'], [ownerRow('Lab group', owners?.lab), ownerRow('CryoSPARC', owners?.service)], 'Separate Pool 1 ownership scopes'),
    muted('Account and group usage overlap; these figures are not added together. Ownership totals span the pool.'));
  const others = section.data?.pools.filter(p => p.id !== 1) || [];
  if (others.length) content.append(el('div', {class:'other-pools'}, others.map(p => el('div', {class:'pool-context'},
    el('span', {}, `Pool ${p.id} · ${snapshot.pool_labels[p.id] || p.name}`),
    el('strong', {}, p.state === 'empty' ? 'No targets' : `≈ ${bytes(p.free_bytes)} free`)))));

  const quotaRows = Object.entries(quotas.data?.pools || {}).flatMap(([identifier, scopes]) => Object.entries(scopes).map(([scope, quota]) => [
    `Pool ${identifier} · ${scope === 'you' ? 'You' : scope === 'lab' ? 'Lab group' : 'CryoSPARC'}`,
    bytes(quota?.used_bytes), quotaDetails(quota)]));
  content.append(disclosure('quota-detail', 'Quota limits, chunks & measurement scope',
    table(['Scope','Used','Reported limits'], quotaRows, 'BeeGFS byte and chunk quotas'),
    muted('“Chunks” are storage-target chunk files, not a count of your end-user files. Group limits depend on the destination file group. Global, project or other policies are not a verified personal allowance.')));
  if (pool) content.append(disclosure('ssd-targets', `Pool 1 targets · ${pool.reported_count} reported`,
    muted(`Approximate sums from rounded target output. Least-free target: ${pool.least_free_target?.id ?? 'unknown'}.`),
    poolTargetTable(pool, section.data.targets)));
  return content;
}

function filesystemQuota(row) {
  const quota = row.quota;
  if (quota?.state === 'pool_quotas') return el('a', {href:'#pool-panel'}, 'Per-pool ownership ↗');
  if (quota?.state === 'finite') return el('div', {}, el('strong', {}, quota.headroom_bytes == null ? 'Finite limits' : bytes(quota.headroom_bytes)),
    el('small', {class:'block'}, 'Reported hard quota headroom'));
  if (quota?.state === 'unlimited') return el('div', {}, 'No finite quota reported', el('small', {class:'block'}, `${bytes(quota.used_bytes)} owned`));
  return el('span', {class:'help', title:quota?.reason}, quota?.state === 'unsupported' ? 'Quota not reported' : 'Quota unavailable');
}

function copyPath(row) {
  return el('button', {id:`copy-${row.id}`, class:'copy-button', type:'button', 'aria-label':`Copy ${row.label} path`, onclick:async event => {
    const button = event.currentTarget;
    try { await navigator.clipboard.writeText(row.path); button.textContent='Copied'; }
    catch { button.textContent='Copy unavailable'; }
    setTimeout(() => { button.textContent='Copy path'; }, 2500);
  }}, 'Copy path');
}

export function renderStorage(snapshot) {
  const section = snapshot.sections.filesystems;
  if (!section.data) return empty(section.refreshing ? 'Checking configured storage locations…' : 'No storage locations could be checked.');
  const locations = section.data.locations;
  const rows = locations.map(row => {
    const check = section.data.checks?.[row.id];
    const access = row.state !== 'ok' ? badge('Unavailable', 'warning') : row.writable && row.searchable ? 'Write / traverse observed' : row.readable && row.searchable ? 'Read / traverse observed' : 'Access restricted';
    const capacity = row.state === 'ok' ? el('div', {class:'filesystem-capacity'}, el('strong', {}, `${bytes(row.available_bytes)} available`),
      capacityBar(row.total_bytes, row.used_bytes, row.available_bytes, row.label, row.reserved_bytes),
      el('small', {class:'block'}, `${bytes(row.used_bytes)} used / ${bytes(row.total_bytes)} total`)) : el('span', {class:'help'}, 'No capacity reading');
    return [el('div', {class:'location-cell'}, el('strong', {}, row.label), el('span', {class:'mono block location-path'}, row.path), copyPath(row)),
      el('div', {class:'backend-cell'}, el('span', {class:'mono block'}, row.backend || 'Not checked'),
        el('small', {class:'block'}, `${row.host}${row.filesystem_type ? ` · ${row.filesystem_type}` : ''}`),
        row.same_filesystem_as ? badge(`Same filesystem as ${locations.find(r=>r.id===row.same_filesystem_as)?.label}`) : null),
      capacity, filesystemQuota(row),
      el('div', {class:'access-cell'}, access, row.state === 'ok' && !row.writable ? el('small', {class:'block'}, 'No write permission at this path') : null,
        row.scope ? el('small', {class:'block'}, row.scope) : null),
      el('div', {class:'help'}, observedTime(check?.last_success_at), check?.state === 'error' ? el('div', {}, badge('Cached / failed', 'warning')) : null)];
  });
  const details = locations.map(row => disclosure(`location-${row.id}`, `${row.label} · ${row.host}`,
    el('p', {class:'mono'}, row.path), muted(`Resolved path: ${row.resolved_path || 'unknown'} · mount: ${row.mountpoint || 'unknown'}`),
    muted(`Aliases: ${row.aliases?.join(', ') || 'none configured'}`),
    muted(`Inodes available: ${count(row.inodes_available)} / ${count(row.inodes_total)} · reserved/not user-available space: ${bytes(row.reserved_bytes)}`),
    el('p', {class:'help'}, `Quota: ${row.quota?.reason || row.quota?.state || 'unavailable'}`),
    row.quota?.state === 'finite' ? muted(`Owned: ${bytes(row.quota.used_bytes)} · soft byte limit: ${bytes(row.quota.soft_bytes)} · hard byte limit: ${bytes(row.quota.hard_bytes)}${row.quota.grace_expires_at ? ` · grace expires ${new Date(row.quota.grace_expires_at*1000).toLocaleString()}` : ''}`) : null,
    row.quota?.state === 'finite' ? muted(`File limits: soft ${row.quota.soft_files ?? 'no finite limit'}, hard ${row.quota.hard_files ?? 'no finite limit'} · ${count(row.quota.used_files)} files owned`) : null,
    row.error ? el('p', {class:'diagnostic'}, row.error) : null));
  return el('div', {}, table(['Location','Backend / access host','Reported filesystem capacity','Your quota','Access at path','Observed'], rows, 'Storage locations and capacity'),
    muted('Filesystem capacity is shared or server-reported; it is not your personal quota. BeeGFS here includes all pools. Permissions are observed without creating files and apply to the displayed path.'),
    disclosure('location-details', 'Paths, aliases, inode counts & quota evidence', ...details));
}

export function renderHealth(snapshot) {
  const section = snapshot.sections.beegfs;
  const data = section.data;
  if (!data) return empty(section.refreshing ? 'Checking BeeGFS targets and client mount…' : 'BeeGFS health has not been established.');
  const presentation = healthPresentation(section);
  const managementUp = data.management?.filter(n=>n.reachable).length;
  const expectedStorage = data.checks?.pools?.last_success_at ? data.pools.reduce((sum,p)=>sum+p.expected_count,0) : null;
  const mountOk = data.mount?.state === 'ok' && data.mount.filesystem_type === 'beegfs' && data.mount.readable && data.mount.searchable;
  const tile = (label, value, detail) => el('div', {class:'health-tile'}, el('span', {class:'help'}, label), el('strong', {}, value), el('span', {class:'help'}, detail));
  const exceptions = data.faults.map(fault => el('li', {}, `${fault.kind}${fault.target_id ? ` target ${fault.target_id}` : ''}${fault.node_id ? ` · node ${fault.node_id}` : ''}: ${fault.message}`));
  const pressureRows = data.pressure.map(p => [badge(p.level,p.level), `${p.kind} ${p.target_id}`, p.pool_id ?? 'Metadata', p.metric, `${p.free_percent.toFixed(1)}% free`]);
  const targets = [...data.targets.map(t=>({...t,kind:'Storage'})), ...data.metadata.map(t=>({...t,kind:'Metadata'}))]
    .sort((a,b) => Number(b.reachability !== 'Online' || b.consistency !== 'Good') - Number(a.reachability !== 'Online' || a.consistency !== 'Good') || (a.free_percent ?? -1) - (b.free_percent ?? -1));
  const targetRows = targets.map(t => [t.kind, el('span', {class:'mono'}, `${t.id} / ${t.node_id}`), t.pool_id ?? '—',
    el('span', {}, `${t.reachability} / ${t.consistency}`), `${bytes(t.free_bytes)} / ${bytes(t.total_bytes)}`,
    `${t.inodes_free_reported} / ${t.inodes_total_reported}${t.inode_free_percent == null ? '' : ` (${t.inode_free_percent}% free)`}`]);
  return el('div', {}, el('div', {class:'health-intro'}, el('span', {id:'beegfs-health-status',class:`badge ${presentation.tone}`}, presentation.label),
      muted('Observed client and target health; not a filesystem integrity or performance test.')),
    el('div', {class:'health-grid'}, tile('Storage targets',`${count(data.storage_online_good)} / ${count(expectedStorage)}`,'Online + Good / expected'),
      tile('Metadata targets',`${count(data.metadata_online_good)} / ${count(data.expected_metadata_count)}`,'Online + Good / registered'),
      tile('Management',data.management ? `${managementUp} / ${data.management.length}` : 'Unknown','Reachable management nodes'),
      tile('Client path',mountOk ? 'Accessible' : 'Unverified','Read and traverse observation')),
    exceptions.length ? el('ul', {class:'fault-list'}, exceptions) : null,
    el('div', {class:'pressure-summary'}, badge(data.pressure.length ? `${data.pressure.length} capacity alerts` : fresh(section) && data.health !== 'unknown' ? 'No reported capacity alerts' : 'Capacity checks incomplete / cached', data.pressure.length ? 'warning' : 'neutral'),
      muted(`Dashboard thresholds: warning below ${snapshot.capacity_thresholds.warning_free_percent}% free; critical below ${snapshot.capacity_thresholds.critical_free_percent}% free.`)),
    pressureRows.length ? table(['Level','Target','Pool','Metric','Remaining'], pressureRows, 'Target space and inode pressure') : null,
    disclosure('health-targets', `Storage & metadata observations · ${targets.length} targets`,
      muted('Capacity values are rounded by BeeGFS. Inode counts retain the CLI’s reported units. Failed or stale source checks keep their original observation timestamps in collection details.'),
      table(['Type','Target / node','Pool','Observed state','Free / total','Inodes free / total'], targetRows, 'BeeGFS storage and metadata target observations')));
}

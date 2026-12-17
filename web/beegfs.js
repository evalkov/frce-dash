// Pool capacity is shared, quota measurements follow owners, and a folder
// map covers a path. Never distribute one reading across the other two.
import {hasService} from './scope.js';
import {el,bytes,count,percent,fresh,badge,empty,muted,table,disclosure,observedTime} from './ui.js';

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

function quotaDetails(quota) {
  if (!quota) return 'No successful quota reading';
  const byteLimit = quota.limit_kind === 'finite' ? bytes(quota.hard_bytes) : quota.limit_kind ?? 'unknown';
  const chunkLimit = quota.chunk_limit_kind === 'finite' ? count(quota.hard_chunks) : quota.chunk_limit_kind ?? 'unknown';
  return el('div', {}, el('p', {}, `Byte limit ${byteLimit} · Chunk limit ${chunkLimit}`),
    el('p', {}, `${count(quota.used_chunks)} chunks owned${quota.chunk_headroom != null ? ` · ${count(quota.chunk_headroom)} chunk headroom` : ''}`),
    quota.over_limit || quota.over_chunk_limit ? badge('Reported limit exceeded', 'critical') : null);
}

function poolGauge(pool,labels) {
  const raw=pool.usable_free_bytes==null;
  const available=pool.free_bytes, total=pool.total_bytes;
  const ratio=percent(available,total);
  const readable=ratio!=null && pool.complete;
  const label=['Pool '+pool.id,labels?.[pool.id] || pool.name].filter(Boolean).join(' · ');
  const free=poolCapacityLabel(pool);
  const scope=raw ? 'Raw target capacity' : 'Shared capacity';
  const freeLabel=readable ? ratio.toFixed(1)+'%' : '—';
  const tone=raw ? 'raw' : ['warning','critical'].includes(pool.pressure) ? pool.pressure : 'normal';
  const noTargets=pool.state==='empty';
  const coverage=count(pool.reported_count)+' of '+count(pool.expected_count)+' targets reported';
  const arc=readable ? 'conic-gradient(var(--bee-arc) '+ratio+'%, var(--bee-track) 0)' : 'none';
  const description=[label,scope,readable ? freeLabel+' free' : 'Free space unknown',coverage].join(' · ');
  return el('div',{class:'bee-pool',title:coverage},
    el('div',{class:'bee-gauge '+tone,role:'img','aria-label':description,style:{backgroundImage:arc}},
      el('span',{},el('strong',{},freeLabel),readable && (raw ? 'raw free' : 'free'))),
    el('div',{class:'bee-pool-reading'},
      el('h3',{},label),
      readable ? el('p',{class:'bee-free'},el('strong',{},'≈ '+bytes(available)),' '+free) :
        el('p',{class:'bee-free'},noTargets ? 'No targets' : 'Capacity unknown'),
      readable && muted(bytes(pool.used_bytes)+' used · '+bytes(total)+' total'),
      !pool.complete && badge('Incomplete coverage · '+coverage,'warning'),
      raw && !noTargets && el('span',{class:'warning-text block'},'Usable capacity unknown',
        pool.capacity_scope?.includes('mirroring') ? ' · '+pool.capacity_scope.split('; ').pop() : ''),
      ['warning','critical'].includes(pool.pressure) && badge('Low free space',pool.pressure)));
}

export const ACCOUNT_LIMIT=6;
export function rankedAccounts(usage) {
  return [...usage.rows].sort((a,b)=>Number(BigInt(b.used_bytes)-BigInt(a.used_bytes)));
}

function quotaSummary(snapshot) {
  const {own}=poolSummary(snapshot);
  const quotas=snapshot.sections.quotas;
  const pools=quotas.data?.pools || {};
  const group=!snapshot.personal_only && pools['1']?.lab;
  const usage=quotas.data?.usage_1;
  // The two checks can finish seconds apart. Suppress only the duplicate
  // display value. Quota details and limits keep their own measurements.
  const personal=bytes(own?.used_bytes);
  const listed=own?.used_bytes!=null && usage?.used_bytes!=null && !snapshot.preferences?.hidden?.includes('usage') &&
    rankedAccounts(usage).slice(0,ACCOUNT_LIMIT).some(row=>
      row.name===snapshot.account && row.id===own.id && bytes(row.used_bytes)===personal);
  const quotaRows=Object.entries(pools).flatMap(([id,scopes])=>Object.entries(scopes).filter(([scope])=>
    scope==='you' || (scope==='lab' && !snapshot.personal_only) || (scope==='service' && hasService(snapshot))).map(([scope,quota])=>[
    el('span',{},'Pool '+id+' · '+(scope==='you' ? 'You' : scope==='lab' ? 'Lab group' : 'CryoSPARC'),
      quota?.name ? el('small',{class:'block mono'},quota.name) : null),
    bytes(quota?.used_bytes),quotaDetails(quota)]));
  const exceeded=q=>q?.over_limit || q?.over_chunk_limit;
  return el('details',{id:'quota-detail',class:'bee-quotas'},
    el('summary',{id:'quota-detail-summary'},
      el('span',{class:'personal-storage'},
        listed ? el('span',{title:snapshot.account},'Your Pool 1 quota') :
          el('span',{title:snapshot.account},'You on Pool 1 ',el('strong',{},personal)),
        exceeded(own) && badge('Over quota','critical'),
        el('span',{},quotaLabel(own),own?.limit_kind==='finite' ? ' · '+bytes(own.hard_bytes)+' limit' : ''),
        own?.chunk_limit_kind==='finite' && el('span',{},count(own.chunk_headroom)+' chunks remaining'),
        group && el('span',{class:'bee-group',title:'The lab group overlaps individual accounts.'},
          'Lab group ',el('strong',{},bytes(group.used_bytes)),exceeded(group) && badge('Over quota','critical')),
        hasService(snapshot) && exceeded(pools['1']?.service) && badge('CryoSPARC over quota','critical'),
        el('span',{class:'source-stamp'},observedTime(quotas.data?.checks?.users_1?.last_success_at,{id:'quota-observed'}),
          el('span',{id:'quota-age-qualifier'},fresh(quotas) ? '' : ' · incomplete or cached check'))),
      el('span',{class:'bee-more'},'All quotas')),
    el('div',{class:'bee-expanded'},
      quotaRows.length ? table(['Scope','Used','Reported limits'],quotaRows,'BeeGFS byte and chunk quotas') : muted('No quota readings available.'),
      muted((snapshot.personal_only ? '' : 'Account and group totals overlap. ')+
        'Free space is shared. Actual writes also depend on group and project limits. One file can use several chunks.')));
}

export function renderPool(snapshot) {
  const section=snapshot.sections.beegfs;
  const pools=section.data?.pools || [];
  return el('div',{},
    pools.length ? el('div',{class:'bee-capacity',role:'group','aria-label':'Capacity shared by all users'},
      pools.map(p=>poolGauge(p,snapshot.pool_labels))) :
      empty(section.refreshing ? 'Checking shared capacity…' : 'Shared capacity unavailable.'),
    quotaSummary(snapshot));
}

function targetLabel(t) {
  const free=value=>value==null ? 'unknown' : value.toFixed(1)+'% free';
  return 'Target '+t.id+' · Node '+t.node_id+' · '+t.reachability+' / '+t.consistency+
    ' · Space '+free(t.free_percent)+' · Inodes '+free(t.inode_free_percent);
}

// One tab stop per pool, with the least free target selected initially.
// The complete table remains available for copying and assistive technology.
function targetStrip(name,key,targets,pressure) {
  const rows=[...targets].sort((a,b)=>a.id-b.id);
  const first=rows.reduce((min,t,i)=>(t.free_percent ?? Infinity)<(rows[min].free_percent ?? Infinity) ? i : min,0);
  const reading=el('p',{class:'bee-target-reading'});
  const controls=el('div',{class:'bee-strip',role:'toolbar','aria-label':name+' targets, use left and right arrows'});
  let selected=first;
  const buttons=rows.map((t,index)=>{
    const failed=t.reachability!=='Online' || t.consistency!=='Good';
    const severity=failed ? 'critical' : pressure.get(t.kind+'-'+t.id) ||
      (t.free_percent==null || t.inode_free_percent==null ? 'unknown' : 'normal');
    const label=targetLabel(t);
    const button=el('button',{type:'button',id:'bee-target-'+key+'-'+t.id,class:'bee-target '+severity,
      tabIndex:-1,title:label,'aria-label':label,'aria-pressed':'false'},
      el('span',{'aria-hidden':'true',style:{height:(t.free_percent ?? 0)+'%'}}));
    button.addEventListener('pointerenter',()=>inspect(index));
    button.addEventListener('pointerleave',()=>inspect(selected));
    button.addEventListener('focus',()=>select(index));
    button.addEventListener('click',()=>select(index));
    button.addEventListener('keydown',event=>{
      const next={ArrowRight:index+1,ArrowLeft:index-1,Home:0,End:rows.length-1}[event.key];
      if(!Number.isInteger(next)) return;
      event.preventDefault();
      buttons[(next+rows.length)%rows.length].focus();
    });
    controls.append(button);
    return button;
  });
  function inspect(index) {
    reading.textContent=targetLabel(rows[index]);
  }
  function select(index) {
    buttons[selected].tabIndex=-1;
    buttons[selected].setAttribute('aria-pressed','false');
    selected=index;
    buttons[index].tabIndex=0;
    buttons[index].setAttribute('aria-pressed','true');
    inspect(index);
  }
  select(first);
  return el('div',{class:'bee-strip-group'},el('strong',{},name+' · '+count(rows.length)),controls,reading);
}

function targetMap(data,limits) {
  const groups=new Map(), pressure=new Map();
  for(const p of data.pressure) {
    const key=p.kind.toLowerCase()+'-'+p.target_id;
    if(pressure.get(key)!=='critical') pressure.set(key,p.level);
  }
  for(const t of [...data.targets,...data.metadata]) {
    const key=t.pool_id ?? 'metadata';
    if(!groups.has(key)) groups.set(key,[]);
    groups.get(key).push({...t,kind:key==='metadata'?'metadata':'storage'});
  }
  const strips=[...groups].sort(([a],[b])=>Number(a)-Number(b)).map(([key,rows])=>
    targetStrip(key==='metadata' ? 'Metadata' : 'Pool '+key,key,rows,pressure));
  return el('div',{class:'bee-target-map'},
    el('h3',{},'Free space by target'),
    muted('Each bar is one target. The target with the least free space is selected first. Choose a bar or use the arrow keys.'),
    muted('Space and inode alerts · Warning below '+limits.warning_free_percent+'% · Critical below '+limits.critical_free_percent+'%'),
    strips.length ? strips : muted('No storage or metadata readings available.'));
}

function healthItem(label,value,ok) {
  return el('span',{class:'health-tile '+(ok?'ok':'unknown')},
    el('span',{'aria-hidden':'true',class:'bee-check'},ok ? '✓' : '?'),
    el('span',{},label),el('strong',{},value));
}

export function renderHealth(snapshot) {
  const section=snapshot.sections.beegfs, data=section.data;
  if(!data) return empty(section.refreshing ? 'Checking BeeGFS targets and client mount…' : 'BeeGFS health has not been established.');
  const presentation=healthPresentation(section);
  const managementUp=data.management?.filter(n=>n.reachable).length;
  const expectedStorage=data.checks?.pools?.last_success_at ? data.pools.reduce((sum,p)=>sum+p.expected_count,0) : null;
  const mountOk=data.mount?.state==='ok' && data.mount.filesystem_type==='beegfs' && data.mount.readable && data.mount.searchable;
  const ratio=(name,ok,total)=>healthItem(name,count(ok)+' / '+count(total),total>0 && ok===total);
  const exceptions=data.faults.map(f=>el('li',{},f.kind+(f.target_id?' target '+f.target_id:'')+
    (f.node_id?' · node '+f.node_id:'')+' · '+f.message));
  const alerts=data.pressure.map(p=>[badge(p.level,p.level),p.kind+' '+p.target_id,p.pool_id ?? 'Metadata',p.metric,
    p.free_percent.toFixed(1)+'% free']);
  const targets=[...data.targets.map(t=>({...t,kind:'Storage'})),...data.metadata.map(t=>({...t,kind:'Metadata'}))]
    .sort((a,b)=>Number(b.reachability!=='Online' || b.consistency!=='Good')-Number(a.reachability!=='Online' || a.consistency!=='Good') ||
      (a.free_percent ?? -1)-(b.free_percent ?? -1));
  const summary=el('summary',{id:'health-targets-summary'},
    el('span',{class:'health-intro'},el('span',{id:'beegfs-health-status',class:'badge '+presentation.tone},presentation.label),
      alerts.length ? badge(alerts.length+' capacity alert'+(alerts.length===1?'':'s'),
        data.pressure.some(p=>p.level==='critical') ? 'critical' : 'warning') : null),
    el('span',{class:'health-grid'},
      ratio('Storage',data.storage_online_good,expectedStorage),
      ratio('Metadata',data.metadata_online_good,data.expected_metadata_count),
      ratio('Management',managementUp,data.management?.length),
      healthItem('Client',mountOk ? 'Readable' : 'Unverified',mountOk)),
    el('span',{class:'bee-more'},'Target map'));
  const expanded=el('div',{class:'bee-expanded'},
    muted('Healthy targets are online and consistent. Storage counts use expected targets and metadata counts use registered nodes.'),
    targetMap(data,snapshot.capacity_thresholds));
  const details=el('details',{id:'health-targets'},summary,expanded);
  // Avoid building hundreds of table rows on each routine status refresh.
  const rows=disclosure('bee-target-list','All target readings · '+count(targets.length),
    muted('BeeGFS rounds capacities. Inodes use the reported units. See collection details for timestamps.'));
  rows.addEventListener('toggle',()=>{
    if(!rows.open || rows.querySelector('table')) return;
    rows.lastElementChild.append(table(['Type','Target / node','Pool','Observed state','Free / total','Free','Inodes free / total'],
      targets.map(t=>[t.kind,el('span',{class:'mono'},t.id+' / '+t.node_id),t.pool_id ?? '—',
        t.reachability+' / '+t.consistency,bytes(t.free_bytes)+' / '+bytes(t.total_bytes),
        t.free_percent==null ? 'Unknown' : t.free_percent.toFixed(1)+'%',
        t.inodes_free_reported+' / '+t.inodes_total_reported+(t.inode_free_percent==null?'':' ('+t.inode_free_percent+'% free)')]),
      'BeeGFS storage and metadata target observations'));
  });
  expanded.append(rows);
  return el('div',{},details,exceptions.length ? el('ul',{class:'fault-list'},exceptions) : null,
    alerts.length ? table(['Level','Target','Pool','Metric','Remaining'],alerts,'Target space and inode pressure') : null);
}

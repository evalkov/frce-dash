import {el,count,disclosure,muted} from './ui.js';
import {labRoot,profileKey} from './scope.js';
import {amount,inventoryChart,quantity,share} from './inventory_chart.js';
import {renderPool1Folders} from './storage.js';
import {firstMap,syncPoolScan} from './pool_scan.js';

const byId=id=>document.getElementById(id);
const button=(text,onclick,props={})=>el('button',{type:'button',onclick,...props},text);
const poolButton=pool=>byId(pool==='1'?'pool1-inventory':'inventory-pool-all');
const poolLabel=pool=>pool==='1'?'Pool 1':'All pools';
let current='', load, controller, debounce, latest, selectPool, activePool, savedView;

function snapshotDate(value) {
  return new Date(value).toLocaleString([],{month:'short',day:'numeric',year:'numeric',
    hour:'numeric',minute:'2-digit',timeZoneName:'short'});
}

function updateHeading(pool,data) {
  activePool=pool;
  syncPoolScan(latest,pool);
  byId('inventory-metrics').hidden=!data;
  for(const key of ['all','1']) {
    const control=poolButton(key);
    const item=key===pool ? data?.tree : data?.alternate;
    const finished=key===pool ? data?.snapshot.finished : item?.finished;
    control.setAttribute('aria-pressed',String(key===pool));
    control.querySelector('span').textContent=item ? item.exact===false ? '—' : amount(item,data.metric) : '';
    control.title=item?.exact===false ? 'No reading for this folder. Show the nearest parent.' :
      finished ? poolLabel(key)+' · '+snapshotDate(finished) : poolLabel(key);
  }
}

function openCoverage() {
  const details=byId('inventory-details');
  details.open=true;
  details.querySelector('summary').focus({preventScroll:true});
  details.scrollIntoView({block:'nearest'});
}

function header(data,navigate,back) {
  const {snapshot,trail,tree}=data;
  const crumbs=el('nav',{class:'scan-crumbs','aria-label':'Snapshot folder path'});
  const path=[snapshot.root,...trail.slice(1).map(row=>row.name)].join('/');
  for(const [index,row] of trail.entries()) {
    if(index) crumbs.append(el('span',{'aria-hidden':'true'},'/'));
    const label=index ? row.name : snapshot.root;
    crumbs.append(row.id===tree.id ? el('strong',{'aria-current':'location'},label) :
      button(label,()=>navigate(row.id)));
  }
  const copy=button('Copy path',async()=>{
    try {await navigator.clipboard.writeText(path);copy.textContent='Copied';}
    catch {copy.textContent='Copy unavailable';}
  },{class:'scan-copy'});
  const summary=el('div',{class:'scan-totals'},el('strong',{},amount(tree,'size')),
    el('span',{},quantity(tree.files,'file')),
    el('span',{},quantity(tree.descendants+1,'folder')),
    tree.gaps>0 && button(quantity(tree.gaps,'gap'),openCoverage,{class:'scan-gaps'}));
  return el('div',{class:'scan-location'},el('div',{class:'scan-path'},
    back && button('← Results',back,{id:'inventory-back'}),crumbs,copy),summary);
}

function coverage(data,navigate) {
  const {snapshot:s}=data;
  const gapCount=s.unreadable+s.pending;
  const counts=`${count(s.big_total)} folders over 1 GiB · ${count(s.big_direct)} in direct files`;
  const scope=s.pool==='1' ?
    `Checked ${count(s.checked_files)} regular files in ${count(s.checked_dirs)} folders under ${s.root}. `+
    `BeeGFS reported ${s.target_count} targets in Pool 1. The map counts allocated space for files stored entirely on those targets. `+
    'It skips symlinks, empty files and other pools.' :
    `The snapshot covers all BeeGFS pools under ${s.root}. This scan did not record file placement.`;
  const unreadable=s.unreadable-(s.unverified || 0);
  const gaps=[unreadable && quantity(unreadable,'unreadable path'),
    s.unverified && quantity(s.unverified,'unverified placement'),
    s.pending && quantity(s.pending,'folder')+' left at the time limit'].filter(Boolean);
  return disclosure('inventory-details','Scan details · '+counts,
    muted(`Slurm job ${s.job} · ${s.partial ? 'Partial scan' : 'Scan finished'} · ${count(s.files)} files in ${count(s.folders)} folders. `+scope),
    muted('Each ring shows the next folder level. “Direct files” sit in the named folder. “Other” combines smaller folders. '+
      `Hard links count once per link (${s.linked_gib.toLocaleString()} GiB in linked files). The newest file date tells you when a file was last modified.`),
    gapCount ? [muted(gaps.join(' · ')+'. Totals for these top-level folders may be low.'),
      el('ul',{class:'scan-gap-list'},s.gaps.map(g=>el('li',{},
        g.id ? button(g.name,()=>navigate(g.id)) : g.name,
        ' · '+count(g.count)+(g.id ? '' : ' · unavailable'))))] : muted('No gaps reported.'));
}

function leafSummary({tree,trail,metric},navigate) {
  const stat=(label,value)=>el('div',{},el('dt',{},label),el('dd',{},value));
  const parents=trail.slice(0,-1).reverse();
  return el('section',{class:'scan-leaf'},
    el('h3',{},tree.name),
    el('dl',{},stat('Direct files',count(tree.own_files)),stat('Newest file',tree.newest || 'Unknown')),
    muted(tree.gaps ? 'The scan could not verify every entry here.' :
      tree.files ? 'All recorded files are directly in this folder.' : 'No files were recorded for this selection.'),
    parents.length>0 && el('h4',{},metric==='files'?'Share of each folder’s files':'Share of each folder’s space'),
    parents.map(parent=>button([
      el('span',{},parent.name),el('strong',{},share(tree[metric],parent[metric])),
      el('span',{class:'scan-track','aria-hidden':'true'},el('span',{style:{
        width:(Number(parent[metric]) ? Number(tree[metric])/Number(parent[metric])*100 : 0)+'%'}}))
    ],()=>navigate(parent.id),{class:'scan-ancestor'})));
}

function folderRow(row,data,chart,navigate) {
  const {direct,metric,tree}=data;
  const node=direct ? {size:row.own,files:row.own_files} : row;
  const ratio=share(node[metric],tree[metric]);
  const selected=row.id===tree.id;
  const branch=selected && !direct ? null : chart.items.get(row.branch || 'own') || chart.items.get('other');
  const position=row.relative.lastIndexOf('/');
  const folder=selected ? (direct ? 'Files here' : 'This folder') : row.name;
  const prefix=position<0 ? '' : row.relative.slice(0,position+1);
  const extra=metric==='size' ? quantity(node.files,'file') : amount(node,'size');
  const note=[extra,row.newest?.replaceAll('-','‑'),row.gaps ? quantity(row.gaps,'gap') : null].filter(Boolean).join(' · ');
  const value=amount(node,metric);
  const title=(row.relative || tree.name)+' · '+value+(metric==='files'?' files':'')+' · '+note+' · '+ratio;
  const barWidth=Number(tree[metric]) ? Number(node[metric])/Number(tree[metric])*100 : 0;
  const line=button([
    el('span',{class:'scan-row-name'},prefix && el('small',{class:'scan-prefix'},prefix),
      el('strong',{},folder),el('small',{class:'scan-row-note'},note)),
    el('span',{class:'scan-row-share'},el('span',{class:'scan-track','aria-hidden':'true'},
      el('span',{style:{width:barWidth+'%'}})),ratio),
    el('strong',{class:'scan-row-value'},value)
  ],()=>navigate(row.id,undefined,true),{class:'scan-row',title,'data-scan-row':String(row.branch || 'own'),
    'data-id':String(row.id),'aria-label':title});
  line.style.setProperty('--slice',branch?.color || 'var(--scan-other)');
  const show=()=>branch ? chart.highlight(branch,{...node,name:folder,newest:row.newest,gaps:row.gaps},row.relative || folder) :
    chart.highlight();
  line.addEventListener('pointerenter',show);
  line.addEventListener('focus',show);
  line.addEventListener('pointerleave',()=>chart.highlight());
  line.addEventListener('blur',()=>chart.highlight());
  return line;
}

function rankings(data,chart,navigate,update,other) {
  const {rows,metric,direct,large,search,total,offset,limit,tree}=data;
  const active=search && !direct ? 'all' : data.mode;
  const mode=el('div',{class:'scan-modes',role:'group','aria-label':'Folder ranking'},
    [['children','Subfolders'],['all','All levels'],['direct','Direct files']].map(([key,label])=>
      button(label,()=>update({mode:key,offset:0,q:key==='children'?'':search},'inventory-'+key),
        {id:'inventory-'+key,'aria-pressed':String(key===active)})));
  const filter=el('input',{type:'search',id:'inventory-search',value:search,placeholder:'Find a folder…',
    maxLength:128,'aria-label':'Find a folder by name at any level below this path',
    oninput:()=>{
      clearTimeout(debounce);
      controller?.abort();
      debounce=setTimeout(()=>update({q:filter.value,offset:0},'inventory-search'),280);
    },onkeydown:e=>{
      if(e.key==='Enter') {clearTimeout(debounce);update({q:filter.value,offset:0},'inventory-search');}
    }});
  const threshold=el('label',{class:'scan-check'},el('input',{type:'checkbox',id:'inventory-large',checked:large,
    onchange:e=>update({large:e.target.checked?'1':'0',offset:0},'inventory-large')}),'Over 1 GiB');
  const list=el('div',{class:'scan-list',id:'inventory-list',tabIndex:0,role:'region','aria-label':'Ranked folders'},
    rows.map(row=>folderRow(row,data,chart,navigate)));
  if(!rows.length) {
    list.append(el('div',{class:'scan-empty'},el('h3',{},large || search ? 'No matching folders' :
      direct ? 'No direct usage found' : 'No readable subfolders'),
      large || search ? button('Clear filters',()=>update({large:'0',q:'',offset:0},'inventory-search')) :
        muted(`${amount({size:tree.own},'size')} in ${count(tree.own_files)} files directly in this folder.`)));
  }
  const pages=el('div',{class:'scan-pages'},
    button('Previous',()=>update({offset:Math.max(0,offset-limit)},'inventory-list'),{disabled:!offset}),
    el('span',{role:'status'},total ? `${count(offset+1)}–${count(offset+rows.length)} of ${count(total)}` : '0 folders'),
    button('Next',()=>update({offset:offset+limit},'inventory-list'),{disabled:offset+limit>=total}));
  const explanation=direct ? 'Ranked across all levels by files stored directly in each folder.' :
    active==='all' ? 'Includes nested folders. A parent’s size includes its children.' :
    other ? 'Smaller folders grouped in the selected slice.' :
      `Includes subfolders · ${amount({size:tree.own},'size')} in ${quantity(tree.own_files,'direct file')} here`;
  return el('div',{class:'scan-ranking'},
    el('div',{class:'scan-tools'},mode,filter,threshold),
    el('p',{class:'scan-explain'},explanation),
    el('div',{class:'scan-columns','aria-hidden':'true'},el('span',{},'Folder · newest file'),
      el('span',{},'Share of selection'),el('span',{},metric==='files'?'Files':'Space')),
    list,pages);
}

function paletteFor(data,palettes) {
  const path=data.trail.map(row=>row.name).join('/');
  if(!palettes.has(path)) palettes.set(path,new Map());
  return palettes.get(path);
}

function explorer(versions,root,initial,restore,palettes) {
  const content=byId('inventory-content'), notice=byId('inventory-notice');
  const reset={id:1,mode:'children',q:'',large:'0',offset:0};
  let state=restore?.state || {...reset,pool:initial,version:versions[initial],metric:'size'};
  let results=restore?.results, alternate, requested=state;
  function navigate(id,other,fromRow=false) {
    if(fromRow && (state.mode!=='children' || state.q || state.large==='1' || state.offset)) {
      results={state,scroll:byId('inventory-list').scrollTop};
    }
    return update({id,mode:'children',offset:other ?? 0,q:'',large:'0'},
      other==null?'inventory-path':'inventory-list',other!=null);
  }
  async function back() {
    if(!results) return;
    const previous=results;
    results=null;
    await update(previous.state,'inventory-list');
    const list=byId('inventory-list');
    if(list) list.scrollTop=previous.scroll;
  }

  async function update(change={},focus,other=false,message='') {
    clearTimeout(debounce);
    controller?.abort();
    controller=new AbortController();
    const {signal}=controller;
    // Until a pool switch renders, any click on the old chart refers to
    // the currently visible IDs, never the in-flight snapshot's IDs.
    const next={...(state.pool===requested.pool ? requested : state),...change};
    if(change.q===undefined && byId('inventory-search')) next.q=byId('inventory-search').value;
    requested=next;
    notice.replaceChildren();
    if(!next.version) {
      alternate=results=null;
      state=next;
      byId('inventory-stamp').textContent='No saved Pool 1 snapshot';
      updateHeading(next.pool);
      content.replaceChildren(firstMap());
      content.setAttribute('aria-busy','false');
      content.classList.remove('is-reading');
      return;
    }
    content.setAttribute('aria-busy','true');
    const slow=setTimeout(()=>{
      if(signal.aborted) return;
      if(content.childElementCount) content.classList.add('is-reading');
      else byId('inventory-stamp').textContent='Reading the saved scan…';
    },180);
    try {
      const response=await fetch('/api/inventory?'+new URLSearchParams(next),
        {cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
      if(!response.ok) throw new Error();
      const data=await response.json();
      if(signal.aborted) return;
      if(!data || data.snapshot.root!==root || data.snapshot.pool!==next.pool) throw new Error();
      if(next.pool!==state.pool) results=null;
      alternate=data.alternate;
      const chart=inventoryChart(data,navigate,paletteFor(data,palettes));
      const section=header(data,navigate,results && back);
      section.id='inventory-path';
      section.tabIndex=-1;
      const leaf=!data.tree.descendants;
      const body=el('div',{class:leaf ? 'scan-body scan-terminal' : 'scan-body'},chart.figure,
        leaf ? leafSummary(data,navigate) : rankings(data,chart,navigate,update,other));
      if(!leaf) body.prepend(button('Skip chart and go to folders',()=>byId('inventory-children').focus(),
        {class:'skip-link scan-skip'}));
      const details=coverage(data,navigate);
      details.open=Boolean(byId('inventory-details')?.open && data.tree.id===state.id && next.pool===state.pool);
      const search=byId('inventory-search');
      const cursor=search?.selectionStart;
      if(focus==='inventory-search' && document.activeElement!==search) focus=null;
      state=requested={...next,offset:data.offset};
      savedView={state,results,palettes,root,profile:profileKey(latest)};
      const {snapshot}=data;
      updateHeading(next.pool,data);
      byId('inventory-stamp').textContent=(snapshot.partial?'Partial snapshot':'Snapshot')+' · '+snapshotDate(snapshot.finished);
      for(const key of ['size','files']) byId('inventory-'+key).setAttribute('aria-pressed',String(state.metric===key));
      notice.textContent=message;
      content.replaceChildren(section,body,details);
      if(focus) {
        byId(focus).focus({preventScroll:true});
        if(focus==='inventory-search' && cursor!=null) byId(focus).setSelectionRange(cursor,cursor);
        if(focus==='inventory-list') byId(focus).scrollIntoView({block:'nearest'});
        if(focus==='inventory-path' && section.getBoundingClientRect().top<0)
          byId('inventory-panel').scrollIntoView({block:'start'});
      }
      return true;
    } catch {
      if(!signal.aborted) {
        requested=state;
        if(!content.childElementCount) byId('inventory-stamp').textContent='Snapshot unavailable';
        notice.replaceChildren('Could not read the '+poolLabel(next.pool)+' snapshot. ',
          button('Retry',()=>update(next,focus,other,message)));
      }
    } finally {
      clearTimeout(slow);
      if(!signal.aborted) {
        content.setAttribute('aria-busy','false');
        content.classList.remove('is-reading');
      }
    }
  }
  selectPool=(pool,id)=>{
    if(poolButton(pool).hidden) return;
    const match=alternate?.pool===pool && alternate.version===versions[pool] ? alternate : null;
    const same=pool===state.pool;
    const target=id ?? (same ? state.id : match?.id ?? 1);
    const fallback=id==null && !same && match?.exact===false;
    const folder=byId('inventory-path')?.querySelector('[aria-current]')?.textContent || 'This folder';
    const message=fallback ? folder+' has no reading in '+poolLabel(pool)+'. Showing its nearest recorded parent.' : '';
    const selection=id==null && (same || match?.exact) ?
      {mode:state.mode,large:state.large,q:byId('inventory-search')?.value ?? state.q} : {};
    if(id!=null) results=null;
    return update({...reset,...selection,pool,version:versions[pool],id:target,metric:id==null ? state.metric : 'size'},
      id!=null?'inventory-path':undefined,false,message);
  };
  for(const key of ['all','1']) poolButton(key).onclick=()=>{
    history.replaceState(history.state,'',key==='1'?'#pool1-inventory':'#inventory-panel');
    selectPool(key);
  };
  for(const metric of ['size','files']) byId('inventory-'+metric).onclick=()=>update({metric,offset:0});
  return update().then(()=>{
    if(restore && byId('inventory-list')) byId('inventory-list').scrollTop=restore.scroll;
  });
}

window.addEventListener('hashchange',()=>{
  if(location.hash==='#pool1-inventory' || location.hash==='#inventory-panel') {
    const pool=location.hash==='#pool1-inventory' || !latest?.inventory_version ? '1' : 'all';
    if(pool!==activePool) selectPool?.(pool);
    if(!byId('inventory-panel').hidden) byId('inventory-panel').scrollIntoView();
  }
});

async function loadSummary(key,root,version,palettes) {
  if(!version) return renderPool1Folders(null);
  try {
    const response=await fetch('/api/inventory?'+new URLSearchParams({pool:'1',version}),{cache:'no-store'});
    if(!response.ok) throw new Error();
    const data=await response.json();
    if(current!==key) return;
    if(data?.snapshot.pool!=='1' || data.snapshot.root!==root) throw new Error();
    renderPool1Folders(data,async (id,showGaps=false)=>{
      if(current!==key) return;
      if(location.hash!=='#pool1-inventory') history.pushState(history.state,'','#pool1-inventory');
      byId('inventory-panel').hidden=false;
      byId('inventory-panel').scrollIntoView();
      const opened=await selectPool('1',id);
      if(opened && current===key && showGaps) openCoverage();
    },{palette:paletteFor(data,palettes)});
  } catch {
    if(current===key) renderPool1Folders(null,null,{unavailable:true});
  }
}

export function syncInventory(status) {
  latest=status;
  const root=labRoot(status);
  const versions={all:status.inventory_version,'1':status.pool1_inventory_version};
  const available=Boolean(root && (versions.all || versions['1'] || status.pool1_scan));
  const key=JSON.stringify([profileKey(status),root,versions,available]);
  if(current===key) {
    syncPoolScan(status,activePool);
    return load;
  }
  current=key;
  controller?.abort();
  clearTimeout(debounce);
  selectPool=null;
  // Importing a second map should leave an open folder in the unchanged map
  // intact. A new version of this map must start with its own root ID.
  const previous=savedView;
  const scroll=byId('inventory-list')?.scrollTop || 0;
  savedView=null;
  for(const id of ['inventory-content','inventory-notice','inventory-stamp']) byId(id).replaceChildren();
  const enabled=available && !status.preferences?.hidden?.includes('inventory');
  byId('inventory-link').hidden=!enabled;
  byId('inventory-panel').hidden=!available || (!enabled && !['#inventory-panel','#pool1-inventory'].includes(location.hash));
  if(!available) return load=null;
  poolButton('all').hidden=!versions.all;
  poolButton('1').hidden=!versions['1'] && !status.pool1_scan;
  const preferOne=location.hash==='#pool1-inventory' || (location.hash!=='#inventory-panel' && activePool==='1');
  activePool=!versions.all || (preferOne && !poolButton('1').hidden) ? '1' : 'all';
  const restore=previous?.root===root && previous.profile===profileKey(status) &&
    previous.state.pool===activePool && previous.state.version===versions[activePool] ? {...previous,scroll} : null;
  updateHeading(activePool);
  const palettes=restore?.palettes || new Map();
  load=Promise.all([explorer(versions,root,activePool,restore,palettes),
    status.pool1_scan && loadSummary(key,root,versions['1'],palettes)]);
  return load;
}

import {el,count,disclosure,muted} from './ui.js';
import {labRoot,profileKey} from './scope.js';
import {amount,inventoryChart,share} from './inventory_chart.js';

const byId=id=>document.getElementById(id);
const button=(text,onclick,props={})=>el('button',{type:'button',onclick,...props},text);
let current='', load, controller, debounce;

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
    el('span',{},count(tree.files)+(tree.files===1?' file':' files')),
    el('span',{},tree.descendants ? count(tree.descendants+1)+' folders' : '1 folder'),
    tree.gaps>0 && button(count(tree.gaps)+' '+(tree.gaps===1?'gap':'gaps'),()=>{
      const details=byId('inventory-details');
      details.open=true;
      details.querySelector('summary').focus();
      details.scrollIntoView({block:'nearest'});
    },{class:'scan-gaps'}));
  return el('div',{class:'scan-location'},el('div',{class:'scan-path'},
    back && button('← Results',back,{id:'inventory-back'}),crumbs,copy),summary);
}

function coverage(data,navigate) {
  const {snapshot:s}=data;
  const gapCount=s.unreadable+s.pending;
  const counts=`${count(s.big_total)} folders over 1 GiB · ${count(s.big_direct)} in direct files`;
  return disclosure('inventory-details','Scan details · '+counts,
    muted(`Slurm job ${s.job} · ${s.partial ? 'Partial scan' : 'Scan finished'} · ${count(s.files)} files in ${count(s.folders)} folders. The snapshot covers all BeeGFS pools under ${s.root}. It cannot identify the pool holding a particular file.`),
    muted(`Each ring shows the next folder level. Direct files sit in the named folder. Other groups smaller folders. `+
      `Hard links count once per link (${s.linked_gib.toLocaleString()} GiB in linked files). The newest file date tells you when a file was last modified.`),
    gapCount ? [muted(`${count(s.unreadable)} unreadable paths`+(s.pending ? ` · ${count(s.pending)} folders left at the time limit` : '')+
      '. The totals for these top-level folders can be too low.'),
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
    muted(tree.gaps ? 'The scan could not read every entry here.' : 'All recorded files are directly in this folder.'),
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
  const extra=metric==='size' ? count(node.files)+' files' : amount(node,'size');
  const note=[extra,row.newest?.replaceAll('-','‑'),row.gaps ? count(row.gaps)+' gaps' : null].filter(Boolean).join(' · ');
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
      `Includes subfolders · ${amount({size:tree.own},'size')} in ${count(tree.own_files)} direct files here`;
  return el('div',{class:'scan-ranking'},
    el('div',{class:'scan-tools'},mode,filter,threshold),
    el('p',{class:'scan-explain'},explanation),
    el('div',{class:'scan-columns','aria-hidden':'true'},el('span',{},'Folder · newest file'),
      el('span',{},'Share of selection'),el('span',{},metric==='files'?'Files':'Space')),
    list,pages);
}

function explorer(version,root) {
  const palette=new Map();
  const content=byId('inventory-content'), notice=byId('inventory-notice');
  let state={version,id:1,metric:'size',mode:'children',q:'',large:'0',offset:0};
  let results, requested=state;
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

  async function update(change={},focus,other=false) {
    clearTimeout(debounce);
    controller?.abort();
    controller=new AbortController();
    const {signal}=controller;
    const next={...requested,...change};
    if(change.q===undefined && byId('inventory-search')) next.q=byId('inventory-search').value;
    requested=next;
    notice.replaceChildren();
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
      if(!data || data.snapshot.root!==root) throw new Error();
      const chart=inventoryChart(data,navigate,palette);
      const section=header(data,navigate,results && back);
      section.id='inventory-path';
      section.tabIndex=-1;
      const leaf=!data.tree.descendants;
      const body=el('div',{class:leaf ? 'scan-body scan-terminal' : 'scan-body'},chart.figure,
        leaf ? leafSummary(data,navigate) : rankings(data,chart,navigate,update,other));
      if(!leaf) body.prepend(button('Skip chart and go to folders',()=>byId('inventory-children').focus(),
        {class:'skip-link scan-skip'}));
      const details=coverage(data,navigate);
      details.open=Boolean(byId('inventory-details')?.open && data.tree.id===state.id);
      const search=byId('inventory-search');
      const cursor=search?.selectionStart;
      if(focus==='inventory-search' && document.activeElement!==search) focus=null;
      state=requested={...next,offset:data.offset};
      const {snapshot}=data;
      const date=new Date(snapshot.finished).toLocaleString([],{month:'short',day:'numeric',year:'numeric',
        hour:'numeric',minute:'2-digit',timeZoneName:'short'});
      byId('inventory-stamp').textContent=(snapshot.partial?'Partial snapshot':'Snapshot')+' · '+date;
      for(const key of ['size','files']) byId('inventory-'+key).setAttribute('aria-pressed',String(state.metric===key));
      notice.textContent='';
      content.replaceChildren(section,body,details);
      if(focus) {
        byId(focus).focus({preventScroll:true});
        if(focus==='inventory-search' && cursor!=null) byId(focus).setSelectionRange(cursor,cursor);
        if(focus==='inventory-list') byId(focus).scrollIntoView({block:'nearest'});
        if(focus==='inventory-path' && section.getBoundingClientRect().top<0)
          byId('inventory-panel').scrollIntoView({block:'start'});
      }
    } catch {
      if(!signal.aborted) {
        requested=state;
        if(!content.childElementCount) byId('inventory-stamp').textContent='Snapshot unavailable';
        notice.replaceChildren('Could not read the local scan. ',button('Retry',()=>update(next,focus,other)));
      }
    } finally {
      clearTimeout(slow);
      if(!signal.aborted) {
        content.setAttribute('aria-busy','false');
        content.classList.remove('is-reading');
      }
    }
  }
  for(const metric of ['size','files']) byId('inventory-'+metric).onclick=()=>update({metric,offset:0});
  return update();
}

export function syncInventory(status) {
  const root=labRoot(status);
  const version=root && status.inventory_version;
  const key=JSON.stringify([profileKey(status),root,version]);
  if(current===key) return load;
  current=key;
  controller?.abort();
  clearTimeout(debounce);
  for(const id of ['inventory-content','inventory-notice','inventory-stamp']) byId(id).replaceChildren();
  const enabled=Boolean(version) && !status.preferences?.hidden?.includes('inventory');
  byId('inventory-link').hidden=!enabled;
  byId('inventory-jump').hidden=!enabled;
  byId('inventory-panel').hidden=!version || (!enabled && location.hash!=='#inventory-panel');
  load=version ? explorer(version,root) : null;
  return load;
}

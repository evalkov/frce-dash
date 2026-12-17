import {count,el,muted} from './ui.js';
import {quantity} from './inventory_chart.js';

const reasons={
  denied:['Permission denied','inaccessible path','The scan was denied access to these paths. Their contents are missing from the totals.'],
  unverified:['Unverified placement','file','The scan couldn’t confirm that these files were stored entirely on Pool 1. It left them out of the map.'],
  pending:['Time limit','folder','The scan reached its time limit before it could check these folders.'],
  other:['Other errors','other error','These entries could not be checked. Each path shows the error reported by the scan.']
};
const button=(label,onclick,props={})=>el('button',{type:'button',onclick,...props},label);

function gapRow({path,reason,kind},prefix) {
  const encoded=prefix && path.includes('/'+prefix);
  const copy=button(encoded ? 'Copy encoded' : 'Copy',async()=>{
    try {await navigator.clipboard.writeText(path);copy.textContent='Copied';}
    catch {copy.textContent='Select to copy';}
  },{class:'scan-gap-copy','aria-label':(encoded?'Copy encoded path ':'Copy path ')+path});
  return el('li',{},el('div',{},el('code',{},path),kind==='other' && el('small',{},reason)),copy);
}

function savePaths(paths,name) {
  // Preserve names that cannot be represented as one path per line.
  const multiline=paths.some(path=>/[\r\n]/.test(path));
  const data=multiline ? JSON.stringify(paths,null,2) : paths.join('\n')+'\n';
  const url=URL.createObjectURL(new Blob([data],{type:multiline?'application/json':'text/plain;charset=utf-8'}));
  el('a',{href:url,download:name+(multiline?'.json':'.txt')}).click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}

export function gapWarning({tree,snapshot,gap_counts:counts},version) {
  if(!tree.gaps) return null;
  const kinds=Object.keys(reasons).filter(key=>counts?.[key]);
  const title=kinds.map(key=>quantity(counts[key],reasons[key][1])+
    (key==='unverified'?' with unverified placement':key==='pending'?' skipped at the time limit':'')).join(' · ');
  const details=el('details',{id:'inventory-gaps'},
    el('summary',{id:'inventory-gaps-summary',class:'scan-gaps'},
      el('span',{'aria-hidden':'true',class:'scan-warning-icon'},'⚠︎'),
      title || quantity(tree.gaps,'scan gap')));
  if(!kinds.length) {
    details.append(muted('This older map saved only counts. Re-import job '+snapshot.job+
      ' to see the paths without running another scan.'));
    return details;
  }

  let page,controller,timer;
  const select=el('select',{id:'inventory-gap-kind','aria-label':'Filter paths by reason',
    onchange:()=>load(0)},kinds.map(key=>el('option',{value:key},reasons[key][0]+' ('+count(counts[key])+')')));
  const search=el('input',{type:'search',id:'inventory-gap-search',placeholder:'Search paths…',
    'aria-label':'Search paths in this list',maxLength:4096,oninput:()=>load(0,230),
    onkeydown:e=>{if(e.key==='Enter') load(0);}});
  const previous=button('Previous',()=>load(page.offset-page.limit),{'aria-label':'Previous paths',hidden:true});
  const next=button('Next',()=>load(page.offset+page.limit),{'aria-label':'Next paths',hidden:true});
  const status=el('span',{role:'status'});
  const download=button('Download paths',exportPaths,{id:'inventory-gap-download',disabled:true});
  const note=muted('');
  const list=el('ul',{id:'inventory-gap-list','aria-label':'Paths skipped in the selected folder'});
  const pages=el('div',{class:'scan-pages'},previous,status,next);
  const controls=el('div',{class:'scan-gap-tools'},kinds.length>1 && select,search,download,pages);
  details.append(el('div',{class:'scan-gap-content'},note,controls,list));

  async function read(offset,signal) {
    const {root,job,pool}=snapshot;
    const query=new URLSearchParams({mode:'gaps',pool,version,id:tree.id,kind:select.value,q:search.value,offset});
    const response=await fetch('/api/inventory?'+query,
      {cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])});
    if(!response.ok) throw new Error();
    const result=await response.json();
    if(!details.isConnected || result?.root!==root || result.job!==job || result.pool!==pool ||
        result.id!==tree.id || result.version!==version || signal.aborted) throw new Error();
    return result;
  }

  function load(offset,delay=0) {
    clearTimeout(timer);
    controller?.abort();
    controller=new AbortController();
    const {signal}=controller;
    note.textContent=reasons[select.value][2]+
      (snapshot.encoded_prefix ? ' Names marked [bytes] are percent-encoded in this list and in downloads.' : '');
    download.disabled=true;
    if(document.activeElement!==previous && document.activeElement!==next) previous.hidden=next.hidden=true;
    status.textContent='Loading paths…';
    list.replaceChildren();
    timer=setTimeout(async()=>{
      try {
        page=await read(offset,signal);
        const {rows,total,limit}=page;
        list.replaceChildren(...rows.map(row=>gapRow(row,snapshot.encoded_prefix)));
        list.scrollTop=0;
        previous.hidden=next.hidden=total<=limit;
        // Keep keyboard focus in the pager when reaching either end.
        const focus=document.activeElement;
        previous.disabled=!page.offset;
        next.disabled=page.offset+limit>=total;
        if(focus===next && next.disabled) previous.focus({preventScroll:true});
        if(focus===previous && previous.disabled) next.focus({preventScroll:true});
        download.disabled=!total;
        status.textContent=!total ? 'No matching paths' : total<=limit ? quantity(total,'path') :
          count(page.offset+1)+'–'+count(page.offset+rows.length)+' of '+count(total);
      } catch {
        if(!signal.aborted) {
          previous.hidden=next.hidden=true;
          status.replaceChildren('Couldn’t load paths. ',button('Retry',()=>load(offset)));
        }
      }
    },delay);
  }

  async function exportPaths() {
    const {signal}=controller;
    download.disabled=true;
    download.textContent='Preparing…';
    try {
      const paths=[];
      let batch=page.offset ? await read(0,signal) : page;
      while(true) {
        paths.push(...batch.rows.map(row=>row.path));
        if(paths.length>=batch.total) break;
        batch=await read(paths.length,signal);
      }
      savePaths(paths,'beegfs-'+snapshot.job+'-'+select.value);
    } catch {
      if(!signal.aborted) status.textContent='Download failed. Try again.';
    } finally {
      download.textContent='Download paths';
      if(!signal.aborted) download.disabled=false;
    }
  }

  details.addEventListener('toggle',()=>{
    if(details.open && !controller) load(0);
  });
  details.addEventListener('keydown',event=>{
    if(event.key==='Escape' && details.open && !(event.target===search && search.value)) {
      details.open=false;
      details.querySelector('summary').focus();
    }
  });
  return details;
}

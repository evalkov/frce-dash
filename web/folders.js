import {hasService,labName,labRoot,profileKey} from './scope.js';
import {el,bytes,count,dateTime,age,badge,muted,table,disclosure,observedTime,shortDate} from './ui.js';
import {renderSunburst,signedBytes} from './sunburst.js';
import {setFolderTotal,showUsageView} from './storage.js';

let folderScope={}, scopeVersion=0, scopeChanged;
export function setFolderScope(status) {
  const next={lab_name:labName(status),beegfs_path:labRoot(status),profile_id:profileKey(status),
    account:status?.account,service_account:status?.service_account};
  if(JSON.stringify(next)===JSON.stringify(folderScope)) return;
  const changed=profileKey(next)!==profileKey(folderScope) || labRoot(next)!==labRoot(folderScope);
  folderScope=next;
  if(changed) scopeVersion++;
  scopeChanged?.(changed);
}
const serviceText=()=>hasService(folderScope) ? ', including CryoSPARC' : '';

export function measurementSummary(reading) {
  const first=reading.cached_from && shortDate(reading.cached_from);
  const last=reading.cached_until && shortDate(reading.cached_until);
  const dates=first && last && first!==last ? `${first}–${last}` : first || last;
  const cached=BigInt(reading.cached_bytes || 0)>0n;
  const amounts=`${bytes(reading.verified_bytes)} verified`+
    (cached ? ` · ${bytes(reading.cached_bytes)} from saved readings${dates ? ' ('+dates+')' : ''}` : '');
  if(reading.mode==='recent') return `Recent scan · ${count(reading.checked_folders)} folders checked · ${amounts}`+
    (reading.check_gaps ? ` · ${count(reading.check_gaps)} scan gap${reading.check_gaps===1 ? '' : 's'}` : '');
  if(reading.mode==='preview') return amounts+
    ` · ${count(reading.pending_folders)} pending · ${count(reading.check_gaps)} scan gaps`;
  if(reading.mode==='background') return 'Background estimate · '+
    (reading.checked_folders==null ? '' : `${count(reading.checked_folders)} folders checked · `)+
    `${bytes(reading.verified_bytes)} verified · ${bytes(reading.cached_bytes)} from saved readings`+
    (cached && dates ? ` (${dates})` : '')+` · ${count(reading.check_gaps)} check gaps`;
  return `${count(reading.checked_folders)} folders checked through level 3 · ${amounts}`;
}

function recentFolders(rows,root,select) {
  const section=el('section',{id:'folder-highlights','aria-labelledby':'recent-title'},
    el('div',{class:'folder-ranking-heading'},el('h3',{id:'recent-title'},'Recent folders'),
      el('span',{class:'help'},'Verified this scan')));
  for(const row of rows) {
    const name=row.path.slice(root.length+1);
    const direct=!name || name.split('/').length<3;
    section.append(el('button',{type:'button',id:'recent-'+encodeURIComponent(row.path),title:row.path,
      onclick:()=>select(row.path)},el('span',{},name || 'Lab root',direct ? ' · direct files' : ''),
      el('strong',{},bytes(row.verified_bytes))));
  }
  return section;
}

export function backgroundDue(data,now=Date.now()) {
  const due=Date.parse(data?.background?.next_at);
  return data?.background?.enabled===true && !data.scan?.running && !data.level_check?.running &&
    Number.isFinite(due) && due<=now;
}

function levelSummary(row,estimated,live) {
  const stat=(label,value)=>el('div',{},el('dt',{},label),el('dd',{},value));
  return el('section',{id:'folder-level-summary','aria-labelledby':'folder-level-title'},
    el('p',{class:'eyebrow'},'Level 3 of 3'),
    el('h3',{id:'folder-level-title'},row.name),
    el('dl',{},stat(live ? 'Mapped so far' : estimated ? 'Estimated size' : 'Pool 1 used',bytes(row.bytes)),
      stat('Mapped files',row.bytes==null ? '—' : count(row.files)),
      stat('Modified in 7 days',bytes(row.recent_bytes)),!live && stat('7-day net',signedBytes(row.delta))),
    live && muted(coverageLabel(row)),
    muted('The chart stops here. Any saved measurements from deeper folders are included in this total.'),
    !live && row.delta==null && muted('Net change needs comparable measurements a week apart.'));
}

function coverageLabel(row) {
  const cached=BigInt(row.cached_bytes || 0)>0n;
  const waiting=row.pending_folders;
  const pending=waiting ? ` · ${count(waiting)} ${waiting===1 ? 'folder' : 'folders'} pending` : '';
  if(row.status==='gap') return (cached ? 'Scan gap · includes saved data' : 'Scan gap')+pending;
  if(row.status==='pending' || row.bytes==null) return 'Pending';
  if(row.status==='cached') return 'Saved reading'+pending;
  if(row.status==='mixed') return `${bytes(row.cached_bytes)} from saved readings`+pending;
  return `${count(row.files)} ${row.files===1 ? 'file' : 'files'} mapped`+pending;
}

function projectSummary(report,select,change) {
  const heading=el('div',{class:'usage-heading'},el('h2',{},'Pool 1 · Saved folder sizes'));
  if(!report) return [heading,muted('Choose Scan recent or Scan 3 levels in the folder explorer to save a first estimate.')];
  const {root,partial,estimated,finished_at,baseline_at,recent_since,oldest_check,level,order,offset,total}=report;
  heading.append(el('span',{class:'project-stamp'},badge(partial ? 'Partial' : estimated ? 'Estimate' : 'Measured',partial ? 'warning' : 'neutral'),
    el('span',{class:'source-stamp'},'Saved ',observedTime(finished_at))));
  const totals=el('div',{class:'usage-totals','data-level':level},
    el('strong',{},bytes(report.root_bytes)),el('span',{class:'help'},'mapped in ',el('code',{},root)));
  const levels=el('div',{class:'level-picker',role:'group','aria-label':'Folder level below '+root},'Level',
    [1,2,3].map(value=>el('button',{type:'button',id:`project-level-${value}`,'aria-pressed':String(value===level),
      onclick:()=>change({level:value,offset:0})},value)));
  const sort=el('select',{id:'project-sort','aria-label':'Rank saved folders by',
    onchange:event=>change({order:event.target.value,offset:0})},
    [['growth','Largest 7-day increases'],['usage','Largest folders'],['recent','Most space in recent files']]
      .map(([value,label])=>el('option',{value,disabled:value==='growth' && !baseline_at,
        selected:value===(!baseline_at && order==='growth' ? 'recent' : order)},label)));
  const controls=el('div',{class:'project-controls'},levels,sort);
  const dates=`${shortDate(recent_since)}–${shortDate(finished_at)}`;
  const rows=report.rows.map(row=>[
    el('button',{type:'button',class:'folder-link',id:`project-${encodeURIComponent(row.path)}`,
      title:row.path,onclick:()=>select(row.path)},row.path.slice(root.length+1)),
    el('strong',{},bytes(row.bytes)),bytes(row.recent_bytes),
    el('span',{class:BigInt(row.delta || 0)>0n ? 'usage-increase' : '',
      title:row.delta==null ? 'No comparable measurements' : dateTime(baseline_at)},signedBytes(row.delta))]);
  const pagination=el('div',{class:'folder-pagination project-pages'},
    el('button',{id:'project-prev',type:'button',disabled:!offset,onclick:()=>change({offset:Math.max(0,offset-5)})},'Previous'),
    el('span',{class:'help'},`${count(offset+1)}–${count(offset+rows.length)} of ${count(total)} mapped folders`),
    el('button',{id:'project-next',type:'button',disabled:offset+rows.length>=total,
      onclick:()=>change({offset:offset+rows.length})},'Next'));
  const explanation=el('p',{class:'help',title:`${dateTime(recent_since)} – ${dateTime(finished_at)}`},
    `Recent includes the entire size of files modified ${dates}. `,
    baseline_at ? `${estimated ? 'Estimated net' : 'Net'} compares ${shortDate(baseline_at)} and ${shortDate(finished_at)}. ` :
      '7-day net needs comparable measurements a week apart. ',
    oldest_check ? `Oldest check ${shortDate(oldest_check)}. ` : '',
    BigInt(report.above_bytes || 0)>0n ? `${bytes(report.above_bytes)} stored above level ${level}.` : '');
  return [heading,totals,...(report.refresh ? [muted(measurementSummary(report.refresh))] : []),controls,
    rows.length ? table(['Folder','Size','Recent','7-day net'],rows,'Pool 1 project activity') : muted('No folders mapped at this level.'),
    ...(total>5 ? [pagination] : []),explanation];
}

export function startFolders() {
  const host=document.getElementById('folders-content');
  if(!host) return;
  let data=null, path=null, offset=0, mode='usage', token=null, reading=false, signature='', error='';
  let previewTimer, renderedPath;
  const colors=new Map();
  let actionBusy=false, backgroundPosting=false, backgroundChanging=false, backgroundWanted=null, backgroundVersion=0;
  const backgroundEnabled=()=>backgroundWanted ?? (data?.background?.enabled===true);
  const background=el('input',{type:'checkbox',id:'folder-background',disabled:true,
    onchange:event=>setBackground(event.target.checked)});
  const recent=el('button',{type:'button',id:'folder-recent',disabled:true,onclick:()=>action('recent'),
    title:'Check active jobs and folders with activity in the last 7 days across the lab.'},'Scan recent');
  const levels=el('button',{type:'button',id:'folder-levels',disabled:true,onclick:()=>action('levels')},'Scan 3 levels');
  const scan=el('button',{type:'button',id:'folder-scan',disabled:true,onclick:()=>action('scan')},'Start deep scan');
  const full=el('button',{type:'button',id:'folder-full',disabled:true,onclick:()=>action('scan',true)},'Full verification');
  const cancel=el('button',{type:'button',id:'folder-cancel',hidden:true,
    onclick:()=>!data?.level_check?.running && (backgroundEnabled() || data?.scan?.background) ?
      setBackground(false) : action('cancel')},'Pause deep scan');
  const progress=el('div',{id:'folder-progress',class:'folder-progress',role:'status'});
  const content=el('div',{id:'folder-results'});
  const scanHelp=muted('');
  host.append(el('div',{class:'folder-controls'},scanHelp,
    el('label',{class:'folder-background-control',for:'folder-background'},background,'Background updates'),recent,levels,scan,full,cancel),progress,content);

  async function sessionToken() {
    if(!token) {
      const version=scopeVersion;
      const session=await fetch('/api/session',{cache:'no-store',signal:AbortSignal.timeout(15000)});
      if(!session.ok) throw new Error('Could not connect to the local service.');
      const result=await session.json();
      if(version!==scopeVersion) throw new Error('Profile changed. Refreshing folder readings.');
      token=result.token;
    }
    return token;
  }

  async function postBackground(payload) {
    const response=await fetch('/api/folders/background',{method:'POST',signal:AbortSignal.timeout(15000),
      headers:{'Content-Type':'application/json','X-Dashboard-Token':token},body:JSON.stringify(payload)});
    if(!response.ok) {token=null;throw new Error('Background update request failed.');}
  }

  async function setBackground(enabled) {
    if(backgroundChanging) return;
    const version=scopeVersion;
    backgroundVersion++;
    backgroundWanted=enabled;backgroundChanging=true;error='';showProgress();
    try {
      await sessionToken();
      if(version!==scopeVersion) return;
      await postBackground({enabled});
      await reload();
    } catch(e) {error=e.message;}
    finally {backgroundWanted=null;backgroundChanging=false;showProgress();}
  }

  async function continueBackground() {
    const allowed=()=>!document.hidden && !error && !actionBusy && !backgroundChanging &&
      backgroundWanted!==false && backgroundDue(data);
    if(backgroundPosting || !allowed()) return;
    backgroundPosting=true;
    const version=backgroundVersion;
    try {
      await sessionToken();
      if(version!==backgroundVersion || !allowed()) return;
      await postBackground({continue:true});
      await reload();
    } catch(e) {error=e.message;showProgress();}
    finally {backgroundPosting=false;}
  }

  async function action(name,verify=false) {
    if(actionBusy || (name!=='cancel' && backgroundEnabled())) return;
    const version=scopeVersion;
    actionBusy=true;showProgress();
    try {
      await sessionToken();
      if(version!==scopeVersion || (name!=='cancel' && backgroundEnabled())) return;
      const payload=name==='scan' ? {force:true,full:verify} : name==='cancel' ? {} : {force:true};
      const response=await fetch(`/api/folders/${name}`,{method:'POST',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json','X-Dashboard-Token':token},body:JSON.stringify(payload)});
      if(!response.ok) {token=null;throw new Error('Folder scan request failed.');}
      if(name!=='cancel' && (await response.json()).started===false) throw new Error('Another folder scan is already running.');
      if(name==='levels' || name==='recent') {mode='usage';offset=0;}
      if(name==='recent') path=null;
      await reload();
    } catch(e) {error=e.message;}
    finally {actionBusy=false;showProgress();}
  }

  function showProgress() {
    const state=data?.scan || {};
    const quick=data?.level_check || {};
    const isRecent=quick.mode==='recent';
    const labelQuick=isRecent ? 'Recent scan' : 'Three-level scan';
    const busy=!!(quick.running || state.running);
    const enabled=backgroundEnabled(), backgroundScan=!!state.background && !quick.running;
    scanHelp.textContent=enabled ? 'Background updates run while the dashboard is visible. Turn them off for manual scans.' :
      'Scan recent checks folders active in the past 7 days. Allow about 30 seconds.';
    const paused=!state.running && data?.index?.unfinished;
    scan.textContent=paused ? 'Resume deep scan' : 'Start deep scan';
    recent.disabled=levels.disabled=scan.disabled=full.disabled=busy || enabled || actionBusy || backgroundChanging || !data;
    recent.hidden=levels.hidden=scan.hidden=full.hidden=enabled;
    background.checked=enabled;
    background.disabled=!data || backgroundChanging || actionBusy || (busy && !backgroundScan && !enabled);
    cancel.hidden=!busy && !enabled;
    cancel.disabled=backgroundChanging || actionBusy;
    cancel.textContent=enabled || backgroundScan ? 'Stop background updates' :
      quick.running ? (isRecent ? 'Stop recent scan' : 'Stop 3-level scan') : 'Pause deep scan';
    const parts=[];
    if(error) parts.push(el('p',{class:'warning-text'},error));
    if(quick.error) parts.push(el('p',{class:'warning-text'},labelQuick+' failed. '+quick.error));
    if(quick.stopped) parts.push(el('span',{},labelQuick+' stopped. Last saved map retained.'));
    if(quick.running) {
      parts.push(badge(isRecent ? 'Checking recent folders' : 'Scanning through level 3','neutral'),
        el('span',{},`${count(quick.checked)} folders checked${serviceText()}`));
      if(mode!=='usage') parts.push(el('button',{id:'folder-show-preview',type:'button',onclick:()=>{
        mode='usage';
        select(data.path,true);
      }},'Show live preview'));
      parts.push(el('progress',{class:'folder-progress-bar','aria-label':labelQuick+' in progress'}));
    } else if(state.running && backgroundScan) {
      parts.push(badge('Background update','neutral'),
        el('span',{},`${count(state.batch_checked)} folders checked this batch · ${count(state.files)} file checks across the entire cycle`),
        el('span',{class:'help'},'Priority checks run in batches of up to 10 minutes.'));
    } else if(state.running) {
      const phase=state.mode==='incremental' ? 'Incremental update' : state.mode==='pending' ? 'Preparing update' : state.bootstrap ? 'Building initial index' : 'Full verification';
      parts.push(badge(phase,'neutral'),el('span',{},`${count(state.files)} ${state.unit==='directories' ? 'file metadata checks' : 'file observations'}`));
      if(state.unit==='directories') parts.push(el('span',{},`${count(state.reused_files || 0)} reused placements · ${count(state.placement_files || 0)} placement checks`));
    } else if(enabled) {
      const next=data?.background?.next_at;
      parts.push(badge('Background updates enabled','neutral'),el('span',{},
        next ? `Next batch ${Date.parse(next)<=Date.now() ? 'when this dashboard is visible' : dateTime(next)}.` : 'Waiting for the next scheduled batch.'),
        el('span',{class:'help'},'Saved progress is retained between 10-minute batches.'));
      if(state.error) parts.push(el('p',{class:'warning-text'},'Background update failed. '+state.error));
    } else if(backgroundScan) {
      parts.push(badge('Background updates stopped','neutral'),el('span',{},'Saved folder readings are retained.'));
    } else if(paused && ['partial','cancelled'].includes(state.state)) {
      parts.push(badge(state.state==='partial' ? 'Paused at the two-hour limit' : 'Deep scan paused','neutral'),
        el('span',{},'Progress saved. Scanning three levels leaves the deep scan paused.'));
    } else if(['error','interrupted','cancelled'].includes(state.state)) {
      parts.push(badge(state.state==='error' ? 'Scan failed' : state.state==='cancelled' ? 'Scan cancelled' : 'Scan interrupted','warning'),
        el('span',{},state.error || 'Previous completed readings are retained.'));
    } else if(data?.observation) {
      parts.push(badge(data.measurement?.estimated ? 'Estimated usage' : data.observation.state==='complete' ? 'Scan complete' : 'Partial coverage',data.measurement?.estimated || data.observation.state!=='complete' ? 'warning' : 'good'),
        el('span',{},`Observed ${age(data.observation.finished_at)} · ${dateTime(data.observation.finished_at)}`));
    } else parts.push(el('span',{},'Choose Scan recent for a quick estimate or Scan 3 levels for wider coverage.'));
    const total=Number.isFinite(state.total) && state.total>0 ? state.total : null;
    if(state.running) {
      const completed=total ? Math.min(total,Math.max(0,state.completed || 0)) : null;
      const label=total ? `${count(completed)} of ${count(total)} ${state.unit==='directories' ? 'discovered folders' : 'folder groups'} processed` : 'Discovering folders…';
      parts.push(el('div',{class:'folder-scan-meter'},
        el('div',{class:'folder-progress-count'},el('span',{id:'folder-progress-label'},label),
          total ? el('strong',{},`${Math.floor(completed/total*100)}%`) : null),
        el('progress',{id:'folder-progress-bar',class:'folder-progress-bar',max:total || 1,value:completed,
          'aria-labelledby':'folder-progress-label','aria-describedby':'folder-progress-help'},label),
        el('p',{id:'folder-progress-help',class:'help'},
          backgroundScan ? `Progress counts discovered folders across ${labName(folderScope)}${serviceText()}. Folders vary in size and may have coverage gaps.` :
          state.unit==='directories' ? `${labName(folderScope)}${serviceText()}. The total grows as new folders are discovered. Progress may include coverage gaps. Folders differ in size.` :
          `${labName(folderScope)} on BeeGFS${serviceText()}. Nested folders are not counted separately. Groups vary in size and may contain coverage gaps.`)));
    }
    if(state.running) parts.push(el('span',{class:'mono folder-scan-path'},`Current folder: ${state.path || 'discovering…'}`));
    progress.replaceChildren(...parts);
    const label=data?.observation?.state==='partial' ? 'Partial map' : 'Saved map';
    document.getElementById('folders-stamp').textContent=quick.running ?
      (data.observation ? 'Saved map · scan in progress' : 'First scan in progress') :
      busy ? 'Inventory in progress' : data?.observation ? `${label} · ${age(data.observation.finished_at)}` : 'Awaiting first inventory';
  }

  async function read() {
    if(reading) return;
    reading=true;
    const requested={path,offset,mode,scopeVersion};
    try {
      const query=new URLSearchParams({offset:String(offset),order:mode==='recent' ? 'recent' : ['growth','changes'].includes(mode) ? 'growth' : 'usage'});
      if(path) query.set('path',path);
      const response=await fetch(`/api/folders?${query}`,{cache:'no-store',signal:AbortSignal.timeout(15000)});
      if(!response.ok) throw new Error('Folder inventory is unavailable.');
      const next=await response.json();
      if(requested.scopeVersion!==scopeVersion || requested.path!==path || requested.offset!==offset || requested.mode!==mode) return;
      if(folderScope.beegfs_path && next.root && next.root!==labRoot(folderScope)) throw new Error('Saved folder readings belong to another lab. Retrying…');
      const finished=data?.level_check?.running && !next.level_check?.running;
      error='';data=next;
      if(finished) readProjects();
      showProgress();
      const nextSignature=JSON.stringify([next.observation,next.path,next.offset,next.baseline,next.tree,next.selected_summary,next.changes,next.gaps,next.measurement,next.index,next.comparison_estimated,requested.mode]);
      if(nextSignature!==signature) {signature=nextSignature;render();}
      return true;
    } catch(e) {if(requested.scopeVersion===scopeVersion) {error=e.message;showProgress();}}
    finally {
      reading=false;
      clearTimeout(previewTimer);
      if(!document.hidden && mode==='usage' && data?.level_check?.running) {
        previewTimer=setTimeout(()=>{if(!document.hidden && mode==='usage' && data?.level_check?.running) read();},3000);
      }
    }
  }

  async function reload() {
    while(reading) await new Promise(resolve=>setTimeout(resolve,30));
    await read();
  }

  async function select(next,focusTable=false) {
    const root=data?.root || labRoot(folderScope);
    if(next!==root && (!next?.startsWith(root+'/') || next.slice(root.length+1).split('/').length>3)) return;
    path=next;offset=0;
    await reload();
    document.getElementById(focusTable ? 'table-pool-1-folders' : 'folder-up')?.focus({preventScroll:true});
  }

  function render() {
    const focused=document.activeElement?.id;
    const oldTable=content.querySelector('#table-pool-1-folders');
    const scroll=oldTable && renderedPath===data.path ? [oldTable.scrollLeft,oldTable.scrollTop] : null;
    renderedPath=data.path;
    const opened=[...content.querySelectorAll('details[open]')].map(node=>node.id);
    const root=data.root || labRoot(folderScope), selected=data.path || root;
    const crumbs=el('nav',{'aria-label':'Folder breadcrumbs',class:'folder-breadcrumbs'});
    crumbs.append(el('button',{id:'folder-up',type:'button',disabled:selected===root,onclick:()=>select(selected.slice(0,selected.lastIndexOf('/')))},'↑ Up'),
      el('button',{type:'button',onclick:()=>select(root)},labName(folderScope)));
    let ancestor=root;
    for(const part of selected.slice(root.length).split('/').filter(Boolean)) {
      ancestor+='/'+part;
      const target=ancestor;
      crumbs.append(el('span',{'aria-hidden':'true'},'/'),el('button',{id:`folder-crumb-${encodeURIComponent(target)}`,type:'button',onclick:()=>select(target)},part));
    }
    const copy=el('button',{type:'button',class:'copy-button',onclick:async()=>{
      try {await navigator.clipboard.writeText(selected);copy.textContent='Copied';}
      catch {copy.textContent='Copy unavailable';}
    }},'Copy path');
    const panel=el('div',{},crumbs,el('div',{class:'folder-scope'},el('code',{class:'folder-full-path'},selected),copy));
    const measurement=data.measurement || {};
    const live=measurement.mode==='preview';
    if(live) panel.append(el('div',{id:'folder-preview',class:'folder-preview'},
      badge('Live preview','neutral'),el('span',{id:'folder-measurement'},measurementSummary(measurement)),
      BigInt(measurement.cached_bytes || 0)>0n && !measurement.cached_from && data.observation?.finished_at &&
        el('span',{class:'help'},'Last map saved ',observedTime(data.observation.finished_at))));
    else if(measurement.mode==='recent') panel.append(el('p',{class:'folder-history',id:'folder-measurement'},
      measurementSummary(measurement),measurement.timed_out ? '. Time limit reached.' : '.',
      BigInt(measurement.verified_bytes || 0) ? ' Only selected folders were checked.' :
        ' No Pool 1 space was verified in the selected folders. Try Scan 3 levels for wider coverage.'));
    else if(measurement.mode==='background') panel.append(el('p',{class:'folder-history',id:'folder-measurement'},
      measurementSummary(measurement),'. Cached folders retain their original observation dates.'));
    else if(measurement.mode==='levels') panel.append(el('p',{class:'folder-history',id:'folder-measurement'},
      'Lab estimate · ',measurementSummary(measurement),'. ',
      measurement.check_gaps ? `${count(measurement.check_gaps)} scan gaps. ` : '',
      'Deeper folders were skipped.'));
    else if(measurement.mode) panel.append(el('p',{class:'folder-history',id:'folder-measurement'},
      `${measurement.estimated ? 'Incremental / cached estimate' : 'Verified file placement'} · ${count(measurement.cached_files || 0)} cached placement records. `+
      `Last full pass: ${measurement.last_full_at ? dateTime(measurement.last_full_at)+(measurement.last_full_complete ? '' : ' · partial coverage') : 'not completed'}.`));
    if(data.index && !data.index.ready && !live && !['levels','background','recent'].includes(measurement.mode)) panel.append(muted('The initial index is incomplete. Manual deep scans and opted-in background updates can check deeper folders.'));
    const level=selected.slice(root.length).split('/').filter(Boolean).length;
    if(level===3 && (data.selected_summary || data.tree)) {
      panel.append(levelSummary(data.selected_summary || data.tree,measurement.estimated,live));
    } else if(!data.tree && !(data.changes || []).length) {
      panel.append(el('div',{class:'folder-empty'},el('div',{class:'folder-empty-ring','aria-hidden':'true'}),
        el('div',{},el('h3',{},data.observation ? 'No measured files at this path' : 'The folder map starts with an inventory'),
          muted(data.observation ? 'This folder may be absent or outside the completed scan. Check coverage below.' : 'Current Pool 1 usage will appear after the first scan. Seven-day comparisons build from saved observations.'))));
    } else {
      const ranking=el('div',{class:'folder-ranking'});
      if(!level && mode==='usage' && measurement.highlights?.length) {
        ranking.append(recentFolders(measurement.highlights,root,select));
      }
      const picker=el('select',{id:'folder-rank','aria-label':'Rank folders by',onchange:async event=>{
        mode=event.target.value;offset=0;
        await reload();
        document.getElementById('folder-rank')?.focus({preventScroll:true});
      }},[['usage','Current usage'],['growth','Largest 7-day increases'],['changes','All 7-day changes'],['recent','Recent activity']].map(([value,label])=>el('option',{value,selected:mode===value},label)));
      ranking.append(el('div',{class:'folder-ranking-heading'},el('h3',{},'Explore folders'),picker),
        muted(level===2 ? 'Select a level 3 folder to see its totals.' : 'Select a folder to explore up to level 3 below the lab root.'));
      const history=data.baseline ? `${data.comparison_estimated ? 'Estimated comparison' : 'Comparison'}: ${dateTime(data.baseline.started_at)} → ${dateTime(data.observation.started_at)}` :
        `Building history${data.first_observed_at ? ` since ${dateTime(data.first_observed_at)}` : ''}. Seven-day growth is not available yet.`;
      if(!live) ranking.append(el('p',{class:'folder-history',id:'folder-history'},history));
      if(mode==='recent') ranking.append(muted('Current allocated size of files modified in the last seven days. This is recent activity, not net growth or bytes written.'));
      let rows=data.changes || [];
      if(mode==='growth') rows=rows.filter(row=>row.delta!=null && BigInt(row.delta)>0n);
      const waiting=live && !BigInt(data.tree?.bytes || 0);
      const chart=waiting ? el('div',{class:'folder-empty'},el('div',{class:'folder-empty-ring','aria-hidden':'true'}),
        muted('Checking file placement. The first ring appears as soon as Pool 1 space is mapped.')) :
        data.tree ? renderSunburst({...data.tree,level,preview:live,rings:measurement.rings},select,p=>select(p,true),colors) :
        el('div',{class:'folder-empty'},muted('No current measured allocation at this path. Historical subfolders remain available in the table; check coverage before interpreting missing values.'));
      const links=rows.map(row=>[
        el('button',{id:`folder-row-${encodeURIComponent(row.path)}`,type:'button',class:'folder-link',title:row.path,onclick:()=>select(row.path)},row.name,
          el('small',{class:'block'},live ? coverageLabel(row) : row.complete ? `${count(row.files)} files` : 'Partial coverage')),
        ...(['growth','changes'].includes(mode) ? [el('span',{class:'numeric'},bytes(row.previous_bytes))] : []),
        el('span',{class:'numeric'},bytes(row.bytes)),
        ...(live ? [] : [el('span',{class:`numeric ${row.delta!=null && BigInt(row.delta)>0n ? 'warning-text' : ''}`},mode==='recent' ? bytes(row.recent_bytes) : signedBytes(row.delta))])]);
      const headers=live ? ['Folder','Pool 1 mapped'] :
        ['Folder',...(['growth','changes'].includes(mode) ? ['Previous'] : []),'Pool 1 used',mode==='recent' ? 'Recently modified' : data.comparison_estimated ? 'Estimated 7-day change' : '7-day change'];
      ranking.append(table(headers,links,'Pool 1 folders'));
      if(!rows.length) ranking.append(muted(waiting ? 'No subfolders mapped yet.' :
        mode==='growth' && !data.baseline ? 'A comparison needs a usable scan from seven to eight days earlier.' : 'No matching subfolders. Files may be stored directly in this folder.'));
      ranking.append(el('div',{class:'folder-pagination'},
        el('button',{type:'button',disabled:!offset,onclick:async()=>{offset=Math.max(0,offset-100);await reload();}},'Previous'),
        el('span',{class:'help'},`${count(data.child_count || 0)} subfolders`),
        el('button',{type:'button',disabled:offset+100>=(data.child_count || 0),onclick:async()=>{offset+=100;await reload();}},'Next')));
      panel.append(el('div',{class:'folder-explorer'},chart,ranking),
        live ? muted('Rings show the Pool 1 bytes mapped so far. Pending folders appear in the table until a size is available.') :
          muted(`Sector area shows ${measurement.estimated ? 'estimated' : 'measured'} Pool 1 file allocations. Direct files and grouped small folders are included. This is lab usage, not the capacity of the shared pool.`));
    }
    const gapLabel=measurement.mode==='levels' ?
      (measurement.check_gaps ? `${count(measurement.check_gaps)} scan gaps plus deeper folders` : 'Deeper folders skipped') :
      measurement.mode==='recent' ? 'Selected folders only' : count(data.gap_count);
    if(data.gap_count) panel.append(disclosure('folder-gaps',`Coverage gaps · ${gapLabel}`,
      muted('Unreadable or unchecked regions may retain older cached sizes. Their changes remain unknown and cannot be treated as zero growth.'),
      (data.gaps || []).map(gap=>el('p',{class:'diagnostic'},el('code',{},gap.path),' · ',gap.message))));
    for(const [name,reading] of [['Current',measurement],['Baseline',data.baseline?.measurement]]) {
      if(reading?.scope_dates?.length) panel.append(disclosure(`folder-dates-${name.toLowerCase()}`,`${name} observation dates by scan scope`,
        muted(`Last full pass: ${dateTime(reading.last_full_at)}. Each scope has its own interval; earlier readings retain their original dates. Resumed scans are not one fresh filesystem snapshot.`),
        table(['Scope','Earliest metadata check','Latest metadata check','Earliest full check','Unindexed folders'],
          reading.scope_dates.map(scope=>[el('code',{},scope.path),dateTime(scope.oldest_check),dateTime(scope.newest_check),dateTime(scope.oldest_full_check),count(scope.unindexed)]),`${name} folder observation dates`)));
    }
    panel.append(disclosure('folder-method','How folder measurements work',
      muted('Scan recent uses running jobs, changed folders and recent Pool 1 usage to choose where to look. It checks selected folders down to level 5. The outer ring includes those deeper readings. Recent folders lists the largest amounts verified this scan, including older files in those folders.'),
      muted('Scan 3 levels rotates among folders and checks files from the lab root through level 3. Current usage previews the results every three seconds. Only saved readings count toward history. Deeper or unchecked folders can retain older measurements.'),
      muted(`All owners under the lab root${serviceText()}. Full passes verify regular-file placement against Pool 1 targets. Incremental updates reuse unchanged placement records and are labeled estimates. Shared hard links count once. Directory symlinks are skipped.`),
      muted('Scans observe a changing filesystem over time. Folder moves, deletions and pool migrations affect net change. Quota and target occupancy include other accounting and can differ.'),
      muted('Background updates are opt-in priority checks in batches of up to 10 minutes. Further batches start only while this dashboard is visible. Stop background updates saves the current map and turns off continuation.'),
      muted('Manual deep scans run only on request. Pausing saves the work queue. Resuming continues from saved progress. A new cycle verifies all files when the last full pass is over a week old. History is kept for 30 days.')));
    content.replaceChildren(panel);
    if(scroll) content.querySelector('#table-pool-1-folders')?.scrollTo(...scroll);
    for(const id of opened) {const node=document.getElementById(id);if(node) node.open=true;}
    if(focused) document.getElementById(focused)?.focus({preventScroll:true});
  }

  let projectSignature='', projectRequest=0;
  const options={level:3,order:'growth',offset:0};
  async function readProjects(change={}) {
    Object.assign(options,change);
    const request=++projectRequest, version=scopeVersion;
    const warning=document.getElementById('project-warning');
    try {
      const response=await fetch(`/api/project-activity?${new URLSearchParams(options)}`,{cache:'no-store',signal:AbortSignal.timeout(3000)});
      if(!response.ok) throw new Error();
      const report=await response.json();
      if(request!==projectRequest || version!==scopeVersion) return;
      if(folderScope.beegfs_path && report?.root && report.root!==labRoot(folderScope)) throw new Error();
      if(report?.unavailable) throw new Error();
      if(report && options.offset && options.offset>=report.total) return readProjects({offset:0});
      setFolderTotal(report?.root_bytes,report?.ownership);
      warning.textContent='';
      const signature=JSON.stringify(report);
      if(projectSignature===signature) return;
      const container=document.getElementById('project-content');
      const focus=container.contains(document.activeElement) && document.activeElement.id;
      container.replaceChildren(...projectSummary(report,async next=>{
        if(location.hash==='#account-sunburst') history.replaceState(history.state,'','#folders-panel');
        showUsageView(false);
        await select(next);
        document.getElementById('folders-panel').scrollIntoView();
      },readProjects));
      if(focus) document.getElementById(focus)?.focus({preventScroll:true});
      projectSignature=signature;
    } catch {
      if(request!==projectRequest || version!==scopeVersion) return;
      warning.textContent=projectSignature ? 'Showing the last saved project snapshot. Retrying…' : 'Project snapshot unavailable. Retrying…';
    }
  }

  async function tick() {
    if(document.hidden) return;
    const [,fresh]=await Promise.all([readProjects(),read()]);
    if(fresh && !document.hidden) await continueBackground();
  }
  scopeChanged=changed=>{
    signature='';
    if(!changed) {if(data) render();showProgress();return;}
    clearTimeout(previewTimer);colors.clear();renderedPath=null;
    backgroundVersion++;projectRequest++;projectSignature='';
    data=null;path=null;offset=0;mode='usage';token=null;error='';backgroundWanted=null;
    Object.assign(options,{level:3,order:'growth',offset:0});
    setFolderTotal(null,null);
    content.replaceChildren(muted('Reading this lab’s saved folders…'));
    document.getElementById('project-content').replaceChildren(muted('Reading this lab’s saved folder sizes…'));
    document.getElementById('project-warning').textContent='';
    showProgress();
    if(!document.hidden) {readProjects();reload();}
  };
  document.getElementById('refresh').addEventListener('click',()=>readProjects());
  document.addEventListener('visibilitychange',()=>{clearTimeout(previewTimer);if(!document.hidden) tick();});
  setInterval(tick,15000);
  return tick();
}

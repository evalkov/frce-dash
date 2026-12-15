import {el,bytes,count,dateTime,age,badge,muted,table,disclosure,observedTime,shortDate} from './ui.js';
import {renderSunburst,signedBytes} from './sunburst.js';

function projectSummary(report,select) {
  const heading=el('div',{class:'usage-heading'},el('h2',{},'Pool 1 · Project activity'));
  if(!report?.rows?.length) return [heading,muted('Project sizes will appear after the first folder measurements. Directory changes can give earlier clues.')];
  const {root,partial,estimated,finished_at,baseline_at,recent_since,oldest_check}=report;
  const compare=Boolean(baseline_at);
  heading.append(el('span',{class:'project-stamp'},badge(partial ? 'Partial' : estimated ? 'Estimate' : 'Measured',partial ? 'warning' : 'neutral'),
    observedTime(finished_at,{class:'source-stamp'})));
  const columns=['Project','Indexed size','Recent files'];
  if(compare) columns.push(`Net since ${shortDate(baseline_at)}`);
  const rows=report.rows.slice(0,5).map(row=>{
    const button=el('button',{type:'button',class:'folder-link',id:`project-${encodeURIComponent(row.path)}`,
      title:row.path,onclick:()=>select(row.path)},row.path.slice(root.length+1));
    const cells=[button,bytes(row.bytes),el('strong',{},bytes(row.recent_bytes))];
    if(compare) cells.push(el('span',{class:BigInt(row.delta || 0)>0n ? 'usage-increase' : '',
      title:row.delta==null ? 'Coverage incomplete' : dateTime(baseline_at)},signedBytes(row.delta)));
    return cells;
  });
  const dates=`${shortDate(recent_since)}–${shortDate(finished_at)}`;
  return [heading,
    el('p',{class:'help',title:`${dateTime(recent_since)} – ${dateTime(finished_at)}`},
      `Files modified ${dates} count at their full size, even for small edits. `,
      !compare ? 'Net growth needs two comparable scans.' : estimated ? 'Net changes include cached measurements.' : '',
      oldest_check ? ` Oldest folder check ${shortDate(oldest_check)}.` : ''),
    table(columns,rows,'Pool 1 project activity')];
}

export function startFolders() {
  const host=document.getElementById('folders-content');
  if(!host) return;
  let data=null, path=null, offset=0, mode='usage', token=null, reading=false, signature='', error='';
  const daily=el('input',{type:'checkbox',id:'folder-daily',checked:true});
  const scan=el('button',{type:'button',id:'folder-scan',onclick:()=>action('scan',true)},'Update folders');
  const full=el('button',{type:'button',id:'folder-full',onclick:()=>action('scan',true,true)},'Full verification');
  const cancel=el('button',{type:'button',id:'folder-cancel',onclick:()=>action('cancel')},'Cancel scan');
  const progress=el('div',{id:'folder-progress',class:'folder-progress',role:'status'});
  const content=el('div',{id:'folder-results'});
  host.append(el('div',{class:'folder-controls'},
    el('label',{class:'auto-label'},daily,'Automatic folder updates'),scan,full,cancel),progress,content);

  async function action(name,force=false,verify=false) {
    try {
      if(!token) {
        const session=await fetch('/api/session',{cache:'no-store',signal:AbortSignal.timeout(15000)});
        if(!session.ok) throw new Error('Could not connect to the local service.');
        token=(await session.json()).token;
      }
      if(name==='scan' && !force && (document.hidden || !daily.checked || !document.getElementById('auto-refresh').checked)) return;
      const response=await fetch(`/api/folders/${name}`,{method:'POST',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json','X-Dashboard-Token':token},body:JSON.stringify({force,...(verify ? {full:true} : {})})});
      if(!response.ok) {token=null;throw new Error('Folder scan request failed.');}
      await reload();
    } catch(e) {error=e.message;showProgress();}
  }

  function showProgress() {
    const state=data?.scan || {};
    const continuing=Number.isFinite(state.resume_at);
    scan.textContent=continuing ? 'Resume scan' : 'Update folders';
    scan.disabled=!!state.running;
    full.disabled=!!state.running;
    cancel.hidden=!state.running && !continuing;
    cancel.textContent=continuing ? 'Cancel continuation' : 'Cancel scan';
    const parts=[];
    if(error) parts.push(el('p',{class:'warning-text'},error));
    if(state.running) {
      const phase=state.mode==='incremental' ? 'Incremental update' : state.mode==='pending' ? 'Preparing update' : state.bootstrap ? 'Building initial index' : 'Full verification';
      parts.push(badge(phase,'neutral'),el('span',{},`${count(state.files)} ${state.unit==='directories' ? 'file metadata checks' : 'file observations'}`));
      if(state.unit==='directories') parts.push(el('span',{},`${count(state.reused_files || 0)} reused placements · ${count(state.placement_files || 0)} placement checks`));
    } else if(continuing) {
      const remaining=Math.max(0,Math.ceil(state.resume_at-Date.now()/1000));
      const automatic=daily.checked && document.getElementById('auto-refresh').checked;
      parts.push(badge('Paused at the two-hour limit','warning'),el('span',{},'Completed folders are saved.'),
        el('span',{},automatic ? (remaining ? `Resumes automatically in about ${remaining}s while this tab is visible.` : 'Ready to resume on the next check while this tab is visible.') :
          'Automatic continuation is off. Enable both automatic controls or select Resume scan.'));
    } else if(['error','interrupted','cancelled'].includes(state.state)) {
      parts.push(badge(state.state==='error' ? 'Scan failed' : state.state==='cancelled' ? 'Scan cancelled' : 'Scan interrupted','warning'),
        el('span',{},state.error || 'Previous completed readings are retained.'));
    } else if(data?.observation) {
      parts.push(badge(data.measurement?.estimated ? 'Estimated usage' : data.observation.state==='complete' ? 'Scan complete' : 'Partial coverage',data.measurement?.estimated || data.observation.state!=='complete' ? 'warning' : 'good'),
        el('span',{},`Observed ${age(data.observation.finished_at)} · ${dateTime(data.observation.finished_at)}`));
    } else parts.push(el('span',{},'A folder inventory is needed. Large projects can take tens of minutes.'));
    const total=Number.isFinite(state.total) && state.total>0 ? state.total : null;
    if(state.running || total) {
      const completed=total ? Math.min(total,Math.max(0,state.completed || 0)) : null;
      const label=total ? `${count(completed)} of ${count(total)} ${state.unit==='directories' ? 'discovered folders' : 'folder groups'} processed` : 'Discovering folders…';
      parts.push(el('div',{class:'folder-scan-meter'},
        el('div',{class:'folder-progress-count'},el('span',{id:'folder-progress-label'},label),
          total ? el('strong',{},`${Math.floor(completed/total*100)}%`) : null),
        el('progress',{id:'folder-progress-bar',class:'folder-progress-bar',max:total || 1,value:completed,
          'aria-labelledby':'folder-progress-label','aria-describedby':'folder-progress-help'},label),
        el('p',{id:'folder-progress-help',class:'help'},
          state.unit==='directories' ? 'Valkov lab and CryoSPARC. The total grows as new folders are discovered. Progress may include coverage gaps; folders differ in size.' :
          'Valkov lab on BeeGFS, including CryoSPARC. Nested folders are not counted separately. Groups vary in size and may contain coverage gaps.')));
    }
    if(state.running) parts.push(el('span',{class:'mono folder-scan-path'},`Current folder: ${state.path || 'discovering…'}`));
    progress.replaceChildren(...parts);
    document.getElementById('folders-stamp').textContent=state.running ? 'Inventory in progress' : continuing ? 'Inventory paused · progress saved' : data?.observation ? `Scanned ${age(data.observation.finished_at)}` : 'Awaiting first inventory';
  }

  async function read() {
    if(reading) return;
    reading=true;
    const requested={path,offset,mode};
    try {
      const query=new URLSearchParams({offset:String(offset),order:mode==='recent' ? 'recent' : ['growth','changes'].includes(mode) ? 'growth' : 'usage'});
      if(path) query.set('path',path);
      const response=await fetch(`/api/folders?${query}`,{cache:'no-store',signal:AbortSignal.timeout(15000)});
      if(!response.ok) throw new Error('Folder inventory is unavailable.');
      const next=await response.json();
      if(requested.path!==path || requested.offset!==offset || requested.mode!==mode) return;
      error='';data=next;
      showProgress();
      const nextSignature=JSON.stringify([next.observation,next.path,next.offset,next.baseline,next.tree,next.changes,next.gaps,next.measurement,next.index,next.comparison_estimated,requested.mode]);
      if(nextSignature!==signature) {signature=nextSignature;render();}
    } catch(e) {error=e.message;showProgress();}
    finally {reading=false;}
  }

  async function reload() {
    while(reading) await new Promise(resolve=>setTimeout(resolve,30));
    await read();
  }

  async function select(next,focusTable=false) {
    path=next;offset=0;
    await reload();
    document.getElementById(focusTable ? 'table-pool-1-folders' : 'folder-up')?.focus({preventScroll:true});
  }

  function render() {
    const focused=document.activeElement?.id;
    const opened=[...content.querySelectorAll('details[open]')].map(node=>node.id);
    const root=data.root || '/mnt/beegfs/valkov', selected=data.path || root;
    const crumbs=el('nav',{'aria-label':'Folder breadcrumbs',class:'folder-breadcrumbs'});
    crumbs.append(el('button',{id:'folder-up',type:'button',disabled:selected===root,onclick:()=>select(selected.slice(0,selected.lastIndexOf('/')))},'↑ Up'),
      el('button',{type:'button',onclick:()=>select(root)},'Valkov lab'));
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
    if(measurement.mode) panel.append(el('p',{class:'folder-history',id:'folder-measurement'},
      `${measurement.estimated ? 'Incremental / cached estimate' : 'Verified file placement'} · ${count(measurement.cached_files || 0)} cached placement records. `+
      `Last full pass: ${measurement.last_full_at ? dateTime(measurement.last_full_at)+(measurement.last_full_complete ? '' : ' · partial coverage') : 'not completed'}.`));
    if(data.index && !data.index.ready) panel.append(muted('The next full pass builds the reusable index. Daily incremental updates and weekly full verification follow; unfinished indexing can resume.'));
    if(!data.tree && !(data.changes || []).length) {
      panel.append(el('div',{class:'folder-empty'},el('div',{class:'folder-empty-ring','aria-hidden':'true'}),
        el('div',{},el('h3',{},data.observation ? 'No measured files at this path' : 'The folder map starts with an inventory'),
          muted(data.observation ? 'This folder may be absent or outside the completed scan. Check coverage below.' : 'Current Pool 1 usage will appear after the first scan. Seven-day comparisons build from saved observations.'))));
    } else {
      const ranking=el('div',{class:'folder-ranking'});
      const picker=el('select',{id:'folder-rank','aria-label':'Rank folders by',onchange:async event=>{
        mode=event.target.value;offset=0;
        await reload();
        document.getElementById('folder-rank')?.focus({preventScroll:true});
      }},[['usage','Current usage'],['growth','Largest 7-day increases'],['changes','All 7-day changes'],['recent','Recent activity']].map(([value,label])=>el('option',{value,selected:mode===value},label)));
      ranking.append(el('div',{class:'folder-ranking-heading'},el('h3',{},'Explore folders'),picker),
        muted('Immediate subfolders · select a folder to explore its projects and jobs.'));
      const history=data.baseline ? `${data.comparison_estimated ? 'Estimated comparison' : 'Comparison'}: ${dateTime(data.baseline.started_at)} → ${dateTime(data.observation.started_at)}` :
        `Building history${data.first_observed_at ? ` since ${dateTime(data.first_observed_at)}` : ''}. Seven-day growth is not available yet.`;
      ranking.append(el('p',{class:'folder-history',id:'folder-history'},history));
      if(mode==='recent') ranking.append(muted('Current allocated size of files modified in the last seven days. This is recent activity, not net growth or bytes written.'));
      let rows=data.changes || [];
      if(mode==='growth') rows=rows.filter(row=>row.delta!=null && BigInt(row.delta)>0n);
      const links=rows.map(row=>[
        el('button',{id:`folder-row-${encodeURIComponent(row.path)}`,type:'button',class:'folder-link',title:row.path,onclick:()=>select(row.path)},row.name,el('small',{class:'block'},row.complete ? `${count(row.files)} files` : 'Partial coverage')),
        ...(['growth','changes'].includes(mode) ? [el('span',{class:'numeric'},bytes(row.previous_bytes))] : []),
        el('span',{class:'numeric'},bytes(row.bytes)),
        el('span',{class:`numeric ${row.delta!=null && BigInt(row.delta)>0n ? 'warning-text' : ''}`},mode==='recent' ? bytes(row.recent_bytes) : signedBytes(row.delta))]);
      ranking.append(table(['Folder',...(['growth','changes'].includes(mode) ? ['Previous'] : []),'Pool 1 used',mode==='recent' ? 'Recently modified' : data.comparison_estimated ? 'Estimated 7-day change' : '7-day change'],links,'Pool 1 folders'));
      if(!rows.length) ranking.append(muted(mode==='growth' && !data.baseline ? 'A comparison needs a usable scan from seven to eight days earlier.' : 'No matching subfolders. Files may be stored directly in this folder.'));
      ranking.append(el('div',{class:'folder-pagination'},
        el('button',{type:'button',disabled:!offset,onclick:async()=>{offset=Math.max(0,offset-100);await reload();}},'Previous'),
        el('span',{class:'help'},`${count(data.child_count || 0)} subfolders`),
        el('button',{type:'button',disabled:offset+100>=(data.child_count || 0),onclick:async()=>{offset+=100;await reload();}},'Next')));
      const chart=data.tree ? renderSunburst(data.tree,select,p=>select(p,true)) : el('div',{class:'folder-empty'},
        muted('No current measured allocation at this path. Historical subfolders remain available in the table; check coverage before interpreting missing values.'));
      panel.append(el('div',{class:'folder-explorer'},chart,ranking),
        muted(`Sector area shows ${measurement.estimated ? 'estimated' : 'measured'} Pool 1 file allocations. Direct files and grouped small folders are included. This is lab usage, not the capacity of the shared pool.`));
    }
    if(data.gap_count) panel.append(disclosure('folder-gaps',`Coverage gaps · ${count(data.gap_count)}`,
      muted('Unreadable or unchecked regions may retain older cached sizes. Their changes remain unknown and cannot be treated as zero growth.'),
      (data.gaps || []).map(gap=>el('p',{class:'diagnostic'},el('code',{},gap.path),' · ',gap.message))));
    for(const [name,reading] of [['Current',measurement],['Baseline',data.baseline?.measurement]]) {
      if(reading?.scope_dates?.length) panel.append(disclosure(`folder-dates-${name.toLowerCase()}`,`${name} observation dates by scan scope`,
        muted(`Last full pass: ${dateTime(reading.last_full_at)}. Each scope has its own interval; earlier readings retain their original dates. Resumed scans are not one fresh filesystem snapshot.`),
        table(['Scope','Earliest metadata check','Latest metadata check','Earliest full check','Unindexed folders'],
          reading.scope_dates.map(scope=>[el('code',{},scope.path),dateTime(scope.oldest_check),dateTime(scope.newest_check),dateTime(scope.oldest_full_check),count(scope.unindexed)]),`${name} folder observation dates`)));
    }
    panel.append(disclosure('folder-method','How folder measurements work',
      muted('All owners under the lab root, including CryoSPARC. Full passes verify regular-file placement against Pool 1 targets. Daily updates reuse unchanged placement records and are labeled estimates. Shared hard links are counted once; directory symlinks are not followed.'),
      muted('Scans observe a changing filesystem over time. Folder moves, deletions and pool migrations affect net change. Quota and target occupancy include other accounting and can differ.'),
      muted('Daily incremental updates and full verification every seven days start while this tab is visible with both automatic controls enabled. Unfinished two-hour batches resume automatically after a one-minute pause under the same conditions. Cancel scan stops continuation; daily scheduling remains available. Full verification can also be requested manually. One update runs at a time. History is kept for 30 days; the latest index persists locally.')));
    content.replaceChildren(panel);
    for(const id of opened) {const node=document.getElementById(id);if(node) node.open=true;}
    if(focused) document.getElementById(focused)?.focus({preventScroll:true});
  }

  let projectSignature='', checkingProjects=false;
  async function readProjects() {
    if(checkingProjects) return;
    checkingProjects=true;
    const warning=document.getElementById('project-warning');
    try {
      const response=await fetch('/api/project-activity',{cache:'no-store',signal:AbortSignal.timeout(3000)});
      if(!response.ok) throw new Error();
      const report=await response.json();
      if(report?.unavailable) throw new Error();
      warning.textContent='';
      const signature=JSON.stringify(report);
      if(projectSignature===signature) return;
      const container=document.getElementById('project-content');
      const focus=container.contains(document.activeElement) && document.activeElement.id;
      container.replaceChildren(...projectSummary(report,async next=>{
        await select(next);
        document.getElementById('folders-panel').scrollIntoView();
      }));
      if(focus) document.getElementById(focus)?.focus({preventScroll:true});
      projectSignature=signature;
    } catch {
      warning.textContent=projectSignature ? 'Showing the last saved project snapshot. Retrying…' : 'Project snapshot unavailable. Retrying…';
    } finally {checkingProjects=false;}
  }

  async function tick() {
    if(document.hidden) return;
    readProjects();
    await read();
    const due=data?.scan?.resume_at ?? ((data?.scan?.started || 0)+86400);
    if(!document.hidden && daily.checked && document.getElementById('auto-refresh').checked && !data?.scan?.running &&
       Date.now()/1000>=due) await action('scan');
  }
  daily.addEventListener('change',()=>{showProgress();if(daily.checked) tick();});
  document.getElementById('refresh').addEventListener('click',readProjects);
  document.getElementById('auto-refresh').addEventListener('change',()=>{showProgress();});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden) tick();});
  setInterval(tick,15000);
  tick();
}

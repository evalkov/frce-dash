import {pendingFitRequest} from './fit.js';
import {hasService,labName} from './scope.js';
import {isRecent, el, count, age, dateTime, bytes} from './ui.js';

export function jobOverview(data,status={}) {
  const groups=[data?.own,...(hasService(status) ? [data?.cryosparc] : []),...(status.personal_only ? [] : data?.lab?.accounts || [])];
  const seen=new Set();
  const unique=groups.filter(group=>{
    if(!group?.account) return true;
    if(seen.has(group.account)) return false;
    seen.add(group.account);return true;
  });
  if(unique.some(group=>!group)) return null;
  const total=key=>unique.every(group=>group[key]!=null) ? unique.reduce((n,group)=>n+group[key],0) : null;
  return {active:total('running_records'),pending:total('pending_records'),cpus:total('cpus'),gpus:total('gpus')};
}

export function jobRows(group, filter) {
  return group.rows.filter(row=>filter==='all' || row.pending===(filter==='pending'))
    .sort((a,b)=>Number(a.pending)-Number(b.pending) || a.id-b.id);
}

export function readingStatus(section,key,online) {
  const check=section?.data?.checks?.[key];
  const when=check?.last_success_at;
  const fresh=Boolean(online && section.collection_state!=='error' && check?.state==='ok' && when &&
    isRecent(when,section.cadence_seconds));
  const label=when ? (fresh ? 'Checked ' : 'Cached · ')+age(when) :
    section.refreshing ? 'Checking…' : 'Unavailable';
  return {fresh,label,when};
}

const quantity=(n,unit)=>`${count(n)} ${unit}${n===1 ? '' : 's'}`;

export function allocationLabel(job) {
  if(job.gpus==null) return 'Unknown';
  if(!job.gpus) return 'CPU only';
  const types=Object.entries(job.gpu_types || {});
  if(types.some(([model])=>['gpu','unknown'].includes(model)) ||
     types.reduce((sum,[,n])=>sum+n,0)!==job.gpus) return quantity(job.gpus,'GPU');
  return types.map(([model,n])=>`${count(n)} × ${model.toUpperCase()}`).join(' + ');
}

export function deviceLabels(job) {
  if(job.pending) return [];
  const nodes=job.nodes || 'Node unavailable';
  const devices=(job.devices || []).filter(device=>device.indices?.length);
  if(!devices.length) return [job.gpus ? nodes+' · GPU IDs unavailable' : nodes];
  return devices.map(device=>{
    const model=Object.keys(job.gpu_types || {}).length>1 && device.model ? ' '+device.model.toUpperCase() : '';
    return `${device.node || nodes} ·${model} GPU${device.indices.length===1 ? '' : 's'} ${device.indices.join(', ')}`;
  });
}

export function runtime(start, observed) {
  if(!start || !observed) return null;
  const minutes=Math.floor((Date.parse(observed)/1000-start)/60);
  if(!Number.isFinite(minutes) || minutes<0) return null;
  if(minutes<60) return minutes ? `${minutes}m` : '<1m';
  const hours=Math.floor(minutes/60);
  return `${hours>=24 ? Math.floor(hours/24)+'d ' : ''}${hours%24}h ${String(minutes%60).padStart(2,'0')}m`;
}

const epoch=value=>typeof value==='number' && Number.isSafeInteger(value) && value>0 ? value : null;
const reasonKey=reason=>String(reason || '').trim().replace(/^\(/,'').split(/[\s,:()]/)[0].replaceAll('_','').toLowerCase();
const eligibilityBlocked=reason=>/^(jobheld|jobhold|held|dependency|invaliddependency|begintime|userhold|adminhold|requeuehold)/.test(reasonKey(reason));

export function queueTiming(job,when) {
  const result={submitted:null,eligible:null};
  if(!job?.pending || (job.state && job.state!=='PENDING')) return result;
  const observed=typeof when==='string' ? Date.parse(when)/1000 : NaN;
  if(!Number.isFinite(observed)) return result;
  const submitted=epoch(job.submit_time), eligible=epoch(job.eligible_time);
  if(submitted!=null && submitted<=observed) result.submitted=Math.floor(observed-submitted);
  if(!eligibilityBlocked(job.reason) && eligible!=null && eligible<=observed &&
    (submitted==null || eligible>=submitted)) result.eligible=Math.floor(observed-eligible);
  return result;
}

export function queueReason(reason) {
  const key=reasonKey(reason);
  if(key==='resources') return 'Waiting for the requested resources to be available together.';
  if(key==='priority') return 'Higher-priority work is ahead in the scheduler.';
  if(key.startsWith('jobhelduser') || key==='userhold') return 'Held by the user. Scheduling resumes only after release.';
  if(key.startsWith('jobheldadmin') || key==='adminhold') return 'Held by an administrator. Scheduling resumes only after release.';
  if(key.startsWith('dependencyneversatisfied') || key==='invaliddependency') return 'A required job dependency cannot currently be satisfied.';
  if(key.startsWith('dependency')) return 'Waiting for another job or dependency condition.';
  if(key==='begintime') return 'Waiting for the requested earliest start time.';
  if(/^(reqnodenotavail|nodedown|nodesrequiredforreservation|reservation)/.test(key)) return 'Required nodes are unavailable or reserved.';
  if(/^(partitiondown|partitioninactive)/.test(key)) return 'The requested partition is unavailable.';
  if(/^(invalidqos|qosnotallowed)/.test(key)) return 'The requested QoS is invalid or not permitted.';
  if(key==='invalidaccount') return 'The job account is not valid for this request.';
  if(key==='badconstraints') return 'The requested hardware constraints cannot currently be met.';
  if(key==='jobarraytasklimit') return 'The job array has reached its simultaneous-task limit.';
  if(key.startsWith('qos')) return 'A QoS resource, job-count or usage limit is preventing scheduling.';
  if(key.startsWith('assoc') || key.startsWith('maxjobsper')) return 'An account association limit is preventing scheduling.';
  if(eligibilityBlocked(reason)) return 'This request is held and is not established as eligible.';
  return !key || ['none','unknown'].includes(key) ? 'Slurm did not report a scheduling reason.' :
    'Slurm reported this reason. Further scheduler detail is unavailable.';
}

function queueAge(seconds) {
  if(seconds==null) return null;
  const minutes=Math.floor(seconds/60), hours=Math.floor(minutes/60);
  if(minutes<60) return minutes ? `${minutes}m` : '<1m';
  return `${hours>=24 ? Math.floor(hours/24)+'d ' : ''}${hours%24}h ${String(minutes%60).padStart(2,'0')}m`;
}

function queueLabel(reason) {
  const key=reasonKey(reason);
  const labels={resources:'Resources',priority:'Priority',jobarraytasklimit:'Array limit',
    dependency:'Dependency',dependencyneversatisfied:'Unmet dependency',invaliddependency:'Unmet dependency',
    begintime:'Start time',reqnodenotavail:'Node unavailable',partitiondown:'Partition down',
    partitioninactive:'Partition inactive',jobhelduser:'User hold',jobheldadmin:'Admin hold',
    qosnotallowed:'QoS not allowed',invalidqos:'Invalid QoS'};
  if(Object.hasOwn(labels,key)) return labels[key];
  if(key.startsWith('qos')) return 'QoS limit';
  if(key.startsWith('assoc') || key.startsWith('maxjobsper')) return 'Account limit';
  if(!key || key==='none' || key==='unknown') return 'Reason unavailable';
  return reason;
}

function queuedDetail(job,id,when,timing,personal,number) {
  const request=pendingFitRequest(job);
  const submitted=queueAge(timing.submitted), eligible=queueAge(timing.eligible);
  return el('div',{id:id+'-queue',class:'queued-detail',role:'group','aria-label':`Queue details for job ${job.id ?? 'unknown'}`,
    'data-observed-at':when || '',title:when ? 'Queue ages as of '+dateTime(when) : 'Queue observation time unavailable'},
    el('div',{class:'queued-ages'},
      el('span',{id:id+'-submitted','data-seconds':timing.submitted,title:submitted ? 'Submitted '+dateTime(job.submit_time*1000) : ''},
        submitted ? ['Submitted ',el('strong',{},submitted),' ago'] : 'Submission time unknown'),
      el('span',{id:id+'-eligible','data-seconds':timing.eligible,title:eligible ? 'Eligible since '+dateTime(job.eligible_time*1000) : ''},
        eligible ? ['Eligible ',el('strong',{},eligible)] : 'Eligibility not established')),
    el('span',{class:'queued-explanation'},queueReason(job.reason),
      job.reason && job.reason!=='None' && job.reason!==queueLabel(job.reason) ?
        el('code',{id:id+'-reason',title:'Slurm pending reason'},job.reason) : null),
    el('div',{class:'queued-actions'},
      request && el('button',{id:id+'-fit',type:'button','aria-controls':'planner-fit',
        'aria-label':'Check fit for job '+number,title:'Check available nodes using this request',
        onclick:event=>event.currentTarget.dispatchEvent(new CustomEvent('fit-request',{bubbles:true,
          detail:{request,id:'#'+number,when,personal}}))},'Check fit ↓'),
      el('button',{id:id+'-compare',class:'queued-compare',type:'button','aria-controls':'planner-panel',
        'aria-label':`Compare waits for job ${job.id ?? 'request'} with similar lab requests`,
        title:'Compare the partition, requested GPU model and GPU count across the lab',
        onclick:event=>event.currentTarget.dispatchEvent(new CustomEvent('compare-request',{bubbles:true,
          detail:{partition:job.partition,gpus:job.gpus,gpu_types:job.gpu_types}}))},'Compare waits ↓')));
}

function requestedMemory(job) {
  try {
    if(job.requested_memory_bytes!=null && BigInt(job.requested_memory_bytes)>0n) return bytes(job.requested_memory_bytes)+' RAM';
  } catch {}
  return 'RAM request not reported';
}

// Keep the original path for copying and for the expanded, selectable text.
export function folderLabel(job) {
  if(!job.folder) return '';
  const parts=job.folder.split('/').filter(Boolean);
  const tail=parts.at(-1);
  if(!tail) return job.folder;
  // Short output directories (e.g. J42) need their parent for context.
  return parts.slice(job.folder_source==='output' || job.folder_source==='error' || tail.length<=5 ? -2 : -1).join('/');
}

// A refresh rebuilds the rows while someone may still be copying a path.
// Only restore a complete selection on the same job with the same folder.
export function rememberJobPath() {
  const selection=window.getSelection();
  if(!selection || selection.isCollapsed) return;
  const node=selection.anchorNode;
  const path=node?.nodeType===Node.TEXT_NODE ? node.parentElement : node;
  if(!path?.matches?.('.job-path[id]') || !path.contains(selection.focusNode) ||
      selection.toString()!==path.textContent) return;
  const {id,textContent}=path;
  return ()=>{
    const next=document.getElementById(id);
    if(next?.textContent===textContent && next.closest('details[open]') && !next.closest('[hidden]'))
      selection.selectAllChildren(next);
  };
}

function copyFolder(job,id) {
  const feedback=el('span',{class:'job-copy-feedback',role:'status'});
  let timer;
  const button=el('button',{class:'job-copy',id:id+'-copy',type:'button',title:'Copy folder path',
    'aria-label':`Copy folder path for job ${job.id}`,onclick:async()=>{
      try {
        await navigator.clipboard.writeText(job.folder);
        feedback.textContent='Copied';
      } catch {
        const path=document.getElementById(id+'-path');
        if(path?.textContent!==job.folder || path.closest('[hidden]')) return;
        path.closest('details').open=true;
        window.getSelection()?.selectAllChildren(path);
        feedback.textContent='Path selected for manual copy';
      }
      clearTimeout(timer);
      timer=setTimeout(()=>{feedback.textContent='';},2200);
    }},el('span',{'aria-hidden':'true'}));
  return el('div',{class:'job-copy-action'},button,feedback);
}

function jobFacts(job,id,when,timing,source,personal,number) {
  const nodes=Number.isSafeInteger(job.requested_nodes) && job.requested_nodes>0 ?
    quantity(job.requested_nodes,'node') : 'Node count not reported';
  const start=epoch(job.start_time);
  const fact=(title,value)=>el('div',{class:'job-fact'},el('dt',{},title),el('dd',{},value));
  return el('div',{class:'job-detail-body'},
    el('dl',{class:'job-facts'},
      job.partition ? fact('Partition',job.partition) : null,
      job.pending ? fact('Requested',nodes+' · '+requestedMemory(job)) :
        start ? fact('Started',dateTime(start*1000)) : null,
      job.folder ? fact(source,el('code',{class:'job-path',id:id+'-path'},job.folder)) : fact('Folder','Unavailable'),
      job.workdir && job.folder && job.workdir!==job.folder ?
        fact('Launch directory',el('code',{class:'job-path'},job.workdir)) : null),
    job.pending ? queuedDetail(job,id,when,timing,personal,number) : null);
}

function jobEntry(job,group,when,index) {
  const task=job.array_task_id ?? job.array_task_string;
  const number=job.array_job_id && task!=null ? `${job.array_job_id}_${task}` : String(job.id ?? '—');
  // Slurm may split one array job ID across several pending task ranges.
  const range=job.array_task_string ? '-'+encodeURIComponent(job.array_task_string) : '';
  const id=`job-${group}-${job.id ?? 'unknown-'+index}-${job.array_task_id ?? 'main'}${range}`;
  const status=job.state[0]+job.state.slice(1).toLowerCase().replaceAll('_',' ');
  const timing=queueTiming(job,when);
  const elapsed=job.pending ? queueAge(timing.submitted) : job.state==='RUNNING' ? runtime(job.start_time,when) : null;
  const clock=job.pending ? 'Since submission' : 'Running time';
  const source={output:'Output folder',error:'Error log folder',workdir:'Working folder'}[job.folder_source] || 'Folder';
  const resource=job.gpus===0 ? null : job.gpus==null ? 'GPUs unknown' : allocationLabel(job);
  const placement=job.pending ? queueLabel(job.reason) : deviceLabels(job).join(' · ');
  const name=job.name || 'Unnamed job';
  const jobId='#'+number+(job.id!=null && task!=null && job.array_job_id && job.array_job_id!==job.id ? ' · ID '+job.id : '');
  return el('li',{class:'job-row'+(job.pending ? ' queued-job' : '')},
    el('details',{class:'job-details',id:id+'-details'},
      el('summary',{class:'job-summary',id:id+'-toggle'},
        el('span',{class:'job-identity'},el('strong',{class:'job-name',title:name},name),
          el('span',{class:'job-number',title:jobId},jobId)),
        el('span',{class:'job-state '+(job.pending ? 'waiting' : job.state==='RUNNING' ? 'running' : '')},status),
        el('span',{class:'job-elapsed',title:clock},el('span',{class:'job-sr'},clock+' '),elapsed || '—'),
        el('span',{class:'job-hardware'},
          resource ? [el('strong',{},resource),el('span',{class:'job-separator'},' · ')] : null,
          quantity(job.cpus,'CPU'),job.pending ? el('span',{class:'job-requested'},' requested') : null),
        el('span',{class:'job-placement',title:job.pending ? queueReason(job.reason) : placement},
          job.pending ? el('span',{class:'job-sr'},'Wait reason ') : null,placement),
        el('span',{class:'job-folder',title:job.folder ? source+' · '+job.folder : 'Folder unavailable'},
          job.folder ? el('bdi',{dir:'ltr'},folderLabel(job)) : '—')),
      jobFacts(job,id,when,timing,source,group==='personal',number)),
    job.folder ? copyFolder(job,id) : null);
}

function jobGroup(snapshot,view,source,onlyQueue) {
  const {group,key,data,title,account,rows}=source;
  const section=snapshot.sections.compute;
  const id='jobs-'+group;
  const excluded=group==='cryosparc' && data?.excluded_records;
  // Keep the last check visible for an individual account, even with no matches.
  if(!onlyQueue && view.jobs!=='all' && rows && !rows.length && !excluded) return null;
  const missing=!data ? (section.refreshing ? 'Checking Slurm…' : 'Job reading unavailable. See collection details.') :
    !rows ? count(data.running_records)+' active · '+count(data.pending_records)+' pending. Job details unavailable in this saved summary.' :
    !data.rows.length ? 'No active or pending jobs.' : `No ${view.jobs} jobs.`;
  const closed=rows?.length && view.collapsedJobs.has(id);
  const body=rows?.length ? el('ul',{id:id+'-list',class:'job-list','aria-label':title,hidden:closed},
    rows.map((job,index)=>jobEntry(job,group,section.data.checks?.[key]?.last_success_at,index))) :
    el('p',{class:'job-empty help'},missing);
  const toggle=rows?.length ? el('button',{id:id+'-toggle',class:'job-group-toggle',type:'button',
    title:'Show or hide jobs for '+account,'aria-controls':body.id,'aria-expanded':String(!closed),onclick:event=>{
      body.hidden=!body.hidden;
      if(body.hidden) view.collapsedJobs.add(id); else view.collapsedJobs.delete(id);
      event.currentTarget.setAttribute('aria-expanded',String(!body.hidden));
    }},title,el('span',{class:'job-group-count'},count(rows.length)),
    el('span',{class:'job-sr'},rows.length===1 ? ' job' : ' jobs')) : title;
  return el('section',{id,class:'job-group','aria-labelledby':id+'-title'},
    el('div',{class:'job-group-heading'},
      el('h3',{id:id+'-title'},toggle),
      data && (data.running_records || !rows) && view.jobs!=='pending' ?
        el('span',{class:'job-totals'},data.gpus===0 ? null : quantity(data.gpus,'GPU')+' · ',
          quantity(data.cpus,'CPU')+' allocated') : null,
      el('span',{class:'source-stamp',id:id+'-stamp','data-queue-check':key})),
    body,
    excluded ? el('p',{class:'job-excluded help'},
      `Slurm reported no verified lab folder for ${quantity(excluded,'service account job')}. These jobs are excluded.`) : null);
}

function jobFilters(sources,partial,view,onChange) {
  const complete=!partial && sources.every(source=>source.rows!==null);
  const counts={all:0,active:0,pending:0};
  if(complete) for(const {data} of sources) {
    counts.all+=data.rows.length;
    for(const job of data.rows) counts[job.pending ? 'pending' : 'active']++;
  }
  return el('div',{role:'group',class:'job-options','aria-label':'Filter jobs by state'},
    [['all','All jobs'],['active','Active'],['pending','Pending']].map(([key,label])=>
      el('button',{id:'jobs-'+key,type:'button','aria-pressed':String(view.jobs===key),onclick:()=>{
        if(view.jobs===key) return;
        view.jobs=key;
        view.collapsedJobs.clear();
        onChange();
      }},label,complete ? el('span',{class:'job-filter-count'},count(counts[key])) : null)));
}

export function renderJobs(snapshot,view,onChange,model,selected,picker) {
  const compute=snapshot.sections.compute.data;
  const sources=[];
  if(!selected || selected.owner) sources.push({group:'personal',key:'jobs',data:compute?.own,
    account:snapshot.account,title:snapshot.personal_only ? snapshot.account : 'My jobs'});
  if(hasService(snapshot) && (!selected || selected.service)) sources.push({group:'cryosparc',
    key:'cryosparc_jobs',data:compute?.cryosparc,account:snapshot.service_account,title:'Lab CryoSPARC'});
  let partial=false;
  for(const row of model.rows) {
    if(row.owner || row.service || (selected && selected.name!==row.name)) continue;
    if(!selected && !row.jobs) {partial=true;continue;}
    if(!selected && row.jobs.rows?.length===0) continue;
    sources.push({group:'member-'+row.name,key:'lab_jobs',data:row.jobs,account:row.name,title:row.label || row.name});
  }
  view.collapsedJobs ??= new Set();
  for(const source of sources) {
    source.rows=Array.isArray(source.data?.rows) ? jobRows(source.data,view.jobs) : null;
  }
  const groups=sources.map(source=>jobGroup(snapshot,view,source,sources.length===1)).filter(Boolean);
  const hasRows=sources.some(source=>source.rows?.length);
  return el('div',{},
    el('div',{class:'job-controls'},
      el('h2',{id:'jobs-title'},snapshot.personal_only ? 'My jobs' : labName(snapshot)+' jobs'),
      picker,jobFilters(sources,partial,view,onChange)),
    hasRows ? el('div',{class:'job-columns','aria-hidden':'true'},['Job','Status','Elapsed','Resources','Node or wait reason','Folder'].map(text=>el('span',{},text))) : null,
    groups.length ? groups : el('p',{class:'job-empty help'},'No '+view.jobs+' jobs in the reported queues.'),
    partial ? el('p',{class:'help job-empty warning-text'},'Other member queues are unavailable.') : null);
}

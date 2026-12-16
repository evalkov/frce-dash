import {hasService,labName} from './scope.js';
import {el, count, age, badge, dateTime, bytes} from './ui.js';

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
    Date.now()-Date.parse(when)<=section.cadence_seconds*2000);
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

function queuedDetail(job,id,when) {
  const timing=queueTiming(job,when);
  const submitted=queueAge(timing.submitted), eligible=queueAge(timing.eligible);
  return el('div',{id:id+'-queue',class:'queued-detail',role:'group','aria-label':`Queue details for job ${job.id ?? 'unknown'}`,
    'data-observed-at':when || '',title:when ? 'Queue ages as of '+dateTime(when) : 'Queue observation time unavailable'},
    el('div',{class:'queued-ages'},
      el('span',{id:id+'-submitted','data-seconds':timing.submitted,title:submitted ? 'Submitted '+dateTime(job.submit_time*1000) : ''},
        submitted ? ['Submitted ',el('strong',{},submitted),' ago'] : 'Submission time unknown'),
      el('span',{id:id+'-eligible','data-seconds':timing.eligible,title:eligible ? 'Eligible since '+dateTime(job.eligible_time*1000) : ''},
        eligible ? ['Eligible ',el('strong',{},eligible)] : 'Eligibility not established')),
    el('span',{class:'queued-explanation'},queueReason(job.reason)),
    el('button',{id:id+'-compare',class:'queued-compare',type:'button','aria-controls':'planner-panel',
      'aria-label':`Compare waits for job ${job.id ?? 'request'} with similar lab requests`,
      title:'Compare the partition, requested GPU model and GPU count across the lab',
      onclick:event=>event.currentTarget.dispatchEvent(new CustomEvent('compare-request',{bubbles:true,
        detail:{partition:job.partition,gpus:job.gpus,gpu_types:job.gpu_types}}))},'Compare waits ↓'));
}

function requestedMemory(job) {
  try {
    if(job.requested_memory_bytes!=null && BigInt(job.requested_memory_bytes)>0n) return bytes(job.requested_memory_bytes)+' RAM requested';
  } catch {}
  return 'RAM request not reported';
}

function jobFolder(job, id) {
  if(!job.folder) return el('span',{class:'help job-folder'},'Folder unavailable');
  const source={output:'Output folder',error:'Error log folder',workdir:'Working folder'}[job.folder_source] || 'Folder';
  const feedback=el('span',{class:'job-copy-feedback',role:'status'});
  const copy=el('button',{class:'job-copy',id:id+'-copy',type:'button',title:'Copy folder path',
    'aria-label':`Copy folder path for job ${job.id}`,onclick:async()=>{
      try {
        await navigator.clipboard.writeText(job.folder);
        feedback.textContent='Copied';
      } catch {
        feedback.textContent='Select the path to copy';
      }
      setTimeout(()=>{feedback.textContent='';},2200);
    }},el('span',{'aria-hidden':'true'}));
  const offset=job.folder.lastIndexOf('/')+1;
  const path=el('code',{class:'job-path'},job.folder.slice(0,offset),el('strong',{},job.folder.slice(offset)));
  const alternate=job.workdir && job.workdir!==job.folder;
  return el('div',{class:'job-folder'},
    el('div',{class:'job-folder-meta'},alternate ?
      el('details',{id:id+'-workdir'},el('summary',{id:id+'-workdir-toggle'},source+' · launch directory'),
        el('div',{},'Slurm working directory ',el('code',{},job.workdir))) : source,feedback),
    path,copy);
}

function jobEntry(job,group,when,index) {
  const task=job.array_task_id ?? job.array_task_string;
  const number=job.array_job_id && task!=null ? `${job.array_job_id}_${task}` : String(job.id ?? '—');
  const id=`job-${group}-${job.id ?? 'unknown-'+index}-${job.array_task_id ?? 'main'}`;
  const status=job.state[0]+job.state.slice(1).toLowerCase().replaceAll('_',' ');
  const elapsed=job.state==='RUNNING' ? runtime(job.start_time,when) : null;
  const reason=job.pending && job.reason && job.reason!=='None' ? job.reason : null;
  const requestedNodes=Number.isSafeInteger(job.requested_nodes) && job.requested_nodes>0 ? quantity(job.requested_nodes,'node')+' requested' : 'Node count not reported';
  return el('li',{class:'job-row'+(job.pending ? ' queued-job' : '')},
    el('div',{class:'job-identity'},el('strong',{},job.name || 'Unnamed job'),
      el('small',{},'#'+number,number!==String(job.id) ? ' · ID '+job.id : '',job.partition ? ' · '+job.partition : '')),
    el('div',{class:'job-state'},
      badge(status,job.pending ? 'warning' : job.state==='RUNNING' ? 'good' : 'neutral'),
      reason ? el('small',{id:id+'-reason',title:'Raw Slurm pending reason'},reason) : null,
      elapsed ? el('small',{title:'Started '+dateTime(job.start_time*1000)},elapsed) : null),
    el('div',{class:'job-hardware'},el('strong',{},allocationLabel(job)),
      el('small',{},quantity(job.cpus,'CPU')),job.pending ? el('small',{class:'queued-memory'},requestedMemory(job)) : null),
    el('div',{class:'job-placement'},job.pending ?
      [el('strong',{},'Requested'),el('small',{class:'queued-nodes'},requestedNodes),el('small',{},'No node assigned')] :
      deviceLabels(job).map(label=>el('span',{class:'mono'},label))),
    jobFolder(job,id),job.pending ? queuedDetail(job,id,when) : null);
}

function jobGroup(snapshot, filter, service, member) {
  const section=snapshot.sections.compute;
  const group=member ? 'member-'+member.name : service ? 'cryosparc' : 'personal';
  const key=member ? 'lab_jobs' : service ? 'cryosparc_jobs' : 'jobs';
  const data=member ? member.jobs : section.data?.[service ? 'cryosparc' : 'own'];
  const title=member ? member.label : service ? 'Lab CryoSPARC' : 'My jobs';
  const id='jobs-'+group;
  const account=member?.name || data?.account || (service ? snapshot.service_account : snapshot.account);
  const rows=Array.isArray(data?.rows) ? jobRows(data,filter) : null;
  const missing=!data ? (section.refreshing ? 'Checking Slurm…' : 'Job reading unavailable. See collection details.') :
    !rows ? 'Job details unavailable in this saved summary.' :
    !data.rows.length ? 'No active or pending jobs.' : `No ${filter} jobs.`;
  return el('section',{id,class:'job-group','aria-labelledby':id+'-title'},
    el('div',{class:'job-group-heading'},
      el('h3',{id:id+'-title'},title),
      el('span',{class:'job-user mono'},account),
      data ? el('div',{class:'job-totals'},
        el('span',{},`${count(data.running_records)} active · ${count(data.pending_records)} pending`),
        el('strong',{},`${quantity(data.cpus,'CPU')} · ${quantity(data.gpus,'GPU')}`)) : null,
      el('span',{class:'source-stamp',id:id+'-stamp','data-queue-check':key})),
    rows?.length ? el('ul',{class:'job-list','aria-label':title},rows.map((job,index)=>
      jobEntry(job,group,section.data.checks?.[key]?.last_success_at,index))) :
      el('p',{class:'job-empty help'},missing),
    service && data?.excluded_records ? el('p',{class:'job-excluded help'},
      `Slurm reported no verified lab folder for ${quantity(data.excluded_records,'service account job')}. These jobs are excluded.`) : null);
}

export function renderJobs(snapshot,view,onChange,model,selected,picker) {
  const people=model.rows.filter(r=>!r.service && !r.owner &&
    (selected ? selected.name===r.name : r.jobs?.rows?.length));
  return el('div',{},el('div',{class:'job-controls'},
    el('h2',{id:'jobs-title'},snapshot.personal_only ? 'My jobs' : labName(snapshot)+' jobs'),
    picker,
    el('div',{role:'group',class:'job-options','aria-label':'Filter jobs by state'},
      ['all','active','pending'].map(key=>el('button',{id:'jobs-'+key,type:'button',
        'aria-pressed':String(view.jobs===key),onclick:()=>{view.jobs=key;onChange();}},
        key==='all' ? 'All jobs' : key==='active' ? 'Active' : 'Pending')))),
    !selected || selected.owner ? jobGroup(snapshot,view.jobs,false) : null,
    hasService(snapshot) && (!selected || selected.service) ? jobGroup(snapshot,view.jobs,true) : null,
    people.map(row=>jobGroup(snapshot,view.jobs,false,row)),
    !snapshot.sections.compute.data?.lab && model.rows.some(r=>!r.owner && !r.service) && !selected ?
      el('p',{class:'help job-empty warning-text'},'Other member queues are unavailable.') : null,
    el('p',{class:'help job-note'},'GPU IDs are local to each node. Pending requests are excluded from allocation totals.'));
}

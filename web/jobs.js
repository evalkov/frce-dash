import {el, count, age, badge, dateTime} from './ui.js';

export function jobOverview(data) {
  const groups=[data?.own,data?.cryosparc,...(data?.lab?.accounts || [])];
  if(groups.some(group=>!group)) return null;
  const total=key=>groups.every(group=>group[key]!=null) ? groups.reduce((n,group)=>n+group[key],0) : null;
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

function jobEntry(job,group,when) {
  const task=job.array_task_id ?? job.array_task_string;
  const number=job.array_job_id && task!=null ? `${job.array_job_id}_${task}` : String(job.id ?? '—');
  const id=`job-${group}-${job.id}-${job.array_task_id ?? 'main'}`;
  const status=job.state[0]+job.state.slice(1).toLowerCase().replaceAll('_',' ');
  const elapsed=job.state==='RUNNING' ? runtime(job.start_time,when) : null;
  const reason=job.pending && job.reason && job.reason!=='None' ? job.reason : null;
  return el('li',{class:'job-row'},
    el('div',{class:'job-identity'},el('strong',{},job.name || 'Unnamed job'),
      el('small',{},'#'+number,number!==String(job.id) ? ' · ID '+job.id : '',job.partition ? ' · '+job.partition : '')),
    el('div',{class:'job-state'},
      badge(status,job.pending ? 'warning' : job.state==='RUNNING' ? 'good' : 'neutral'),
      reason ? el('small',{title:'Slurm pending reason'},reason) : null,
      elapsed ? el('small',{title:'Started '+dateTime(job.start_time*1000)},elapsed) : null),
    el('div',{class:'job-hardware'},el('strong',{},allocationLabel(job)),
      el('small',{},quantity(job.cpus,'CPU'))),
    el('div',{class:'job-placement'},job.pending ?
      [el('strong',{},'Requested'),el('small',{},'No node assigned')] :
      deviceLabels(job).map(label=>el('span',{class:'mono'},label))),
    jobFolder(job,id));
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
    rows?.length ? el('ul',{class:'job-list','aria-label':title},rows.map(job=>
      jobEntry(job,group,section.data.checks?.[key]?.last_success_at))) :
      el('p',{class:'job-empty help'},missing),
    data?.excluded_records ? el('p',{class:'job-excluded help'},
      `Slurm reported no Valkov lab folder for ${quantity(data.excluded_records,'service account job')}. These jobs are excluded.`) : null);
}

export function renderJobs(snapshot,view,onChange,model,selected,picker) {
  const people=model.rows.filter(r=>!r.service && !r.owner && !r.former &&
    (selected ? selected.name===r.name : r.jobs?.rows?.length));
  return el('div',{},el('div',{class:'job-controls'},
    el('div',{},el('p',{class:'eyebrow'},'SLURM · ALL PARTITIONS'),el('h2',{id:'jobs-title'},'Valkov lab jobs')),
    picker,
    el('div',{role:'group',class:'job-options','aria-label':'Filter jobs by state'},
      ['all','active','pending'].map(key=>el('button',{id:'jobs-'+key,type:'button',
        'aria-pressed':String(view.jobs===key),onclick:()=>{view.jobs=key;onChange();}},
        key==='all' ? 'All jobs' : key==='active' ? 'Active' : 'Pending')))),
    !selected || selected.owner ? jobGroup(snapshot,view.jobs,false) : null,
    !selected || selected.service ? jobGroup(snapshot,view.jobs,true) : null,
    people.map(row=>jobGroup(snapshot,view.jobs,false,row)),
    selected?.former ? el('p',{class:'help job-empty'},'Former members are included in history and storage only.') : null,
    !snapshot.sections.compute.data?.lab && model.rows.length && !selected ?
      el('p',{class:'help job-empty warning-text'},'Other member queues are unavailable.') : null,
    el('p',{class:'help job-note'},'GPU IDs are local to each node. Pending requests are excluded from allocation totals.'));
}

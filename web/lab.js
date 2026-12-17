import {hasService} from './scope.js';
import {renderAccountShare} from './accounts.js';
import {isRecent, age, bytes, count, el} from './ui.js';
import {historySeries, hours} from './history.js';
import {signedBytes} from './sunburst.js';
import {poolSamples, storageDates, storageSeries} from './trends.js';

const pools=['1','2'];
const fields=['running_records','pending_records','gpus','cpus'];
const same=(member,entry)=>entry && (entry.name ?? entry.account)===member.name &&
  (entry.id==null || member.id===entry.id);
const sum=values=>values.length && values.every(v=>v!=null) ? values.reduce((a,b)=>a+b) : null;

function roster(status) {
  const {compute,quotas,lab_history}=status.sections;
  const live=compute.data?.lab?.members;
  if(status.personal_only) {
    const owner=live?.find(m=>m.name===status.account);
    const quota=pools.map(n=>quotas.data?.pools?.[n]?.you).find(q=>q?.name===status.account);
    return [{name:status.account,label:status.account,id:owner?.id ?? quota?.id,owner:true,service:false}];
  }
  const history=(lab_history?.data?.members || []).filter(m=>!m.former);
  const reports=pools.flatMap(n=>quotas.data?.['members_'+n]?.members || []);
  // The queue roster wins over older snapshots. Only quota reports can add
  // former members, even if a cached Slurm report still contains them.
  const current=live || (history.length ? history : reports);
  const members=new Map();
  const seen=new Set();
  for(const entry of [...current.filter(m=>!m.former),...reports.filter(m=>m.former)]) {
    const ids=new Set(reports.filter(r=>r.name===entry.name && r.id!=null).map(r=>r.id));
    const m=entry.id==null && ids.size===1 ? {...entry,id:[...ids][0]} : entry;
    if(members.has(m.name) || (m.id!=null && seen.has(m.id))) continue;
    const service=hasService(status) && m.name===status.service_account && m.name!==status.account;
    const owner=m.name===status.account;
    const label=service ? 'CryoSPARC' : m.label || m.name;
    members.set(m.name,{...m,owner,service,label});
    if(m.id!=null) seen.add(m.id);
  }
  return [...members.values()];
}

function storage(status,member,pool,dates) {
  const report=status.sections.quotas.data?.['members_'+pool];
  const own=status.sections.quotas.data?.pools?.[pool]?.you;
  const row=status.personal_only ? (same(member,own) ? own : null) : report?.rows?.find(r=>same(member,r));
  const series=storageSeries(poolSamples(status,status.storage_history,pool,member),dates);
  const used=row?.used_bytes!=null ? BigInt(row.used_bytes) : null;
  // A retained chart may predate an omitted or changed quota reading.
  const change=row && series.last?.used_bytes===row.used_bytes ? series.change : null;
  return {used,change,from:series.first?.first_at};
}

export function labModel(status,range='3m') {
  const {compute,history,lab_history}=status.sections;
  const data=compute.data;
  const dates=storageDates(range);
  const storageRows=roster(status).map(member=>({
    ...member,pools:pools.map(n=>storage(status,member,n,dates))
  }));
  const rows=storageRows.filter(m=>!m.former).map(member=>{
    const jobs=member.owner ? data?.own : member.service ? data?.cryosparc :
      data?.lab?.accounts?.find(a=>same(member,a));
    const past=member.owner ? history.data : lab_history?.data?.accounts?.find(a=>same(member,a));
    const reading=past?.account===member.name && past.days?.length ? past : null;
    return {...member,jobs,reading};
  });
  // Use the same calendar window for both sources even if one refresh
  // crosses midnight or a stale reading ends on a previous day.
  const last=rows.map(r=>r.reading?.days.at(-1).date).filter(Boolean).sort().at(-1);
  const first=last && storageDates(range,last+'T12:00:00Z')[0];
  for(const row of rows) {
    if(!row.reading) continue;
    const days=row.reading.days.filter(day=>day.date>=first);
    if(!days.length) continue;
    const total=historySeries(days,range).total;
    row.cpu=total.cpu_seconds;
    row.gpu=total.gpu_seconds;
  }
  const rank=r=>r.former ? 3 : r.owner ? 0 : r.service ? 1 : 2;
  rows.sort((a,b)=>rank(a)-rank(b) || (b.gpu || 0)-(a.gpu || 0) || a.label.localeCompare(b.label));
  storageRows.sort((a,b)=>rank(a)-rank(b) || a.label.localeCompare(b.label));
  const measured=rows.filter(r=>r.gpu!=null);
  const totals={
    jobs:Object.fromEntries(fields.map(key=>[key,sum(rows.map(row=>row.jobs?.[key]))])),
    gpu:sum(measured.map(r=>r.gpu)),cpu:sum(measured.map(r=>r.cpu)),
    pools:pools.map((pool,i)=>{
      const known=storageRows.map(r=>r.pools[i].used).filter(v=>v!=null);
      const used=sum(known);
      const series=storageSeries(poolSamples(status,status.storage_history,pool),dates);
      const change=used!=null && series.last?.used_bytes===String(used) ? series.change : null;
      return {used,change,from:series.first?.first_at,reported:known.length};
    })
  };
  return {rows,storageRows,totals,personalOnly:status.personal_only,measured:measured.length,range,first};
}

export function chartHistory(status,model,member) {
  const {history,lab_history:lab}=status.sections;
  if(model.personalOnly || !model.rows.length || member?.owner) return history;
  if(member) return {...lab,data:member.reading};
  const inputs=model.rows.flatMap(row=>row.reading ? [row.reading] : []);
  if(!inputs.length) return {...lab,data:null};
  // Align readings by date, including stale snapshots from the previous day.
  const days=new Map();
  let skipped=0,estimated=0;
  for(const series of inputs) {
    skipped+=series.skipped || 0;
    estimated+=series.estimated || 0;
    for(const point of series.days) {
      if(!days.has(point.date)) days.set(point.date,{date:point.date,gpu_seconds:0,cpu_seconds:0,models:Object.create(null)});
      const d=days.get(point.date);
      d.gpu_seconds+=point.gpu_seconds;
      d.cpu_seconds+=point.cpu_seconds;
      for(const [type,n] of Object.entries(point.models)) d.models[type]=(d.models[type] || 0)+n;
    }
  }
  const sorted=[...days.values()].sort((a,b)=>a.date.localeCompare(b.date));
  const first=storageDates('3m',sorted.at(-1).date+'T12:00:00Z')[0];
  const ordered=sorted.filter(day=>day.date>=first);
  const sources=[...(model.rows.some(r=>r.owner) ? [history] : []),...(model.rows.some(r=>!r.owner) ? [lab] : [])];
  const states=sources.map(s=>s?.collection_state);
  const cached=states.some(k=>!['ok','partial'].includes(k));
  const incomplete=inputs.length<model.rows.length;
  const partial=states.includes('partial') || incomplete;
  return {...sources[0],collection_state:cached ? 'error' : partial ? 'partial' : 'ok',
    refreshing:sources.some(s=>s?.refreshing),data:{account:'Whole lab',days:ordered,skipped,estimated,
      observed_at:inputs.map(d=>d.observed_at).sort()[0],
      coverage:incomplete ? `History available for ${inputs.length} of ${model.rows.length} accounts.` : '',
      first_record_date:ordered.find(d=>d.cpu_seconds)?.date}};
}

export function accountPicker(id,model,member,onSelect) {
  if(model.personalOnly || !model.rows.length) return null;
  const select=el('select',{id,'aria-label':'Account for jobs and history',onchange:e=>onSelect(e.target.value)},
    el('option',{value:''},'Whole lab'),model.rows.map(r=>
      el('option',{value:r.name},r.label+(r.owner ? ' · you' : ''))));
  select.value=member?.name || '';
  return select;
}

function hourCell(row,key,max,all) {
  const value=row[key];
  const text=value==null ? '—' : row.reading?.records===0 ? 'No records' : hours(value);
  return el('td',{class:'lab-hours '+key},
    !all && value>0 ? el('span',{class:'lab-track','aria-hidden':'true'},
      el('i',{style:{width:(value/max*100)+'%'}})) : null,
    el('span',{id:all ? 'lab-total-'+key+'-hours' : undefined,class:text==='No records' ? 'lab-missing' : ''},text));
}

const startDate=from=>from && new Date(from).toLocaleDateString(undefined,{timeZone:'America/New_York',month:'short',day:'numeric'});

function poolCell(value,i,total) {
  const {used,change,from,reported}=value;
  return el('td',{class:'lab-used'},
    el('span',{id:total ? 'lab-total-pool-'+(i+1) : undefined,title:reported!=null ? reported+' accounts reporting' : undefined},bytes(used)),
    el('small',{title:change==null ? 'No comparable readings' : 'Net change since '+startDate(from),
      class:change>0n ? 'more' : change<0n ? 'less' : ''},used==null ? '' : change==null ? '—' : signedBytes(change)));
}

function memberTable(model,view,select) {
  const {rows,totals}=model;
  const groups=[
    ['lab-live','Live jobs',['Active','Pending','GPUs','CPUs']],
    ['lab-hours','Compute hours',['GPU-hours','CPU-hours']],
    ['lab-storage','BeeGFS usage & change',['Pool 1 · SSD','Pool 2 · Capacity']]
  ];
  const columns=groups.flatMap(([group,,titles])=>titles.map((title,i)=>({group,id:group+'-col-'+i,title})));
  const peak=key=>Math.max(1,...rows.map(row=>row[key] || 0));
  const gpuPeak=peak('gpu'),cpuPeak=peak('cpu');
  function row(item,all=false) {
    const id=all ? 'lab-all' : 'lab-member-'+item.name;
    const active=all ? !view.focus : item.name===view.focus;
    const button=el('button',{id,type:'button','aria-pressed':String(active),
      title:all ? 'Show all jobs and lab history' : 'Show jobs and history for '+item.name,
      onclick:()=>select(all ? '' : item.name)},all ? 'Whole lab' : item.label,
      all ? null : item.owner ? el('small',{},'You') :
        item.service ? el('small',{},'Service') : null);
    const header=all ? 'lab-total-header' : 'lab-row-'+item.name;
    const cells=[
      ...fields.map(k=>el('td',{class:item.jobs?.[k] ? 'lab-busy' : 'lab-idle'},count(item.jobs?.[k]))),
      hourCell(item,'gpu',gpuPeak,all),hourCell(item,'cpu',cpuPeak,all),
      ...item.pools.map((v,i)=>poolCell(v,i,all))];
    cells.forEach((cell,i)=>{cell.headers=[header,columns[i].group,columns[i].id].join(' ');});
    return el('tr',{class:(all ? 'lab-total ' : '')+(active ? 'lab-selected' : '')},
      el('th',{id:header,scope:'row'},model.personalOnly ? item.label : button),cells);
  }
  return el('div',{id:'lab-table',class:'table-scroll',tabindex:0,role:'region',
    'aria-label':model.personalOnly ? 'My jobs, compute hours and storage' : 'Lab jobs, compute hours and storage'},
    el('table',{},el('thead',{},
      el('tr',{},el('td',{'aria-hidden':'true',headers:'lab-account-column'}),groups.map(([id,title,names])=>
        el('th',{id,colSpan:names.length,scope:'colgroup'},title))),
      el('tr',{},el('th',{id:'lab-account-column',scope:'col'},'Account'),columns.map(({id,title})=>el('th',{id,scope:'col'},title)))),
      el('tbody',{},model.personalOnly ? null : row(totals,true),rows.map(item=>row(item)))));
}

export function renderLab(status,model,view,rerender,select) {
  const n=model.rows.length;
  const storageCount=model.storageRows.length;
  const focused=model.rows.find(r=>r.name===view.focus);
  const columns=view.labColumns || 'jobs';
  const switcher=el('div',{class:'job-options lab-columns',role:'group','aria-label':'Account table columns'},
    [['jobs','Live jobs'],['hours','Hours'],['storage','Storage']].map(([key,title])=>
      el('button',{type:'button',id:'lab-columns-'+key,'aria-controls':'lab-table','aria-pressed':String(columns===key),
        onclick:()=>{view.labColumns=key;rerender();}},title)));
  const controls=el('div',{class:'job-options',role:'group','aria-label':'Account summary period'},
    [['7d','7 days'],['30d','30 days'],['3m','3 months']].map(([key,title])=>
      el('button',{type:'button',id:'lab-'+key,'aria-pressed':String(view.period===key),
        onclick:()=>{view.period=key;rerender();}},title)));
  const toolbar=document.getElementById('lab-controls');
  toolbar.dataset.columns=columns;
  toolbar.replaceChildren(...(n ? [switcher,controls] : []));
  if(!n) return el('div',{class:'panel-content help'},el('p',{},'Waiting for the FRCE group roster.'),
    el('p',{},hasService(status) ? 'Personal and CryoSPARC readings are shown below when available.' : 'Personal readings are shown below when available.'));
  const selection=model.personalOnly ? null : focused ?
    el('nav',{class:'lab-selection','aria-label':'Selected account details'},el('strong',{},focused.label),
      el('a',{href:'#jobs-panel'},'Jobs'),el('a',{href:'#history-panel'},'Utilization history'),el('a',{href:'#trends-panel'},'Storage history')) :
    el('span',{},'Select an account to filter jobs and history.');
  const coverage=model.totals.pools.map((p,i)=>`Pool ${i+1} · ${p.reported} of ${storageCount} reported`+
    (p.change!=null ? ' · change since '+startDate(p.from) : ''));
  const excluded=hasService(status) && status.sections.lab_history?.data?.excluded_records;
  const reported=model.rows.filter(r=>r.reading?.allocations>0).length;
  const historyCoverage=model.personalOnly ? 'Allocated hours are unavailable for this period.' : model.measured<n ? `Partial history · ${model.measured} of ${n} accounts checked for this period. ` :
    `Slurm returned allocations for ${reported} of ${n} accounts over three months. `;
  return el('div',{'data-columns':columns},
    renderAccountShare(status,focused),
    memberTable(model,view,select),
    el('div',{class:'lab-foot help'},
      selection,
      el('div',{class:'lab-coverage'},coverage.map(text=>el('span',{},text)),
        storageCount>n ? el('a',{href:'#trends-panel'},'Includes former members’ storage') : null),
      model.measured<n ? el('span',{class:'warning-text'},historyCoverage) : null,
      el('details',{id:'lab-notes'},el('summary',{id:'lab-notes-summary'},'Coverage & check times'),
        el('div',{id:'lab-stamp'}),
        el('p',{class:'share-note'},'FRCE shares compare running jobs and their allocations across all partitions in the same cluster reading. ',
          hasService(status) ? 'The cluster counts all service account jobs. The lab table only counts service jobs with a verified lab folder.' : ''),
        model.personalOnly ? el('p',{},'Your jobs across all partitions. Pool usage counts files you own across each pool.') :
        el('p',{},`${n-model.rows.filter(r=>r.service).length} current members${model.rows.some(r=>r.service) ? ' and 1 service account' : ''} across all partitions. `,
          'Bars compare accounts with the highest hours in each column. A dash means data is unavailable.'),
        model.personalOnly ? null : el('p',{},model.measured<n ? '' : historyCoverage,
          excluded ? `Excluded ${count(excluded)} CryoSPARC records without a verified lab folder. ` : '',
          'Pool totals count all files owned by reporting accounts. Changes compare the same accounts. Individual histories may start earlier.'))));
}

export function updateLabAge(status,online) {
  const target=document.getElementById('lab-stamp');
  if(!target) return;
  const {compute,quotas,lab_history,history}=status.sections;
  const members=roster(status).filter(m=>!m.former);
  const reads=[['Jobs',compute,['jobs',...(hasService(status) ? ['cryosparc_jobs'] : []),...(members.some(m=>!m.owner && !m.service) ? ['lab_jobs'] : [])]],
    ['Storage',quotas,status.personal_only ? ['users_1','users_2'] : ['members_1','members_2']],['Personal history',history],
    ...(members.some(m=>!m.owner) ? [['Lab history',lab_history]] : [])];
  const tags=reads.map(([title,section,keys])=>{
    const checks=keys?.map(k=>section?.data?.checks?.[k]);
    const times=checks ? checks.map(c=>c?.last_success_at) : [section?.data?.observed_at];
    const stamp=times.every(Boolean) && times.sort()[0];
    const cached=!online || !['ok','partial'].includes(section?.collection_state) ||
      checks?.some(c=>c?.state!=='ok') || !times.every(time=>isRecent(time,section?.cadence_seconds));
    const value=!stamp ? section?.refreshing ? 'checking' : 'unavailable' : (cached ? 'cached · ' : '')+age(stamp);
    return el('span',{class:cached ? 'warning-text' : ''},title+' '+value);
  });
  target.replaceChildren(...tags);
}

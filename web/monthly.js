import {hasService,labName} from './scope.js';
import {failureLabels} from './failures.js';
import {labModel} from './lab.js';
import {poolSamples,storageDates,storageSeries} from './trends.js';

const valid=n=>Number.isSafeInteger(n) && n>=0;
const label=(value,fallback)=>typeof value==='string' && value.trim() && !/[\\/]/.test(value) &&
  !/^\d+$/.test(value.trim()) ? value.trim() : fallback;
const today=now=>storageDates('7d',now).at(-1);

export function reportMonths(now=Date.now()) {
  // Use UTC arithmetic on the Eastern calendar labels to avoid DST shifts.
  const [year,month]=today(now).split('-').map(Number);
  return Array.from({length:4},(_,i)=>new Date(Date.UTC(year,month-1-i,1)).toISOString().slice(0,7));
}

function cached(section,at,now,online) {
  return !online || !['ok','partial'].includes(section.collection_state) ||
    !Number.isFinite(Date.parse(at)) || Math.abs(now-Date.parse(at))>(section.cadence_seconds || 3600)*2000;
}

function addCauses(totals,values) {
  for(const [cause,n] of Object.entries(values)) totals[cause]=(totals[cause] || 0)+n;
}

function accountRow(row,section,dates,first,now,online) {
  const reading=row.reading;
  const at=reading?.observed_at || null;
  const byDate=new Map((reading?.days || []).map(d=>[d.date,d]));
  const causes={};
  let cpu=0,gpu=0,days=0,failureDays=0;
  for(const date of dates) {
    // The dashboard clips older readings to the lab's common window if
    // one of the two accounting checks crosses an Eastern midnight.
    if(first && date<first) continue;
    const d=byDate.get(date);
    if(!d) continue;
    if(valid(d.cpu_seconds) && valid(d.gpu_seconds)) {
      cpu+=d.cpu_seconds;
      gpu+=d.gpu_seconds;
      days++;
    }
    // Old snapshots contain rolling failure counts only. Never add those
    // windows together or turn a missing daily count into an observed zero.
    const values=d.failures;
    if(values && typeof values==='object' && !Array.isArray(values) &&
       Object.entries(values).every(([cause,n])=>Object.hasOwn(failureLabels,cause) && valid(n))) {
      failureDays++;
      addCauses(causes,values);
    }
  }
  const partial=days<dates.length || failureDays<dates.length || section.collection_state==='partial' ||
    Boolean(reading?.skipped || reading?.failures?.undated);
  return {label:label(row.label,'Member'),days,failureDays,causes,at,partial,
    cpu:days ? cpu : null,gpu:days ? gpu : null,
    failures:failureDays ? Object.values(causes).reduce((a,b)=>a+b,0) : null,
    estimated:Boolean(reading?.estimated),cached:Boolean(reading && cached(section,at,now,online))};
}

function accountTotals(accounts,expected) {
  const sum=key=>accounts.reduce((n,row)=>n+(row[key] ?? 0),0);
  const days=sum('days'),failureDays=sum('failureDays');
  const causes={};
  for(const row of accounts) addCauses(causes,row.causes);
  return {cpu:days ? sum('cpu') : null,gpu:days ? sum('gpu') : null,
    failures:failureDays ? sum('failures') : null,causes,days,failureDays,
    expectedDays:accounts.length*expected,measured:accounts.filter(r=>r.days).length};
}

function storageRows(status,members,dates,now,online) {
  const history=status.storage_history || {};
  const errors=status.storage_history_errors || [];
  const current=dates.at(-1)===today(now);
  const rows=[];
  function add(scope,pool,name,former,samples,key) {
    const group=pool ? 'quotas' : 'filesystems';
    const section=status.sections[group];
    const check=section.data?.checks?.[key];
    const series=storageSeries(samples,dates);
    const {first,last,change,days}=series;
    // A fresh group check may omit individual accounts. Compare the sample
    // age too, but only for the month still being measured.
    const stale=cached(section,check?.last_success_at,now,online) || check?.state!=='ok' ||
      (current && cached(section,last?.observed_at,now,online)) || errors.includes(group) || errors.includes('read');
    const incomplete=pool==='1' && errors.some(k=>k==='import' || k==='member_import');
    // Only the active set of reported identities has a retained subtotal.
    // The requested count describes the latest roster, even for past months.
    const roster=scope==='cohort' ? section.data?.[key] : null;
    const reported=roster?.rows?.length, requested=roster?.requested ?? roster?.members?.length;
    rows.push({scope,pool,label:name,former,days:days.length,change,
      reported,requested,
      first:first ? BigInt(first.first_bytes) : null,last:last ? BigInt(last.used_bytes) : null,
      from:first?.first_at || null,at:last?.observed_at || null,cached:Boolean(last && stale),
      partial:days.length<dates.length || change==null || incomplete ||
        (scope==='cohort' && (!requested || reported!==requested))});
  }
  for(const pool of ['1','2']) {
    const key=(status.personal_only ? 'users_' : 'members_')+pool;
    // The saved subtotal is scoped to one exact reported membership. Never
    // add unrelated member endpoints to reconstruct a missing subtotal.
    if(!status.personal_only) add('cohort',pool,'Lab accounts',false,poolSamples(status,history,pool),key);
    const report=status.sections.quotas.data?.[key];
    const known=[...(report?.members || []),...(report?.rows || [])];
    for(const member of members) {
      if(!valid(member.id) || !member.name) continue;
      const conflict=known.some(m=>m.id!=null && (
        (m.id===member.id && m.name!==member.name) || (m.name===member.name && m.id!==member.id)));
      const samples=conflict ? [] : poolSamples(status,history,pool,member);
      add('member',pool,label(member.label,'Member'),Boolean(member.former),samples,key);
    }
  }
  const locations=status.sections.filesystems.data?.locations || status.storage_locations || [];
  for(const fs of locations) {
    const samples=history['fs-'+fs.id];
    if(fs.same_filesystem_as || (!samples && !['nfs','nfs4','cifs','beegfs'].includes(fs.filesystem_type))) continue;
    const name=fs.id==='beegfs' ? 'BeeGFS · all users and pools' :
      label(fs.label,'Network storage')+(fs.id==='home' ? ' · directory capacity' : ' · whole filesystem');
    add('filesystem',null,name,false,samples,fs.id);
  }
  return rows;
}

export function monthlyReport(status,month,online=true,now=Date.now()) {
  now=+new Date(now);
  const through=today(now);
  if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month>through.slice(0,7)) throw new RangeError('Invalid report month');
  const current=month===through.slice(0,7);
  const [year,m]=month.split('-').map(Number);
  const days=current ? Number(through.slice(-2)) : new Date(Date.UTC(year,m,0)).getUTCDate();
  const dates=Array.from({length:days},(_,i)=>month+'-'+String(i+1).padStart(2,'0'));
  const sections={compute:{},quotas:{},history:{},lab_history:{},filesystems:{},...status.sections};
  const snapshot={...status,sections};
  const model=labModel(snapshot);
  const accounts=model.rows.map(r=>accountRow(r,r.owner ? sections.history : sections.lab_history,dates,model.first,now,online));
  const totals=accountTotals(accounts,days);
  const storage=storageRows(snapshot,model.storageRows,dates,now,online);
  const sources=[...accounts,...storage];
  return {lab_name:labName(status),personal_only:status.personal_only,service_enabled:hasService(status),month,start:dates[0],end:dates.at(-1),days,current,accounts,totals,storage,
    partial:!accounts.length || sources.some(r=>r.partial),cached:!online || sources.some(r=>r.cached)};
}

function cell(value) {
  if(value==null) return '';
  if(typeof value!=='string') return String(value);
  // A quoted CSV cell can still be a spreadsheet formula. Keep labels as
  // text, while real negative byte deltas stay signed numeric values.
  let text=value.replace(/[\x00-\x1f\x7f]/g,' ').trim();
  if(/^[=+@\-＝＋＠－]/u.test(text)) text="'"+text;
  return '"'+text.replaceAll('"','""')+'"';
}

export function reportCsv(report) {
  const causes=Object.keys(failureLabels);
  const headers=['lab','month','start_et','end_et','month_to_date','scope','label','pool','former',
    'expected_days','measured_days','failure_days','cpu_seconds','gpu_seconds','cpu_hours','gpu_hours',
    'failures',...causes.map(c=>'failures_'+c.toLowerCase()),'first_bytes','last_bytes','change_bytes',
    'first_at','observed_at','source_has_estimates','cached','partial','reported_accounts','requested_accounts'];
  const lines=[headers.join(',')];
  const hours=seconds=>seconds==null ? null : Number((seconds/3600).toFixed(6));
  function add(scope,row) {
    const fields=[report.lab_name || labName(),report.month,report.start,report.end,report.current,scope,row.label,row.pool,row.former,
      row.expectedDays ?? report.days,row.days,row.failureDays,row.cpu,row.gpu,hours(row.cpu),hours(row.gpu),
      row.failures,...causes.map(c=>row.failureDays ? row.causes[c] || 0 : null),
      row.first,row.last,row.change,row.from,row.at,row.estimated,row.cached,row.partial,row.reported,row.requested];
    lines.push(fields.map(cell).join(','));
  }
  add('compute_total',{...report.totals,label:report.personal_only ? 'Account total' : 'Lab total (account-days)',
    estimated:report.accounts.some(r=>r.estimated),cached:report.accounts.some(r=>r.cached),
    partial:!report.accounts.length || report.accounts.some(r=>r.partial)});
  for(const row of report.accounts) add('compute',row);
  for(const row of report.storage) add(row.scope,row);
  return lines.join('\r\n')+'\r\n';
}

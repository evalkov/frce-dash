import {labName,profileKey} from './scope.js';
import {badge, bytes, count, disclosure, el} from './ui.js';
import {hours} from './history.js';
import {signedBytes} from './sunburst.js';
import {failureLabels} from './failures.js';
import {monthlyReport, reportCsv, reportMonths} from './monthly.js';

const monthName=new Intl.DateTimeFormat('en-US',{month:'long',year:'numeric',timeZone:'UTC'});
const eastern=new Intl.DateTimeFormat('en-US',{month:'short',day:'numeric',timeZone:'America/New_York'});
const monthTitle=month=>monthName.format(new Date(month+'-01T00:00:00Z'));
const duration=value=>value==null ? '—' : hours(value);
const coverage=(n,total)=>`${count(n)} / ${count(total)}`;
let selected,profile;

function download(report) {
  const blob=new Blob([reportCsv(report)],{type:'text/csv;charset=utf-8'});
  const url=URL.createObjectURL(blob);
  const link=el('a',{href:url,download:`frce-${report.personal_only ? 'account' : 'lab'}-${report.month}.csv`});
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),15000);
}

function printSummary() {
  // A modal is fixed to the viewport in print, clipping longer reports.
  // Print the actual report in document flow, then return it to the dialog.
  const report=document.getElementById('report-body');
  const parent=report.parentElement;
  const restore=()=>{
    document.body.classList.remove('print-report');
    parent.append(report);
    window.removeEventListener('afterprint',restore);
  };
  document.body.classList.add('print-report');
  document.body.append(report);
  window.addEventListener('afterprint',restore,{once:true});
  try { window.print(); } catch(error) { restore(); throw error; }
}

function summary({totals,accounts,storage,days,personal_only}) {
  const pool=storage.find(row=>row.scope===(personal_only ? 'member' : 'cohort') && row.pool==='1');
  const metric=(key,label,value,note)=>el('div',{class:'report-card'},
    el('span',{},label),el('strong',{id:'report-'+key},value),el('small',{},note));
  const measured=coverage(totals.days,totals.expectedDays)+' account-days';
  return el('div',{id:'report-highlights'},
    metric('gpu','GPU-hours',duration(totals.gpu),measured),
    metric('cpu','CPU-hours',duration(totals.cpu),coverage(totals.measured,accounts.length)+' accounts reporting'),
    metric('failures','Failed attempts',count(totals.failures),coverage(totals.failureDays,totals.expectedDays)+' account-days'),
    metric('pool',personal_only ? 'Pool 1 · change' : 'Pool 1 · lab change',signedBytes(pool?.change),
      coverage(pool?.days || 0,days)+' days sampled'));
}

function value(label,text,detail) {
  return el('div',{},el('span',{class:'report-label'},label),el('span',{},text),detail);
}

function grid(id,headers,rows) {
  return el('div',{id,class:'report-grid'},
    el('div',{class:'report-columns','aria-hidden':'true'},headers.map(h=>el('span',{},h))),
    el('ul',{},rows.map(row=>el('li',{},...row))));
}

function usage({accounts,totals,days,service_enabled}) {
  const ordered=[...accounts].sort((a,b)=>(b.gpu ?? -1)-(a.gpu ?? -1) || (b.cpu ?? -1)-(a.cpu ?? -1));
  const allocation=(resource,n)=>{
    const width=totals[resource] ? n/totals[resource]*100 : 0;
    return value(resource.toUpperCase()+'-hours',duration(n),
      n==null ? null : el('span',{'aria-hidden':'true',class:'report-bar '+resource},
        el('i',{style:{width:width+'%'}})));
  };
  const causes=Object.entries(totals.causes).filter(([,n])=>n).sort((a,b)=>b[1]-a[1]);
  return el('section',{id:'report-compute'},
    el('h3',{},'Compute by current account'),
    el('p',{class:'help'},'Hours measure allocated time. Zero means Slurm recorded none.'+(service_enabled ? ' CryoSPARC includes jobs linked to lab folders.' : '')),
    !accounts.length ? el('p',{class:'help warning-text'},'The current lab roster is unavailable.') :
      grid('report-members',['Account','GPU-hours','CPU-hours','Failures','Days covered'],
        ordered.map(row=>[
          el('div',{},el('strong',{},row.label),row.cached ? badge('Cached','warning') : null,
            row.estimated ? badge('Estimated') : null,row.partial ? badge('Partial','warning') : null),
          allocation('gpu',row.gpu),allocation('cpu',row.cpu),
          value('Failures',count(row.failures)),
          value('Days covered',row.days===row.failureDays ? coverage(row.days,days) :
            `Hours ${coverage(row.days,days)} · Attempts ${coverage(row.failureDays,days)}`)
        ])),
    causes.length ? el('div',{id:'report-causes'},el('strong',{},'Failed attempts'),
      causes.map(([cause,n])=>el('span',{},(failureLabels[cause] || cause)+' × '+count(n)))) : null,
    !totals.failureDays ? el('p',{class:'help warning-text'},'Daily failure counts are unavailable for this period. Rolling totals cannot fill that gap.') : null);
}

function movement(rows,id,days) {
  const interval=row=>{
    if(!row.from || !row.at) return '—';
    return eastern.formatRange(new Date(row.from),new Date(row.at));
  };
  return grid(id,['Scope','First used','Last used','Net change','Days observed'],rows.map(row=>[
    el('div',{},el('strong',{},row.pool ? `Pool ${row.pool} · ${row.label}` : row.label),
      row.former ? badge('Former') : null,row.cached ? badge('Cached','warning') : null,
      row.requested ? el('small',{},coverage(row.reported,row.requested)+' accounts reported') : null),
    value('First used',bytes(row.first)),value('Last used',bytes(row.last)),
    value('Net change',el('strong',{class:row.change>0n ? 'more' : row.change<0n ? 'less' : ''},signedBytes(row.change))),
    value('Days observed',coverage(row.days,days),el('small',{},interval(row)))
  ]));
}

function content(report) {
  const {month,days,storage,accounts}=report;
  const individual=storage.filter(r=>r.scope==='member');
  const overall=storage.filter(r=>r.scope!=='member');
  return [
    el('div',{id:'report-heading'},el('h3',{},(report.lab_name || labName())+' · '+monthTitle(month)),
      report.current ? badge('Month to date') : null,
      report.cached ? badge('Cached','warning') : null,
      report.partial ? badge('Partial coverage','warning') : null),
    el('p',{class:'help',id:'report-dates'},eastern.formatRange(new Date(report.start+'T12:00:00Z'),new Date(report.end+'T12:00:00Z')),
      ` Eastern · ${accounts.length} current account${accounts.length===1 ? '' : 's'} × ${days} days. Totals include only reported data. A dash means unavailable.`),
    summary(report),usage(report),
    el('section',{id:'report-storage'},el('h3',{},'Storage movement'),
      el('p',{class:'help'},report.personal_only ? 'Pool changes cover files you own. Network shares show whole filesystem usage.' :
        'Lab totals use the same reported accounts at both dates, including former members. Network shares cover the whole filesystem. Home shows directory capacity.'),
      movement(overall,'report-scopes',days),
      individual.length ? disclosure('report-individual','BeeGFS by account',movement(individual,'report-storage-accounts',days)) : null),
    el('p',{class:'help report-method'},'One account-day means one account with data on one Eastern date. Storage change uses the first and last readings within the month and requires at least two samples. The CSV includes coverage and timestamps.'),
  ];
}

export function renderReports(status,online) {
  if(profile!==profileKey(status)) {selected=null;profile=profileKey(status);}
  const months=reportMonths();
  if(!months.includes(selected)) selected=months[0];
  const body=el('div',{id:'report-body','aria-live':'polite'});
  let report;
  function show(month) {
    selected=month;
    report=monthlyReport(status,month,online);
    body.replaceChildren(...content(report));
  }
  const month=el('select',{id:'report-month',onchange:event=>show(event.target.value)},
    months.map(key=>el('option',{value:key,selected:key===selected},monthTitle(key))));
  show(selected);
  return el('section',{id:'reports','aria-labelledby':'tool-title'},
    el('div',{class:'report-tools'},
      el('label',{},'Month ',month),
      el('button',{type:'button',id:'report-download',onclick:()=>download(report)},'Download CSV'),
      el('button',{type:'button',id:'report-print',onclick:printSummary},'Print summary')),
    body);
}

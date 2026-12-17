import {hasService} from './scope.js';
import {isRecent, badge, count, el, observedTime} from './ui.js';
import {labModel} from './lab.js';

export const failureLabels={
  FAILED:'Failed', OUT_OF_MEMORY:'Out of memory', TIMEOUT:'Time limit',
  NODE_FAIL:'Node failure', BOOT_FAIL:'Boot failure', DEADLINE:'Missed deadline',
  LAUNCH_FAILED:'Launch failure'
};
const valid=n=>Number.isSafeInteger(n) && n>=0;
const ranked=counts=>Object.entries(counts).filter(([,n])=>n>0).sort((a,b)=>b[1]-a[1]);
let period='24h';

export function failureSummary(status,range,online,now=Date.now()) {
  const {history,lab_history:lab}=status.sections;
  const causes={}, stamps=new Map();
  let measured=0, total=0, undated=0, cached=false, partial=false;
  // labModel reconciles the queue roster and accounting identities. Its rows
  // exclude the former members listed separately for storage.
  const rows=labModel(status,'7d').rows.map(({name,label,owner,reading})=>{
    const section=owner ? history : lab;
    const data=reading?.failures;
    const values=data?.[range];
    const when=reading?.observed_at;
    if(!values || typeof values!=='object' || Array.isArray(values) ||
       !Number.isFinite(Date.parse(when)) || !valid(data.undated ?? 0) ||
       Object.entries(values).some(([key,n])=>!Object.hasOwn(failureLabels,key) || !valid(n))) {
      return {name,label,total:null};
    }
    measured++;
    cached ||= !online || !['partial','ok'].includes(section.collection_state) ||
      !isRecent(when,section.cadence_seconds || 3600,now);
    partial ||= section.collection_state==='partial';
    stamps.set(owner ? 'Personal' : 'Lab',when);
    undated+=data.undated || 0;
    let subtotal=0;
    for(const [reason,n] of Object.entries(values)) {
      subtotal+=n;
      causes[reason]=(causes[reason] || 0)+n;
    }
    total+=subtotal;
    return {name,label,total:subtotal,causes:values};
  });
  rows.sort((a,b)=>(b.total ?? -1)-(a.total ?? -1) || a.label.localeCompare(b.label));
  return {rows,causes,measured,total:measured ? total : null,undated,stamps,cached,
    partial:partial || measured<rows.length || undated>0};
}

function content(model,status) {
  const {rows,causes,total,measured,cached,partial,undated,stamps}=model;
  const affected=rows.filter(row=>row.total>0);
  const summary=el('div',{class:'failure-summary'+(total ? ' has-failures' : '')},
    el('strong',{id:'failures-total'},count(total)),
    el('div',{},total==null ? 'Failure counts unavailable' : total===1 ? 'Failed attempt' : 'Failed attempts',
      total==null ? null : el('small',{},count(affected.length)+(affected.length===1 ? ' account' : ' accounts')+' affected')),
    cached ? badge('Cached','warning') : null,
    measured && partial ? badge('Partial','warning') : null);
  const coverage=el('div',{class:'help',id:'failures-coverage'},
    rows.length ? count(measured)+' of '+count(rows.length)+' accounts checked' : 'Waiting for the lab roster',
    [...stamps].map(([who,when])=>el('span',{},who+' ',observedTime(when))));
  if(!measured) return el('div',{},summary,coverage,
    el('p',{class:'help'},'The next successful hourly accounting check will provide failure counts.'));
  const breakdown=el('div',{id:'failures-causes'},ranked(causes).map(([key,n])=>
    el('div',{},el('span',{},failureLabels[key]),
      el('span',{class:'failure-bar','aria-hidden':'true'},el('i',{style:{width:(100*n/total)+'%'}})),
      el('strong',{},count(n)))));
  const list=el('ul',{id:'failures-rows','aria-label':'Failures by account'},
    rows.filter(row=>row.total!==0).map(row=>
      el('li',{class:'failure-row'},
        el('div',{},el('strong',{title:row.name},row.label),
          el('small',{},row.total==null ? 'Unavailable' :
            ranked(row.causes).map(([key,n])=>failureLabels[key]+' × '+count(n)).join(' · '))),
        el('strong',{},count(row.total)))));
  const grid=el('div',{class:'failures-grid'},el('div',{},summary,total ? breakdown : null),
    affected.length || measured<rows.length ? list : null);
  return el('div',{},grid,coverage,
    undated ? el('p',{class:'help warning-text'},'Failures without a usable end time in the accounting report · '+count(undated)) : null,
    el('p',{class:'help'},'Counts attempts by end time at each hourly check. '+(hasService(status) ? 'Includes CryoSPARC jobs with a verified lab folder. ' : '')+'Excludes cancellations and requeues.'));
}

export function renderFailures(status,online,caption=()=>{}) {
  const body=el('div',{'aria-live':'polite'});
  function show(key) {
    period=key;
    for(const button of buttons) button.setAttribute('aria-pressed',String(button.id==='failures-'+key));
    const model=failureSummary(status,key,online);
    const scope=status.personal_only ? 'My jobs' : 'Whole lab';
    const total=model.total==null ? 'No readings' : count(model.total)+' failed '+(model.total===1 ? 'attempt' : 'attempts');
    caption(scope+' · '+total+' · '+(key==='24h' ? 'last 24 hours' : 'last 7 days')+
      (model.cached ? ' · cached' : model.partial && model.measured ? ' · partial' : ''));
    body.replaceChildren(content(model,status));
  }
  const buttons=[['24h','24 hours'],['7d','7 days']].map(([key,label])=>
    el('button',{type:'button',id:'failures-'+key,onclick:()=>show(key)},label));
  show(period);
  return el('section',{id:'failures-panel','aria-labelledby':'failures-title'},
    el('div',{class:'failures-heading'},el('h3',{id:'failures-title'},status.personal_only ? 'My job failures' : 'Lab job failures'),
      el('div',{class:'job-options',role:'group','aria-label':'Failure period'},buttons)),body);
}

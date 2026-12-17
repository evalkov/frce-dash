import {badge,count,disclosure,el,empty,observedTime} from './ui.js';
import {profileKey} from './scope.js';
import {efficiencyReport,workloads} from './efficiency_model.js';
import {efficiencyNotes,efficiencyReview,amount,percent} from './efficiency_review.js';
import {efficiencyTrend} from './efficiency_trend.js';

let state={},stamp;
const byId=id=>document.getElementById(id);
const dateFmt=new Intl.DateTimeFormat(undefined,{timeZone:'UTC',month:'short',day:'numeric'});
const period=r=>dateFmt.formatRange(new Date(r.start),new Date(r.end))+' ET';
const sample=(part,total)=>count(part)+' of '+count(total);
const label=n=>n===1 ? ' job' : ' jobs';

function workloadPicker(update) {
  return el('select',{id:'le-workload','aria-label':'Job efficiency workload',
    title:'Filter job efficiency by the number of GPUs requested',onchange:e=>update('workload',e.target.value)},
    Object.entries(workloads).map(([value,text])=>el('option',{value,selected:state.workload===value},text)));
}

function metrics(row) {
  function item(title,value,note) {
    return el('div',{},el('span',{},title),el('strong',{},value),el('small',{},note));
  }
  const {cpu,memory}=row;
  return el('div',{class:'le-totals','aria-label':row.label+' summary',role:'group'},
    item('CPU time used',percent(cpu.pct),cpu.jobs ?
      amount(cpu.used/3600)+' of '+amount(cpu.allocated/3600)+' CPU-h' : 'No CPU readings'),
    item('Peak RAM ratio',percent(memory.pct),sample(memory.jobs,row.completed)+' measured'),
    item('Failure rate',percent(row.failureRate),count(row.failed)+' failed'+(row.timeouts ?
      ', including '+count(row.timeouts)+(row.timeouts===1 ? ' timeout' : ' timeouts') : '')));
}

function bar(stat,benchmark) {
  if(stat.pct==null) return '—';
  const detail=count(stat.jobs)+label(stat.jobs)+' measured';
  return el('div',{class:'le-proportion',title:detail},
    el('span',{'aria-hidden':'true'},el('i',{style:{width:stat.pct+'%'}}),
      benchmark==null ? null : el('b',{style:{left:benchmark+'%'}})),
    el('span',{},percent(stat.pct),el('span',{class:'le-sr'},' · '+detail)));
}

function comparison({lab,rows,workload},{account,members,select}) {
  const cpuOnly=workload==='cpu';
  const headers=['Account','Completed',cpuOnly ? 'CPU-h' : 'GPU-h','CPU used','Peak RAM',
    'CPU-h to review',...(cpuOnly ? [] : ['Fewer fit']),'Failed','Timed out'];
  function row(r) {
    const {name,balance:b}=r;
    const selected=account===name;
    const selectable=members.length && (!name || members.some(m=>m.name===name));
    const values=[count(r.completed),amount(cpuOnly ? (r.cpu.jobs ? r.cpu.allocated/3600 : null) : r.gpuHours),
      bar(r.cpu,name ? lab.cpu.pct : null),bar(r.memory,name ? lab.memory.pct : null),
      amount(r.review),
      ...(cpuOnly ? [] : [b.checked_jobs ? count(b.fit_limited_jobs)+' / '+count(b.checked_jobs) : '—']),
      count(r.failed)+' · '+percent(r.failureRate),count(r.timeouts)+' · '+percent(r.timeoutRate)];
    return el('tr',{class:(name ? '' : 'le-lab ')+(selected ? 'le-selected' : '')},
      el('th',{scope:'row'},selectable ? el('button',{type:'button',id:'le-row-'+(name || 'whole-lab'),
        'aria-pressed':String(selected),onclick:()=>select(selected ? '' : name)},r.label) : r.label),
      values.map((v,i)=>el('td',{},el('span',{class:'le-column','aria-hidden':'true'},headers[i+1]),v)));
  }
  return disclosure('le-comparison',['Compare accounts',el('span',{class:'le-meta'},
    count(rows.length)+(rows.length===1 ? ' account' : ' accounts')+' · '+workloads[workload])],
    el('div',{class:'le-subhead'},el('span',{},el('i',{class:'le-key','aria-hidden':'true'}),'Lab average'),
      'Hours include completed jobs only. Select an account to focus the dashboard.'),
    el('table',{id:'le-accounts','aria-label':'Efficiency by account for '+workloads[workload]},
      el('thead',{},el('tr',{},headers.map(h=>el('th',{scope:'col'},h)))),
      el('tbody',{},[lab,...rows].map(row))));
}

export function updateEfficiencyAge(status,online) {
  if(!stamp) return;
  const source=status.sections.planning || {};
  const expired=Date.now()-Date.parse(stamp.when)>(source.cadence_seconds || 3600)*2000;
  const tone=!online ? 'Offline' : !['ok','partial'].includes(source.collection_state) || expired ? 'Cached' : '';
  const target=byId('le-freshness');
  if(target && target.textContent!==tone) {
    target.textContent=tone;
    target.hidden=!tone;
  }
}

export function renderLabEfficiency(status,online,scope) {
  const key=profileKey(status);
  if(state.profile!==key) state={profile:key,workload:'all',metric:'cpu'};
  const {dates,account,inspection}=scope;
  const source=status.sections.planning || {};
  const content=byId('lab-efficiency-content');
  const heading=byId('lab-efficiency-stamp');
  const controls=byId('lab-efficiency-filters');
  const extras=byId('efficiency-extras');
  const opened=[...extras.querySelectorAll('details[open]')].map(node=>node.id);
  function update(key,value) {
    const focused=document.activeElement?.id;
    state[key]=value;
    if(state.workload==='cpu' && state.metric==='gpuHours') state.metric='cpu';
    renderLabEfficiency(status,online,scope);
    if(focused) byId(focused)?.focus({preventScroll:true});
  }
  const report=efficiencyReport(status,{...state,dates,account},online);
  inspection.showPeriod=null;
  stamp=report.available ? {when:report.when} : null;
  controls.replaceChildren(workloadPicker(update));
  if(!report.available || !report.coverage) {
    const pending=source.refreshing || source.collection_state==='unavailable';
    heading.textContent=report.available ? 'No coverage for these dates' :
      pending ? 'Checking Slurm accounting…' : 'Daily measurements unavailable';
    content.replaceChildren(el('p',{class:'help'},report.available ? 'Choose a longer period or refresh the dashboard. ' :
      pending ? 'Loading daily summaries. ' : 'Check the planning source or refresh the dashboard. ',
      el('a',{href:'/?planner=efficiency#planner-panel'},'Open the seven-day planner')));
    extras.replaceChildren();
    return;
  }
  const row=report.focus;
  const freshness=badge('','warning');
  freshness.id='le-freshness';
  freshness.hidden=true;
  const coverage=report.coverage<report.days ? badge(sample(report.coverage,report.days)+' days',
    report.coverage===90 && report.end===dates.at(-1) ? 'neutral' : 'warning') :
    report.partial ? badge('Partial','warning') : null;
  if(coverage) coverage.title='Job efficiency covers '+period(report);
  heading.replaceChildren(el('span',{},row ? count(row.completed)+' completed' : 'No matching jobs',
    coverage ? [' ',coverage] : null,report.omitted ? ' · '+count(report.omitted)+' unclassified attempts excluded' : ''),
    el('span',{},observedTime(report.when),' ',freshness));
  updateEfficiencyAge(status,online);
  const populated=Boolean(row?.attempts);
  if(populated) {
    content.replaceChildren(metrics(row),efficiencyTrend(report.points,state.metric,
      value=>update('metric',value),state.workload==='cpu',inspection));
  } else {
    content.replaceChildren(empty(account && !report.members.some(member=>member.name===account) ?
      'No matching account in the job records.' : account ?
      'No recorded attempts for this account and workload. Choose Whole lab or another workload.' :
      'No completed or failed jobs for this workload in the available period.'));
  }
  const compare=!status.personal_only && scope.members.length && report.rows.length;
  const review=populated && disclosure('le-requests',['Requests to review',row.review!=null ?
    el('span',{class:'le-meta'},amount(row.review)+' CPU-hours · estimated with 25% headroom') : null],
    efficiencyReview(report));
  extras.replaceChildren(...[compare && comparison(report,scope),review,
    el('div',{class:'le-foot'},efficiencyNotes(),
      el('a',{href:'/?planner=efficiency#planner-panel'},'Inspect GPU requests in Planner ↗'))].filter(Boolean));
  for(const id of opened) {
    const node=byId(id);
    if(node) node.open=true;
  }
}

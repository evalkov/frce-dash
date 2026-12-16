import {badge,count,el,empty,observedTime} from './ui.js';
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

function filters(report,update,personal) {
  function select(key,title,choices) {
    return el('select',{id:'le-'+key,'aria-label':title,title,onchange:e=>update(key,e.target.value)},
      choices.map(([value,text])=>el('option',{value,selected:state[key]===value},text)));
  }
  const accounts=[['','Whole lab'],...report.members.map(m=>[m.name,m.label || m.name])];
  if(state.account && !accounts.some(([name])=>name===state.account)) accounts.push([state.account,'Unavailable account']);
  return [
    ...(!personal ? [select('account','Efficiency account',accounts)] : []),
    select('workload','Workload type',Object.entries(workloads)),
    el('div',{class:'job-options',role:'group','aria-label':'Efficiency date range'},
      [7,30,90].map(n=>el('button',{type:'button',id:'le-days-'+n,'aria-pressed':String(state.days===n),
        onclick:()=>update('days',n)},n+' days')))];
}

function metrics(row) {
  function item(title,value,note) {
    return el('div',{},el('span',{},title),el('strong',{},value),el('small',{},note));
  }
  const {cpu,memory,gpu}=row;
  const coverage=gpu.jobs ? (gpu.telemetry ? sample(gpu.telemetry,gpu.jobs)+' with counters' : 'GPU activity unavailable') :
    'No measured GPU time';
  return el('div',{class:'le-totals','aria-label':row.label+' summary',role:'group'},
    item('CPU time used',percent(cpu.pct),cpu.jobs ?
      amount(cpu.used/3600)+' of '+amount(cpu.allocated/3600)+' CPU-h' : 'No CPU readings'),
    item('Peak RAM ratio',percent(memory.pct),sample(memory.jobs,row.completed)+' measured'),
    state.workload==='cpu' ? item('Allocated CPU-h',cpu.jobs ? amount(cpu.allocated/3600) : '—',
      sample(cpu.jobs,row.completed)+' measured') : item('GPU-hours allocated',amount(row.gpuHours),coverage),
    item('CPU-hours to review',amount(row.review),row.review==null ? 'No CPU readings' : 'Estimate · 25% headroom'),
    item('Failure rate',percent(row.failureRate),count(row.failed)+' failed · '+count(row.timeouts)+' timed out'));
}

function bar(stat,benchmark) {
  if(stat.pct==null) return '—';
  const detail=count(stat.jobs)+label(stat.jobs)+' measured';
  return el('div',{class:'le-proportion',title:detail},
    el('span',{'aria-hidden':'true'},el('i',{style:{width:stat.pct+'%'}}),
      benchmark==null ? null : el('b',{style:{left:benchmark+'%'}})),
    el('span',{},percent(stat.pct),el('span',{class:'le-sr'},' · '+detail)));
}

function comparison({lab,rows,workload},update) {
  const cpuOnly=workload==='cpu';
  const headers=['Account','Completed',cpuOnly ? 'CPU-h' : 'GPU-h','CPU used','Peak RAM',
    'CPU-h to review',...(cpuOnly ? [] : ['Fewer fit']),'Failed','Timed out'];
  function row(r) {
    const {name,balance:b}=r;
    const selected=state.account===name;
    const values=[count(r.completed),amount(cpuOnly ? (r.cpu.jobs ? r.cpu.allocated/3600 : null) : r.gpuHours),
      bar(r.cpu,name ? lab.cpu.pct : null),bar(r.memory,name ? lab.memory.pct : null),
      amount(r.review),
      ...(cpuOnly ? [] : [b.checked_jobs ? count(b.fit_limited_jobs)+' / '+count(b.checked_jobs) : '—']),
      count(r.failed)+' · '+percent(r.failureRate),count(r.timeouts)+' · '+percent(r.timeoutRate)];
    return el('tr',{class:(name ? '' : 'le-lab ')+(selected ? 'le-selected' : '')},
      el('th',{scope:'row'},el('button',{type:'button',id:'le-row-'+(name || 'whole-lab'),
        'aria-pressed':String(selected),onclick:()=>update('account',selected ? '' : name)},r.label)),
      values.map((v,i)=>el('td',{},el('span',{class:'le-column','aria-hidden':'true'},headers[i+1]),v)));
  }
  return el('div',{class:'le-comparison'},
    el('div',{class:'le-subhead'},el('h3',{},'By account'),
      el('span',{},el('i',{class:'le-key','aria-hidden':'true'}),'Lab average · Select an account to focus')),
    el('table',{id:'le-accounts','aria-label':'Efficiency by account for '+workloads[workload]},
      el('thead',{},el('tr',{},headers.map(h=>el('th',{scope:'col'},h)))),
      el('tbody',{},[lab,...rows].map(row))));
}

export function updateEfficiencyAge(status,online) {
  if(!stamp) return;
  const source=status.sections.planning;
  const expired=Date.now()-Date.parse(stamp.when)>(source.cadence_seconds || 3600)*2000;
  const tone=!online ? 'Offline' : !['ok','partial'].includes(source.collection_state) || expired ? 'Cached' : '';
  const target=byId('le-freshness');
  if(target && target.textContent!==tone) {
    target.textContent=tone;
    target.hidden=!tone;
  }
}

export function renderLabEfficiency(status,online) {
  const key=profileKey(status);
  if(state.profile!==key) state={profile:key,days:7,workload:'gpu',account:'',metric:'cpu'};
  const source=status.sections.planning;
  function update(key,value) {
    const focused=document.activeElement?.id;
    state[key]=value;
    if(key==='workload' && value==='cpu' && state.metric==='gpuHours') state.metric='cpu';
    renderLabEfficiency(status,online);
    if(focused) byId(focused)?.focus({preventScroll:true});
  }
  const report=efficiencyReport(status,state,online);
  const content=byId('lab-efficiency-content');
  const heading=byId('lab-efficiency-stamp');
  const controls=byId('lab-efficiency-filters');
  stamp=report.available ? {when:report.when} : null;
  controls.replaceChildren(...filters(report,update,status.personal_only));
  if(!report.available) {
    const pending=source.refreshing || source.collection_state==='unavailable';
    heading.textContent=pending ? 'Checking Slurm accounting…' : 'Daily measurements unavailable';
    content.replaceChildren(el('p',{class:'help'},pending ? 'Loading daily summaries. ' : 'Check the planning source or refresh the dashboard. ',
      el('a',{href:'/?planner=efficiency#planner-panel'},'Open the seven-day planner')));
    return;
  }
  const row=report.focus;
  const freshness=badge('','warning');
  freshness.id='le-freshness';
  freshness.hidden=true;
  heading.replaceChildren(period(report),' · ',observedTime(report.when),' ',freshness,
    report.coverage<report.days ? badge(report.coverage+' of '+report.days+' days','warning') :
      report.partial ? badge('Partial','warning') : '',
    report.omitted ? ' · '+count(report.omitted)+' unclassified attempts excluded' : '');
  updateEfficiencyAge(status,online);
  const populated=Boolean(row?.attempts);
  content.replaceChildren(populated ? metrics(row) :
      empty(state.account ? 'No recorded attempts for this account and workload. Choose Whole lab or another workload.' :
        'No completed or failed jobs for this workload in the available period.'),
    !status.personal_only && report.rows.length ? comparison(report,update) : null,
    populated ? el('div',{class:'le-analysis'},
      efficiencyTrend(report.points,state.metric,value=>update('metric',value),state.workload==='cpu'),
      efficiencyReview(report)) : null,
    el('div',{class:'le-foot'},efficiencyNotes(),
      el('a',{href:'/?planner=efficiency#planner-panel'},'Inspect GPU requests in Planner ↗')));
}

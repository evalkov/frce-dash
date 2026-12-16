import {hasService} from './scope.js';
import {badge, count, el, empty, observedTime} from './ui.js';
import {queueTiming, queueReason, readingStatus} from './jobs.js';
import {filteredBuckets, planningData, planningFilters, requestLabel} from './insights.js';

const state={account:'',partition:'',model:'',gpus:''};
let basis='waits';
const ranges=[['Under 1 min',60],['1–<10 min',600],['10–<60 min',3600],['1–<6 hours',21600],['6+ hours',Infinity]];

export function duration(seconds) {
  if(seconds==null) return '—';
  if(seconds<60) return seconds+'s';
  const minutes=Math.floor(seconds/60),hours=Math.floor(minutes/60);
  if(hours>=24) return Math.floor(hours/24)+'d '+hours%24+'h';
  if(hours) return hours+'h '+minutes%60+'m';
  return minutes+'m '+Math.floor(seconds%60)+'s';
}

export function waitStats(buckets,field='waits') {
  const histogram=new Map(), bins=ranges.map(()=>0);
  let starts=0,n=0;
  for(const bucket of buckets) {
    if(!Number.isSafeInteger(bucket.started) || bucket.started<1) continue;
    starts+=bucket.started;
    const pairs=bucket[field];
    if(!Array.isArray(pairs) || !pairs.every(p=>Array.isArray(p) && p.length===2 &&
      Number.isSafeInteger(p[0]) && p[0]>=0 && Number.isSafeInteger(p[1]) && p[1]>0) ||
      pairs.reduce((sum,p)=>sum+p[1],0)>bucket.started) continue;
    for(const [seconds,size] of pairs) {
      histogram.set(seconds,(histogram.get(seconds) || 0)+size);
      bins[ranges.findIndex(([,upper])=>seconds<upper)]+=size;
      n+=size;
    }
  }
  const sorted=[...histogram.entries()].sort(([a],[b])=>a-b);
  function rank(k) {
    let total=0;
    for(const [seconds,size] of sorted) {
      total+=size;
      if(total>=k) return seconds;
    }
    return null;
  }
  const median=n ? (rank(Math.ceil(n/2))+rank(Math.floor(n/2)+1))/2 : null;
  return {starts,n,median,p90:rank(Math.ceil(n*0.9)),bins};
}

function modelName(job) {
  if(job.gpus==null) return 'unknown';
  if(job.gpus===0) return 'cpu';
  const names=Object.keys(job.gpu_types || {});
  return names.length>1 ? 'mixed' : names[0]?.toLowerCase() || 'gpu';
}

export function compareRequest(request) {
  state.account='';
  state.partition=request?.partition || '';
  state.model=request ? modelName(request) : '';
  state.gpus=request?.gpus==null ? '' : String(request.gpus);
  basis='waits';
}

export function pendingRequests(status,members,online) {
  const section=status.sections.compute;
  const requests=[],accounts=[];
  for(const m of members) {
    const source=m.name===status.account ? 'jobs' : m.name===status.service_account ? 'cryosparc_jobs' : 'lab_jobs';
    const reading=readingStatus(section,source,online);
    const data=section?.data;
    const group=source==='jobs' ? data?.own : source==='cryosparc_jobs' ? data?.cryosparc :
      data?.lab?.accounts?.find(a=>a.account===m.name && (a.id==null || a.id===m.id));
    const known=Array.isArray(group?.rows) && group.account===m.name;
    accounts.push({name:m.name,known,...reading});
    if(!known) continue;
    for(const job of group.rows.filter(row=>row.pending)) {
      const reason=job.reason && job.reason!=='None' ? job.reason : 'Unknown reason';
      requests.push({account:m.name,partition:job.partition || 'unknown',model:modelName(job),gpus:job.gpus,
        reason,...queueTiming(job,reading.when)});
    }
  }
  return {requests,accounts,missingRoster:!status.personal_only && !section?.data?.lab?.members};
}

function indicator(id,label,value) {
  return el('div',{},el('span',{},label),el('strong',{id:'queue-'+id},value));
}

function liveSummary(live) {
  const accounts=live.accounts.filter(a=>!state.account || a.name===state.account);
  const known=accounts.filter(a=>a.known);
  const cached=known.some(a=>!a.fresh);
  const partial=known.length<accounts.length || (live.missingRoster && !state.account);
  const oldest=known.map(a=>a.when).filter(Boolean).sort()[0];
  const requests=filteredBuckets({buckets:live.requests},state);
  const reasons=new Map();
  let submitted=null,eligible=null;
  for(const r of requests) {
    reasons.set(r.reason,(reasons.get(r.reason) || 0)+1);
    if(r.submitted!=null) submitted=Math.max(submitted || 0,r.submitted);
    if(r.eligible!=null) eligible=Math.max(eligible || 0,r.eligible);
  }
  return el('section',{id:'queue-live','aria-label':'Pending requests'},
    el('div',{class:'queue-line'},el('h4',{},'Pending requests'),
      el('div',{class:'queue-stamp help'},!known.length ? badge('Unavailable','warning') : [
        cached && badge('Cached','warning'),partial && badge('Partial','warning'),
        oldest && ['Checked ',observedTime(oldest)]])),
    el('div',{class:'queue-values'},
      indicator('pending','Queue records',count(known.length ? requests.length : null)),
      indicator('oldest','Oldest known submission',duration(submitted)),
      indicator('eligible-age','Longest verified wait',duration(eligible))),
    el('div',{id:'queue-reasons'},[...reasons].sort((a,b)=>b[1]-a[1]).map(([reason,n])=>
      el('span',{title:queueReason(reason)},reason,el('strong',{},count(n))))),
    el('p',{class:'help'},requests.length ?
      `At the last check, ${count(requests.filter(r=>r.submitted!=null).length)} of ${count(requests.length)} records had a submission time and ${count(requests.filter(r=>r.eligible!=null).length)} had a verified eligibility time. ` :
      'Ages use the last queue check. A dash means no verified age. ',
      el('a',{href:'#jobs-panel'},'See jobs and reasons ↑')));
}

function comparison(buckets,field) {
  const groups=new Map();
  for(const b of buckets) {
    if(!b.started) continue;
    const key=JSON.stringify([b.partition,b.model,b.gpus]);
    if(!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(b);
  }
  const rows=[...groups.values()].map(list=>({...list[0],...waitStats(list,field)}))
    .sort((a,b)=>b.n-a.n || b.starts-a.starts || a.partition.localeCompare(b.partition));
  return el('div',{id:'queue-comparison'},
    el('h4',{},'Wait by request'),
    el('div',{id:'queue-scroll',class:'table-scroll',tabIndex:0,role:'region','aria-label':'Wait times by partition, requested hardware and GPU count'},
      el('table',{id:'queue-table'},
        el('thead',{},el('tr',{},['Partition','Request','Timed / started','Median','90th percentile'].map(label=>el('th',{scope:'col'},label)))),
        el('tbody',{},rows.map(r=>el('tr',{},
          el('td',{},r.partition),
          el('td',{},r.gpus>0 ? count(r.gpus)+' × ' : '',requestLabel(r.model)),
          el('td',{},count(r.n)+' / '+count(r.starts)),el('td',{},duration(r.median)),el('td',{},duration(r.p90))))))));
}

function historyView(data) {
  const buckets=filteredBuckets(data,state);
  const summary=waitStats(buckets,basis);
  const {n,starts,median,p90,bins}=summary;
  const stamp=el('div',{class:'queue-stamp help',id:'queue-stamp'},
    data.cached && badge('Cached','warning'),data.partial && badge('Partial','warning'),
    data.when ? ['Hourly accounting · ',observedTime(data.when)] : 'Waiting for accounting');
  const controls=el('div',{class:'job-options',role:'group','aria-label':'Wait measured from'},
    [['waits','Eligibility'],['submission_waits','Submission']].map(([key,label])=>
      el('button',{id:'queue-'+key,type:'button','aria-pressed':String(basis===key),onclick:()=>{
        basis=key;
        const body=document.getElementById('queue-history');
        body.replaceChildren(...historyView(data));
        document.getElementById('queue-'+key).focus({preventScroll:true});
      }},label)));
  const header=el('div',{class:'queue-line'},el('h4',{},'Jobs started in the last 7 days'),stamp);
  if(!data.available || !starts) return [header,empty(data.available ?
    'No starts reported for this selection.' : 'Recent wait times are unavailable. The live queue is checked separately.')];
  const selection=el('div',{class:'queue-line'},controls,el('span',{class:'help',id:'queue-coverage'},
    `${count(n)} of ${count(starts)} starts timed`,n && n<10 ? ' · small sample' : ''));
  const summaryView=n ? el('div',{class:'queue-history-grid'},
    el('div',{class:'queue-values'},indicator('median','Median',duration(median)),
      indicator('p90','90th percentile',duration(p90))),
    el('div',{id:'queue-distribution','aria-label':'Number of starts by wait time'},
      ranges.map(([label],i)=>el('div',{},el('span',{},label),
        el('span',{class:'queue-track','aria-hidden':'true'},el('i',{style:{width:100*bins[i]/n+'%'}})),
        el('strong',{},count(bins[i])))))) : empty('No starts had valid submission, eligibility and start times.');
  return [header,selection,summaryView,comparison(buckets,basis),
    el('p',{class:'help queue-method'},basis==='waits' ?
      'Eligibility measures the time from Slurm’s recorded eligibility to the actual start. ' :
      'Submission includes time spent waiting on dependencies or holds. ',
      'Only jobs that started contribute. Long waits still in progress are excluded. Small samples can vary widely.')];
}

export function renderQueue(status,online) {
  const data=planningData(status,online);
  const live=pendingRequests(status,data.members,online);
  const results=el('div',{id:'queue-results','aria-live':'polite'});
  const draw=()=>results.replaceChildren(liveSummary(live),
    el('section',{id:'queue-history','aria-label':'Recent wait times'},...historyView(data)));
  const filters=planningFilters({...data,buckets:[...data.buckets,...live.requests]},state,draw,'queue');
  filters.append(el('button',{id:'queue-reset',type:'button',onclick:()=>{
    compareRequest(null);
    for(const select of filters.querySelectorAll('select')) select.value='';
    draw();
  }},'Reset'));
  draw();
  return el('section',{id:'queue-panel','aria-labelledby':'queue-title'},
    el('h3',{id:'queue-title'},status.personal_only ? 'My queue and wait times' : 'Lab queue and wait times'),
    el('p',{class:'help'},(status.personal_only ? 'My jobs' : 'Current lab members')+(hasService(status) ? ' and verified CryoSPARC jobs' : '')+' · Compare past waits for similar requests.'),
    filters,results);
}

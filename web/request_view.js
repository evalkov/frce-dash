import {hasService} from './scope.js';
import {badge, bytes, count, el, empty, observedTime} from './ui.js';
import {balanceModel} from './balance.js';

const gib=1024**3;
const rounded=new Intl.NumberFormat(undefined,{maximumFractionDigits:1});
const percent=n=>n==null ? '—' : n>0 && n<0.1 ? '<0.1%' : rounded.format(n)+'%';
const of=(a,b)=>count(a)+' of '+count(b);
const plural=(n,unit)=>count(n)+' '+unit+(n===1 ? '' : 's');
const needsReview=p=>p.fit.limited || p.high.cpu || p.high.memory || p.partial_gpu_all.cpu || p.partial_gpu_all.memory;

// Equivalent requests can run on different hosts. Pool only identical
// hardware, request and grant sizes. Running jobs keep their own entries.
export const requestPatternKey=p=>JSON.stringify([p.account,p.partition,p.model,p.host,p.requested,p.allocated]);

export function requestPatterns(profiles) {
  const groups=new Map();
  for(const p of profiles) {
    const key=requestPatternKey(p);
    if(!groups.has(key)) groups.set(key,{...p,jobs:0,nodes:new Set(),max_peak_kib:null,
      memoryJobs:0,cpuSeconds:0,cpuAllocated:0,cpuJobs:0});
    const group=groups.get(key), stats=p.efficiency;
    group.nodes.add(p.node);
    group.jobs+=p.jobs;
    if(stats?.memory_jobs && p.max_peak_kib>0) {
      group.max_peak_kib=Math.max(group.max_peak_kib || 0,p.max_peak_kib);
      group.memoryJobs+=stats.memory_jobs;
    }
    if(stats?.cpu_jobs && stats.cpu_allocated_seconds>0 && stats.cpu_seconds>0 && stats.cpu_seconds<=stats.cpu_allocated_seconds) {
      group.cpuJobs+=stats.cpu_jobs;
      group.cpuSeconds+=stats.cpu_seconds;
      group.cpuAllocated+=stats.cpu_allocated_seconds;
    }
  }
  const severity=p=>p.partial_gpu_all.cpu || p.partial_gpu_all.memory ? 3 : p.fit.limited ? 2 : needsReview(p) ? 1 : 0;
  return [...groups.values()].sort((a,b)=>severity(b)-severity(a) || b.jobs-a.jobs || a.label.localeCompare(b.label));
}

function metric(id,label,amount,detail,tone='') {
  return el('div',{class:'balance-metric '+tone},el('span',{},label),
    el('strong',{id:'balance-'+id},amount),el('small',{},detail));
}

function cards(side,ratio) {
  const checked=side.checked_jobs>0;
  const amount=key=>checked ? count(side[key]) : '—';
  return el('div',{id:'balance-metrics'},
    metric('checked','GPU jobs checked',of(side.checked_jobs,side.total_jobs),
      side.unverified_jobs ? plural(side.unverified_jobs,'job')+' without a valid comparison' : 'Single-node comparisons','primary'),
    metric('full','All CPUs or RAM',amount('partial_gpu_all_jobs'),'With fewer than all GPUs',
      side.partial_gpu_all_jobs ? 'warning' : ''),
    metric('limited','Fewer copies fit',amount('fit_limited_jobs'),'CPU or RAM limits identical jobs',
      side.fit_limited_jobs ? 'warning' : ''),
    metric('high','Large CPU or RAM share',amount('high_jobs'),'Above '+ratio+'× the GPU share'));
}

function accounts(side,usage,ratio) {
  const headers=['Account','Checked','Fewer fit','Above '+ratio+'×',...(usage ? ['CPU time used','Peak RAM ratio'] : [])];
  const value=(i,main,detail,tone='')=>el('div',{},
    el('span',{class:'balance-label'},headers[i]),el('strong',{class:tone},main),detail ? el('small',{},detail) : null);
  const measured=(i,stat,n)=>{
    const cell=value(i,percent(stat?.pct),of(stat?.jobs || 0,n)+' measured');
    if(stat?.pct!=null) cell.append(el('span',{class:'balance-track '+(i===5 ? 'ram' : 'cpu'),'aria-hidden':'true'},
      el('i',{style:{width:stat.pct+'%'}})));
    return cell;
  };
  const rows=side.rows.filter(r=>r.total_jobs>0).sort((a,b)=>b.fit_limited_jobs-a.fit_limited_jobs ||
    b.high_jobs-a.high_jobs || b.total_jobs-a.total_jobs || a.label.localeCompare(b.label)).map(r=>{
    const record=usage?.rows.find(u=>u.name===r.name);
    const problems=(i,n)=>value(i,r.checked_jobs ? count(n) : '—',null,n ? 'warning-text' : '');
    return el('li',{},el('strong',{},r.label),
      value(1,of(r.checked_jobs,r.total_jobs)),problems(2,r.fit_limited_jobs),problems(3,r.high_jobs),
      usage ? [measured(4,record?.cpu,r.total_jobs),measured(5,record?.memory,r.total_jobs)] : null);
  });
  return el('div',{id:'balance-accounts',class:usage ? '' : 'running'},
    el('div',{class:'balance-columns','aria-hidden':'true'},headers.map(h=>el('span',{},h))),
    el('ul',{'aria-label':'GPU jobs by account'},rows));
}

function shares(p) {
  const {requested:r,host:h,shares:s,fit}=p;
  const bar=(label,amount,fraction,limited)=>el('div',{class:'balance-share'+(limited ? ' constrained' : '')},
    el('span',{},label),el('strong',{},amount),
    el('span',{class:'balance-track','aria-hidden':'true'},el('i',{style:{width:fraction+'%'}})),
    el('span',{},percent(fraction)));
  return el('div',{class:'balance-shares'},
    bar('GPUs',r.gpus+' / '+h.gpus,s.gpu,false),
    bar('CPUs',r.cpus+' / '+h.cpus,s.cpu,fit.cpu<fit.gpu),
    bar('RAM',rounded.format(Number(r.memory_bytes)/gib)+' / '+rounded.format(Number(h.memory_bytes)/gib)+' GiB',
      s.memory,fit.memory<fit.gpu));
}

function pattern(p,live) {
  const {fit,host,requested:r,allocated:a}=p;
  const models=(host.model || p.model || 'GPU').toUpperCase();
  const limits=[fit.cpu<fit.gpu && 'CPU',fit.memory<fit.gpu && 'RAM'].filter(Boolean);
  const severity=p.partial_gpu_all.cpu || p.partial_gpu_all.memory ? 'All CPUs or RAM' :
    limits.length ? limits.join(' + ')+' limit' : p.high.cpu || p.high.memory ? 'Large share' : 'Fits';
  const unequal=a.cpus!==r.cpus || a.gpus!==r.gpus || a.memory_bytes!==r.memory_bytes;
  const memory=p.max_peak_kib ? bytes(BigInt(p.max_peak_kib)*1024n) : 'unavailable';
  const budget=fit.limited ? `Per-job limit for ${fit.gpu} copies · ${Math.floor(host.cpus/fit.gpu)} CPUs and ${Number(BigInt(host.memory_bytes)/BigInt(fit.gpu)/BigInt(gib))} GiB RAM, rounded down.` : null;
  return el('li',{class:'balance-pattern'},
    el('div',{class:'balance-identity'},el('strong',{},p.label),
      el('span',{},live ? 'Job '+p.id+' · '+p.node : plural(p.jobs,'job')+' · '+plural(p.nodes.size,'node')),
      el('span',{},models+' · '+p.partition),badge(severity,needsReview(p) ? 'warning' : 'neutral')),
    shares(p),
    el('div',{class:'balance-detail'},
      el('strong',{},`Capacity · ${fit.combined} of ${plural(fit.gpu,'identical job')}`),
      budget ? el('p',{},budget) : null,
      !live ? el('p',{},'Highest batch peak · ',el('strong',{},memory),p.memoryJobs ? ` (${of(p.memoryJobs,p.jobs)} measured)` : '') : null,
      !live && p.cpuJobs ? el('p',{},'CPU time used · ',el('strong',{},percent(100*p.cpuSeconds/p.cpuAllocated)),` (${of(p.cpuJobs,p.jobs)} measured)`) : null,
      unequal ? el('p',{},'Granted · ',plural(a.gpus,'GPU'),' · ',plural(a.cpus,'CPU'),' · ',bytes(a.memory_bytes)) : null));
}

function examples(side,live,includeAll,toggle) {
  const profiles=live ? side.profiles : requestPatterns(side.profiles);
  const flagged=profiles.filter(needsReview);
  const expanded=includeAll || live || !flagged.length;
  const shown=expanded ? profiles : flagged;
  if(!shown.length) return null;
  return el('section',{id:'balance-examples'},
    el('div',{class:'balance-heading'},el('h3',{},live ? 'Running requests' : expanded ? 'Request patterns' : 'Requests to review'),
      !live && flagged.length && flagged.length<profiles.length ?
        el('button',{id:'balance-more',type:'button','aria-pressed':String(includeAll),onclick:toggle},
          includeAll ? 'Show only flagged' : 'Show all '+count(profiles.length)+' patterns') : null),
    el('p',{class:'help'},'Bars show the share of the node requested. Compare measured peaks and leave headroom before changing RAM.'),
    el('ul',{},shown.map(p=>pattern(p,live))));
}

export function requestView(status,filters,online,mode,ratio,usage,includeAll,toggle) {
  const model=balanceModel(status,filters,online,ratio);
  const side=model[mode],live=mode==='live';
  const title=el('div',{class:'balance-heading'},el('h3',{},live ? 'Running GPU requests' : 'Completed GPU requests'),
    el('div',{id:'balance-stamp'},
      !online ? badge('Offline','warning') : null,
      side.cached || model.inventory.cached ? badge('Cached','warning') : null,
      side.partial ? badge('Partial','warning') : null,
      side.when ? el('span',{},'Jobs ',observedTime(side.when)) : null,
      model.inventory.when ? el('span',{},'Nodes ',observedTime(model.inventory.when)) : null));
  const root=el('div',{id:'balance'},title);
  if(!side.available || (!side.total_jobs && !side.checked_jobs)) {
    root.append(empty(!side.available || side.partial ? 'GPU request readings are unavailable or incomplete.' :
      'No GPU jobs reported for this selection. Check All allocations for CPU-only jobs.'));
    return root;
  }
  root.append(el('p',{class:'help'},'Current accounts'+(hasService(status) ? ' and lab-linked CryoSPARC jobs' : '')+'. A job is counted under “Fewer copies fit” when CPUs or RAM would limit how many identical requests could share an empty node.'),
    cards(side,ratio),accounts(side,usage,ratio),
    el('p',{class:'help'},'Counts can overlap. All comparisons use current node capacities. A flagged request can be justified and does not establish that GPUs sat idle.'));
  if(!side.checked_jobs) root.append(el('p',{class:'help warning-text'},
    'Waiting for matching single-node requests, grants and hardware. Unknown comparisons stay out of the counts.'));
  if(!live) root.append(el('p',{class:'help'},'CPU time and batch peaks use measured jobs across all selected GPU requests. ',
      'CPU time is weighted by allocated CPU-seconds. RAM compares summed peaks against summed allocated RAM. ',
      usage?.gpu?.telemetry===0 ? 'No GPU utilization measurements were reported.' : 'GPU activity requires separate telemetry.'));
  const details=examples(side,live,includeAll,toggle);
  if(details) root.append(details);
  return root;
}

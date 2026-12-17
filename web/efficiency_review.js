import {count,el} from './ui.js';

const decimal=new Intl.NumberFormat(undefined,{maximumFractionDigits:1});
export const amount=n=>n==null ? '—' : n>0 && n<0.1 ? '<0.1' : decimal.format(n);
export const percent=n=>n==null ? '—' : amount(n)+'%';
const gib=1024**3;
const jobs=n=>count(n)+(n===1 ? ' job' : ' jobs');

function pattern(p) {
  const {fit,requested:r,benchmark,host}=p;
  const gpu=host.model.toUpperCase();
  const title=p.label+' · '+jobs(p.jobs)+' · '+r.gpus+' × '+gpu;
  const ram=amount(Number(r.memory_bytes)/gib)+' GiB';
  const cpuTight=fit.cpu<fit.gpu || p.high.cpu || p.partial_gpu_all.cpu;
  const ramTight=fit.memory<fit.gpu || p.high.memory || p.partial_gpu_all.memory;
  const evidence=[];
  if(cpuTight) evidence.push(r.cpus+' CPUs requested'+(p.cpuJobs ?
    ', '+percent(100*p.cpuSeconds/p.cpuAllocated)+' used across '+jobs(p.cpuJobs) : ', usage unknown'));
  if(ramTight) evidence.push(ram+' requested'+(p.memoryJobs ?
    ', highest measured peak '+amount(p.max_peak_kib/1024**2)+' GiB ('+p.memoryJobs+'/'+p.jobs+' jobs)' :
    ', peak RAM unknown'));
  const budget=[];
  if(cpuTight) budget.push(count(benchmark.cpus)+' CPUs');
  if(ramTight) budget.push(count(benchmark.memory_gib)+' GiB');
  const reason=fit.limited ? fit.combined+' of '+fit.gpu+' identical jobs fit. ' :
    'CPU or RAM exceeds the GPU share. ';
  const history=ramTight && p.historyPeak;
  const peak=history?.kib || p.max_peak_kib;
  const overPeak=ramTight && peak>benchmark.memory_gib*1024**2;
  const guidance=overPeak ? 'Keep extra RAM for runs that need it.' :
    'Check peak demand before reducing requests.';
  return el('div',{class:'le-pattern'},el('strong',{},title),
    el('p',{},evidence.join('. ')+'.'),
    el('p',{},reason+'The proportional share is '+budget.join(' and ')+'. ',
      history ? el('strong',{class:overPeak ? 'warning-text' : ''},
        history.days+'-day peak '+amount(peak/1024**2)+' GiB. ') : null,guidance));
}

function lead(row,patterns) {
  if(patterns.length) return pattern(patterns[0]);
  if(row.oom) return el('p',{},jobs(row.oom)+' ran out of memory. Review those job logs before reducing RAM.');
  if(row.timeouts) return el('p',{},jobs(row.timeouts)+' hit the walltime limit. Review runtimes for comparable successful jobs.');
  if(row.review>0) return el('p',{},'Review CPU requests for frequent workloads. Measured use averaged ',
    el('strong',{},percent(row.cpu.pct)),' of reserved CPU time. Check for short bursts of parallel work before reducing core counts.');
  if(row.balance.checked_jobs) return el('p',{},'No request exceeded the balance checks on the jobs compared.');
  return el('p',{},'There are too few comparable measurements to suggest a change.');
}

export function efficiencyReview(report) {
  const row=report.focus,b=row.balance;
  const check=(value,label)=>el('div',{},el('strong',{},count(value)),el('span',{},label));
  return el('section',{class:'le-review','aria-label':'Resource request review'},
    el('div',{class:'le-subhead'},el('strong',{},row.gpuHours!=null ?
      amount(row.gpuHours)+' allocated GPU-hours across '+jobs(row.gpu.jobs)+' that completed' : 'Resource requests'),
      b.total_jobs ? el('span',{},report.hardwareCached ? 'Cached node data · ' : '',
        count(b.checked_jobs)+' of '+count(b.total_jobs)+' GPU jobs checked') : null),
    b.checked_jobs ? el('div',{class:'le-checks'},
      check(b.partial_gpu_all_jobs,'All CPU or RAM'),
      check(b.high_jobs,'Above 1.5× share'),
      check(b.fit_limited_jobs,'Fewer jobs fit')) : null,
    lead(row,report.patterns),
    report.patterns.length>1 ? el('details',{id:'le-patterns'},
      el('summary',{id:'le-patterns-summary'},'Show '+count(report.patterns.length-1)+' more request '+
        (report.patterns.length===2 ? 'pattern' : 'patterns')),
      el('div',{class:'le-list',tabIndex:0,role:'region','aria-label':'More requests to review'},
        report.patterns.slice(1).map(pattern))) : null);
}

export function efficiencyNotes() {
  return el('details',{id:'le-method'},el('summary',{id:'le-method-summary'},'How to read these numbers'),
    el('div',{},
      el('p',{},el('strong',{},'Dates. '),'Allocated hours count time on each day a job ran. Job efficiency groups attempts by the day they ended and uses the full runtime of each completed job. Both use Eastern time. Today is partial. The workload filter applies only to job efficiency and uses requested GPUs.'),
      el('p',{},el('strong',{},'CPU and memory. '),'CPU time used is divided by allocated core-hours. Peak RAM compares summed batch peaks with summed matching allocations for single-node jobs with a single-task batch step. Noncomparable readings are excluded.'),
      el('p',{},el('strong',{},'CPU-hours to review. '),'For each measured success we model keeping average cores used plus 25%, rounded up to at least one core, at the same runtime. The difference from the original allocation is an estimate. Bursts and changes in runtime can reduce any savings.'),
      el('p',{},el('strong',{},'GPU balance. '),'GPU-hours measure allocations. Counters alone cannot establish average GPU activity. Single-node comparisons use current hardware. Flags can overlap. We check for all CPUs or RAM with only some GPUs, CPU or RAM above 1.5× the GPU share, and resources that limit identical jobs. Other jobs may still fit.'),
      el('p',{},el('strong',{},'Outcomes. '),'Failure and timeout rates use completed plus failed attempts. Failures include timeouts and out-of-memory errors. Cancellations, requeues and active jobs are excluded. Review failed runs before lowering resource requests.')));
}

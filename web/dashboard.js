import {el, count, bytes, age, fresh, stamp, metric, badge, dateTime} from './ui.js';
import {computeSummary, renderCompute} from './compute.js';
import {renderCluster} from './cluster.js';
import {initPlanner, renderPlanner, updatePlannerAge} from './planner.js';
import {jobOverview, renderJobs, readingStatus} from './jobs.js';
import {renderHistory, updateHistoryAge} from './history.js';
import {renderTrends, updateTrendsAge} from './trends.js';
import {labModel, chartHistory, accountPicker, renderLab, updateLabAge} from './lab.js';
import {poolSummary, poolCapacityLabel, quotaLabel, healthPresentation, renderPool, renderStorage, renderHealth, renderUsage, startUsageViews, updateUsageAge} from './storage.js';
import {startFolders} from './folders.js';

let token = null, status = null, pending = false, signature = '';
let serviceOnline = false, reading = null;
let view = null, displayedHistory = null;
const byId = id => document.getElementById(id);

function render(resetAccount=false) {
  if (!status) return;
  view ||= {partitions:new Set(status.default_partitions), model:'all', jobs:'all', focus:'', period:'3m'};
  const opened = [...document.querySelectorAll('details[open]')].map(d => d.id);
  const focused = document.activeElement?.id;
  const scroll = window.scrollY;
  const tableScroll = [...document.querySelectorAll('.table-scroll')].map(node => [node.id,node.scrollLeft,node.scrollTop]);
  const summary = computeSummary(status, view);
  const model=labModel(status,view.period);
  const member=model.rows.find(r=>r.name===view.focus);
  if(!member) view.focus='';
  const select=name=>{view.focus=name;view.jobs='all';render(true);};
  const jobs = model.rows.length && !status.sections.compute.data?.lab ? null : jobOverview(status.sections.compute.data);
  const {pool, own} = poolSummary(status);
  byId('account-label').textContent = `${status.account} · FRCE cluster`;
  byId('overview').replaceChildren(
    metric('Lab jobs', jobs ? `${count(jobs.active)} active` : '—',
      jobs ? `${count(jobs.pending)} pending · ${count(jobs.cpus)} CPUs · ${count(jobs.gpus)} GPUs` : 'Check each account below', '#jobs-panel'),
    ...['cpu','gpu'].map(key=>{
      const resource=summary?.[key];
      return metric(key.toUpperCase()+'s available', `${count(resource?.candidate)} / ${count(resource?.total)}`,
        resource ? `${count(resource.allocated)} allocated · ${count(resource.unavailable)} blocked`+
          (resource.unknown ? ` · ${count(resource.unknown)} unknown` : '') : 'Selected partitions', '#compute-panel');
    }),
    metric(`Pool 1 · ${poolCapacityLabel(pool)}`, pool?.free_bytes == null ? '—' : `≈ ${bytes(pool.free_bytes)}`, `${pool?.reported_count ?? '—'} / ${pool?.expected_count ?? '—'} SSD targets · ${poolCapacityLabel(pool)==='shared free' ? 'shared by all users' : 'effective capacity unverified'}`, '#pool-panel'),
    metric('Pool 1 · your usage', bytes(own?.used_bytes), quotaLabel(own), '#pool-panel'));
  byId('lab-panel').replaceChildren(renderLab(status,model,view,render,select));
  byId('jobs-content').replaceChildren(renderJobs(status,view,render,model,member,accountPicker('jobs-account',model,member,select)));
  renderCluster(status,updateFreshness);
  byId('compute-content').replaceChildren(renderCompute(status, view, render));
  displayedHistory=chartHistory(status,model,member);
  const account=member?.name || (model.rows.length ? 'Whole lab' : status.account);
  byId('history-title').textContent=member?.owner || !model.rows.length ? 'My compute history' :
    member ? member.label+' · compute history' : 'Lab compute history';
  byId('history-picker').replaceChildren(...(model.rows.length ? [accountPicker('history-account',model,member,select)] : []));
  renderHistory(displayedHistory,account);
  renderPlanner(status,serviceOnline);
  renderTrends(status,model,member,resetAccount===true);
  renderUsage(status);
  byId('pool-content').replaceChildren(renderPool(status));
  byId('storage-content').replaceChildren(renderStorage(status));
  byId('health-content').replaceChildren(renderHealth(status));
  const notices = [];
  if (summary && summary.cpuMaintenance + summary.gpuMaintenance + summary.unknownMaintenance) {
    const hardware=`${summary.cpuMaintenance} CPU-only · ${summary.gpuMaintenance} GPU nodes`+
      (summary.unknownMaintenance ? ` · ${summary.unknownMaintenance} unclassified` : '');
    notices.push(el('span', {}, badge('Maintenance', 'warning'), hardware));
  }
  const failed = Object.entries(status.sections).filter(([,s]) => ['error','partial'].includes(s.collection_state));
  if (failed.length) notices.push(el('span', {}, badge('Check sources', 'warning'), ` ${failed.map(([g]) => g).join(', ')}`));
  const health = status.sections.beegfs.data;
  if (health) {
    const healthLabel = healthPresentation(status.sections.beegfs);
    notices.push(el('a', {id:'health-overview-link',href:'#health-panel'}, el('span', {id:'health-overview-status',class:`badge ${healthLabel.tone}`}, `BeeGFS · ${healthLabel.label}`)));
  }
  if (health?.pressure.length) notices.push(el('a', {href:'#health-panel'}, badge(`${health.pressure.length} capacity alerts`, 'warning')));
  if (own?.over_limit || own?.over_chunk_limit) notices.push(el('a', {href:'#pool-panel'}, badge('Your Pool 1 quota is exceeded', 'critical')));
  byId('attention').replaceChildren(...notices);
  renderSources();
  opened.forEach(id => { const node=byId(id); if(node) node.open=true; });
  tableScroll.forEach(([id,left,top]) => { const node=byId(id); if(node) {node.scrollLeft=left;node.scrollTop=top;} });
  if (focused && byId(focused)) byId(focused).focus({preventScroll:true});
  if (window.scrollY !== scroll) window.scrollTo({top:scroll,behavior:'instant'});
  updateFreshness();
}

function renderSources() {
  byId('sources-content').replaceChildren(...Object.entries(status.sections).map(([name,s]) =>
    el('div', {class:'source-row'}, el('div', {class:'source-heading'}, el('strong', {}, name), badge(s.collection_state, s.collection_state==='error' ? 'critical' : s.collection_state==='partial' ? 'warning' : 'neutral')),
      el('p', {}, `${s.source} · every ${s.cadence_seconds}s · ${s.duration_ms ?? '—'} ms`),
      el('p', {}, `Last complete successful check: ${dateTime(s.last_success_at)}`),
      el('p', {}, `Last attempt: ${dateTime(s.last_attempt_at)}`),
      (s.diagnostics || []).map(message => el('p', {class:'diagnostic'}, message)),
      Object.entries(s.data?.checks || {}).map(([key,c]) => el('p', {class:'help'}, `${key}: ${c.state} · observed ${dateTime(c.last_success_at)} · attempted ${dateTime(c.last_attempt_at)} · ${c.duration_ms ?? '—'} ms${c.error ? ` · ${c.error}` : ''}${c.notes?.length ? ` · ${c.notes.join('; ')}` : ''}`)))));
}

function updateFreshness() {
  if (!status) return;
  const checking = Object.values(status.sections).some(s => s.refreshing);
  const connected = Object.values(status.sections).every(fresh);
  const hasData = Object.values(status.sections).some(s => s.data);
  byId('connection').textContent = !serviceOnline ? 'Local service offline' : checking ? 'Checking sources' : connected ? 'Sources current' : hasData ? 'Partial / cached' : 'Awaiting sources';
  byId('connection').className = `badge ${!serviceOnline ? 'warning' : connected ? 'good' : 'neutral'}`;
  const compute=status.sections.compute;
  const queues=['jobs','cryosparc_jobs','lab_jobs','nodes'].map(key=>readingStatus(compute,key,serviceOnline));
  document.querySelectorAll('[data-queue-check], #compute-stamp').forEach(target=>{
    const reading=readingStatus(compute,target.dataset.queueCheck || 'nodes',serviceOnline);
    target.textContent=reading.label;
    target.title=dateTime(reading.when);
    target.classList.toggle('warning-text',!reading.fresh);
  });
  for(const link of document.querySelectorAll('#overview a[href="#compute-panel"], #overview a[href="#jobs-panel"]')) {
    const sources=link.hash==='#jobs-panel' ? queues.slice(0,3) : queues.slice(3);
    const cached=sources.some(source=>source.when && !source.fresh);
    const label=link.querySelector('.metric-label');
    if(cached && !label.querySelector('small')) label.append(el('small',{class:'warning-text'},' · cached'));
    if(!cached) label.querySelector('small')?.remove();
  }
  byId('pool-stamp').textContent = stamp(status.sections.beegfs);
  byId('storage-stamp').textContent = stamp(status.sections.filesystems);
  byId('health-stamp').textContent = stamp(status.sections.beegfs);
  document.querySelectorAll('time[data-relative-time]').forEach(node => { node.textContent=age(node.dateTime); });
  updateUsageAge(status.sections.quotas, serviceOnline);
  updateLabAge(status,serviceOnline);
  updateHistoryAge(displayedHistory,serviceOnline);
  updatePlannerAge(status,serviceOnline);
  updateTrendsAge(status,serviceOnline);
  const quotaAge = byId('quota-age-qualifier');
  if (quotaAge) quotaAge.textContent=serviceOnline && fresh(status.sections.quotas) ? '' : ' · incomplete or cached check';
  const policyAge = byId('policy-freshness');
  if (policyAge) policyAge.textContent=serviceOnline && fresh(status.sections.policy) ? '' : 'Personal partition eligibility is unverified because policy data is incomplete or stale.';
  for (const [panel, group] of [['pool','beegfs'],['storage','filesystems'],['health','beegfs']]) {
    byId(`${panel}-stamp`).classList.toggle('warning-text', !serviceOnline || !fresh(status.sections[group]));
  }
  const healthStatus = byId('beegfs-health-status');
  if (healthStatus) {
    const health = healthPresentation(serviceOnline ? status.sections.beegfs : {...status.sections.beegfs,collection_state:'error'});
    healthStatus.textContent = health.label;
    healthStatus.className = `badge ${health.tone}`;
    const overviewHealth = byId('health-overview-status');
    if (overviewHealth) { overviewHealth.textContent=`BeeGFS · ${health.label}`; overviewHealth.className=`badge ${health.tone}`; }
  }
  const attempted = Object.values(status.sections).map(s=>s.last_attempt_at).filter(Boolean).sort().at(-1);
  const time = attempted ? new Date(attempted).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'short'}) : 'not checked';
  byId('last-check').textContent = `Latest attempt ${time} · individual source times below`;
  byId('refresh').textContent = checking ? '↻ Checking…' : '↻ Refresh';
}

async function readStatus() {
  if (reading) return reading;
  reading = (async () => {
    const response = await fetch('/api/status', {cache:'no-store'});
    if (!response.ok) throw new Error('The local dashboard service is unavailable.');
    const next = await response.json();
    const nextSignature = JSON.stringify(next);
    serviceOnline = true;
    status = next;
    if (signature !== nextSignature) { signature=nextSignature; render(); }
    else updateFreshness();
    byId('notice').textContent = status.cache_error || '';
  })();
  try { return await reading; }
  finally { reading = null; }
}

function disconnected(error) {
  serviceOnline = false;
  byId('connection').textContent = 'Local service offline';
  byId('connection').className = 'badge warning';
  byId('notice').textContent = `${error.message} Displayed readings are cached. Reopen Open FRCE Dashboard.command to reconnect.`;
  updateFreshness();
}

async function refresh(force=false, opening=false) {
  if (pending) return;
  pending = true;
  try {
    if (!token) {
      const session = await fetch('/api/session', {cache:'no-store'});
      if (!session.ok) throw new Error('Could not connect to the local service.');
      token = (await session.json()).token;
    }
    await readStatus();
    const request={force};
    // Opening the page still asks for fresh live jobs and quotas. Respect
    // the much longer accounting interval when a recent series is cached.
    if(opening) {
      request.groups=Object.keys(status.sections).filter(key=>{
        if(!['history','lab_history','planning'].includes(key)) return true;
        const history=status.sections[key];
        if(key==='planning' && history.data?.buckets?.some(bucket=>!Array.isArray(bucket.balance))) return true;
        // A previous build can leave fresh rolling counts but no daily
        // failure history. Request the upgraded schema on the first open.
        const reports=key==='history' ? [history.data] : key==='lab_history' ? history.data?.accounts : [];
        if(reports?.some(row=>row?.days?.length && !row.days.at(-1).failures)) return true;
        return !history.data || Date.now()-Date.parse(history.data.observed_at)>=history.cadence_seconds*1000 ||
          !['ok','partial'].includes(history.collection_state);
      });
    }
    const response = await fetch('/api/refresh', {method:'POST', headers:{'Content-Type':'application/json','X-Dashboard-Token':token}, body:JSON.stringify(request)});
    if (!response.ok) { token=null; throw new Error('Refresh failed. Please try again.'); }
    await readStatus();
  } catch (error) { disconnected(error); }
  finally { pending=false; }
}

byId('refresh').addEventListener('click', () => refresh(true));
byId('auto-refresh').addEventListener('change', event => { if(event.target.checked) refresh(false); });
document.addEventListener('visibilitychange', () => { if(!document.hidden && byId('auto-refresh').checked) refresh(false); });
setInterval(() => {
  if(document.hidden) return;
  if(status && Object.values(status.sections).some(s=>s.refreshing)) readStatus().catch(disconnected);
  else updateFreshness();
}, 1500);
setInterval(() => {
  if(document.hidden) return;
  if(byId('auto-refresh').checked) refresh(false);
  else readStatus().catch(disconnected);
}, 15000);
initPlanner(async enabled=>{
  const response=await fetch('/api/sampling',{method:'POST',headers:{'Content-Type':'application/json',
    'X-Dashboard-Token':token},body:JSON.stringify({enabled})});
  if (!response.ok) throw new Error('Sampling settings unavailable.');
  if (reading) await reading;
  await readStatus();
});
startUsageViews();
const initialHash=location.hash;
const firstRender=Promise.all([refresh(true,true),startFolders()]);
if(['#account-sunburst','#folders-panel','#jobs-panel','#cluster-panel','#compute-panel','#history-panel','#planner-panel','#trends-panel','#lab-panel'].includes(initialHash)) {
  // The initial readings expand the panels above the browser's fragment target.
  const interaction=new AbortController();
  for(const event of ['pointerdown','wheel','keydown','touchstart']) {
    window.addEventListener(event,()=>interaction.abort(),{signal:interaction.signal,passive:true});
  }
  firstRender.then(()=>{
    if(!interaction.signal.aborted && location.hash===initialHash) byId(initialHash==='#account-sunburst' ? 'folders-panel' : initialHash.slice(1)).scrollIntoView();
    interaction.abort();
  });
}

import {el, count, bytes, age, fresh, stamp, metric, badge, dateTime} from './ui.js';
import {computeSummary, renderCompute} from './compute.js';
import {partitionLimits} from './fit.js';
import {renderCluster} from './cluster.js';
import {initPlanner, renderPlanner, updatePlannerAge} from './planner.js';
import {jobOverview, renderJobs, readingStatus} from './jobs.js';
import {renderHistory, updateHistoryAge} from './history.js';
import {renderLabEfficiency,updateEfficiencyAge} from './lab_efficiency.js';
import {renderTrends, updateTrendsAge} from './trends.js';
import {labModel, chartHistory, accountPicker, renderLab, updateLabAge} from './lab.js';
import {poolSummary, poolCapacityLabel, quotaLabel, healthPresentation, renderPool, renderHealth, renderUsage, updateUsageAge, updateScratchAge} from './storage.js';
import {startFolders, setFolderScope} from './folders.js';
import {syncInventory} from './inventory.js';
import {initPoolScan} from './pool_scan.js';
import {labName, labRoot, hasService, preferredGpu} from './scope.js';
import {initSettings, applyLayout} from './settings.js';

let token = null, status = null, pending = false, signature = '';
let serviceOnline = false, reading = null;
let view = null, displayedHistory = null, computeAge = '';
let onboarding = false, healthSignature = '';
const byId = id => document.getElementById(id);
const healthSummary = health => health.tone==='good' ? 'BeeGFS healthy' : 'BeeGFS · '+health.label;
const computeAgeKey = () => [readingStatus(status.sections.compute,'nodes',serviceOnline).fresh,
  partitionLimits(status,'gpu',serviceOnline).fresh].join();

// Keep bookmarks made when the account and folder charts shared a panel.
function storageHash(hash) {
  if(hash==='#account-sunburst') return '#usage-panel';
  if(hash==='#folders-panel' && status) {
    if(status.pool1_scan) return '#pool1-inventory';
    if(!labRoot(status)) return '#usage-panel';
  }
  return hash;
}
window.addEventListener('hashchange',()=>{
  const target=storageHash(location.hash);
  if(target!==location.hash) location.replace(target);
  if(target==='#trends-panel' && status) {
    if(status.preferences?.hidden?.includes('trends')) render();
    byId('storage-panel').scrollIntoView();
  }
  if(target==='#efficiency-panel') byId('history-panel').scrollIntoView();
  if(target==='#compute-panel') byId('planner-panel').scrollIntoView();
  if(['#lab-panel','#cluster-panel'].includes(target)) byId('accounts-panel').scrollIntoView();
});

function render(resetAccount=false) {
  if (!status) return;
  if (!view) {
    const prefs=status.preferences || {};
    view={partitions:new Set(status.default_partitions), model:preferredGpu(status), jobs:'all', focus:'',
      period:prefs.range || '3m', personal:status.personal_only || prefs.scope==='personal'};
    byId('auto-refresh').checked=prefs.auto_refresh!==false;
    if(!labRoot(status) || status.pool1_scan) byId('folders-panel').remove();
    const target=storageHash(location.hash);
    const accountBookmark=location.hash==='#account-sunburst';
    if(target!==location.hash) history.replaceState(history.state,'',target);
    applyLayout(prefs,status.personal_only);
    if(accountBookmark) byId('usage-breakdown').hidden=false;
  }
  byId('lab-name').textContent=labName(status);
  if(labRoot(status) && !status.pool1_scan) setFolderScope(status);
  syncInventory(status);
  const opened = [...document.querySelectorAll('details[open]')].map(d => d.id);
  const focused = document.activeElement?.id;
  const scroll = window.scrollY;
  const tableScroll = [...document.querySelectorAll('.table-scroll')].map(node => [node.id,node.scrollLeft,node.scrollTop]);
  const summary = computeSummary(status, view);
  const model=labModel(status,view.period);
  if (view.personal && model.rows.some(row=>row.owner)) {
    view.focus=status.account;
    view.personal=false;
  }
  const member=model.rows.find(r=>r.name===view.focus);
  if(!member) view.focus='';
  const select=name=>{view.personal=false;view.focus=name;view.jobs='all';view.collapsedJobs?.clear();render(true);};
  const needsRoster=model.rows.some(row=>!row.owner && !row.service);
  const jobs = needsRoster && !status.sections.compute.data?.lab ? null : jobOverview(status.sections.compute.data,status);
  const {pool, own} = poolSummary(status);
  const secondary = text => el('span',{class:'metric-unit'},text);
  byId('overview').replaceChildren(
    metric(status.personal_only ? 'My jobs' : 'Lab jobs', jobs ? [count(jobs.active),secondary(' active')] : '—',
      jobs ? `${count(jobs.pending)} pending · ${count(jobs.cpus)} CPUs · ${count(jobs.gpus)} GPUs` : 'Check each account below', '#jobs-panel', 'jobs'),
    ...['cpu','gpu'].map(key=>{
      const resource=summary?.[key];
      return metric(key.toUpperCase()+'s available', [count(resource?.candidate),secondary(' / '+count(resource?.total))],
        resource ? `${count(resource.allocated)} allocated · ${count(resource.unavailable)} blocked`+
          (resource.unknown ? ` · ${count(resource.unknown)} unknown` : '') : 'Selected partitions', '#compute-panel', key);
    }),
    metric(`Pool 1 · ${poolCapacityLabel(pool)}`, pool?.free_bytes == null ? '—' : `≈ ${bytes(pool.free_bytes)}`,
      `${pool?.reported_count ?? '—'} of ${pool?.expected_count ?? '—'} SSD targets` +
      (poolCapacityLabel(pool)==='shared free' ? ' reporting' : ' · usable space unverified'), '#pool-panel', 'pool'),
    metric('Pool 1 · your usage', bytes(own?.used_bytes),
      [el('span',{id:'account-label'},status.account),' · ',quotaLabel(own)], '#pool-panel','folder'));
  byId('lab-panel').replaceChildren(renderLab(status,model,view,render,select));
  byId('jobs-content').replaceChildren(renderJobs(status,view,render,model,member,accountPicker('jobs-account',model,member,select)));
  renderCluster(status,updateFreshness);
  computeAge=computeAgeKey();
  renderPlanner(status,serviceOnline,renderCompute(status,view,render,serviceOnline));
  displayedHistory=chartHistory(status,model,member);
  const account=member?.name || (model.rows.length ? 'Whole lab' : status.account);
  byId('history-picker').replaceChildren(...(!status.personal_only && model.rows.length ? [accountPicker('history-account',model,member,select)] : []));
  const efficiencyAccount=status.personal_only ? '' : model.rows.length ? member?.name || '' : status.account;
  renderHistory(displayedHistory,account,status,(dates,inspection)=>
    renderLabEfficiency(status,serviceOnline,{dates,inspection,account:efficiencyAccount,select,members:model.rows}));
  renderTrends(status,model,member,resetAccount===true);
  renderUsage(status);
  byId('pool-content').replaceChildren(renderPool(status));
  // Keep the inspected target and table scroll position on unrelated updates.
  const healthKey=JSON.stringify([status.sections.beegfs,status.capacity_thresholds]);
  if(healthSignature!==healthKey) {
    byId('health-content').replaceChildren(renderHealth(status));
    healthSignature=healthKey;
  }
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
    notices.push(el('a', {id:'health-overview-link',href:'#health-panel'}, el('span', {id:'health-overview-status',class:`badge ${healthLabel.tone}`}, healthSummary(healthLabel))));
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
  // Expiry and disconnects can invalidate a ceiling without changing the snapshot.
  if (computeAge!==computeAgeKey()) return render();
  const checking = Object.values(status.sections).some(s => s.refreshing);
  const connected = Object.values(status.sections).every(fresh);
  const hasData = Object.values(status.sections).some(s => s.data);
  byId('connection').textContent = !serviceOnline ? 'Local service offline' : checking ? 'Checking sources' : connected ? 'Sources current' : hasData ? 'Partial / cached' : 'Awaiting sources';
  byId('connection').className = `badge ${!serviceOnline ? 'warning' : connected ? 'good' : 'neutral'}`;
  const compute=status.sections.compute;
  const queues=['jobs','cryosparc_jobs','lab_jobs','nodes'].map(key=>
    key==='cryosparc_jobs' && !hasService(status) ? {} : readingStatus(compute,key,serviceOnline));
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
  byId('pool-stamp').textContent = serviceOnline ? stamp(status.sections.beegfs) : 'Offline · saved readings';
  byId('health-content').classList.toggle('bee-stale',!serviceOnline || !fresh(status.sections.beegfs));
  byId('storage-stamp').textContent = serviceOnline ? 'Capacity · '+stamp(status.sections.filesystems) : 'Offline · saved readings';
  document.querySelectorAll('time[data-relative-time]').forEach(node => { node.textContent=age(node.dateTime); });
  updateUsageAge(status.sections.quotas, serviceOnline);
  updateScratchAge(status, serviceOnline);
  updateLabAge(status,serviceOnline);
  updateHistoryAge(displayedHistory,serviceOnline);
  updateEfficiencyAge(status,serviceOnline);
  updatePlannerAge(status,serviceOnline);
  updateTrendsAge(status,serviceOnline);
  const quotaAge = byId('quota-age-qualifier');
  if (quotaAge) quotaAge.textContent=serviceOnline && fresh(status.sections.quotas) ? '' : ' · incomplete or cached check';
  for (const [panel, group] of [['pool','beegfs'],['storage','filesystems']]) {
    byId(`${panel}-stamp`).classList.toggle('warning-text', !serviceOnline || !fresh(status.sections[group]));
  }
  const healthStatus = byId('beegfs-health-status');
  if (healthStatus) {
    const health = healthPresentation(serviceOnline ? status.sections.beegfs : {...status.sections.beegfs,collection_state:'error'});
    healthStatus.textContent = health.label;
    healthStatus.className = `badge ${health.tone}`;
    const overviewHealth = byId('health-overview-status');
    if (overviewHealth) { overviewHealth.textContent=healthSummary(health); overviewHealth.className=`badge ${health.tone}`; }
  }
  const attempted = Object.values(status.sections).map(s=>s.last_attempt_at).filter(Boolean).sort().at(-1);
  const time = attempted ? new Date(attempted).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'short'}) : 'not checked';
  byId('last-check').textContent = attempted ? `Last check ${time}` : 'Awaiting first check';
  byId('refresh-label').textContent = checking ? 'Checking…' : 'Refresh';
}

async function readStatus() {
  if (reading) return reading;
  reading = (async () => {
    const response = await fetch('/api/status', {cache:'no-store'});
    if (!response.ok) throw new Error('The local dashboard service is unavailable.');
    const next = await response.json();
    if (status && (status.profile_id!==next.profile_id ||
        (status.settings_revision!==next.settings_revision && !byId('settings').open))) {
      location.reload();
      return;
    }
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
  if (pending || onboarding) return;
  pending = true;
  try {
    if (!token) {
      const session = await fetch('/api/session', {cache:'no-store'});
      if (!session.ok) throw new Error('Could not connect to the local service.');
      const auth=await session.json();
      token = auth.token;
      if(auth.setup) {
        onboarding=true;
        await openSettings(true);
        return;
      }
    }
    if(!opening || !status) await readStatus();
    const request={force};
    // Opening the page still asks for fresh live jobs and quotas. Respect
    // the much longer accounting interval when a recent series is cached.
    if(opening) {
      request.groups=Object.keys(status.sections).filter(key=>{
        if(!['history','lab_history','planning'].includes(key)) return true;
        const history=status.sections[key];
        if(key==='planning' && (!history.data?.efficiency_history ||
            history.data?.buckets?.some(bucket=>!Array.isArray(bucket.balance)))) return true;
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
  if(document.hidden || onboarding) return;
  if(status && Object.values(status.sections).some(s=>s.refreshing)) readStatus().catch(disconnected);
  else updateFreshness();
}, 1500);
setInterval(() => {
  if(document.hidden || onboarding) return;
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
const openSettings=initSettings(()=>token,()=>status);
initPoolScan(async()=>{
  if(reading) await reading;
  await readStatus();
});
const initialHash=location.hash;
// Cached panels and the folder controls should work even if the SSH refresh
// session is still connecting. Fresh installations start only the setup wizard.
const cached=document.documentElement.hasAttribute('data-setup') ? null :
  readStatus().then(()=>Promise.all([labRoot(status) && !status.pool1_scan && startFolders(),syncInventory(status)])).catch(disconnected);
const firstRender=Promise.all([cached,refresh(true,true)]);
if(['#usage-panel','#health-panel','#pool-panel','#account-sunburst','#folders-panel','#inventory-panel','#pool1-inventory','#accounts-panel','#jobs-panel','#cluster-panel','#compute-panel','#history-panel','#efficiency-panel','#planner-panel','#trends-panel','#lab-panel','#storage-panel'].includes(initialHash)) {
  // The initial readings expand the panels above the browser's fragment target.
  const interaction=new AbortController();
  for(const event of ['pointerdown','wheel','keydown','touchstart']) {
    window.addEventListener(event,()=>interaction.abort(),{signal:interaction.signal,passive:true});
  }
  firstRender.then(()=>{
    const target=storageHash(initialHash);
    const id=target==='#pool1-inventory' ? 'inventory-panel' :
      ['#lab-panel','#cluster-panel'].includes(target) ? 'accounts-panel' :
      target==='#compute-panel' ? 'planner-panel' :
      target==='#efficiency-panel' ? 'history-panel' :
      target==='#trends-panel' ? 'storage-panel' :
      ['#health-panel','#pool-panel'].includes(target) ? 'usage-panel' : target.slice(1);
    if(!interaction.signal.aborted && location.hash===target) byId(id)?.scrollIntoView();
    interaction.abort();
  });
}

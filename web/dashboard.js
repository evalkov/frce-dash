import {el, count, age, fresh, stamp, metric, badge} from './ui.js';
import {computeSummary, renderCompute} from './compute.js';

let token = null, status = null, pending = false, signature = '';
let view = null;
const byId = id => document.getElementById(id);

function render() {
  if (!status) return;
  view ||= {partitions:new Set(status.default_partitions), model:'all'};
  const opened = [...document.querySelectorAll('details[open]')].map(d => d.id);
  const focused = document.activeElement?.id;
  const scroll = window.scrollY;
  const summary = computeSummary(status, view);
  byId('account-label').textContent = `${status.account} · Frederick Research Computing Environment`;
  byId('overview').replaceChildren(
    metric('CPU allocation', `${count(summary?.cpu.allocated)} / ${count(summary?.cpu.total)}`, `${count(summary?.cpu.candidate)} candidate unused · selected partitions`, '#compute-panel'),
    metric('GPU allocation', `${count(summary?.gpu.allocated)} / ${count(summary?.gpu.total)}`, `${count(summary?.gpu.candidate)} candidate unused · all models`, '#compute-panel'),
    metric('Maintenance', summary ? `${summary.cpuMaintenance} CPU · ${summary.gpuMaintenance} GPU` : '—', 'Nodes · running allocations are retained', '#compute-panel', summary?.gpuMaintenance || summary?.cpuMaintenance ? 'attention-metric' : ''),
    metric('Pool 1 · shared free', '—', 'Waiting for SSD capacity', '#pool-panel'),
    metric('Pool 1 · your usage', '—', 'Waiting for ownership quota', '#pool-panel'));
  byId('compute-content').replaceChildren(renderCompute(status, view, render));
  const notices = [];
  if (summary && summary.cpuMaintenance + summary.gpuMaintenance) notices.push(el('span', {}, badge('Maintenance', 'warning'), ` ${summary.cpuMaintenance + summary.gpuMaintenance} selected nodes unavailable for new jobs`));
  const failed = Object.entries(status.sections).filter(([,s]) => ['error','partial'].includes(s.collection_state));
  if (failed.length) notices.push(el('span', {}, badge('Check sources', 'warning'), ` ${failed.map(([g]) => g).join(', ')}`));
  byId('attention').replaceChildren(...notices);
  renderSources();
  opened.forEach(id => { const node=byId(id); if(node) node.open=true; });
  if (focused && byId(focused)) byId(focused).focus({preventScroll:true});
  if (window.scrollY !== scroll) window.scrollTo({top:scroll,behavior:'instant'});
  updateFreshness();
}

function renderSources() {
  byId('sources-content').replaceChildren(...Object.entries(status.sections).map(([name,s]) =>
    el('div', {class:'source-row'}, el('div', {class:'source-heading'}, el('strong', {}, name), badge(s.collection_state, s.collection_state==='error' ? 'critical' : s.collection_state==='partial' ? 'warning' : 'neutral')),
      el('p', {}, `${s.source} · every ${s.cadence_seconds}s · ${s.duration_ms ?? '—'} ms`),
      el('p', {}, `Last successful check: ${s.last_success_at ? new Date(s.last_success_at).toLocaleString() : 'none'}`),
      el('p', {}, `Last attempt: ${s.last_attempt_at ? new Date(s.last_attempt_at).toLocaleString() : 'none'}`),
      (s.diagnostics || []).map(message => el('p', {class:'diagnostic'}, message)),
      Object.entries(s.data?.checks || {}).map(([key,c]) => el('p', {class:'help'}, `${key}: ${c.state} · observed ${age(c.last_success_at)}${c.error ? ` · ${c.error}` : ''}`)))));
}

function updateFreshness() {
  if (!status) return;
  const checking = Object.values(status.sections).some(s => s.refreshing);
  const connected = Object.values(status.sections).every(fresh);
  const hasData = Object.values(status.sections).some(s => s.data);
  byId('connection').textContent = checking ? 'Checking sources' : connected ? 'Sources current' : hasData ? 'Partial / cached' : 'Awaiting sources';
  byId('connection').className = `badge ${connected ? 'good' : 'neutral'}`;
  byId('compute-stamp').textContent = stamp(status.sections.compute);
  byId('pool-stamp').textContent = stamp(status.sections.beegfs);
  byId('storage-stamp').textContent = stamp(status.sections.filesystems);
  byId('health-stamp').textContent = stamp(status.sections.beegfs);
  const attempted = Object.values(status.sections).map(s=>s.last_attempt_at).filter(Boolean).sort().at(-1);
  const time = attempted ? new Date(attempted).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'short'}) : 'not checked';
  byId('last-check').textContent = `Latest attempt ${time} · individual source times below`;
  byId('refresh').textContent = checking ? '↻ Checking…' : '↻ Refresh';
}

async function readStatus() {
  const response = await fetch('/api/status', {cache:'no-store'});
  if (!response.ok) throw new Error('The local dashboard service is unavailable.');
  const next = await response.json();
  const nextSignature = JSON.stringify(next);
  status = next;
  if (signature !== nextSignature) { signature=nextSignature; render(); }
  else updateFreshness();
  byId('notice').textContent = status.cache_error || '';
}

function disconnected(error) {
  byId('connection').textContent = 'Local service offline';
  byId('connection').className = 'badge warning';
  byId('notice').textContent = `${error.message} Displayed readings are cached. Reopen Open FRCE Dashboard.command to reconnect.`;
}

async function refresh(force=false) {
  if (pending) return;
  pending = true;
  try {
    if (!token) {
      const session = await fetch('/api/session', {cache:'no-store'});
      if (!session.ok) throw new Error('Could not connect to the local service.');
      token = (await session.json()).token;
    }
    await readStatus();
    const response = await fetch('/api/refresh', {method:'POST', headers:{'Content-Type':'application/json','X-Dashboard-Token':token}, body:JSON.stringify({force})});
    if (!response.ok) { token=null; throw new Error('Refresh failed. Please try again.'); }
    await readStatus();
  } catch (error) { disconnected(error); }
  finally { pending=false; }
}

byId('refresh').addEventListener('click', () => refresh(true));
document.addEventListener('visibilitychange', () => { if(!document.hidden) refresh(false); });
setInterval(() => {
  if(document.hidden) return;
  if(status && Object.values(status.sections).some(s=>s.refreshing)) readStatus().catch(disconnected);
  else updateFreshness();
}, 1500);
setInterval(() => { if(!document.hidden && byId('auto-refresh').checked) refresh(false); }, 15000);
refresh(true);

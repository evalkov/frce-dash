import {dateTime, fresh} from './ui.js';
import {readingStatus} from './jobs.js';
import {renderFit} from './fit.js';
import {renderAvailability} from './availability.js';
import {renderRunway} from './runway.js';
import {renderFailures} from './failures.js';
import {compareRequest, renderQueue} from './queue.js';
import {renderEfficiency} from './efficiency.js';
import {checkAlerts, renderAlerts} from './alerts.js';
import {renderReports} from './reports.js';

const views = {fit:renderFit, queue:renderQueue, efficiency:renderEfficiency,
  availability:renderAvailability, runway:renderRunway, failures:renderFailures,
  alerts:renderAlerts, reports:renderReports};
const byId = id => document.getElementById(id);
let active = 'fit', snapshot, connected, freshness, changing = false, changeFailed = false;

function ageKey(status,online) {
  const sections=status.sections;
  const groups={fit:['policy'],queue:['planning','compute'],efficiency:['planning','compute'],
    availability:[],runway:['beegfs','filesystems'],failures:['history','lab_history'],
    alerts:[],reports:['history','lab_history','quotas','filesystems']};
  const flags=[online,readingStatus(sections.compute,'nodes',online).fresh];
  for(const name of groups[active]) {
    const section=sections[name];
    flags.push(Boolean(fresh(section)), Date.now()-Date.parse(section?.data?.observed_at)<=section?.cadence_seconds*2000);
    for(const check of Object.values(section?.data?.checks || {})) {
      flags.push(Date.now()-Date.parse(check.last_success_at)<=section.cadence_seconds*2000);
    }
  }
  return flags.join();
}

function showSampling() {
  const sampling=snapshot?.sampling;
  byId('sampling-controls').hidden=!sampling;
  if(!sampling) return;
  const input=byId('sampling-enabled'), message=byId('sampling-status');
  input.disabled=changing || !connected;
  if(changing) return;
  input.checked=sampling.enabled;
  const issues=sampling.incomplete || [];
  const last=sampling.last_attempt_at ? `Last background check ${dateTime(sampling.last_attempt_at)}` : 'Waiting for the page to be idle.';
  message.classList.toggle('warning-text',changeFailed || !connected || Boolean(issues.length));
  message.textContent=changeFailed ? 'Could not confirm the change. Refresh and try again.' :
    !connected ? 'Local service offline. Sampling status is unverified.' :
    !sampling.enabled ? '' : sampling.running ? 'Checking resources…' :
    issues.length ? `${last} · incomplete readings for ${issues.join(', ')}` : last;
}

export function renderPlanner(status,online) {
  snapshot=status;
  connected=online;
  checkAlerts(status,online);
  freshness=ageKey(status,online);
  const content=byId('planner-content');
  content.setAttribute('aria-labelledby','plan-'+active);
  content.replaceChildren(views[active](status,online));
  showSampling();
}

export function updatePlannerAge(status,online) {
  checkAlerts(status,online);
  if(freshness===ageKey(status,online)) return;
  const focus=document.activeElement?.id;
  const table=byId('planner-content').querySelector('.table-scroll');
  renderPlanner(status,online);
  if(table?.id && byId(table.id)) {
    byId(table.id).scrollTop=table.scrollTop;
    byId(table.id).scrollLeft=table.scrollLeft;
  }
  if(focus) byId(focus)?.focus({preventScroll:true});
}

export function initPlanner(setSampling) {
  const requested=new URLSearchParams(location.search).get('planner');
  if(requested && Object.hasOwn(views,requested)) {
    byId('plan-'+active).setAttribute('aria-pressed','false');
    active=requested;
    byId('plan-'+active).setAttribute('aria-pressed','true');
  }
  function show(name) {
    byId('plan-'+active).setAttribute('aria-pressed','false');
    active=name;
    const url=new URL(location.href);
    url.searchParams.set('planner',active);
    url.hash='planner-panel';
    history.replaceState(null,'',url);
    byId('plan-'+active).setAttribute('aria-pressed','true');
    if(snapshot) renderPlanner(snapshot,connected);
  }
  for(const name of Object.keys(views)) {
    byId('plan-'+name).addEventListener('click',()=>show(name));
  }
  byId('alerts-banner').addEventListener('click',event=>{
    if(!event.target.closest('button')) return;
    show('alerts');
    byId('plan-alerts').focus({preventScroll:true});
    byId('planner-panel').scrollIntoView();
  });
  byId('jobs-content').addEventListener('compare-request',event=>{
    compareRequest(event.detail);
    show('queue');
    byId('plan-queue').focus({preventScroll:true});
    byId('planner-panel').scrollIntoView();
  });
  byId('sampling-enabled').addEventListener('change',async event=>{
    const enabled=event.target.checked;
    changing=true;
    showSampling();
    try {
      await setSampling(enabled);
      changeFailed=snapshot.sampling?.enabled!==enabled;
    } catch {
      changeFailed=true;
    } finally {
      changing=false;
      showSampling();
    }
  });
}

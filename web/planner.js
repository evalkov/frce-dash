import {dateTime, ageKey} from './ui.js';
import {readingStatus} from './jobs.js';
import {chooseFitResource,renderFit,previewJobFit} from './fit.js';
import {renderAvailability} from './availability.js';
import {compareRequest, renderQueue} from './queue.js';
import {renderEfficiency} from './efficiency.js';

const views = {fit:renderFit, queue:renderQueue, efficiency:renderEfficiency,
  availability:renderAvailability};
const byId = id => document.getElementById(id);
let active = 'fit', snapshot, connected, freshness, changing = false, changeFailed = false;
let withCapacity=true, withTools=true;

function arrange() {
  byId('planner-panel').hidden=!withCapacity && !withTools;
  byId('planner-link').hidden=!withCapacity && !withTools;
  byId('planner-title').textContent=withTools ? 'Resource planner' : 'CPU & GPU availability';
  byId('planner-link').textContent=withTools ? 'Planner' : 'Availability';
  byId('planner-link').setAttribute('href',withTools ? '#planner-panel' : '#compute-panel');
  byId('planner-options').hidden=!withTools;
  byId('plan-fit').textContent=withCapacity ? 'Availability & fit' : 'Job fit';
  byId('planner-start').classList.toggle('planner-paired',withCapacity && withTools);
  for(const id of ['capacity-toolbar','compute-panel','compute-details']) byId(id).hidden=!withCapacity;
  byId('planner-fit').hidden=!withTools;
}

export function setupPlannerViews(hidden) {
  withCapacity=!hidden.includes('compute');
  withTools=!hidden.includes('planner');
  if(!withTools && location.hash!=='#planner-panel') active='fit';
  arrange();
}

// Overview metrics and old availability bookmarks always open the live view,
// even if the URL still names a different planning tool.
export function revealPlannerView(id) {
  if(id==='compute-panel') {
    if(withCapacity && active==='fit') return;
    withCapacity=true;
    active='fit';
    const url=new URL(location.href);
    url.searchParams.delete('planner');
    history.replaceState(history.state,'',url);
  } else {
    if(withTools) return;
    withTools=true;
  }
  arrange();
  if(snapshot) renderPlanner(snapshot,connected);
}

function reflectRequest({cpuOnly,partition,model}) {
  if(!withCapacity) return;
  const kind=cpuOnly ? 'partition' : 'model', value=cpuOnly ? partition : model;
  for(const button of byId('compute-content').querySelectorAll('[data-fit-kind]')) {
    if(button.dataset.fitKind===kind && button.value===value) button.setAttribute('aria-current','true');
    else button.removeAttribute('aria-current');
  }
  // The request targets one partition. Table filters can span several, or
  // exclude it altogether. Explain a difference only when it is relevant.
  if(byId('partition-'+partition)?.checked===false) return `Job fit checks ${partition}, which is hidden in the availability tables.`;
  const filter=byId('gpu-model')?.value;
  if(!cpuOnly && filter && filter!=='all' && filter!==model) {
    return `The table shows ${filter.toUpperCase()}. Job fit checks ${model==='any' ? 'any one model' : model.toUpperCase()}.`;
  }
}

function plannerAge(status,online) {
  const sections=status.sections;
  const groups={fit:['policy'],queue:['planning','compute'],efficiency:['planning','compute'],
    availability:[]};
  return [readingStatus(sections.compute,'nodes',online).fresh,ageKey(status,online,groups[active])].join();
}

function showSampling() {
  const sampling=snapshot?.sampling;
  byId('sampling-controls').hidden=!withTools || active!=='availability' || !sampling;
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

export function renderPlanner(status,online,capacity) {
  snapshot=status;
  connected=online;
  freshness=plannerAge(status,online);
  if(capacity) {
    byId('compute-filters').replaceChildren(...capacity.filters);
    byId('compute-content').replaceChildren(capacity.content);
    byId('compute-details').replaceChildren(...capacity.details);
  }
  for(const name of Object.keys(views)) byId('plan-'+name).setAttribute('aria-pressed',String(name===active));
  byId('planner-content').setAttribute('aria-labelledby',withTools ? 'plan-'+active : 'planner-title');
  const start=active==='fit', other=byId('planner-other');
  byId('planner-start').hidden=!start;
  other.hidden=start;
  if(start) {
    other.replaceChildren();
    if(withTools) byId('planner-fit').replaceChildren(renderFit(status,online,reflectRequest));
  } else other.replaceChildren(views[active](status,online));
  showSampling();
}

export function updatePlannerAge(status,online) {
  if(freshness===plannerAge(status,online)) return;
  const focus=document.activeElement?.id;
  const table=byId(active==='fit' ? 'planner-fit' : 'planner-other').querySelector('.table-scroll');
  renderPlanner(status,online);
  if(table?.id && byId(table.id)) {
    byId(table.id).scrollTop=table.scrollTop;
    byId(table.id).scrollLeft=table.scrollLeft;
  }
  if(focus) byId(focus)?.focus({preventScroll:true});
}

export function initPlanner(setSampling) {
  const requested=new URLSearchParams(location.search).get('planner');
  if(requested && Object.hasOwn(views,requested)) active=requested;
  function show(name) {
    active=name;
    const url=new URL(location.href);
    url.searchParams.set('planner',active);
    url.hash='planner-panel';
    history.replaceState(null,'',url);
    if(snapshot) renderPlanner(snapshot,connected);
  }
  for(const name of Object.keys(views)) {
    byId('plan-'+name).addEventListener('click',()=>show(name));
  }
  byId('jump-fit').addEventListener('click',()=>{
    byId('fit-planner').scrollIntoView();
    byId('fit-planner').querySelector('[aria-pressed="true"]').focus({preventScroll:true});
  });
  byId('compute-content').addEventListener('click',event=>{
    const button=event.target.closest('[data-fit-kind]');
    if(!button || !snapshot) return;
    chooseFitResource(snapshot,button.dataset.fitKind,button.value);
    if(!withTools) revealPlannerView('planner-panel');
    else renderPlanner(snapshot,connected);
    const fit=byId('fit-planner');
    const control=byId('fit-'+button.dataset.fitKind);
    control.focus({preventScroll:true});
    const bounds=fit.getBoundingClientRect();
    if(bounds.top<document.querySelector('.masthead').getBoundingClientRect().bottom || bounds.top+Math.min(bounds.height,360)>innerHeight) fit.scrollIntoView({block:'start'});
  });
  byId('jobs-content').addEventListener('fit-request',event=>{
    if(!snapshot) return;
    previewJobFit(snapshot,event.detail);
    revealPlannerView('planner-panel');
    show('fit');
    const fit=byId('fit-planner');
    const paired=withCapacity && fit.getBoundingClientRect().left>byId('compute-panel').getBoundingClientRect().right;
    (paired && innerHeight>=690 ? byId('planner-panel') : fit).scrollIntoView();
    byId('fit-job').focus({preventScroll:true});
  });
  byId('jobs-content').addEventListener('compare-request',event=>{
    compareRequest(event.detail);
    revealPlannerView('planner-panel');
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

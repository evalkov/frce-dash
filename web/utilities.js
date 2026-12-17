import {ageKey} from './ui.js';
import {checkAlerts,renderAlerts} from './alerts.js';
import {renderReports} from './reports.js';
import {renderFailures} from './failures.js';
import {renderRunway} from './runway.js';

const byId=id=>document.getElementById(id);
const sections=['history','lab_history','beegfs','filesystems','quotas'];
let snapshot, connected, freshness, bookmark;

function showTool(name) {
  if(!snapshot) return;
  const dialog=byId('tool-dialog');
  const reports=name==='reports';
  dialog.dataset.tool=name;
  byId('tool-title').textContent=reports ?
    snapshot.personal_only ? 'Export monthly report' : 'Export monthly lab report' : 'Local alerts';
  const content=byId('tool-content');
  content.replaceChildren(reports ? renderReports(snapshot,connected) : renderAlerts());
  dialog.showModal();
  content.scrollTop=0;
}

export function initUtilities() {
  const dialog=byId('tool-dialog');
  for(const name of ['alerts','reports']) byId('plan-'+name).onclick=()=>showTool(name);
  byId('alerts-banner').onclick=event=>{
    if(event.target.closest('button')) showTool('alerts');
  };
  byId('tool-close').onclick=()=>dialog.close();
  dialog.addEventListener('click',event=>{
    if(event.target!==dialog) return;
    const r=dialog.getBoundingClientRect();
    if(event.clientX<r.left || event.clientX>r.right || event.clientY<r.top || event.clientY>r.bottom) dialog.close();
  });
  dialog.addEventListener('close',()=>{
    if(!dialog.open) byId('tool-content').replaceChildren();
    if(document.activeElement===document.body) byId('plan-'+dialog.dataset.tool).focus({preventScroll:true});
  });

  // Route old planner links before the browser settles on its first section.
  const url=new URL(location.href);
  const name=url.searchParams.get('planner');
  if(!['runway','failures','alerts','reports'].includes(name)) return;
  url.searchParams.delete('planner');
  if(!url.hash || url.hash==='#planner-panel') {
    if(name==='runway') url.hash='storage-forecast';
    else if(name==='failures') url.hash='history-failures';
    else {bookmark=name;url.hash='';}
  }
  history.replaceState(history.state,'',url);
}

export function renderUtilities(status,online) {
  snapshot=status;
  connected=online;
  freshness=ageKey(status,online,sections);
  checkAlerts(status,online);
  byId('plan-alerts').disabled=byId('plan-reports').disabled=false;
  byId('forecast-details').replaceChildren(renderRunway(status,online,summary=>{
    byId('forecast-caption').textContent=summary;
  }));
  byId('failure-details').replaceChildren(renderFailures(status,online,summary=>{
    byId('failure-caption').textContent=summary;
  }));
  const dialog=byId('tool-dialog');
  if(dialog.open && dialog.dataset.tool==='reports' && !document.body.classList.contains('print-report')) {
    const expanded=byId('report-individual')?.open;
    byId('tool-content').replaceChildren(renderReports(status,online));
    if(expanded && byId('report-individual')) byId('report-individual').open=true;
  }
  if(bookmark) {showTool(bookmark);bookmark=null;}
}

export function updateUtilitiesAge(status,online) {
  checkAlerts(status,online);
  if(freshness===ageKey(status,online,sections)) return;
  const focus=document.activeElement?.id;
  renderUtilities(status,online);
  if(focus) byId(focus)?.focus({preventScroll:true});
}

import {count,el} from './ui.js';
import {labRoot} from './scope.js';

const byId=id=>document.getElementById(id);
const active=scan=>['queued','running','ready'].includes(scan?.state);
let current,selected,refresh,requesting=false,nextCheck=0;

function confirmScan(show) {
  byId('pool1-confirm').hidden=!show;
  byId('pool1-update').setAttribute('aria-expanded',String(show));
  byId('pool1-build')?.setAttribute('aria-expanded',String(show));
  if(show) {
    byId('pool1-root').textContent=labRoot(current);
    byId('pool1-submit').focus({preventScroll:true});
    byId('pool1-confirm').scrollIntoView({block:'nearest'});
  }
}

function render() {
  const scan=current?.pool1_scan, update=byId('pool1-update');
  const output=byId('pool1-progress');
  update.hidden=!scan || selected!=='1' || active(scan) || !current.pool1_inventory_version;
  update.disabled=Boolean(requesting);
  if(active(scan) || selected!=='1') confirmScan(false);
  let text='';
  if(requesting==='start') text='Submitting the Pool 1 job to Slurm…';
  else if(active(scan)) {
    const summary=scan.checked!=null ?
      count(scan.checked)+' files checked · '+count(scan.matched)+' on Pool 1' : 'Checking file placement…';
    text='Pool 1 · Job '+scan.job+' · '+
      (scan.state==='queued' ? 'Queued' : scan.state==='ready' ? 'Loading the report…' : summary);
    if(current.pool1_inventory_version && selected==='1') text+=' · Showing the saved map until the job finishes.';
  } else if(scan?.state==='failed') {
    text='The last Pool 1 update failed. Any previously saved map is still available.';
  }
  if(output.textContent!==text) output.textContent=text;
  const start=byId('pool1-build');
  if(start) {
    start.hidden=active(scan) || Boolean(requesting);
    byId('pool1-explainer').textContent=firstMapText();
  }
}

async function request(action) {
  if(requesting || !current?.pool1_scan) return;
  requesting=action;
  nextCheck=Date.now()+60000;
  const revision=current.settings_revision;
  const error=byId('pool1-error');
  error.replaceChildren();
  confirmScan(false);
  render();
  try {
    const session=await fetch('/api/session',{cache:'no-store'});
    if(!session.ok) throw new Error('The local service is unavailable.');
    const {token}=await session.json();
    const response=await fetch('/api/inventory/pool1',{method:'POST',
      headers:{'Content-Type':'application/json','X-Dashboard-Token':token},
      body:JSON.stringify({action,revision})});
    const result=await response.json();
    if(!response.ok) {
      await refresh();
      throw new Error(result.error || 'Could not update Pool 1.');
    }
    await refresh();
  } catch (err) {
    error.replaceChildren(err.message);
    if(action==='check' && active(current?.pool1_scan))
      error.append(' ',el('button',{type:'button',onclick:()=>request('check')},'Retry'));
  } finally {
    requesting=false;
    render();
  }
}

function check() {
  if(!document.hidden && active(current?.pool1_scan) && Date.now()>=nextCheck) request('check');
}

export function initPoolScan(readStatus) {
  refresh=readStatus;
  byId('pool1-update').onclick=()=>confirmScan(byId('pool1-confirm').hidden);
  byId('pool1-dismiss').onclick=()=>{
    confirmScan(false);
    (byId('pool1-build') || byId('pool1-update')).focus();
  };
  byId('pool1-submit').onclick=()=>request('start');
  // Follow only an explicitly submitted job while the page is visible.
  setInterval(check,15000);
  document.addEventListener('visibilitychange',check);
}

export function syncPoolScan(status,pool) {
  current=status;
  selected=pool;
  render();
  check();
}

function firstMapText() {
  return active(current?.pool1_scan) ? 'The sunburst will appear here when the report is ready.' :
    'Check the files in your BeeGFS folder once, then explore the saved map instantly.';
}

export function firstMap() {
  return el('div',{class:'scan-start'},el('h3',{},'Pool 1 folder map'),
    el('p',{id:'pool1-explainer'},firstMapText()),
    el('button',{id:'pool1-build',type:'button','aria-controls':'pool1-confirm','aria-expanded':'false',
      hidden:active(current?.pool1_scan),
      onclick:()=>confirmScan(true)},'Build Pool 1 map'));
}

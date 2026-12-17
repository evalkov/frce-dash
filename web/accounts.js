import {count,el} from './ui.js';

const byId=id=>document.getElementById(id);
const views=['lab','cluster'];

// Both views stay mounted. Switching scope never resets a lab selection,
// a cluster search, a partition, or the scroll position in either table.
function activate(view) {
  const both=views.every(key=>!byId('accounts-'+key).hidden);
  byId('account-views').hidden=!both;
  byId('accounts-title').textContent=!both && view==='cluster' ? 'Cluster usage by user' : 'Usage by account';
  for(const key of views) {
    const tab=byId('accounts-'+key), panel=byId(key+'-panel');
    const selected=key===view;
    tab.tabIndex=selected ? 0 : -1;
    tab.setAttribute('aria-selected',String(selected));
    byId(key+'-controls').hidden=!selected;
    panel.hidden=!selected;
    if(both) panel.setAttribute('role','tabpanel');
    else panel.removeAttribute('role');
  }
}

export function setupAccountViews(hidden,personalOnly) {
  const panel=byId('accounts-panel');
  byId('accounts-lab').textContent=personalOnly ? 'My account' : 'Lab';
  for(const key of views) {
    const tab=byId('accounts-'+key);
    tab.hidden=hidden.includes(key);
    tab.onclick=()=>{
      activate(key);
      history.replaceState(history.state,'','#'+key+'-panel');
    };
    tab.onkeydown=event=>{
      if(event.altKey || event.ctrlKey || event.metaKey || !['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
      event.preventDefault();
      const next=event.key==='Home' ? 'lab' : event.key==='End' ? 'cluster' : views.find(name=>name!==key);
      const other=byId('accounts-'+next);
      other.click();
      other.focus({preventScroll:true});
    };
  }
  const initial=views.find(key=>!hidden.includes(key));
  panel.hidden=!initial;
  activate(initial);
}

// Keep existing bookmarks useful, including when the saved layout hides
// one or both views. This does not modify the user's saved preferences.
export function revealAccountView(id) {
  const panel=byId('accounts-panel');
  const key=views.find(name=>id===name+'-panel') || (panel.hidden ? 'lab' : null);
  if(key) {
    byId('accounts-'+key).hidden=false;
    activate(key);
  }
  panel.hidden=false;
}

export function clusterAccounts(status) {
  if(status.personal_only) return [status.account];
  const members=status.sections.compute.data?.lab?.members || [];
  return members.filter(member=>!member.former).map(member=>member.name);
}

// The cluster report already counts a multi-partition request once. Use it
// for both sides of each comparison. Detailed lab jobs can have a different
// timestamp, include extra states and exclude unrelated service jobs.
export function accountShare(rows,accounts) {
  if(!Array.isArray(rows) || !accounts.length) return null;
  const names=new Set(accounts);
  const metrics=['gpus','cpus','running'];
  const result=Object.fromEntries(metrics.map(key=>[key,{used:0,total:0}]));
  for(const row of rows) {
    const matches=names.has(row.user);
    for(const key of metrics) {
      const metric=result[key];
      if(metric.total!=null) metric.total=row[key]==null ? null : metric.total+row[key];
      if(matches && metric.used!=null) metric.used=row[key]==null ? null : metric.used+row[key];
    }
  }
  return result;
}

export function renderAccountShare(status,focused) {
  const data=status.sections.compute.data;
  const names=focused ? [focused.name] : clusterAccounts(status);
  const share=accountShare(data?.cluster?.rows,names);
  const title=status.personal_only || focused?.owner ? 'Your share of FRCE' :
    focused ? focused.label+' · FRCE share' : 'Lab share of FRCE';
  const label=el('div',{class:'share-label'},el('h3',{id:'account-share-title'},title),
    el('div',{},'All partitions · ',el('span',{'data-queue-check':'cluster_users'})));
  const metric=(key,name)=>{
    const {used,total}=share[key];
    const percent=used==null || !total ? null : used/total*100;
    const text=percent==null ? '—' : percent>0 && percent<.1 ? '<0.1%' :
      percent<100 && percent>99.9 ? '>99.9%' : Number(percent.toFixed(1))+'%';
    const fraction=total===0 ? (key==='running' ? 'None running' : 'None allocated') :
      percent==null ? 'Unavailable' : count(used)+' of '+count(total);
    return el('div',{class:'account-metric',id:'account-share-'+key},
      el('div',{},el('span',{},key==='running' ? null : el('span',{class:'share-kind'},'Allocated '),name),
        el('strong',{},text),el('span',{},fraction)),
      el('div',{class:'share-track','aria-hidden':'true'},percent==null ? null : el('i',{style:{width:percent+'%'}})));
  };
  return el('section',{id:'account-share','aria-labelledby':'account-share-title'},label,
    share ? [metric('gpus','GPUs'),metric('cpus','CPUs'),metric('running','Running jobs')] :
      el('p',{class:'help'},!names.length ? 'Current lab roster unavailable.' :
        status.sections.compute.refreshing ? 'Checking the cluster queue…' : 'Cluster queue unavailable.'));
}

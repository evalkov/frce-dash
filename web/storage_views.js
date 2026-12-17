import {labRoot} from './scope.js';
import {showTrendView} from './trends.js';

const byId=id=>document.getElementById(id);
const keys=['overview','accounts','folders','locations'];
const tab=key=>byId('storage-tab-'+key);
const panel=key=>byId(tab(key).getAttribute('aria-controls'));
const visible=()=>keys.filter(key=>!tab(key).hidden);
let active, available, legacy, hidden;

// The explorer stays mounted, including the selected pool, path and filters.
// The two time series views share a chart and keep separate selections.
function activate(key,personal=false) {
  const choices=visible();
  active=key && choices.includes(key) ? key : choices[0];
  const storage=byId('storage-panel');
  storage.hidden=!active;
  byId('storage-link').hidden=!active;
  byId('inventory-link').hidden=tab('folders').hidden || choices.length===1;
  byId('storage-views').hidden=choices.length<2;
  byId('storage-title').textContent=choices.length===1 ? {
    overview:'Storage',accounts:'Storage by account',folders:'Storage by folder',locations:'Storage locations'
  }[active] : 'Storage';
  for(const name of keys) {
    const selected=name===active;
    const control=tab(name);
    control.tabIndex=selected ? 0 : -1;
    control.setAttribute('aria-selected',String(selected));
    panel(name).hidden=!selected;
    if(choices.length>1) panel(name).setAttribute('role','tabpanel');
    else panel(name).removeAttribute('role');
  }
  byId('pool-stamp').hidden=active!=='overview';
  if(active==='accounts' || active==='locations') {
    const locations=active==='locations';
    const host=byId(locations ? 'storage-locations' : 'my-storage');
    const chart=byId('storage-trends');
    if(chart.parentElement!==host) host.append(chart);
    showTrendView(locations,personal,!hidden.has('trends'),!hidden.has('storage'));
  }
  storage.dispatchEvent(new Event('storage-view'));
}

function arrange() {
  for(const element of document.querySelectorAll('[data-bee-part]')) element.hidden=hidden.has(element.dataset.beePart);
  byId('my-storage').hidden=hidden.has('trends');
  byId('storage-forecast').hidden=hidden.has('pool');
  byId('inventory-panel').hidden=!available || hidden.has('inventory');
  if(byId('folders-panel')) byId('folders-panel').hidden=!legacy || hidden.has('folders');
  byId('project-column').hidden=!legacy || hidden.has('folders');
  tab('overview').hidden=hidden.has('health') && hidden.has('pool');
  tab('accounts').hidden=hidden.has('usage') && hidden.has('trends');
  tab('folders').hidden=byId('inventory-panel').hidden && (!legacy || hidden.has('folders'));
  tab('locations').hidden=hidden.has('storage') && hidden.has('trends');
}

export function syncStorageViews(status) {
  const root=labRoot(status);
  const inventory=Boolean(root && (status.inventory_version || status.pool1_inventory_version || status.pool1_scan));
  const scanner=Boolean(root && !status.pool1_scan);
  if(inventory===available && scanner===legacy) return;
  available=inventory;
  legacy=scanner;
  arrange();
  activate(active);
}

export function setupStorageViews(status) {
  hidden=new Set(status.preferences?.hidden || []);
  active=available=legacy=undefined;
  showTrendView(false,false,!hidden.has('trends'),!hidden.has('storage'));
  for(const key of keys) {
    tab(key).onclick=()=>{
      activate(key);
      const storage=byId('storage-panel');
      const bounds=storage.getBoundingClientRect();
      if(bounds.bottom>innerHeight && bounds.top>innerHeight*.25) storage.scrollIntoView();
      const pinned=key==='folders' && !byId('inventory-panel').hidden &&
        byId('pool1-inventory').getAttribute('aria-pressed')==='true';
      const hash=key==='overview' ? 'storage-panel' : pinned ? 'pool1-inventory' : panel(key).id;
      history.replaceState(history.state,'','#'+hash);
    };
    tab(key).onkeydown=event=>{
      if(event.altKey || event.ctrlKey || event.metaKey) return;
      const choices=visible(), index=choices.indexOf(key), n=choices.length;
      const next={ArrowLeft:(index+n-1)%n,ArrowRight:(index+1)%n,Home:0,End:n-1}[event.key];
      if(!Number.isInteger(next)) return;
      event.preventDefault();
      const control=tab(choices[next]);
      control.click();
      control.focus({preventScroll:true});
    };
  }
  syncStorageViews(status);
}

// Direct links can reveal a part for this visit without changing preferences.
export function revealStorageView(id) {
  if(!hidden) return;
  let key='overview';
  if(['storage-accounts','usage-breakdown','trends-panel','my-storage'].includes(id)) {
    key='accounts';
    if(id==='my-storage' || id==='trends-panel') hidden.delete('trends');
    if(id==='usage-breakdown' || (hidden.has('trends') && hidden.has('usage'))) hidden.delete('usage');
  } else if(['storage-folders','inventory-panel','pool1-inventory','folders-panel'].includes(id)) {
    key='folders';
    if(available && id!=='folders-panel') hidden.delete('inventory');
    else if(legacy) hidden.delete('folders');
  } else if(id==='storage-locations') {
    key='locations';
    if(hidden.has('trends')) hidden.delete('storage');
  } else {
    if(id==='health-panel') hidden.delete('health');
    if(['pool-panel','storage-forecast'].includes(id) || byId('storage-panel').hidden) hidden.delete('pool');
    if(id==='storage-forecast') byId('storage-forecast').open=true;
  }
  arrange();
  activate(key,id==='my-storage');
}

export function storageBookmarkHidden(hash,hidden) {
  const parts={
    '#pool-panel':['pool'],'#health-panel':['health'],'#storage-forecast':['pool'],
    '#usage-panel':['pool','health'],'#usage-breakdown':['usage'],'#my-storage':['trends'],
    '#trends-panel':['trends'],'#storage-accounts':['usage','trends'],'#storage-locations':['storage','trends'],
    '#inventory-panel':['inventory'],'#pool1-inventory':['inventory'],'#folders-panel':['folders'],
    '#storage-folders':[...(available?['inventory']:[]),...(legacy?['folders']:[])],
    '#storage-panel':['pool','health','usage','trends','storage',...(available?['inventory']:[]),...(legacy?['folders']:[])]
  };
  return parts[hash]?.every(key=>hidden.includes(key));
}

import {revealAccountView} from './accounts.js';
import {followInventoryBookmark} from './inventory.js';
import {revealPlannerView} from './planner.js';
import {revealStorageView} from './storage_views.js';
import {labRoot} from './scope.js';

const byId=id=>document.getElementById(id);
let status, frame, headerHeight=0;

// Bookmarks predate the dashboard's combined sections.
function destination(id) {
  if(id==='account-sunburst') return 'usage-breakdown';
  if(id==='folders-panel' && status?.pool1_scan) return 'pool1-inventory';
  if(status && !labRoot(status) && ['folders-panel','inventory-panel','pool1-inventory','storage-folders'].includes(id))
    return 'storage-panel';
  return id;
}

function reveal(id) {
  const target=byId(id);
  const panel=target?.closest('main > .panel');
  if(!panel) return target;
  if(panel.id==='accounts-panel') revealAccountView(id);
  else if(panel.id==='planner-panel') revealPlannerView(id);
  else if(panel.id==='storage-panel') revealStorageView(id);
  else {
    const part=id==='history-panel' && panel.hidden ? byId('allocation-panel') : target.closest('[data-history-part]');
    panel.hidden=false;
    if(part) part.hidden=false;
    if(id==='history-failures') target.open=true;
  }
  for(const link of document.querySelectorAll('.masthead nav a[hidden]:not(#inventory-link)')) {
    if(panel.contains(byId(link.hash.slice(1)))) link.hidden=false;
  }
  if(id==='my-storage' && matchMedia('(max-width:900px)').matches) return target;
  // Position the tab controls above the content even on a second visit
  // to the same fragment. Keep precise targets for lower disclosures.
  return ['history-failures','storage-forecast','folders-panel'].includes(id) ? target : panel;
}

export function followBookmark(scroll=true) {
  const id=destination(location.hash.slice(1));
  if(!id || !status) return;
  if(id!==location.hash.slice(1)) history.replaceState(history.state,'','#'+id);
  const target=reveal(id);
  followInventoryBookmark(id);
  if(scroll) target?.scrollIntoView();
  updateNavigation();
}

function markActive() {
  frame=null;
  const links=document.querySelectorAll('.masthead nav a');
  const panels=[...document.querySelectorAll('main > .panel:not([hidden])')];
  // Use actual layout order, including a short last section which cannot
  // reach the top of the viewport and the user's custom section order.
  const line=headerHeight+Math.min(120,innerHeight*.2);
  const bottom=scrollY+innerHeight>=document.documentElement.scrollHeight-2;
  const requested=bottom && byId(location.hash.slice(1))?.closest('main > .panel:not([hidden])');
  const current=requested && requested.getBoundingClientRect().top>=headerHeight-1 ? requested : panels.filter(panel=>{
    const rect=panel.getBoundingClientRect();
    return rect.bottom>headerHeight && (rect.top<=line || (bottom && rect.top<innerHeight));
  }).at(-1);
  const folders=current?.id==='storage-panel' && !byId('storage-folders').hidden && !byId('inventory-link').hidden;
  for(const link of links) {
    const match=folders ? link.id==='inventory-link' :
      current && link.id!=='inventory-link' && current.contains(byId(link.hash.slice(1)));
    if(match && !link.hidden) link.setAttribute('aria-current','location');
    else link.removeAttribute('aria-current');
  }
}

export function updateNavigation() {
  if(!frame) frame=requestAnimationFrame(markActive);
}

export function initNavigation(snapshot) {
  status=snapshot;
  const header=document.querySelector('.masthead');
  function measure() {
    headerHeight=getComputedStyle(header).position==='sticky' ? Math.ceil(header.getBoundingClientRect().height) : 0;
    document.documentElement.style.setProperty('--masthead-height',headerHeight+'px');
    updateNavigation();
  }
  measure();
  new ResizeObserver(measure).observe(header);
  new ResizeObserver(updateNavigation).observe(document.querySelector('main'));
  byId('storage-panel').addEventListener('storage-view',updateNavigation);
  window.addEventListener('resize',measure);
  window.addEventListener('scroll',updateNavigation,{passive:true});
  window.addEventListener('hashchange',()=>followBookmark());
  document.addEventListener('click',event=>{
    const link=event.target.closest('a[href^="#"]');
    if(!link || event.defaultPrevented || event.button!==0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    // Native navigation supplies back/forward and keyboard semantics. A
    // repeated click on an unchanged hash would not fire hashchange.
    if(location.hash===link.hash) {
      event.preventDefault();
      followBookmark();
    }
  });
  followBookmark(false);
}

import {profileKey,preferredGpu} from './scope.js';
import {el, badge, observedTime} from './ui.js';
import {fitOptions} from './fit.js';
import {defaultRules, evaluateAlerts, normalizeRules} from './alert_rules.js';

const ruleNames=['gpu','pool','failures'];
const MAX_EVENTS=20;
let snapshot, connected, storageKey, saved, readings, quiet, lastCheck;
let root, form, dirty=false, message='', temporary=false, shape, shownEvents;
const byId=id=>document.getElementById(id);
const empty=()=>{
  const settings=defaultRules(), preferred=preferredGpu(snapshot);
  if(preferred!=='all') settings.gpu.model=preferred;
  return {settings:normalizeRules(settings),state:{},events:[]};
};

function load() {
  if(temporary) return saved;
  try {
    const data=JSON.parse(localStorage.getItem(storageKey));
    if(!data) return empty();
    const events=Array.isArray(data.events) ? data.events.filter(event=>event && ruleNames.includes(event.rule) &&
      typeof event.title==='string' && typeof event.message==='string' && Number.isFinite(Date.parse(event.at))) : [];
    return {settings:normalizeRules(data.settings),state:data.state,events:events.slice(0,MAX_EVENTS)};
  } catch {
    temporary=true;
    return saved;
  }
}

// A single transaction reads the latest rules, advances their observations and
// writes the inbox. Tabs at this dashboard address share the same transitions.
function transact(action) {
  const key=storageKey;
  function run() {
    if(key!==storageKey || (!action && document.hidden)) return;
    const previous=load();
    const settings=action?.settings || previous.settings;
    const before=action?.clear ? [] : previous.events;
    const result=evaluateAlerts(snapshot,connected && !document.hidden,settings,previous.state);
    const events=[...result.events,...before].slice(0,MAX_EVENTS);
    saved={settings,state:result.state,events};
    readings=result.readings;
    quiet=result.quiet;
    if(!temporary && (action || ruleNames.some(name=>settings[name].enabled))) {
      const encoded=JSON.stringify(saved);
      if(encoded!==JSON.stringify(previous)) {
        try { localStorage.setItem(key,encoded); } catch { temporary=true; }
      }
    }
    if(action?.settings) {
      dirty=false;
      message=action.off ? 'All alerts are off.' : 'Rules saved.';
      shape=null;
    } else if(action?.clear) message='Alerts cleared.';
    updateInbox();
    if(root) updatePanel();
  }
  if(navigator.locks) return navigator.locks.request(key,run);
  run();
}

export function checkAlerts(status,online) {
  const key='frce-alerts-v1-'+profileKey(status);
  if(storageKey!==key) {
    storageKey=key;
    snapshot=status;lastCheck=undefined;
    temporary=dirty=false;
    saved=empty();
    readings=shape=root=form=shownEvents=null;
    message='';
    updateInbox();
  }
  const now=Date.now();
  if(snapshot===status && connected===online && now-lastCheck<15000) return;
  snapshot=status;
  connected=online;
  lastCheck=now;
  if(!document.hidden) transact();
}

window.addEventListener('storage',event=>{
  if(storageKey && (event.key===storageKey || event.key==null) && !temporary) transact();
});
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden && snapshot) transact();
});

function updateInbox() {
  const banner=byId('alerts-banner');
  const events=saved.events;
  const signature=JSON.stringify(events);
  if(shownEvents===signature) return;
  shownEvents=signature;
  const latest=events[0];
  banner.replaceChildren();
  if(latest) banner.append(el('button',{id:'open-alerts',type:'button'},
    el('strong',{},events.length===1 ? '1 alert' : events.length+' alerts'),
    el('span',{},latest.title,' · ',latest.message,' · ',observedTime(latest.at)),'View alerts →'));
  const count=byId('alert-count');
  count.hidden=!events.length;
  count.textContent=events.length || '';
  const label=events.length ? 'Alerts ('+events.length+')' : 'Alerts';
  byId('plan-alerts').title=label;
  byId('plan-alerts').setAttribute('aria-label',label);
  if(root) fillInbox();
}

function fillInbox() {
  const events=saved.events;
  const list=root.querySelector('#alert-events');
  list.replaceChildren(...events.map(event=>el('li',{},
    el('strong',{},event.title),observedTime(event.at),
    el('p',{},event.message,event.deferred ? ' · Held during quiet hours' : ''))));
  root.querySelector('#alert-clear').disabled=!events.length;
  root.querySelector('#alert-empty').hidden=Boolean(events.length);
}

function controls(settings,options) {
  const toggle=(key,title)=>el('label',{class:'alert-toggle'},
    el('input',{id:'alert-'+key,name:key,type:'checkbox',checked:settings[key].enabled}),title);
  const input=(key,title,value,attrs)=>el('label',{},title,
    el('input',{id:'alert-'+key,name:key,value,required:true,...attrs}));
  const select=(key,title,value,choices)=>el('label',{},title,
    el('select',{id:'alert-'+key,name:key,required:true},
      choices.map(([k,label])=>el('option',{value:k,selected:k===value},label))));
  const number=(max,step=1)=>({type:'number',min:1,max,step});
  const {gpu,pool,quiet}=settings;
  const group=(key,title,note,...fields)=>el('div',{class:'alert-group'},
    el('div',{class:'alert-rule-title'},toggle(key,title),el('span',{id:'alert-status-'+key})),
    fields.length ? el('div',{class:'alert-fields'},fields) : null,
    el('p',{class:'help'},note),
    el('p',{class:'alert-reading',id:'alert-reading-'+key}));
  return [
    group('gpu','GPU match','Alerts when one node fits the request and your reported policy allows it. A match cannot guarantee a start.',
      input('gpus','GPUs',gpu.gpus,number(64)),
      input('cpus','CPUs',gpu.cpus,number(65536)),
      input('memory','RAM · GiB',gpu.memory,number(1048576)),
      select('model','GPU model',gpu.model,[['any','Any one model'],...options.models.map(v=>[v,v.toUpperCase()])]),
      select('partition','Partition',gpu.partition,options.partitions.map(v=>[v,v]))),
    group('pool','BeeGFS capacity','Alerts at or above this percentage of shared pool space used by all users.',
      select('pool-id','Shared pool',pool.pool,['1','2','3'].map(v=>[v,'Pool '+v])),
      input('percent','Used · %',pool.percent,number(100,0.01))),
    group('failures','New failures','The first complete check sets a baseline. Hourly accounting can detect new failed attempts from the past 24 hours.'),
    group('quiet','Quiet hours','Eastern time, including overnight. Alerts wait until the next fresh check after quiet hours and must still qualify.',
      input('start','From',quiet.start,{type:'time'}),input('end','Until',quiet.end,{type:'time'})),
    el('div',{class:'alert-actions'},
      el('button',{type:'submit',id:'alert-save'},'Save rules'),
      el('button',{type:'button',id:'alert-off',onclick:()=>{
        const rules=structuredClone(saved.settings);
        for(const item of Object.values(rules)) item.enabled=false;
        transact({settings:rules,off:true});
      }},'Turn all off'),
      el('span',{id:'alert-feedback',role:'status'}))
  ];
}

function submit(event) {
  event.preventDefault();
  const data=new FormData(form);
  const rules=defaultRules();
  for(const key of Object.keys(rules)) rules[key].enabled=data.has(key);
  for(const key of ['gpus','cpus','memory','model','partition']) rules.gpu[key]=data.get(key);
  rules.pool.pool=data.get('pool-id');
  rules.pool.percent=data.get('percent');
  rules.quiet.start=data.get('start');
  rules.quiet.end=data.get('end');
  if(rules.quiet.enabled && rules.quiet.start===rules.quiet.end) {
    const end=form.elements.namedItem('end');
    end.setCustomValidity('Choose a different end time.');
    end.reportValidity();
    return;
  }
  transact({settings:normalizeRules(rules)});
}

function updatePanel() {
  const settings=saved.settings;
  const options=fitOptions(snapshot,settings.gpu);
  const key=JSON.stringify([settings,options]);
  if(!dirty && shape!==key) {
    const focus=document.activeElement?.id;
    shape=key;
    form.replaceChildren(...controls(settings,options));
    if(focus && form.isConnected) byId(focus)?.focus({preventScroll:true});
  }
  root.querySelector('#alert-temporary').hidden=!temporary;
  root.querySelector('#alert-feedback').textContent=dirty ? 'Unsaved changes' : message;
  for(const name of ruleNames) {
    const row=readings?.[name];
    const state=!settings[name].enabled ? 'Off' : !row?.current ? 'Waiting for data' :
      quiet ? 'Quiet' : row.active && name!=='failures' ? 'Matched' : 'Watching';
    const target=root.querySelector('#alert-status-'+name);
    if(target.textContent!==state) target.replaceChildren(badge(state,
      state==='Off' ? 'neutral' : row?.current ? 'good' : 'warning'));
    const reading=root.querySelector('#alert-reading-'+name);
    reading.classList.toggle('paused',!row?.current);
    reading.textContent=settings[name].enabled ? row?.message || '' : '';
  }
  root.querySelector('#alert-status-quiet').replaceChildren(badge(!settings.quiet.enabled ? 'Off' : quiet ? 'Quiet now' : 'Scheduled'));
}

export function renderAlerts() {
  if(!root) {
    form=el('form',{id:'alert-rules',onsubmit:submit,oninput:()=>{
      dirty=true;
      form.elements.namedItem('end').setCustomValidity('');
      root.querySelector('#alert-feedback').textContent='Unsaved changes';
    }});
    root=el('section',{id:'alerts','aria-labelledby':'tool-title'},
      el('div',{class:'alert-intro'},
        el('p',{class:'help'},'Checks run while this dashboard is visible. Rules and the last 20 alerts stay in this browser at this address.'),
        el('p',{id:'alert-temporary',class:'help warning-text',hidden:true},'Browser storage unavailable. Changes will only last in this tab.')),
      el('div',{class:'alert-layout'},form,
        el('section',{class:'alert-inbox'},
          el('div',{class:'alert-rule-title'},el('h3',{},'Recent alerts'),
            el('button',{id:'alert-clear',type:'button',onclick:()=>transact({clear:true})},'Clear all')),
          el('ul',{id:'alert-events'}),
          el('p',{id:'alert-empty'},'No alerts yet'),
          el('p',{class:'help'},'GPU and pool alerts repeat only after the condition clears. Incomplete or stale readings pause checks.'))));
    fillInbox();
  }
  updatePanel();
  return root;
}

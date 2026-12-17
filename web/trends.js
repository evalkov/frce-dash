import {calendarDates,hasService,profileKey,preferredRange} from './scope.js';
import {age, bytes, count, dateTime, disclosure, el, empty, table} from './ui.js';
import {signedBytes} from './sunburst.js';
import {locationSummary,locationDetails,policySource,updateScratchAge} from './storage.js';

const byId=id=>document.getElementById('trends-'+id);
const eastern={timeZone:'America/New_York'};
const dayFormat=new Intl.DateTimeFormat('en-CA',{...eastern,year:'numeric',month:'2-digit',day:'2-digit'});
const timeFormat=new Intl.DateTimeFormat(undefined,{...eastern,hour:'numeric',minute:'2-digit'});
const hourFormat=new Intl.DateTimeFormat(undefined,{...eastern,hour:'numeric'});
const fullHour=new Intl.DateTimeFormat(undefined,{...eastern,month:'short',day:'numeric',hour:'numeric',timeZoneName:'short'});
const dateFormat=new Intl.DateTimeFormat(undefined,{timeZone:'UTC',month:'short',day:'numeric'});
const fullDate=new Intl.DateTimeFormat(undefined,{timeZone:'UTC',month:'short',day:'numeric',year:'numeric'});
const label=day=>(day.includes('T') ? hourFormat : dateFormat).format(new Date(day));
const owners={you:'You',service:'CryoSPARC',lab:'Lab group'};
const ownerKey=m=>m.id!=null ? 'member-'+m.id : m.owner ? 'you' : m.service ? 'service' : 'unknown-'+m.name;
const units=['B','KiB','MiB','GiB','TiB','PiB','EiB'];
const unitIndex=n=>Math.min(units.length-1,Math.floor(Math.log2(Math.max(1,n))/10));
const precise=new Intl.NumberFormat(undefined,{maximumSignificantDigits:6});
function measured(value) {
  const index=unitIndex(Number(value));
  return el('span',{title:BigInt(value).toLocaleString()+' bytes'},precise.format(Number(value)/1024**index)+' '+units[index]);
}

export function storageDates(range,now=Date.now()) {
  if(range==='24h') {
    const hour=Math.floor(+new Date(now)/3600000);
    return Array.from({length:24},(_,i)=>new Date((hour-23+i)*3600000).toISOString().slice(0,13)+':00:00Z');
  }
  const parts=Object.fromEntries(dayFormat.formatToParts(new Date(now)).map(p=>[p.type,p.value]));
  return calendarDates(range,parts.year+'-'+parts.month+'-'+parts.day);
}

export function storageSeries(samples,dates) {
  const byDate=new Map((samples || []).map(row=>[row.date,row]));
  const days=[];
  const points=dates.map((date,i)=>{
    const row=byDate.get(date);
    if(!row) return null;
    const prev=days.at(-1);
    const delta=prev ? BigInt(row.used_bytes)-BigInt(prev.used_bytes) : null;
    const point={...row,i,delta,previous:prev?.date,previousAt:prev?.observed_at};
    days.push(point);
    return point;
  });
  const first=days[0],last=days.at(-1);
  const change=last && (days.length>1 || first.count>1) ? BigInt(last.used_bytes)-BigInt(first.first_bytes) : null;
  return {dates,days,points,first,last,change};
}

// Before the lab roster was available, only the personal and service
// series were saved for Pool 2. Use earlier intervals for matching IDs.
export function poolSamples(status,history,pool,member) {
  if(!member) return history?.[pool+'-members'];
  const current=history?.['member-'+pool+'-'+member.id] || [];
  const scope=member.owner ? 'you' : member.service ? 'service' : null;
  const identity=status.sections.quotas.data?.pools?.[pool]?.[scope];
  if(!scope || identity?.id!==member.id || identity?.name!==member.name) return current;
  const previous=history?.[pool+'-'+scope] || [];
  if(!current.length) return previous;
  return [...previous.filter(d=>d.date<current[0].date),...current];
}

export function storageAxis(days) {
  const low=Math.min(...days.map(d=>Number(d.min_bytes)));
  const high=Math.max(...days.map(d=>Number(d.max_bytes)));
  const index=unitIndex(high);
  const unit=1024**index;
  // Aim for four intervals with a stable, legible scale on almost-flat days.
  const target=Math.max((high-low)/4,high/10000,1)/unit;
  const power=10**Math.floor(Math.log10(target));
  const step=([1,2,2.5,5,10].find(n=>n*power>=target) || 10)*power;
  let base=Math.floor(low/unit/step);
  let top=Math.ceil(high/unit/step);
  if(top-base<4) {
    base=Math.max(0,base-Math.floor((4-(top-base))/2));
    top=base+4;
  }
  const fmt=new Intl.NumberFormat(undefined,{maximumFractionDigits:Math.max(0,1-Math.floor(Math.log10(step)))});
  const ticks=Array.from({length:top-base+1},(_,i)=>fmt.format((top-i)*step)+' '+units[index]);
  const y=value=>Math.max(0,Math.min(100,(top-Number(value)/unit/step)/(top-base)*100));
  return {ticks,y};
}

export function trendStamp(section,key,at,online) {
  if(!at) return section?.refreshing ? 'Checking…' : 'No readings';
  const live=online && ['ok','partial'].includes(section?.collection_state) &&
    section.data?.checks?.[key]?.state==='ok' && Date.now()-Date.parse(at)<=section.cadence_seconds*2000;
  return (live ? section.refreshing ? 'Updating' : 'Updated' : 'Cached')+' · '+age(at);
}

function changeValue(delta,id) {
  const tone=delta>0n ? 'more' : delta<0n ? 'less' : '';
  return el('strong',{id,class:'trend-delta '+tone},signedBytes(delta));
}

function samplesFor(status,state,source,history) {
  const member=state.accounts[state.owner];
  return member && source.group==='quotas' ?
    poolSamples(status,history,source.id.slice(-1),member) : history?.[source.key];
}

// Expand a lone measured day only when the hourly buckets describe every
// observation in it. A partial hourly cache must never replace the daily total.
export function dayDetail(series,hours) {
  if(series.days.length!==1 || !hours?.length) return null;
  const day=series.first;
  const first=Math.floor(Date.parse(day.first_at)/3600000);
  const last=Math.floor(Date.parse(day.observed_at)/3600000);
  if(!(last>first && last-first<=24)) return null;
  const dates=Array.from({length:last-first+1},(_,i)=>new Date((first+i)*3600000).toISOString().replace('.000Z','Z'));
  const expanded=storageSeries(hours,dates);
  if(!expanded.first || expanded.first.first_at!==day.first_at || expanded.last.observed_at!==day.observed_at ||
    expanded.first.first_bytes!==day.first_bytes || expanded.last.used_bytes!==day.used_bytes ||
    expanded.days.reduce((total,d)=>total+d.count,0)!==day.count) return null;
  return expanded;
}

function sourceList(status,state,dates) {
  const observed=status.sections.filesystems.data?.locations;
  const rows=observed?.length ? observed : status.storage_locations || [];
  const pools=state.history && !state.locations ? ['1','2'].map(id=>({
    id:'pool-'+id,key:state.owner.startsWith('member-') ? 'member-'+id+'-'+state.owner.slice(7) : id+'-'+state.owner,
    name:id==='1' ? 'Pool 1 · SSD' : 'Pool 2 · Capacity',
    group:'quotas',check:(state.owner==='lab' ? 'group_' : state.owner.startsWith('member') ? 'members_' : 'users_')+id,
    reported:status.sections.quotas.data?.['members_'+id]?.rows?.length
  })) : [];
  const locations=(state.locations ? rows : []).map(row=>{
    const key='fs-'+row.id;
    // A failed first check can leave only the configured path. Keep it
    // selectable without treating an unknown filesystem as a local disk.
    const network=row.filesystem_type ? ['nfs','nfs4','cifs','beegfs'].includes(row.filesystem_type) : row.id!=='local';
    return {id:key,key,name:row.id==='beegfs' ? 'BeeGFS · all pools' : row.label,
      group:'filesystems',check:row.id,row,
      tracked:network || Boolean(status.storage_history?.[key]?.length || status.storage_hours?.[key]?.length)};
  }).filter(source=>state.capacity || source.tracked);
  const history=state.range==='24h' ? status.storage_hours : status.storage_history;
  for(const source of [...pools,...locations]) {
    if(state.history) source.series=storageSeries(samplesFor(status,state,source,history),dates);
  }
  return {pools,locations};
}

function preferredPool(member,fallback) {
  if(!member) return fallback;
  const [ssd,capacity]=member.pools;
  if(ssd.used==null && capacity.used!=null) return 'pool-2';
  if(ssd.used!=null && capacity.used==null) return 'pool-1';
  return fallback;
}

function formerStorage(state,choose) {
  const former=Object.values(state.accounts).filter(m=>m.former);
  if(!former.length) return null;
  return el('div',{id:'trends-former'},
    el('div',{class:'trend-heading'},el('h3',{},'Former members'),el('span',{},'BeeGFS used')),
    former.map(member=>{
      const owner=ownerKey(member);
      const amounts=member.pools.flatMap((pool,i)=>pool.used==null ? [] :
        [el('span',{},'Pool '+(i+1)+' · ',el('strong',{},bytes(pool.used)))]);
      return el('button',{id:'trends-'+owner,type:'button',class:'trend-source',
        'aria-pressed':String(state.owner===owner && state.id.startsWith('pool-')),
        onclick:()=>choose(preferredPool(member,state.pool),owner)},
        el('span',{},member.label),el('span',{class:'trend-owned'},amounts.length ? amounts : 'Unreported'));
    }));
}

function picker({pools,locations},state,choose) {
  function button(source) {
    const active=source.id===state.id;
    const summary=source.row && state.capacity ? locationSummary(snapshot,source.row) : null;
    const change=source.series?.change;
    const delta=state.history && changeValue(change,active?'trends-change':undefined);
    if(delta) delta.title=change!=null ? 'Change in used space from first to last reading' :
      source.tracked===false ? 'No history for this location' : 'Needs two readings';
    const label=[source.name,summary?.description,
      delta && (change==null ? delta.title : 'Change in used space '+delta.textContent)];
    return el('button',{id:'trends-'+source.id,type:'button',
      class:summary?'trend-source storage-source':'trend-source',
      'aria-label':label.filter(Boolean).join(', '),
      'aria-pressed':String(active),'aria-controls':'storage-selection',onclick:()=>choose(source.id)},
      el('span',{class:'storage-label'},source.name,summary?.accessNote),
      summary?.usage,summary?.capacity,delta);
  }
  const options=Object.entries(state.labels).map(([key,title])=>el('button',{id:'trends-'+key,type:'button',
    'aria-pressed':String(state.owner===key),onclick:()=>choose(state.pool,key)},title));
  const owner=state.lab ? el('select',{id:'trends-owner','aria-label':'BeeGFS storage account',
    onchange:e=>choose(preferredPool(state.accounts[e.target.value],state.pool),e.target.value)},
    Object.entries(state.labels).map(([key,title])=>el('option',{value:key,selected:state.owner===key},title))) :
    options.length>1 && el('div',{class:'job-options',role:'group','aria-label':'BeeGFS ownership'},options);
  return el('div',{class:'trend-picker'+(state.history?'':' capacity-only')},
    !state.locations && state.history && el('div',{class:'trend-group ownership-picker'},
      el('div',{class:'trend-heading'},el('h3',{},'BeeGFS ownership'),owner,el('span',{},'Net change')),
      el('div',{class:'pool-options'},pools.map(button)),formerStorage(state,choose)),
    state.locations && el('div',{class:'trend-group',id:'storage-content'},
      el('div',{class:'trend-heading'+(state.capacity?' storage-columns':'')},
        el('h3',{},state.capacity ? 'Locations' : 'Network locations'),
        state.capacity && el('span',{class:'storage-used-title'},'Used'),
        state.capacity && el('span',{},'Available'),state.history && el('span',{},'Net change')),
      locations.length ? locations.map(button) : el('p',{class:'help'},'Waiting for filesystem readings.')),
    state.locations && state.capacity && policySource());
}

function sourceNote(source,state) {
  if(source.group==='quotas') {
    if(state.owner==='lab') return 'Files owned by the lab group across this pool. Group ownership can overlap individual accounts.';
    if(state.owner==='members') return source.id==='pool-1' && !document.getElementById('usage-breakdown').hidden ?
      'Only readings with the same set of accounts are compared.' : (source.reported==null ? 'Reported accounts' :
      source.reported+' of '+state.size+' accounts reported')+'. Only readings with the same set of accounts are compared.';
    if(state.owner.startsWith('member-') || state.owner.startsWith('unknown-'))
      return 'Account ownership across the pool, including files outside the lab folder. Group ownership is counted separately.';
    const who=state.owner==='you' ? 'your account' : 'the CryoSPARC account';
    return 'Files owned by '+who+' across this pool.';
  }
  if(source.check==='beegfs' || source.row.filesystem_type==='beegfs')
    return 'Space used by all BeeGFS users. See By account for ownership across each pool.';
  if(source.check==='home' || (!source.row.filesystem_type && !source.series.last)) return '';
  return source.tracked ? 'Space used by everyone on this share.' : 'Capacity only. No history is collected for this disk.';
}

function svg(tag,attrs) {
  const node=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
  return node;
}

function plot({days,dates}) {
  const {ticks,y}=storageAxis(days);
  const x=i=>100*i/(dates.length-1);
  const grid=ticks.map((text,i)=>el('div',{class:'trend-rule',style:{top:100*i/(ticks.length-1)+'%'}},el('span',{},text)));
  const lines=svg('svg',{viewBox:'0 0 100 100',preserveAspectRatio:'none'});
  const dots=[];
  for(const [j,d] of days.entries()) {
    const prev=days[j-1];
    if(prev) {
      const gap=d.i>prev.i+1;
      const path=`M${x(prev.i)},${y(prev.used_bytes)} L${x(d.i)},${y(d.used_bytes)}`;
      if(!gap) lines.append(svg('path',{d:path+` V100 H${x(prev.i)} Z`,class:'trend-fill'}));
      lines.append(svg('path',{d:path,class:gap ? 'trend-line gap' : 'trend-line'}));
    }
    if(d.max_bytes!==d.min_bytes) {
      dots.push(el('span',{class:'trend-spread',style:{left:x(d.i)+'%',top:y(d.max_bytes)+'%',
        height:(y(d.min_bytes)-y(d.max_bytes))+'%'}}));
    }
    dots.push(el('span',{class:'trend-dot',style:{left:x(d.i)+'%',top:y(d.used_bytes)+'%'}}));
  }
  const tickCount=Math.min(dates.length,dates.length===7 ? 7 : 5);
  const marks=Array.from({length:tickCount},(_,i)=>{
    const k=Math.round(i*(dates.length-1)/(tickCount-1));
    return el('span',{class:i===0 || i===tickCount-1 || i===(tickCount-1)/2 ? 'keep' : '',
      style:{left:x(k)+'%'}},label(dates[k]));
  });
  const leading=x(days[0].i);
  return el('div',{class:'trend-plot'+(dates.length>30 ? ' dense' : ''),'aria-hidden':'true'},
    grid,leading>45 ? el('div',{class:'trend-blank',style:{width:leading+'%'}},
      el('span',{},'First reading · '+label(days[0].date))) : null,
    lines,dots,el('div',{class:'trend-ticks'},marks));
}

function usageChart(series,state) {
  const {dates,points,first,last,days}=series;
  const hourly=dates[0].includes('T'), period=hourly ? 'hour' : 'day';
  const graphic=plot(series);
  const guide=el('div',{class:'trend-guide'});
  graphic.append(guide);
  const slider=el('input',{id:'trends-cursor',type:'range',step:1,min:0,max:dates.length-1,
    'aria-label':'Inspect storage by '+period,'aria-describedby':'trends-help'});
  const detail=el('div',{id:'trends-detail'});
  const dots=graphic.querySelectorAll('.trend-dot');
  const samples=days.reduce((total,d)=>total+d.count,0);
  const periodLabel=first.date===last.date || hourly ?
    timeFormat.formatRange(new Date(first.first_at),new Date(last.observed_at)) :
    dateFormat.formatRange(new Date(first.date),new Date(last.date));
  function inspect(i) {
    const day=points[i];
    guide.hidden=false;
    state.date=i===last.i ? null : dates[i];
    slider.value=i;
    guide.style.left=100*i/(dates.length-1)+'%';
    guide.classList.toggle('missing',!day);
    dots.forEach((dot,j)=>dot.classList.toggle('active',days[j].i===i));
    detail.dataset.date=dates[i];
    detail.replaceChildren(el('strong',{},hourly ? fullHour.format(new Date(dates[i])) : label(dates[i])));
    if(day) {
      detail.append(el('span',{},el('strong',{},measured(day.used_bytes)),' at ',timeFormat.format(new Date(day.observed_at))),
        day.delta==null ? el('span',{},'First measured '+period) :
          el('span',{},changeValue(day.delta),' since ',hourly ? timeFormat.format(new Date(day.previousAt)) : label(day.previous)),
        el('span',{},count(day.count),day.count===1 ? ' reading' : ' readings'));
    } else detail.append(el('span',{},'No reading for this '+period));
    slider.setAttribute('aria-valuetext',[...detail.children].map(node=>node.textContent).join(', '));
  }
  function overview() {
    inspect(last.i);
    guide.hidden=true;
    detail.replaceChildren(el('strong',{},count(samples),samples===1?' reading':' readings'),
      el('span',{},periodLabel),el('span',{},'Point, tap or use arrow keys to inspect.'));
  }
  slider.addEventListener('input',()=>inspect(Number(slider.value)));
  slider.addEventListener('focus',()=>inspect(Number(slider.value)));
  slider.addEventListener('blur',overview);
  slider.addEventListener('pointerleave',event=>{
    if(event.pointerType==='mouse' && document.activeElement!==slider) overview();
  });
  slider.addEventListener('pointermove',event=>{
    if(event.pointerType!=='mouse' || event.buttons) return;
    const rect=slider.getBoundingClientRect();
    const i=Math.round((event.clientX-rect.left)/rect.width*(dates.length-1));
    if(guide.hidden || i!==Number(slider.value)) inspect(Math.max(0,Math.min(dates.length-1,i)));
  });
  const saved=dates.indexOf(state.date);
  if(saved<0) overview();
  else inspect(saved);
  const gaps=days.some((day,i)=>i && day.i-days[i-1].i>1);
  return el('div',{},el('div',{class:'trend-graph'},graphic,slider),detail,
    el('p',{id:'trends-help',class:'help'},'Dots show the last reading each '+period+'. Vertical bars show the range.',
      gaps ? ' Dashed lines span gaps in the data.' : ''));
}

function readingTable(days,hourly) {
  const format=hourly ? fullHour : fullDate;
  const rows=[...days].reverse().map(d=>[
    format.format(new Date(d.date)),timeFormat.format(new Date(d.observed_at)),measured(d.first_bytes),
    measured(d.used_bytes),changeValue(d.delta),measured(d.min_bytes),measured(d.max_bytes),count(d.count)]);
  return disclosure('trends-days',hourly ? 'Hourly breakdown' : 'Daily breakdown',
    table([hourly ? 'Hour (ET)' : 'Date (ET)','Last check','First','Last','Net since previous','Low','High','Readings'],
      rows,'Storage measurements'));
}

function chart(source,state) {
  const content=el('div',{class:'trend-body',id:'storage-selection',role:'region',
    'aria-labelledby':'trends-name',tabIndex:-1});
  const title=source?.group==='quotas' ? 'Pool '+source.id.slice(-1)+' · '+state.labels[state.owner] : source?.name || 'Locations';
  const history=state.history && source && source.tracked!==false;
  content.append(el('div',{class:'trend-title'},
    el('h3',{id:'trends-name','aria-live':'polite'},title),
    history && el('span',{id:'trends-stamp',class:'source-stamp'}),
    source && el('button',{type:'button',class:'copy-button storage-back',id:'trends-back',onclick:()=>{
      const row=document.getElementById('trends-'+source.id);
      row.focus({preventScroll:true});
      row.scrollIntoView({block:'center'});
    }},'↑ Back to list')));
  if(!source) {
    content.append(locationDetails(snapshot));
    return content;
  }
  const note=state.history && sourceNote(source,state);
  const path=!state.capacity && source.row?.path;
  if(note || path) content.append(el('p',{class:'trend-note help'},[note,path].filter(Boolean).join(' · ')));
  if(history && source.series.last) {
    const {days,last,change,dates}=source.series;
    const hourly=state.range==='24h';
    const detail=!hourly && days.length===1 && dayDetail(source.series,samplesFor(snapshot,state,source,snapshot.storage_hours));
    const coverage=days.length+' of '+dates.length+(hourly?' hours':' days')+' measured';
    // Only suppress a repeated subtotal for the identical account scope and reading.
    const usage=snapshot.sections.quotas.data?.usage_1;
    const repeated=source.id==='pool-1' && !document.getElementById('usage-breakdown').hidden &&
      (state.owner==='members' && usage?.source==='members_1' || snapshot.personal_only) &&
      usage?.observed_at===last.observed_at && usage?.used_bytes===last.used_bytes;
    content.append(el('div',{class:'trend-summary'},
      el('div',{hidden:repeated},el('strong',{id:'trends-current',title:dateTime(last.observed_at)},bytes(last.used_bytes)),' used'),
      el('span',{},detail && 'Hourly · '+label(last.date)+' · ',coverage)),
      usageChart(detail || source.series,state),readingTable(detail ? detail.days : days,hourly || Boolean(detail)));
    if(change==null) content.append(el('p',{class:'help'},'Net change needs a second reading.'));
  } else if(history) {
    content.append(empty('No readings for this selection. Refresh to collect a new reading.'));
  }
  if(state.capacity && source.row) content.append(locationDetails(snapshot,source.row,source.series?.last));
  return content;
}

const views=new Map();
let view={range:'7d',owner:'you',id:'pool-1',pool:'pool-1',date:null};
let selected,signature,snapshot,online=true;
let locations=false, personal=false, historyEnabled=true, capacityEnabled=true;

function setContext() {
  view.locations=locations;
  view.history=historyEnabled;
  view.capacity=locations && capacityEnabled;
  if(personal) {
    const own=Object.values(view.accounts).find(row=>row.owner);
    view.owner=own && view.lab ? ownerKey(own) : 'you';
    view.pool='pool-1';
    personal=false;
  }
  view.id=locations ? view.location : view.pool;
}

export function showTrendView(showLocations,showPersonal,history,capacity) {
  const changed=locations!==showLocations;
  locations=showLocations;
  personal=showPersonal;
  historyEnabled=history;
  capacityEnabled=capacity;
  if(!snapshot) return;
  if(changed || personal) view.date=null;
  setContext();
  draw();
}

// A row click inspects storage only. It must not change the jobs or history scope.
export function storageOwnerAction(row) {
  if(!view.history || !view.accounts) return null;
  const owner=Object.entries(view.accounts).find(([,m])=>
    m.name===row.name && m.id!=null && m.id===row.id)?.[0];
  if(!owner || !view.labels[owner]) return null;
  return ()=>{
    Object.assign(view,{id:'pool-1',pool:'pool-1',owner,date:null});
    draw();
    const chart=document.getElementById('storage-selection');
    if(matchMedia('(max-width:900px)').matches) {
      chart.focus({preventScroll:true});
      chart.scrollIntoView();
    }
  };
}

function draw() {
  const dates=storageDates(view.range);
  const sources=sourceList(snapshot,view,dates);
  const list=view.locations ? sources.locations : sources.pools;
  selected=list.find(s=>s.id===view.id) || list[0];
  view.id=selected?.id;
  if(view.locations) view.location=view.id;
  const focus=document.activeElement?.id;
  const open=byId('days')?.open;
  const mount=selected?.row && document.getElementById('location-'+selected.check);
  const choose=(id,owner=view.owner)=>{
    if(id.startsWith('pool-')) view.pool=id;
    else view.location=id;
    const choosingAccount=document.activeElement?.id==='trends-owner';
    Object.assign(view,{id,owner,date:null});
    draw();
    if(!choosingAccount && window.matchMedia('(max-width: 900px)').matches) {
      document.getElementById('storage-selection').focus({preventScroll:true});
      document.getElementById('storage-selection').scrollIntoView({block:'start'});
    }
  };
  const format=view.range==='24h' ? fullHour : fullDate;
  byId('scope').textContent=view.history ? format.formatRange(new Date(dates[0]),new Date(dates.at(-1)))+
    ' · ET' : 'Select a location for its path, quota and permissions.';
  const controls=byId('controls');
  if(controls) controls.querySelector('.job-options').hidden=!view.history;
  const capacityStamp=document.getElementById('storage-stamp');
  if(capacityStamp) capacityStamp.hidden=!view.capacity;
  byId('content').replaceChildren(picker(sources,view,choose),chart(selected,view));
  syncOwnerHighlight();
  if(byId('days')) byId('days').open=Boolean(open);
  if(mount?.open && document.getElementById(mount.id)) document.getElementById(mount.id).open=true;
  if(focus?.startsWith('trends-')) document.getElementById(focus)?.focus({preventScroll:true});
  for(const range of ['24h','7d','30d','3m']) {
    const button=byId(range);
    button.setAttribute('aria-pressed',String(view.range===range));
    button.onclick=()=>{view.range=range;view.date=null;draw();};
  }
  updateTrendsAge(snapshot,online);
  updateScratchAge(snapshot,online);
}

export function syncOwnerHighlight() {
  const owner=view.accounts?.[view.owner];
  for(const row of document.querySelectorAll('[data-storage-owner]')) {
    row.setAttribute('aria-pressed',String(view.pool==='pool-1' && row.dataset.storageOwner===owner?.name));
  }
}

export function updateTrendsAge(status,connected) {
  online=connected;
  const errors=status.storage_history_errors || [];
  const stamp=byId('stamp');
  if(stamp && selected?.series) {
    const {group,series,check}=selected;
    const at=series.last?.observed_at;
    stamp.textContent=trendStamp(status.sections[group],check,at,online && !errors.includes(group));
    // The capacity check and its history point share a source timestamp.
    // Keep a separate age when a location has fallen behind the group.
    stamp.hidden=(!at && !status.sections[group].refreshing) ||
      (view.capacity && group==='filesystems' && online && at && at===selected.row.observed_at &&
        status.sections.filesystems.collection_state==='ok' && !errors.includes(group));
    stamp.title=dateTime(at);
    stamp.classList.toggle('warning-text',!at || stamp.textContent.startsWith('Cached'));
  }
  byId('warning').textContent=!view.history ? '' : errors.some(key=>!['import','member_import'].includes(key)) ?
    'Local storage history could not be read or updated.' :
    errors.length ? 'Some older Pool 1 readings could not be imported.' : '';
}

export function renderTrends(status,model,member,resetAccount=false) {
  snapshot=status;
  const profile=profileKey(status);
  if(!views.has(profile)) views.set(profile,{range:preferredRange(status,'storage_range','7d',['24h','7d','30d','3m']),owner:'you',id:'pool-1',pool:'pool-1',date:null});
  if(view!==views.get(profile)) {view=views.get(profile);signature=null;selected=null;}
  const rows=model.storageRows;
  view.lab=!status.personal_only && Boolean(rows.length);
  view.size=rows.length;
  view.accounts=Object.fromEntries(rows.map(m=>[ownerKey(m),m]));
  view.labels=status.personal_only ? {you:'You'} : view.lab ? {members:'Lab accounts',...Object.fromEntries(rows.map(m=>
    [ownerKey(m),m.label+(m.former ? ' · former' : m.owner ? ' · you' : '')])),lab:'Lab group · GID'} : Object.fromEntries(Object.entries(owners).filter(([key])=>key!=='service' || hasService(status)));
  if(view.lab && !rows.some(m=>m.owner)) view.labels.you='You';
  const scope=view.lab ? member ? ownerKey(member) : 'members' : 'you';
  if(resetAccount || view.scope!==scope || !view.labels[view.owner]) {
    const pool=preferredPool(member,'pool-1');
    Object.assign(view,{scope,owner:scope,pool,id:pool,date:null});
  }
  setContext();
  const next=JSON.stringify([Math.floor(Date.now()/3600000),scope,view.labels,view.capacity,view.history,
    rows.map(row=>row.pools.map(p=>p.used?.toString())),status.storage_history,status.storage_hours,status.storage_locations,
    status.sections.filesystems.data,status.sections.filesystems.refreshing,status.scratch,
    status.sections.quotas.data?.pools,status.sections.quotas.last_success_at,
    ['1','2'].map(id=>status.sections.quotas.data?.['members_'+id]?.rows?.length)]);
  if(!resetAccount && signature===next) return;
  signature=next;
  draw();
}

import {hasService,profileKey,preferredRange} from './scope.js';
import {age, bytes, count, dateTime, disclosure, el, empty, table} from './ui.js';
import {signedBytes} from './sunburst.js';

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
  // Treat Eastern calendar labels as UTC dates for DST-independent arithmetic.
  const parts=Object.fromEntries(dayFormat.formatToParts(new Date(now)).map(p=>[p.type,p.value]));
  const end=Date.UTC(+parts.year,+parts.month-1,+parts.day);
  const start=new Date(end);
  if(range==='3m') {
    start.setUTCMonth(start.getUTCMonth()-3,1);
    const lastDay=new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()+1,0)).getUTCDate();
    start.setUTCDate(Math.min(+parts.day,lastDay));
  } else {
    start.setUTCDate(start.getUTCDate()-(range==='7d' ? 6 : 29));
  }
  const dates=[];
  for(let d=+start;d<=end;d+=86400000) dates.push(new Date(d).toISOString().slice(0,10));
  return dates;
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

function sourceList(status,state,dates) {
  const rows=(status.sections.filesystems.data?.locations || status.storage_locations || []).filter(row=>
    ['nfs','nfs4','cifs','beegfs'].includes(row.filesystem_type) || status.storage_history?.['fs-'+row.id]);
  const pools=['1','2'].map(id=>({
    id:'pool-'+id,key:state.owner.startsWith('member-') ? 'member-'+id+'-'+state.owner.slice(7) : id+'-'+state.owner,
    name:id==='1' ? 'Pool 1 · SSD' : 'Pool 2 · Capacity',
    group:'quotas',check:(state.owner==='lab' ? 'group_' : state.owner.startsWith('member') ? 'members_' : 'users_')+id,
    reported:status.sections.quotas.data?.['members_'+id]?.rows?.length
  }));
  const locations=rows.map(row=>({
    id:'fs-'+row.id,key:'fs-'+row.id,name:row.id==='beegfs' ? 'BeeGFS · all pools' : row.label,
    group:'filesystems',check:row.id,path:row.path
  }));
  const history=state.range==='24h' ? status.storage_hours : status.storage_history;
  const member=state.accounts?.[state.owner];
  for(const source of [...pools,...locations]) {
    const samples=member && source.group==='quotas' ?
      poolSamples(status,history,source.id.slice(-1),member) : history?.[source.key];
    source.series=storageSeries(samples,dates);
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
  const button=source=>el('button',{id:'trends-'+source.id,type:'button',class:'trend-source',
    'aria-pressed':String(source.id===state.id),onclick:()=>choose(source.id)},
    el('span',{},source.name),changeValue(source.series.change));
  const options=Object.entries(state.labels).map(([key,title])=>el('button',{id:'trends-'+key,type:'button',
    'aria-pressed':String(state.owner===key),
    onclick:()=>choose(state.id.startsWith('pool-') ? state.id : state.pool,key)},title));
  return el('div',{class:'trend-picker'},
    el('div',{class:'trend-group'},
      el('div',{class:'trend-heading'},el('h3',{},'BeeGFS ownership'),el('span',{},'Net change')),
      state.lab ? el('select',{id:'trends-owner','aria-label':'BeeGFS storage account',
        onchange:e=>choose(preferredPool(state.accounts[e.target.value],state.pool),e.target.value)},
        Object.entries(state.labels).map(([key,title])=>el('option',{value:key,selected:state.owner===key},title))) :
        el('div',{class:'job-options',role:'group','aria-label':'BeeGFS ownership'},options),
      pools.map(button),formerStorage(state,choose)),
    el('div',{class:'trend-group'},
      el('div',{class:'trend-heading'},el('h3',{},'Network locations'),el('span',{},'Net change')),
      locations.length ? locations.map(button) : el('p',{class:'help'},'Waiting for filesystem readings.')));
}

function sourceNote(source,state) {
  if(source.group==='quotas') {
    if(state.owner==='lab') return 'Files owned by the lab group across this pool. Group ownership can overlap individual accounts.';
    if(state.owner==='members') return (source.reported==null ? 'Reported accounts' :
      source.reported+' of '+state.size+' accounts reported')+'. Only readings with the same set of accounts are compared.';
    if(state.owner.startsWith('member-') || state.owner.startsWith('unknown-'))
      return 'Account ownership across the pool, including files outside the lab folder. Group ownership is counted separately.';
    const who=state.owner==='you' ? 'your account' : 'the CryoSPARC account';
    return 'Files owned by '+who+' across this pool.';
  }
  const scope=source.check==='home' ? 'Usage reported at your home directory' :
    source.check==='beegfs' ? 'All BeeGFS users and pools' : 'Entire shared filesystem, including other users';
  return scope+' · '+source.path;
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
  const tickCount=dates.length===7 ? 7 : 5;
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
  const {dates,points,last,days}=series;
  const hourly=state.range==='24h', period=hourly ? 'hour' : 'day';
  const graphic=plot(series);
  const guide=el('div',{class:'trend-guide'});
  graphic.append(guide);
  const slider=el('input',{id:'trends-cursor',type:'range',step:1,min:0,max:dates.length-1,
    'aria-label':'Inspect storage by '+period,'aria-describedby':'trends-help'});
  const detail=el('div',{id:'trends-detail'});
  const dots=graphic.querySelectorAll('.trend-dot');
  function inspect(i) {
    const day=points[i];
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
  slider.addEventListener('input',()=>inspect(Number(slider.value)));
  slider.addEventListener('pointermove',event=>{
    if(event.pointerType!=='mouse' || event.buttons) return;
    const rect=slider.getBoundingClientRect();
    const i=Math.round((event.clientX-rect.left)/rect.width*(dates.length-1));
    if(i!==Number(slider.value)) inspect(Math.max(0,Math.min(dates.length-1,i)));
  });
  const saved=dates.indexOf(state.date);
  inspect(saved<0 ? last.i : saved);
  const gaps=days.some((day,i)=>i && day.i-days[i-1].i>1);
  return el('div',{},el('div',{class:'trend-graph'},graphic,slider),detail,
    el('p',{id:'trends-help',class:'help'},'Dots show the last reading each '+period+'. Vertical bars show the range. ',
      gaps ? 'Dashed lines span gaps in the data. ' : '',
      'Point, tap or use the arrow keys to inspect readings.'));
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
  const {days,first,last,change,dates}=source.series;
  const title=source.group==='quotas' ? source.name+' · '+state.labels[state.owner] : source.name;
  const content=el('div',{class:'trend-body'},el('h3',{id:'trends-name'},title),
    el('p',{class:'trend-note help'},sourceNote(source,state)));
  if(!last) {
    content.append(empty('No readings for this selection. History builds while the dashboard is visible with auto-refresh on.'));
    return content;
  }
  const hourly=state.range==='24h';
  const span=hourly ? timeFormat.formatRange(new Date(first.first_at),new Date(last.observed_at)) :
    dateFormat.formatRange(new Date(first.date),new Date(last.date));
  const coverage=days.length+' of '+dates.length+(hourly ? ' hours' : ' days');
  content.append(el('div',{class:'trend-summary'},
    el('div',{},el('span',{},'Last reading'),el('strong',{id:'trends-current',title:dateTime(last.observed_at)},bytes(last.used_bytes))),
    el('div',{},el('span',{},'Net change · ',span),changeValue(change,'trends-change')),
    el('div',{},el('span',{},'Measured'),el('strong',{},coverage))),
    usageChart(source.series,state),readingTable(days,hourly));
  if(change==null) content.append(el('p',{class:'help'},'Net change needs a second reading.'));
  return content;
}

const views=new Map();
let view={range:'7d',owner:'you',id:'pool-1',pool:'pool-1',date:null};
let selected,signature,snapshot,online=true;

function draw() {
  const dates=storageDates(view.range);
  const sources=sourceList(snapshot,view,dates);
  selected=[...sources.pools,...sources.locations].find(s=>s.id===view.id) || sources.pools[0];
  view.id=selected.id;
  const focus=document.activeElement?.id;
  const open=byId('days')?.open;
  const choose=(id,owner=view.owner)=>{
    if(id.startsWith('pool-')) view.pool=id;
    Object.assign(view,{id,owner,date:null});
    draw();
  };
  const format=view.range==='24h' ? fullHour : fullDate;
  byId('scope').textContent=format.formatRange(new Date(dates[0]),new Date(dates.at(-1)))+
    ' · Eastern time · Net change from first to last reading';
  byId('content').replaceChildren(picker(sources,view,choose),chart(selected,view));
  if(byId('days')) byId('days').open=Boolean(open);
  if(focus?.startsWith('trends-')) document.getElementById(focus)?.focus({preventScroll:true});
  for(const range of ['24h','7d','30d','3m']) {
    const button=byId(range);
    button.setAttribute('aria-pressed',String(view.range===range));
    button.onclick=()=>{view.range=range;view.date=null;draw();};
  }
  updateTrendsAge(snapshot,online);
}

export function updateTrendsAge(status,connected) {
  online=connected;
  if(!selected) return;
  const {group,series,check}=selected;
  const at=series.last?.observed_at;
  const errors=status.storage_history_errors || [];
  const stamp=byId('stamp');
  stamp.textContent=trendStamp(status.sections[group],check,at,online && !errors.includes(group));
  stamp.title=dateTime(at);
  stamp.classList.toggle('warning-text',!at || stamp.textContent.startsWith('Cached'));
  byId('warning').textContent=errors.some(key=>!['import','member_import'].includes(key)) ?
    'Local storage history could not be read or updated. Live capacity readings remain available below.' :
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
  const scope=view.lab ? member ? ownerKey(member) : 'members' : 'you';
  if(resetAccount || view.scope!==scope || !view.labels[view.owner]) {
    const pool=preferredPool(member,'pool-1');
    Object.assign(view,{scope,owner:scope,pool,id:pool,date:null});
  }
  const next=JSON.stringify([Math.floor(Date.now()/3600000),scope,view.labels,
    rows.map(row=>row.pools.map(p=>p.used?.toString())),status.storage_history,status.storage_hours,status.storage_locations,
    status.sections.filesystems.data?.locations?.map(r=>[r.id,r.label,r.path,r.filesystem_type])]);
  if(!resetAccount && signature===next) return;
  signature=next;
  draw();
}

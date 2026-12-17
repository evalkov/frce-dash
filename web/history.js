import {calendarDates,profileKey,preferredRange} from './scope.js';
import {age, count, dateTime, disclosure, el, empty, table} from './ui.js';

const shortDate=new Intl.DateTimeFormat(undefined,{timeZone:'UTC',month:'short',day:'numeric'});
const fullDate=new Intl.DateTimeFormat(undefined,{timeZone:'UTC',year:'numeric',month:'short',day:'numeric'});
const date=day=>new Date(day+'T00:00:00Z');
const label=day=>shortDate.format(date(day));
const rangeLabel=(a,b)=>a===b ? label(a) : shortDate.formatRange(date(a),date(b));
const period=(day)=>({start:day,end:day,reported:0,gpu_seconds:0,cpu_seconds:0,gpu_days:0,cpu_days:0,models:Object.create(null)});
const modelName=model=>model==='gpu' ? 'Unspecified' : model.toUpperCase();

function addDay(bucket,day) {
  bucket.end=day.date;
  if(day.missing) {
    bucket.partial=true;
    return;
  }
  bucket.reported++;
  for(const key of ['cpu','gpu']) {
    bucket[key+'_seconds']+=day[key+'_seconds'];
    if(day[key+'_seconds']>0) bucket[key+'_days']++;
  }
  for(const [type,seconds] of Object.entries(day.models)) {
    bucket.models[type]=(bucket.models[type] || 0)+seconds;
  }
}

export function historySeries(days,range,dates) {
  const weekly=range==='3m';
  // Keep missing dates in the calendar so a cached reading can't shift the
  // bars or their shared cursor. Only reported days contribute to totals.
  const byDate=dates && new Map(days.map(d=>[d.date,d]));
  const shown=dates ? dates.map(date=>byDate.get(date) || {date,missing:true}) :
    weekly ? days : days.slice(range==='7d' ? -7 : -30);
  const total=period(shown[0]?.date);
  const points=[];
  for(const day of shown) {
    const monday=date(day.date).getUTCDay()===1;
    if(!weekly || !points.length || monday) points.push({...period(day.date),partial:weekly && !monday});
    addDay(points.at(-1),day);
    addDay(total,day);
  }
  if(points.length) points.at(-1).partial=true;
  const models=Object.keys(total.models).filter(key=>total.models[key]>0)
    .sort((a,b)=>total.models[b]-total.models[a] || a.localeCompare(b));
  return {total,points,models,shown,weekly};
}

export function hours(seconds) {
  const value=seconds/3600;
  if(value>0 && value<.01) return '<0.01';
  return value.toLocaleString(undefined,{maximumFractionDigits:value<1 ? 2 : 1});
}

export function chartCeiling(peak) {
  if(!peak) return 1;
  const scale=10**Math.floor(Math.log10(peak));
  return [1,1.5,2,2.5,3,4,5,6,8,10].map(step=>step*scale).find(n=>n>=peak) ?? peak;
}

export function historyStamp(section,online) {
  const time=section?.data?.observed_at;
  if(!time) return section?.refreshing ? 'Checking…' : 'History unavailable';
  const cached=!online || !['ok','partial'].includes(section.collection_state) ||
    Date.now()-Date.parse(time)>section.cadence_seconds*2000;
  const state=cached ? 'Cached' : section.refreshing ? 'Updating' : section.collection_state==='partial' ? 'Partial' : 'Updated';
  return state+' · '+age(time);
}

export function updateHistoryAge(section,online) {
  const node=document.getElementById('history-stamp');
  node.textContent=historyStamp(section,online);
  node.title=dateTime(section?.data?.observed_at);
  node.classList.toggle('warning-text',!online || !node.textContent.startsWith('Updated'));
}

const modelIndex=['l40s','h200','v100','a100','p100'];
function swatch(model) {
  const index=modelIndex.indexOf(model);
  return 'hist-color-'+(index<0 ? 'other' : index);
}

function metric(series,key) {
  const name=key.toUpperCase();
  const peak=Math.max(...series.points.map(p=>p[key+'_seconds']));
  const peakLabel=series.weekly ? 'Peak week' : 'Peak day';
  return el('div',{class:'hist-metric hist-'+key},
    el('h4',{},name+'-hours'),
    el('strong',{id:`history-${key}-total`},hours(series.total[key+'_seconds'])),
    el('small',{},count(series.total[key+'_days']),series.total[key+'_days']===1 ? ' active day' : ' active days'),
    el('small',{},peakLabel+' · '+hours(peak)+'\u00a0h'));
}

function track(series,key,byModel=false) {
  const {points,models}=series;
  const ceiling=chartCeiling(Math.max(...points.map(p=>p[key+'_seconds']))/3600);
  const marks=points.map(point=>{
    if(!point.reported) return el('div',{class:'hist-mark is-missing'});
    const stack=byModel && models.length ? models.map(type=>[swatch(type),point.models[type]]) :
      [['hist-usage',point[key+'_seconds']]];
    return el('div',{class:'hist-mark'},
      el('div',{class:'hist-bar'},stack.filter(([,v])=>v>0).map(([color,value])=>
        el('span',{class:color,style:{height:`${value/3600/ceiling*100}%`}}))));
  });
  const scale=[ceiling,ceiling/2,0].map((n,i)=>el('div',{class:'hist-gridline',style:{top:(i*50)+'%'}},
    el('span',{},n.toLocaleString(undefined,{maximumSignificantDigits:4}))));
  return el('div',{class:'hist-track hist-'+key,'aria-hidden':'true'},scale,marks);
}

function ticks(points) {
  const n=points.length;
  // Keep the same label positions on both plots and thin them on narrow screens.
  const indices=max=>new Set(Array.from({length:Math.min(n,max)},(_,i)=>Math.round(i*(n-1)/Math.max(1,Math.min(n,max)-1))));
  const wide=indices(15),medium=indices(7),small=indices(3);
  return el('div',{class:'hist-ticks','aria-hidden':'true'},points.map((point,i)=>{
    if(!wide.has(i) && !medium.has(i) && !small.has(i)) return null;
    const sizes=[wide,medium,small].map((set,j)=>set.has(i) ? 'tick-'+j : '').join(' ');
    return el('span',{class:sizes,style:{gridColumn:String(i+1)}},label(point.start));
  }));
}

function modelKey(model,seconds,colored=true) {
  return el('span',{class:'hist-key'},colored ? el('i',{class:swatch(model),'aria-hidden':'true'}) : null,
    modelName(model)+' ',el('strong',{},hours(seconds)+' h'));
}

function detail(point,models,byModel) {
  if(!point.reported) return [el('strong',{},rangeLabel(point.start,point.end)),el('span',{},'No allocation reading')];
  return [
    el('strong',{},rangeLabel(point.start,point.end),point.partial ? ' · partial' : ''),
    el('span',{},el('strong',{},hours(point.gpu_seconds)),' GPU-hours'),
    el('span',{},el('strong',{},hours(point.cpu_seconds)),' CPU-hours'),
    el('div',{class:'hist-keys'},models.filter(model=>point.models[model]>0)
      .map(model=>modelKey(model,point.models[model],byModel)))
  ];
}

function charts(series,view) {
  const {points,models,weekly}=series;
  const plots=el('div',{class:'hist-plots'},
    metric(series,'gpu'),track(series,'gpu',view.byModel),metric(series,'cpu'),track(series,'cpu'),ticks(points));
  plots.style.setProperty('--periods',points.length);
  const cursor=el('input',{id:'history-cursor',type:'range',min:0,max:points.length-1,step:1,
    'aria-label':weekly ? 'Inspect usage by week' : 'Inspect usage by day','aria-describedby':'history-help'});
  const readout=el('div',{id:'history-detail'});
  const tracks=plots.querySelectorAll('.hist-track');
  let previous=-1;
  const link=view.inspection;
  function select(index,notify=true) {
    const point=points[index];
    const selected=index===points.length-1 ? null : point.end;
    if(index===previous && (!notify || link.date===selected && link.period)) return;
    previous=index;
    if(notify) {
      link.date=selected;
      link.period=[point.start,point.end];
      link.showPeriod?.(point.start,point.end);
    }
    cursor.value=index;
    readout.dataset.date=point.start;
    const parts=detail(point,models,view.byModel);
    readout.replaceChildren(...parts.flatMap(node=>[node,' ']));
    const values=parts.flatMap(node=>node.className==='hist-keys' ? [...node.children] : node).map(node=>node.textContent);
    cursor.setAttribute('aria-valuetext',values.join(', '));
    for(const track of tracks) {
      track.querySelectorAll('.hist-mark').forEach((mark,i)=>mark.classList.toggle('is-selected',i===index));
    }
  }
  cursor.addEventListener('input',()=>select(Number(cursor.value)));
  cursor.addEventListener('pointermove',event=>{
    if(event.pointerType!=='mouse' || event.buttons) return;
    const rect=cursor.getBoundingClientRect();
    const i=Math.floor((event.clientX-rect.left)/rect.width*points.length);
    select(Math.min(points.length-1,Math.max(0,i)));
  });
  plots.append(cursor);
  const indexFor=day=>points.findIndex(point=>point.start<=day && day<=point.end);
  link.showDay=day=>{
    const index=indexFor(day);
    if(index>=0) select(index,false);
  };
  const saved=indexFor(link.date);
  select(saved<0 ? points.length-1 : saved,false);
  return el('div',{},plots,readout,
    el('p',{id:'history-help',class:'help'},'Point, tap or use arrow keys to inspect '+(weekly?'a week. Weeks start on Monday.':'a day.')));
}

function dailyTable({shown,models}) {
  const rows=[...shown].reverse().map(d=>[fullDate.format(date(d.date)),
    ...(d.missing ? Array(2+models.length).fill('—') :
      [hours(d.gpu_seconds),hours(d.cpu_seconds),...models.map(key=>hours(d.models[key] || 0))])]);
  return disclosure('history-days','Daily allocations by GPU model',
    table(['Date (ET)','GPU-hours','CPU-hours',...models.map(key=>modelName(key)+' hours')],rows,'Daily allocations in hours'));
}

function draw(data,view,dates) {
  const series=historySeries(data.days,view.range,dates);
  const {total,models}=series;
  document.getElementById('history-by-model').disabled=!models.length;
  const keys=view.byModel && models.length ? el('div',{class:'hist-keys hist-legend'},
    el('span',{},'GPU-hours by model'),models.map(key=>modelKey(key,total.models[key]))) : null;
  const notes=el('p',{class:'hist-notes help'},
    !total.gpu_seconds ? 'No GPU time recorded in this period. ' : !models.length ? 'GPU model breakdown unavailable. ' : '',
    'GPU utilization is unavailable. ',
    data.records===0 ? 'Slurm returned no matching records in this window. ' : '',
    data.first_record_date && data.first_record_date>total.start ?
      'First recorded allocation in this window on '+label(data.first_record_date)+'.' : '');
  const warnings=[];
  if(total.reported<dates.length)
    warnings.push(`Allocations cover ${total.reported} of ${dates.length} days. A dash in the daily table means no reading.`);
  if(data.skipped) warnings.push(`Incomplete accounting. Slurm returned ${count(data.skipped)} unusable records over three months.`);
  if(data.estimated) warnings.push(`Time for ${count(data.estimated)} allocations was distributed proportionally across dates.`);
  if(data.coverage) warnings.push(data.coverage);
  const content=document.getElementById('history-content');
  const focus=content.contains(document.activeElement) ? document.activeElement.id : null;
  const open=document.getElementById('history-days')?.open;
  content.replaceChildren(...warnings.map(note=>el('p',{class:'warning-text help'},note)),
    ...(keys ? [keys] : []),charts(series,view),notes);
  document.getElementById('history-breakdown').replaceChildren(dailyTable(series));
  document.getElementById('history-days').open=Boolean(open);
  if(focus) document.getElementById(focus)?.focus({preventScroll:true});
}

const views=new Map();
let signature;
export function renderHistory(section,account,status={},onPeriod) {
  const profile=profileKey(status);
  const preference='frce.history.byModel'+(profile==='legacy' ? '' : '-'+profile);
  if(!views.has(profile)) {
    const next={range:preferredRange(status,'range','3m',['7d','30d','3m']),inspection:{date:null},byModel:false};
    try { next.byModel=sessionStorage.getItem(preference)==='true'; } catch { /* Use in-memory state. */ }
    views.set(profile,next);
  }
  const view=views.get(profile);
  const data=section?.data;
  const valid=data?.account===account && data?.days?.length;
  const archive=status.sections?.planning?.data?.efficiency_history;
  const end=[valid && data.days.at(-1).date,archive?.end_date]
    .filter(value=>/^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value))).sort().at(-1);
  const toggle=document.getElementById('history-by-model');
  const buttons=['7d','30d','3m'].map(range=>document.getElementById('history-'+range));
  function refresh() {
    const dates=end ? calendarDates(view.range,end) : [];
    const days=valid ? data.days.filter(d=>d.date>=dates[0] && d.date<=end) : [];
    const next=JSON.stringify([profile,account,view.range,view.byModel,end,valid ? data : section?.refreshing]);
    if(signature!==next) {
      signature=next;
      if(view.inspection.end!==end) {
        view.inspection.end=end;
        view.inspection.period=null;
        if(!dates.includes(view.inspection.date)) view.inspection.date=null;
      }
      for(const button of buttons) {
        button.disabled=!dates.length;
        button.setAttribute('aria-pressed',String(button.id==='history-'+view.range));
      }
      toggle.disabled=!days.length;
      toggle.setAttribute('aria-pressed',String(view.byModel));
      const periodText=dates.length ? fullDate.formatRange(date(dates[0]),date(end))+' · Eastern time' : '';
      const own=account===status.account && !document.getElementById('history-account');
      document.getElementById('history-scope').textContent=[own && 'My account',periodText].filter(Boolean).join(' · ');
      document.getElementById('history-interval').textContent='All jobs · '+(view.range==='3m' ? 'Weekly totals' : 'Daily totals');
      if(days.length) draw({...data,days},view,dates);
      else {
        view.inspection.showDay=null;
        document.getElementById('history-breakdown').replaceChildren();
        document.getElementById('history-content').replaceChildren(empty(section?.refreshing ?
          'Checking Slurm accounting…' : 'Allocation history unavailable for this period. See collection details.'));
      }
    }
    // Efficiency can change independently of the allocation reading.
    onPeriod?.(dates,view.inspection);
  }
  toggle.onclick=()=>{
    view.byModel=!view.byModel;
    try { sessionStorage.setItem(preference,String(view.byModel)); } catch { /* Storage is optional. */ }
    refresh();
  };
  for(const button of buttons) {
    button.onclick=()=>{
      if(button.id==='history-'+view.range) return;
      view.range=button.id.slice('history-'.length);
      view.inspection.date=null;
      view.inspection.period=null;
      refresh();
    };
  }
  refresh();
}

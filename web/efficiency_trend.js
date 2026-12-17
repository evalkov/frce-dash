import {el,count} from './ui.js';

const metrics={
  cpu:{label:'CPU efficiency',percent:true},
  memory:{label:'Peak RAM ratio',percent:true},
  failures:{label:'Failure rate',percent:true},
  gpuHours:{label:'Completed GPU-hours',percent:false}
};
const shortDate=new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',timeZone:'UTC'});
const fullDate=new Intl.DateTimeFormat(undefined,{month:'long',day:'numeric',year:'numeric',timeZone:'UTC'});
const number=new Intl.NumberFormat(undefined,{maximumFractionDigits:1});
const axisNumber=new Intl.NumberFormat(undefined,{notation:'compact',maximumFractionDigits:1});
const axisText=value=>value>=1e9 ? value.toExponential(0) : value>0 && value<0.1 ?
  String(Number(value.toPrecision(2))) : axisNumber.format(value);
const measured=value=>typeof value==='number' && Number.isFinite(value) && value>=0;
const day=value=>typeof value==='string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value+'T00:00:00Z')) && new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value ?
  Date.parse(value+'T00:00:00Z') : null;
const defaultInspection={date:null};

function ceiling(peak) {
  if(!peak) return 1;
  const scale=10**Math.floor(Math.log10(peak));
  return [1,2,5,10].map(n=>n*scale).find(n=>Number.isFinite(n) && n>=peak) || peak;
}

function valueText(value,metric) {
  if(!measured(value)) return 'No reading';
  const text=value>0 && value<0.1 ? '<0.1' : number.format(value);
  return text+(metrics[metric].percent ? '%' : ' h');
}

function svg(tag,attributes) {
  const node=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [name,value] of Object.entries(attributes)) node.setAttribute(name,value);
  return node;
}

export function efficiencyTrend(points,metric='cpu',onMetric=()=>{},cpuOnly=false,link=defaultInspection) {
  if(!Object.hasOwn(metrics,metric)) metric='cpu';
  const rows=(Array.isArray(points) ? points : []).filter(p=>day(p?.date)!=null);
  const label=metrics[metric].label;
  const select=el('select',{id:'efficiency-trend-metric','aria-label':'Daily trend metric',
    onchange:event=>{if(Object.hasOwn(metrics,event.target.value)) onMetric(event.target.value);}},
    Object.entries(metrics).filter(([key])=>!cpuOnly || key!=='gpuHours')
      .map(([key,item])=>el('option',{value:key},item.label)));
  select.value=metric;
  const root=el('figure',{id:'efficiency-trend',class:'eff-trend','aria-label':label+' by Eastern calendar date'},
    el('div',{class:'eff-trend-heading'},el('strong',{},'Daily trend'),select));
  if(!rows.length) {
    root.append(el('p',{class:'eff-trend-empty',role:'status'},'No daily readings for this selection.'));
    return root;
  }

  const values=rows.map(p=>measured(p[metric]) ? p[metric] : null);
  const reported=values.filter(v=>v!=null).length;
  const peak=Math.max(0,...values.filter(v=>v!=null));
  const maximum=metrics[metric].percent ? ([10,25,50,100].find(n=>n>=peak) || peak) : ceiling(peak);
  const x=i=>rows.length===1 ? 50 : i/(rows.length-1)*100;
  const y=value=>100-value/maximum*100;
  const coordinate=i=>`${(x(i)*10).toFixed(3)},${y(values[i]).toFixed(3)}`;
  const lines=svg('svg',{viewBox:'0 0 1000 100',preserveAspectRatio:'none','aria-hidden':'true',focusable:'false'});
  const runs=[];
  for(let i=0;i<rows.length;i++) {
    if(values[i]==null) continue;
    const previous=i>0 && values[i-1]!=null && day(rows[i].date)-day(rows[i-1].date)===86400000;
    if(!previous) runs.push([]);
    runs.at(-1).push(i);
  }
  for(const run of runs) {
    if(run.length<2) continue;
    const path='M'+run.map(coordinate).join(' L');
    lines.append(svg('path',{class:'eff-trend-area',d:path+` V100 H${(x(run[0])*10).toFixed(3)} Z`}),
      svg('path',{class:'eff-trend-line',d:path}));
  }
  const dots=values.map((value,i)=>value==null ? null : el('span',{class:'eff-trend-dot',
    'data-date':rows[i].date,style:{left:x(i)+'%',top:y(value)+'%'}}));
  const grid=[maximum,maximum/2,0].map(value=>el('div',{class:'eff-trend-grid',style:{top:y(value)+'%'}},
    el('span',{},axisText(value)+(metrics[metric].percent ? '%' : ' h'))));
  const guide=el('div',{class:'eff-trend-guide'});
  const band=el('div',{class:'eff-trend-band',hidden:true});
  const plot=el('div',{class:'eff-trend-plot'+(rows.length>30 ? ' dense' : ''),'aria-hidden':'true'},
    grid,band,lines,dots,guide,!reported ? el('span',{class:'eff-trend-unavailable'},'No readings in this period') : null);
  const cursor=el('input',{id:'efficiency-trend-cursor',type:'range',min:0,max:rows.length-1,step:1,
    'aria-label':`Inspect daily ${label.toLowerCase()}`,'aria-describedby':'efficiency-trend-help'});
  const detail=el('figcaption',{id:'efficiency-trend-detail',class:'eff-trend-detail'});
  function inspect(index,notify=true) {
    const i=Math.max(0,Math.min(rows.length-1,Math.round(Number(index) || 0))), row=rows[i];
    const known=values[i]!=null;
    if(notify) {
      link.date=i===rows.length-1 ? null : row.date;
      link.period=null;
      band.hidden=true;
      link.showDay?.(row.date);
    }
    cursor.value=i;
    guide.style.left=x(i)+'%';
    guide.classList.toggle('missing',!known);
    dots.forEach((dot,j)=>dot?.classList.toggle('selected',j===i));
    const completed=Number.isSafeInteger(row.completed) && row.completed>=0 ? count(row.completed)+' completed' : 'Completions unavailable';
    const value=valueText(values[i],metric), date=day(row.date);
    detail.dataset.date=row.date;
    detail.replaceChildren(el('time',{dateTime:row.date,title:fullDate.format(date)},shortDate.format(date)),
      el('strong',{id:'efficiency-trend-value',class:known ? '' : 'missing'},value),el('span',{},completed));
    cursor.setAttribute('aria-valuetext',`${fullDate.format(date)}. ${label}: ${value}. ${completed}.`);
  }
  cursor.addEventListener('input',()=>inspect(cursor.value));
  const inspectPointer=event=>{
    const rect=cursor.getBoundingClientRect();
    if(rect.width>0 && Number.isFinite(event.clientX)) inspect((event.clientX-rect.left)/rect.width*(rows.length-1));
  };
  cursor.addEventListener('pointerdown',inspectPointer);
  cursor.addEventListener('pointermove',event=>{
    if(event.pointerType==='mouse' || event.buttons) inspectPointer(event);
  });
  // A weekly allocation spans several daily efficiency readings. Highlight
  // the whole week but keep the readout explicitly tied to its last date.
  link.showPeriod=(start,end)=>{
    const first=rows.findIndex(row=>row.date===start),last=rows.findIndex(row=>row.date===end);
    if(first<0 || last<first) return;
    band.hidden=first===last;
    band.style.left=x(first)+'%';
    band.style.width=(x(last)-x(first))+'%';
    inspect(last,false);
  };
  const saved=rows.findIndex(row=>row.date===link.date);
  inspect(saved<0 ? rows.length-1 : saved,false);
  if(link.period) link.showPeriod(...link.period);
  const endpoints=el('div',{class:'eff-trend-dates','aria-hidden':'true'},
    el('span',{},shortDate.format(day(rows[0].date))),
    rows.length>1 ? el('span',{},shortDate.format(day(rows.at(-1).date))) : null);
  root.append(el('div',{class:'eff-trend-chart'},el('div',{class:'eff-trend-graph'},plot,cursor),endpoints),detail,
    el('div',{class:'eff-trend-note'},label+' recorded on '+count(reported)+(reported===1 ? ' day' : ' days')),
    el('span',{id:'efficiency-trend-help',class:'eff-trend-help'},
      'Point or tap to inspect a day. Use the arrow keys to move between days. Missing readings leave gaps in the line.'));
  return root;
}

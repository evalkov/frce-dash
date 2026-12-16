import {el, count, dateTime, observedTime} from './ui.js';
import {readingStatus} from './jobs.js';

const days=['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
const hourLabel=hour=>String(hour).padStart(2,'0');
const slotLabel=index=>`${days[Math.floor(index/24)]} ${hourLabel(index%24)}:00 ET`;
const cellId=index=>'gpu-hour-'+index;
let model='', selected=null;

export function summarize(cells) {
  const slots=Array(168).fill(null);
  let samples=0, best=null;
  for(const {day,hour,n,total,days} of cells) {
    if(!Number.isInteger(day) || day<0 || day>6 || !Number.isInteger(hour) || hour<0 || hour>23 ||
       !Number.isInteger(n) || n<=0 || !Number.isFinite(total) || total<0) continue;
    const index=day*24+hour;
    const average=total/n;
    slots[index]={average,days,n,index};
    samples+=n;
    if(days>=2 && average>0 && (!best || best.average<average)) best=slots[index];
  }
  // A single rare model and the entire partition need different scales.
  const peak=Math.max(...slots.map(cell=>cell?.average || 0));
  const step=peak>0 && peak<5 ? Math.ceil(peak*2)/10 : Math.max(1,Math.ceil(peak/5));
  return {slots,samples,best,coverage:slots.filter(Boolean).length,step};
}

export function intensity(cell,step) {
  if(!cell) return 'missing';
  if(cell.average===0) return 'zero';
  return Math.min(5,Math.ceil(cell.average/step));
}

function mean(n) {
  return n>0 && n<0.05 ? '<0.1' : n.toFixed(1);
}

function describe(index,cell) {
  const slot=slotLabel(index);
  if(!cell) return slot+' · No observations';
  const checks=cell.n===1 ? '1 sample' : count(cell.n)+' samples';
  const dates=cell.days===1 ? '1 date' : cell.days+' dates';
  return `${slot} · ${mean(cell.average)} available on average · ${checks} across ${dates}`;
}

function heatmap(series) {
  const {slots,samples,best,coverage,step}=summarize(series?.cells || []);
  const chart=el('div',{class:'gpu-grid',role:'group','aria-label':'Average available GPUs by weekday and hour. Use arrow keys to explore.'});
  const detail=el('p',{id:'gpu-detail','aria-live':'polite'});
  const initial=selected ?? best?.index ?? Math.max(0,slots.findIndex(Boolean));
  let cursor=initial;
  const position=(day,hour)=>`--day:${day+2};--hour:${hour+2}`;
  function place(node,day,hour) {
    node.style.cssText=position(day,hour);
    chart.append(node);
  }
  days.forEach((day,i)=>place(el('span',{},day),i,-1));
  for(let h=0;h<24;h++) place(el('span',{},hourLabel(h)),-1,h);
  const buttons=slots.map((cell,i)=>{
    const label=describe(i,cell);
    const button=el('button',{id:cellId(i),type:'button',class:'gpu-cell heat-'+intensity(cell,step),
      tabIndex:i===cursor ? 0 : -1,'aria-label':label,title:label,
      onfocus:()=>choose(i),onclick:()=>choose(i),onmouseenter:()=>{detail.textContent=label;},
      onmouseleave:()=>{detail.textContent=describe(cursor,slots[cursor]);}});
    place(button,Math.floor(i/24),i%24);
    return button;
  });
  function choose(index) {
    buttons[cursor].tabIndex=-1;
    buttons[cursor].removeAttribute('aria-current');
    cursor=selected=index;
    buttons[index].tabIndex=0;
    buttons[index].setAttribute('aria-current','true');
    detail.textContent=describe(index,slots[index]);
  }
  buttons[initial].setAttribute('aria-current','true');
  detail.textContent=describe(initial,slots[initial]);
  chart.addEventListener('keydown',event=>{
    const vertical=window.matchMedia('(max-width: 767px)').matches;
    const step={ArrowLeft:-1,ArrowRight:1,ArrowUp:-1,ArrowDown:1}[event.key];
    if(!step) return;
    event.preventDefault();
    const byHour=vertical===['ArrowUp','ArrowDown'].includes(event.key);
    const day=Math.floor(cursor/24)+(byHour ? 0 : step), hour=cursor%24+(byHour ? step : 0);
    if(day>=0 && day<7 && hour>=0 && hour<24) buttons[day*24+hour].focus();
  });
  const scale=[['missing','No data'],['zero','0'],...[1,2,3,4,5].map(i=>[i,'≤'+Number((step*i).toFixed(1))])];
  return el('div',{},el('div',{class:'gpu-summary'},
    el('strong',{id:'gpu-coverage'},`${coverage} / 168 hours sampled · ${count(samples)} ${samples===1 ? 'sample' : 'samples'}`),
    el('span',{class:'help'},best ? `Highest repeated average · ${slotLabel(best.index)} · ${mean(best.average)} GPUs` :
      'An hour needs readings on two dates to qualify for a peak.')),
    chart,el('div',{class:'gpu-inspect'},detail,
      el('div',{class:'gpu-scale','aria-label':'Average GPUs available'},scale.map(([level,label])=>
        el('span',{},el('i',{class:'heat-'+level,'aria-hidden':'true'}),label)))));
}

export function renderAvailability(status,online) {
  const history=status.gpu_history || {}, models=history.models || [];
  if(!models.some(item=>item.model===model)) model='';
  const check=readingStatus(status.sections.compute,'nodes',online);
  const plot=el('div',{id:'gpu-patterns'});
  const draw=()=>plot.replaceChildren(heatmap(models.find(item=>item.model===model)));
  const picker=el('select',{id:'gpu-history-model',disabled:models.length<2,
    onchange:event=>{model=event.target.value; selected=null; draw();}},
    el('option',{value:''},'All GPU models'),
    models.filter(item=>item.model).map(item=>el('option',{value:item.model,selected:model===item.model},item.model.toUpperCase())));
  draw();
  return el('div',{id:'availability-history'},
    el('div',{class:'gpu-heading'},
      el('div',{},el('h3',{},'Average GPUs available · last 28 days'),
        el('p',{class:'help'},'GPU partition · Eastern time · one observation per 15-minute interval')),
      el('label',{},'Model ',picker)),
    (history.error || history.incomplete || !check.fresh) && el('p',{class:'help warning-text',id:'gpu-warning'},
      history.error ? 'Could not update saved observations.' : history.incomplete ? 'Incomplete GPU inventory excluded from the chart.' :
      'Live reading unavailable or cached. Showing saved observations.'),
    plot,
    el('p',{class:'help gpu-note'},history.last_at ?
      ['First sample ',dateTime(history.first_at),' · latest ',observedTime(history.last_at),'. '] :
      'Waiting for a complete GPU inventory. ',
      'Striped hours have no readings. The scale adjusts to the selected model. Counts span nodes and do not guarantee a job start.'));
}

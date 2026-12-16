import {el, count, dateTime, observedTime, disclosure, table, muted} from './ui.js';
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

// Static FRCE reference only. Capacity, Job fit and QoS use Slurm exclusively.
const inventorySource='https://ncifrederick.cancer.gov/staff/FRCE/Documentation/SystemInformation/FRCEHardwareCapabilities';
export const frceHardware=new Map([
  ['h200',{nodes:4, cards:4, cores:'64', ram:1024, vram:141}],
  ['a100',{nodes:2, cards:2, cores:'32', ram:512, vram:80}],
  ['l40s',{nodes:16, cards:4, cores:'64', ram:512, vram:48}],
  ['v100',{nodes:16, cards:8, cores:'36 or 40', ram:1536, vram:32}],
  ['p100',{nodes:19, cards:3, cores:'36', ram:384, vram:16}],
  ['l4',{nodes:2, cards:4, cores:'96', ram:2024, vram:24}]
]);

// The collector returns one record per node regardless of partition membership.
// A missing inventory or unidentified GPUs cannot establish a zero for a model.
export function gpuInventory(nodes) {
  const models=new Map([...frceHardware].map(([model,spec])=>[model,{model,spec,
    published:spec.nodes*spec.cards,visible:0,memory:new Set()}]));
  const published=[...models.values()].reduce((total,row)=>total+row.published,0);
  let visible=0, nodeCount=0, complete=Boolean(nodes?.length);
  for(const node of nodes || []) {
    const total=node.gpu?.total;
    if(!Number.isSafeInteger(total) || total<0) {complete=false;continue;}
    if(total>0) nodeCount++;
    visible+=total;
    let identified=0;
    for(const {model,total:cards} of node.gpus || []) {
      if(!model || ['gpu','unknown'].includes(model) || !Number.isSafeInteger(cards) || cards<=0) continue;
      if(!models.has(model)) models.set(model,{model,spec:null,published:null,visible:0,memory:new Set()});
      const row=models.get(model);
      row.visible+=cards;
      identified+=cards;
      const gib=Number(node.memory_total_bytes)/1024**3;
      if(Number.isFinite(gib) && gib>0) row.memory.add(gib.toFixed(1));
    }
    if(identified!==total) complete=false;
  }
  const rows=[...models.values()].map(row=>({...row,visible:complete ? row.visible : null,
    delta:complete && row.published!=null ? row.visible-row.published : null}));
  return {rows,published,visible:complete ? visible : null,nodeCount:complete ? nodeCount : null};
}

export function hardwareDetails(section,online) {
  const check=readingStatus(section,'nodes',online);
  const {rows,published,visible,nodeCount}=gpuInventory(section.data?.nodes);
  const known=visible!=null && check.when;
  const label=known ? `${count(visible)} GPUs in Slurm · ${count(published)} published` :
    `Slurm inventory incomplete · ${count(published)} GPUs published`;
  const values=rows.map(({model,spec,published,visible,delta,memory})=>[
    el('strong',{},model.toUpperCase()), known ? count(visible) : '—',count(published),
    !known || delta==null ? (spec ? '—' : 'Unlisted') : delta===0 ? 'Match' :
      el('strong',{class:'warning-text'},`${count(Math.abs(delta))} ${delta>0 ? 'more' : 'fewer'}`),
    spec ? `${spec.vram} GB` : '—',spec ? `${spec.nodes} × ${spec.cards}` : '—',
    spec?.cores || '—',spec ? count(spec.ram)+' GB' : '—',
    known && memory.size ? [...memory].sort((a,b)=>a-b).join(' / ')+' GiB' : '—'
  ]);
  return disclosure('hardware-inventory',['FRCE hardware · ',known && !check.fresh ? 'Cached · ' : '',label],
    el('p',{class:'help'},known ? [`All ${count(nodeCount)} GPU nodes visible to Slurm, including maintenance · `,
      check.fresh ? 'Checked ' : 'Cached ',observedTime(check.when),'. '] : 'Waiting for a complete Slurm inventory. ',
      'The comparison includes all partitions and ignores the filters above.'),
    table(['Model','Slurm GPUs','FRCE GPUs','Difference','VRAM / GPU','FRCE nodes × GPUs','Cores / node','RAM / node','Slurm RAM / node'],
      values,'FRCE hardware compared with Slurm'),
    muted('FRCE lists 140 CPU-only servers with 36 to 96 cores and 256 to 3,072 GB of RAM. Slurm uses its own configured memory for job placement.'),
    el('p',{class:'help'},el('a',{href:inventorySource,target:'_blank',rel:'noreferrer'},'FRCE hardware guide ↗'),
      ' · Reviewed Dec 16, 2026 · Published specifications describe installed hardware. Visibility can differ by account or partition.'));
}

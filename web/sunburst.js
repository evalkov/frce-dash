import {bytes, el, percent} from './ui.js';

const TAU=2*Math.PI;
const LEVEL_LIMIT=3;
const LEVEL_HINT='Folder navigation stops at level 3 below the lab root. Saved sizes include any earlier measurements from deeper folders.';
export function signedBytes(value) {
  if(value==null) return '—';
  const n=BigInt(value);
  return `${n>0n ? '+' : n<0n ? '−' : ''}${bytes(n<0n ? -n : n)}`;
}

export function sunburstLayout(tree,colors=new Map()) {
  const arcs=[];
  const selectedLevel=tree?.level===undefined ? 0 : tree.level;
  if(!tree || !Number.isInteger(selectedLevel) || selectedLevel<0 || selectedLevel>=LEVEL_LIMIT) return arcs;
  const available=LEVEL_LIMIT-selectedLevel;
  const rings=Number.isInteger(tree.rings) && tree.rings>0 ? Math.min(available,tree.rings) : available;
  function visit(parent,start,end,depth,color) {
    const level=selectedLevel+depth;
    if(depth>rings) return;
    const total=BigInt(parent.bytes || 0);
    if(total<=0n) return;
    const children=[...(parent.children || [])];
    const direct=BigInt(parent.direct_bytes || 0);
    if(direct>0n) children.push({name:'Files in this folder',path:null,bytes:String(direct),direct:true,parent:parent.path,children:[]});
    const taken=new Set(children.filter(n=>n.path && colors.has(n.path)).map(n=>colors.get(n.path)));
    let cursor=start;
    children.filter(n=>BigInt(n.bytes)>0n).forEach((node,index)=>{
      const fraction=Number(BigInt(node.bytes)*1_000_000_000n/total)/1_000_000_000;
      const next=Math.min(end,cursor+(end-start)*fraction);
      // Distinguish projects when one lab folder occupies most of the disk.
      let hue=color;
      if(depth===1 || level===2) {
        hue=index%8;
        if(node.path) {
          if(colors.has(node.path)) hue=colors.get(node.path);
          else {
            while(taken.size<8 && taken.has(hue)) hue=(hue+1)%8;
            colors.set(node.path,hue);
            taken.add(hue);
          }
        }
      }
      if(next>cursor) arcs.push({node,start:cursor,end:next,depth,level,rings,color:hue});
      if(depth<rings && node.children?.length) visit(node,cursor,next,depth+1,hue);
      cursor=next;
    });
  }
  visit(tree,0,TAU,1,0);
  return arcs;
}

export function ringRadii(depth,rings) {
  const width=165/rings;
  return [86+(depth-1)*width,86+depth*width-2];
}

export function arcPath({start,end,depth,rings=3}) {
  const [inner,outer]=ringRadii(depth,rings);
  const point=(radius,angle)=>`${280+radius*Math.sin(angle)},${280-radius*Math.cos(angle)}`;
  if(end-start>=TAU-1e-7) {
    const mid=start+Math.PI;
    return `M ${point(outer,start)} A ${outer},${outer} 0 1 1 ${point(outer,mid)} A ${outer},${outer} 0 1 1 ${point(outer,end)} L ${point(inner,end)} A ${inner},${inner} 0 1 0 ${point(inner,mid)} A ${inner},${inner} 0 1 0 ${point(inner,start)} Z`;
  }
  const large=end-start>Math.PI ? 1 : 0;
  return `M ${point(outer,start)} A ${outer},${outer} 0 ${large} 1 ${point(outer,end)} L ${point(inner,end)} A ${inner},${inner} 0 ${large} 0 ${point(inner,start)} Z`;
}

export function svgNode(tag, attributes={}, text) {
  const node=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [name,value] of Object.entries(attributes)) node.setAttribute(name,value);
  if(text!=null) node.textContent=text;
  return node;
}

export function renderSunburst(tree,onSelect,onOther,colors) {
  const figure=el('figure',{class:'folder-chart'});
  const svg=svgNode('svg',{viewBox:'0 0 560 560',class:'sunburst','aria-label':`Pool 1 allocated file space by folder. ${LEVEL_HINT}`});
  const caption=el('figcaption',{class:'folder-tooltip','aria-live':'polite'},`Select a segment to view its folder. ${LEVEL_HINT}`);
  const mapped=tree.preview || tree.complete===false;
  svg.append(svgNode('title',{},`${mapped ? 'Mapped' : tree.estimated ? 'Estimated' : 'Measured'} Pool 1 file usage: ${bytes(tree.bytes)}`));
  const name=tree.name || 'Lab';
  svg.append(svgNode('circle',{cx:280,cy:280,r:78,class:'sunburst-center'}),
    svgNode('text',{x:280,y:265,'text-anchor':'middle',class:'sunburst-center-name'},name.length>19 ? name.slice(0,17)+'…' : name),
    svgNode('text',{x:280,y:295,'text-anchor':'middle',class:'sunburst-center-value'},bytes(tree.bytes)),
    svgNode('text',{x:280,y:318,'text-anchor':'middle',class:'sunburst-center-hint'},tree.preview ? 'mapped so far' :
      tree.estimated ? (tree.complete ? 'estimated · Pool 1' : 'estimate · partial') : tree.complete ? 'allocated · Pool 1' : 'measured · partial'));
  for(const arc of sunburstLayout(tree,colors)) {
    const {node,depth,level,rings,color,start,end}=arc;
    const share=Number(BigInt(node.bytes)*1000n/BigInt(tree.bytes))/10;
    const label=`${node.path || node.name} · ${bytes(node.bytes)} · ${share.toFixed(1)}% of ${mapped ? 'mapped bytes' : 'selected folder'}. ${LEVEL_HINT}`;
    const interactive=!!(node.path || node.other);
    const path=svgNode('path',{d:arcPath(arc),class:`sunburst-sector folder-color-${color}`,
      id:`folder-sector-${encodeURIComponent(node.path || node.parent+'/'+node.name)}`,
      'data-folder-path':node.path || '', 'data-level':level,role:interactive ? 'button' : 'img',
      tabindex:interactive ? '0' : '-1','aria-label':label});
    path.append(svgNode('title',{},label));
    const show=()=>{caption.textContent=label;};
    path.addEventListener('pointerenter',show);
    path.addEventListener('focus',show);
    if(interactive) {
      const activate=()=>node.other ? onOther(node.parent) : onSelect(node.path);
      path.addEventListener('click',activate);
      path.addEventListener('keydown',event=>{
        if(event.key==='Enter' || event.key===' ') {event.preventDefault();activate();}
      });
    }
    svg.append(path);
    if(end-start>.43 && !node.direct) {
      const [inner,outer]=ringRadii(depth,rings);
      const angle=(start+end)/2, radius=(inner+outer)/2;
      const x=280+radius*Math.sin(angle), y=280-radius*Math.cos(angle);
      let rotation=angle*180/Math.PI;
      if(rotation>90 && rotation<270) rotation+=180;
      const available=Math.max(4,Math.min(18,Math.floor((end-start)*radius/7)));
      const text=node.name || node.path.split('/').at(-1);
      svg.append(svgNode('text',{x,y,transform:`rotate(${rotation} ${x} ${y})`,class:'sunburst-label','text-anchor':'middle','dominant-baseline':'middle','aria-hidden':'true'},
        text.length>available ? text.slice(0,available-1)+'…' : text));
    }
  }
  figure.append(svg,caption);
  return figure;
}

export function accountSunburstLayout(rows,total) {
  const subtotal=BigInt(total), arcs=[];
  if(subtotal<=0n) return arcs;
  const precision=1_000_000_000_000n;
  let cumulative=0n, start=0;
  rows.forEach((row,index)=>{
    const used=BigInt(row.used_bytes);
    if(used<=0n) return;
    cumulative+=used;
    // Cumulative boundaries close the ring exactly when the reported rows
    // reconcile to the subtotal, without rescaling them to a folder estimate.
    const end=TAU*Number(cumulative*precision/subtotal)/Number(precision);
    arcs.push({node:row,start,end,depth:1,rings:1,color:index%8});
    start=end;
  });
  return arcs;
}

export function renderAccountSunburst(rows,total) {
  const figure=el('figure',{class:'folder-chart account-chart'});
  const svg=svgNode('svg',{viewBox:'0 0 560 560',class:'sunburst account-sunburst',
    'aria-label':'Pool 1 usage by reported account'});
  const caption=el('figcaption',{class:'folder-tooltip','aria-live':'polite'},
    'Hover or focus an account to inspect its share of the reported subtotal.');
  svg.append(svgNode('title',{},`Pool 1 reported account usage: ${bytes(total)}`),
    svgNode('circle',{cx:280,cy:280,r:78,class:'sunburst-center'}),
    svgNode('text',{x:280,y:265,'text-anchor':'middle',class:'sunburst-center-name'},'Pool 1'),
    svgNode('text',{x:280,y:295,'text-anchor':'middle',class:'sunburst-center-value'},bytes(total)),
    svgNode('text',{x:280,y:318,'text-anchor':'middle',class:'sunburst-center-hint'},'reported accounts'));
  for(const arc of accountSunburstLayout(rows,total)) {
    const {node,start,end,color}=arc;
    const share=percent(node.used_bytes,total);
    const label=`${node.name} · ${bytes(node.used_bytes)} · ${share.toFixed(1)}% of reported subtotal`;
    const sector=svgNode('path',{d:arcPath(arc),class:`account-sector folder-color-${color}`,
      id:`account-sector-${encodeURIComponent(node.name)}`,'data-account':node.name,role:'img',tabindex:'0','aria-label':label});
    sector.append(svgNode('title',{},label));
    const show=()=>{caption.textContent=label;};
    sector.addEventListener('pointerenter',show);
    sector.addEventListener('focus',show);
    svg.append(sector);
    if(end-start>.43) {
      const angle=(start+end)/2, radius=167.5;
      const x=280+radius*Math.sin(angle), y=280-radius*Math.cos(angle);
      let rotation=angle*180/Math.PI;
      if(rotation>90 && rotation<270) rotation+=180;
      const available=Math.max(4,Math.min(18,Math.floor((end-start)*radius/7)));
      svg.append(svgNode('text',{x,y,transform:`rotate(${rotation} ${x} ${y})`,class:'sunburst-label',
        'text-anchor':'middle','dominant-baseline':'middle','aria-hidden':'true'},
        node.name.length>available ? node.name.slice(0,available-1)+'…' : node.name));
    }
  }
  figure.append(svg,caption);
  return figure;
}

import {bytes, el} from './ui.js';

const TAU=2*Math.PI;
export function signedBytes(value) {
  if(value==null) return '—';
  const n=BigInt(value);
  return `${n>0n ? '+' : n<0n ? '−' : ''}${bytes(n<0n ? -n : n)}`;
}

export function sunburstLayout(tree) {
  const arcs=[];
  function visit(parent,start,end,depth,color) {
    const total=BigInt(parent.bytes || 0);
    if(total<=0n || depth>3) return;
    const children=[...(parent.children || [])];
    const direct=BigInt(parent.direct_bytes || 0);
    if(direct>0n) children.push({name:'Files in this folder',path:null,bytes:String(direct),direct:true,parent:parent.path,children:[]});
    let cursor=start;
    children.filter(n=>BigInt(n.bytes)>0n).forEach((node,index)=>{
      const fraction=Number(BigInt(node.bytes)*1_000_000_000n/total)/1_000_000_000;
      const next=Math.min(end,cursor+(end-start)*fraction);
      const hue=depth===1 ? index%8 : color;
      if(next>cursor) arcs.push({node,start:cursor,end:next,depth,color:hue});
      if(node.children?.length) visit(node,cursor,next,depth+1,hue);
      cursor=next;
    });
  }
  if(tree) visit(tree,0,TAU,1,0);
  return arcs;
}

export function arcPath({start,end,depth}) {
  const inner=86+(depth-1)*55, outer=inner+53;
  const point=(radius,angle)=>`${280+radius*Math.sin(angle)},${280-radius*Math.cos(angle)}`;
  if(end-start>=TAU-1e-7) {
    const mid=start+Math.PI;
    return `M ${point(outer,start)} A ${outer},${outer} 0 1 1 ${point(outer,mid)} A ${outer},${outer} 0 1 1 ${point(outer,end)} L ${point(inner,end)} A ${inner},${inner} 0 1 0 ${point(inner,mid)} A ${inner},${inner} 0 1 0 ${point(inner,start)} Z`;
  }
  const large=end-start>Math.PI ? 1 : 0;
  return `M ${point(outer,start)} A ${outer},${outer} 0 ${large} 1 ${point(outer,end)} L ${point(inner,end)} A ${inner},${inner} 0 ${large} 0 ${point(inner,start)} Z`;
}

function svgNode(tag, attributes={}, text) {
  const node=document.createElementNS('http://www.w3.org/2000/svg',tag);
  for(const [name,value] of Object.entries(attributes)) node.setAttribute(name,value);
  if(text!=null) node.textContent=text;
  return node;
}

export function renderSunburst(tree,onSelect,onOther) {
  const figure=el('figure',{class:'folder-chart'});
  const svg=svgNode('svg',{viewBox:'0 0 560 560',class:'sunburst','aria-label':'Pool 1 allocated file space by folder'});
  const caption=el('figcaption',{class:'folder-tooltip','aria-live':'polite'},'Select a segment to explore its folders.');
  svg.append(svgNode('title',{},`${tree.estimated ? 'Estimated' : 'Measured'} Pool 1 file usage: ${bytes(tree.bytes)}`));
  const name=tree.name || 'valkov';
  svg.append(svgNode('circle',{cx:280,cy:280,r:78,class:'sunburst-center'}),
    svgNode('text',{x:280,y:265,'text-anchor':'middle',class:'sunburst-center-name'},name.length>19 ? name.slice(0,17)+'…' : name),
    svgNode('text',{x:280,y:295,'text-anchor':'middle',class:'sunburst-center-value'},bytes(tree.bytes)),
    svgNode('text',{x:280,y:318,'text-anchor':'middle',class:'sunburst-center-hint'},tree.estimated ? (tree.complete ? 'estimated · Pool 1' : 'estimate · partial') : tree.complete ? 'allocated · Pool 1' : 'measured · partial'));
  for(const arc of sunburstLayout(tree)) {
    const {node,depth,color,start,end}=arc;
    const share=Number(BigInt(node.bytes)*1000n/BigInt(tree.bytes))/10;
    const label=`${node.path || node.name} · ${bytes(node.bytes)} · ${share.toFixed(1)}% of selected folder`;
    const interactive=!!(node.path || node.other);
    const path=svgNode('path',{d:arcPath(arc),class:`sunburst-sector folder-color-${color}`,
      id:`folder-sector-${encodeURIComponent(node.path || node.parent+'/'+node.name)}`,
      'data-folder-path':node.path || '',role:interactive ? 'button' : 'img',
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
      const angle=(start+end)/2, radius=112+(depth-1)*55;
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

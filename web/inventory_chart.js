import {arcPath,ringRadii,svgNode} from './sunburst.js';
import {bytes,count,el,percent} from './ui.js';

const TAU=2*Math.PI;
export const quantity=(n,unit)=>count(n)+' '+unit+(n===1?'':'s');
export function amount(node,metric) {
  if(metric==='files') return count(node.files);
  const tib=1024n**4n, value=BigInt(node.size);
  return value>=tib && value<tib*1024n ? (Number(value)/Number(tib)).toFixed(2)+' TiB' : bytes(value);
}
export function share(value,total) {
  const ratio=percent(value,total);
  return ratio==null ? '—' : ratio>0 && ratio<.1 ? '<0.1%' :
    ratio<100 && ratio>99.95 ? '>99.9%' : ratio.toFixed(1)+'%';
}

// At a leaf the useful comparison is the rest of its parent, since a
// breakdown of the selected folder alone would always show 100% direct.
export function leafLayout(tree,parent,metric) {
  if(!Number(parent[metric])) return [];
  const split=TAU*Number(tree[metric])/Number(parent[metric]);
  const rest={name:'Rest of '+parent.name,kind:'rest',
    size:String(BigInt(parent.size)-BigInt(tree.size)),files:parent.files-tree.files};
  return [
    {node:tree,start:0,end:split,color:'var(--folder-0)',branch:tree.id},
    {node:rest,start:split,end:TAU,color:'var(--scan-other)',branch:'rest'}
  ].filter(arc=>arc.end>arc.start).map(arc=>({...arc,label:arc.node.name,depth:1,rings:1,parent:parent.id}));
}

// Sizes returned by the scanner already include descendants. Partition only
// the parent's slice, reserving exactly its direct allocation and the tail.
export function inventoryLayout(tree,metric,palette=new Map()) {
  const arcs=[];
  const nodesFor=parent=>{
    const children=[...(parent.children || [])];
    if(parent.other) children.push({...parent.other,name:`Other (${count(parent.other.count)})`,kind:'other'});
    const own={size:parent.own,files:parent.own_files,name:'Direct files',kind:'own'};
    if(BigInt(own[metric])) children.push(own);
    return children.filter(node=>BigInt(node[metric])>0n);
  };
  // Keep the same named sibling recognizable across snapshots. A numeric
  // row ID from one index can belong to a different folder in the other.
  const taken=new Set(), saved=new Map();
  for(const child of tree.children || []) {
    const shade=palette.get(child.name);
    if(!shade || taken.has(shade)) continue;
    taken.add(shade);
    saved.set(child.name,shade);
  }
  function visit(parent,start,end,depth,branch,color,prefix) {
    if(depth>3 || !BigInt(parent[metric]) || (depth>1 && !parent.descendants)) return;
    const children=nodesFor(parent);
    let from=start, cumulative=0n;
    children.forEach((node,index)=>{
      cumulative+=BigInt(node[metric]);
      const to=start+(end-start)*Number(cumulative)/Number(parent[metric]);
      let shade=color;
      if(depth===1 && node.id) {
        let i=index%10;
        while(taken.size<10 && taken.has('var(--folder-'+i+')')) i=(i+1)%10;
        shade=saved.get(node.name) || 'var(--folder-'+i+')';
        palette.set(node.name,shade);
        taken.add(shade);
      }
      if(node.kind==='other') shade='var(--scan-other)';
      if(node.kind==='own' && depth===1) shade='var(--scan-own)';
      const label=prefix+node.name;
      const entry={node,depth,start:from,end:to,parent:parent.id,label,
        branch:depth===1 ? node.id || node.kind : branch,color:shade};
      if(to>from) arcs.push(entry);
      if(node.id) visit(node,from,to,depth+1,entry.branch,shade,label+'/');
      from=to;
    });
  }
  visit(tree,0,TAU,1,null,null,'');
  const rings=arcs.reduce((max,a)=>Math.max(max,a.depth),1);
  return arcs.map(a=>({...a,rings}));
}

function arcLabel(svg,arc,index) {
  const {start,end,node,depth,rings}=arc;
  const [inside,outside]=ringRadii(depth,rings);
  const mid=(start+end)/2;
  const reverse=Math.cos(mid)<0;
  const radius=(inside+outside)/2+(reverse ? 4 : -4);
  const room=Math.floor((radius*Math.min(end-start,3)-16)/7.4);
  if(room<6) return;
  const text=node.name.length>room ? node.name.slice(0,room-1)+'…' : node.name;
  const length=Math.min((end-start)/2,1.5);
  const point=angle=>`${280+radius*Math.sin(angle)} ${280-radius*Math.cos(angle)}`;
  const id='inventory-label-'+index;
  const half=reverse ? -length : length;
  const path=svgNode('path',{id,fill:'none','aria-hidden':'true',
    d:`M${point(mid-half)} A${radius} ${radius} 0 0 ${reverse?0:1} ${point(mid+half)}`});
  const label=svgNode('text',{class:'scan-label','data-depth':depth,'data-kind':node.kind || 'folder','aria-hidden':'true'});
  label.append(svgNode('textPath',{href:'#'+id,startOffset:'50%','text-anchor':'middle'},text));
  svg.append(path,label);
}

function activate(node,action) {
  node.setAttribute('role','button');
  node.setAttribute('tabindex','0');
  node.addEventListener('click',action);
  node.addEventListener('keydown',e=>{
    if(e.key==='Enter' || e.key===' ') {e.preventDefault();action();}
  });
}

// Pool buttons already compare the two totals. Use the center for context:
// concentration at the root, then the selected folder's share of its parent.
export function centerReading(tree,metric,up) {
  if(up) return [tree.name,share(tree[metric],up[metric]),'of parent · ↑ Back'];
  const files=metric==='files';
  if(!BigInt(tree[metric])) return [tree.name,'—',files?'No files recorded':'No space recorded'];
  const note=files ? 'of mapped files' : 'of mapped space';
  // The scan ranks named children first. Direct files and grouped folders
  // stay in the denominator. Avoid a top-three statistic for a three-folder map.
  const children=tree.children || [];
  const top=children.slice(0,tree.other || children.length>3 ? 3 : 1);
  if(!top.length) return tree.other ? ['Grouped folders',share(tree.other[metric],tree[metric]),note] :
    ['Direct files','100%',note];
  const sum=top.reduce((total,node)=>total+BigInt(node[metric]),0n);
  return [top.length===1 ? 'Largest folder' : 'Top '+top.length+' folders',share(sum,tree[metric]),note];
}

export function inventoryChart(data,navigate,palette) {
  const {tree,metric,trail}=data;
  const scope=data.snapshot?.pool==='1'?'Pool 1':'All pools';
  const figure=el('figure',{class:'scan-chart'});
  const svg=svgNode('svg',{viewBox:'20 20 520 520',role:'group',class:'scan-rings',
    'aria-label':`${scope} · ${metric==='files' ? 'Files' : 'Space'} in ${tree.name}. Select a folder to zoom in.`});
  const name=svgNode('text',{x:280,y:256,class:'scan-center-name'});
  const value=svgNode('text',{x:280,y:288,class:'scan-center-value'});
  const hint=svgNode('text',{x:280,y:310,class:'scan-center-note'});
  const up=trail.at(-2);
  const reading=centerReading(tree,metric,up);
  const center=svgNode('g',{class:'scan-center','aria-label':up?'Back to '+up.name+' · '+reading[1]+' of parent':reading.join(' ')});
  center.append(svgNode('circle',{cx:280,cy:280,r:78}),name,value,hint);
  if(up) activate(center,()=>navigate(up.id));
  const caption=el('figcaption',{class:'scan-inspect'});
  const leaf=!tree.descendants && up;
  const base=leaf || tree;
  const arcs=leaf ? leafLayout(tree,up,metric) : inventoryLayout(tree,metric,palette);
  const paths=[];
  const items=new Map();
  function highlight(item,hovered,label) {
    const node=hovered || item?.node || tree;
    const [title,number,note]=item ? [node.name,amount(node,metric),
      share(node[metric],base[metric])+(leaf?' of parent':' of selection')] : reading;
    name.textContent=title.length>17 ? title.slice(0,16)+'…' : title;
    value.textContent=number;
    value.setAttribute('font-size',number.length>9 ? '20' : '24');
    hint.textContent=note;
    paths.forEach(([path,arc])=>{
      path.classList.toggle('is-muted',Boolean(item && arc.branch!==item.branch));
      path.classList.toggle('is-active',item===arc);
    });
    for(const row of figure.closest('.scan-body')?.querySelectorAll('[data-scan-row]') || []) {
      row.classList.toggle('is-linked',!hovered && String(item?.branch)===row.dataset.scanRow);
    }
    if(item) {
      caption.replaceChildren(el('strong',{},label || item.label),
        el('span',{},[metric==='files' ? amount(node,'size') : quantity(node.files,'file'),node.newest,
          node.gaps ? quantity(node.gaps,'gap') : null].filter(Boolean).join(' · ')));
    } else if(leaf) {
      caption.replaceChildren(el('strong',{},'Compared with the rest of '+up.name),
        el('span',{},'Select the center to return to the parent folder.'));
    } else {
      caption.replaceChildren(el('strong',{},tree.descendants ? 'Each ring shows the next folder level.' : 'No readable subfolders.'),
        el('span',{},tree.descendants ? 'Select a slice or folder to explore deeper.' :
          tree.files ? 'Only direct files are shown.' : 'No files were recorded here.'));
    }
  }
  if(!arcs.length) svg.append(svgNode('circle',{cx:280,cy:280,r:168,class:'scan-zero'}));
  arcs.forEach((arc,index)=>{
    const {node,depth,color,branch,parent}=arc;
    const label=`${arc.label} · ${amount(node,'size')} · ${quantity(node.files,'file')} · ${share(node[metric],base[metric])}`;
    const path=svgNode('path',{d:arcPath(arc),class:'scan-slice',fill:color,'data-depth':depth,
      'data-kind':node.kind || 'folder','data-key':node.id || '', 'aria-label':label,role:'img'});
    path.style.setProperty('--slice',color);
    if(depth===1) items.set(branch,arc);
    paths.push([path,arc]);
    path.addEventListener('pointerenter',()=>highlight(arc));
    path.addEventListener('focus',()=>highlight(arc));
    path.addEventListener('blur',()=>highlight());
    if(leaf && node.kind==='rest') activate(path,()=>navigate(up.id));
    else if(leaf) path.setAttribute('tabindex','0');
    else if(node.id) activate(path,()=>navigate(node.id));
    else if(node.kind==='other') activate(path,()=>navigate(parent,node.offset));
    else if(parent!==tree.id) activate(path,()=>navigate(parent));
    svg.append(path);
    arcLabel(svg,arc,index);
  });
  svg.append(center);
  svg.addEventListener('pointerleave',()=>highlight());
  center.addEventListener('pointerenter',()=>highlight());
  figure.append(svg,caption);
  highlight();
  return {figure,items,highlight};
}

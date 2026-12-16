import {bytes, count, disclosure, el, empty, table, sumResource} from './ui.js';

const fields=['running','pending','cpus','gpus','pending_cpus','pending_gpus'];
const blank=()=>Object.fromEntries(fields.map(key=>[key,0]));
const sum=(a,b)=>a==null || b==null ? null : a+b;
const order=(a,b)=>(b.gpus ?? -1)-(a.gpus ?? -1) || (b.cpus ?? -1)-(a.cpus ?? -1) ||
  b.pending-a.pending || a.user.localeCompare(b.user);
const modelLabel=key=>['gpu','unknown'].includes(key) ? 'Unspecified' : key.toUpperCase();

function queueSummary(rows) {
  if(!rows) return null;
  const totals=blank(), users=new Map();
  for(const row of rows) {
    if(!users.has(row.user)) users.set(row.user,{...blank(),user:row.user,models:Object.create(null),partitions:new Set()});
    const user=users.get(row.user);
    for(const p of row.partition.split(',')) user.partitions.add(p);
    for(const key of fields) {
      user[key]=sum(user[key],row[key]);
      totals[key]=sum(totals[key],row[key]);
    }
    for(const [key,n] of Object.entries(row.models)) user.models[key]=(user.models[key] || 0)+n;
  }
  return {...totals,users:[...users.values()].sort(order)};
}

function nodeSummary(nodes) {
  if(!nodes?.length) return null;
  const types=new Map(),states={idle:0,mixed:0,allocated:0,down:0,other:0};
  let total=0n,free=0n,saturated=0;
  for(const node of nodes) {
    const {category,cpu,gpu,memory_total_bytes:configured,memory_free_bytes:reported}=node;
    const state=['drained','maintenance'].includes(category) ? 'down' : category;
    states[Object.hasOwn(states,state) ? state : 'other']++;
    total=sum(total,configured==null ? null : BigInt(configured));
    free=sum(free,reported==null ? null : BigInt(reported));
    if(cpu.total!=null && cpu.allocated===cpu.total) saturated+=gpu.unavailable || 0;
    for(const item of node.gpus) {
      if(!types.has(item.model)) types.set(item.model,[]);
      types.get(item.model).push(item);
    }
  }
  const models=Array.from(types,([model,items])=>({model,...sumResource(items)}))
    .sort((a,b)=>b.total-a.total || a.model.localeCompare(b.model));
  // Free memory is an OS sample. Aggregate first, since Slurm's configured
  // capacity may be slightly smaller than physical RAM on a given host.
  const used=total!=null && free!=null && free<=total ? total-free : null;
  return {nodes:nodes.length,states,saturated,models,memory:{total,used},
    gpu:sumResource(nodes.map(n=>n.gpu)),cpu:sumResource(nodes.map(n=>n.cpu))};
}

export function clusterModel(data,scope='all',defaults=[]) {
  const nodes=data?.nodes, rows=data?.cluster?.rows;
  const partitions=[...new Set([...(nodes || []).flatMap(n=>n.partitions),
    ...(rows || []).flatMap(r=>r.partition.split(','))])].sort();
  function summarize(names) {
    // Select each job and physical node once, even across shared partitions.
    const matches=list=>list.some(p=>names.has(p));
    return {capacity:nodeSummary(nodes?.filter(n=>matches(n.partitions))),
      queue:queueSummary(rows?.filter(r=>matches(r.partition.split(','))))};
  }
  const selected=scope==='all' ? partitions : scope==='default' ? defaults : [scope];
  return {...summarize(new Set(selected)),partitions,selected,
    breakdown:partitions.map(p=>({partition:p,...summarize(new Set([p]))}))};
}

export function allocationParts(users,resource,key) {
  const parts=[];
  let assigned=0;
  for(const row of users || []) {
    const value=key==='gpus' || key==='cpus' ? row[key] : row.models[key];
    if(value>0) {
      parts.push({user:row.user,value});
      assigned+=value;
    }
  }
  // Separate snapshots can disagree. Do not squeeze user shares into a
  // smaller node allocation or distribute an unexplained gap among users.
  const allocated=resource.knownAllocated ?? resource.allocated ?? 0;
  if(assigned>allocated) return {mismatch:true,parts:[],unattributed:allocated};
  return {mismatch:false,parts,unattributed:allocated-assigned};
}

export function selectUsers(users,{sort='gpus',descending=true,search='',filter='all'}={}) {
  const query=search.trim().toLowerCase();
  return users.filter(r=>r.user.toLowerCase().includes(query) &&
    (filter==='all' || (filter==='gpu-users' ? r.gpus>0 : filter==='pending' ? r.pending>0 : r.models[filter]>0)))
    .sort((a,b)=>{
      if(a[sort]==null || b[sort]==null) return Number(a[sort]==null)-Number(b[sort]==null) || order(a,b);
      const diff=sort==='user' ? a.user.localeCompare(b.user) : a[sort]-b[sort];
      return (descending ? -diff : diff) || order(a,b);
    });
}

const state={scope:'all',sort:'gpus',descending:true,search:'',filter:'all',pinned:''};
const palette=['#2969b9','#299680','#9460bc','#ce732d','#b34570','#4c9dbb','#897128','#6066b4','#bb5240','#498348'];
function userColor(index) {
  return palette[index] || `hsl(${Math.round((index*137.508)%360)},${index%2 ? 45 : 60}%,${index%3===0 ? 57 : 42}%)`;
}
const value=(key,n)=>el('strong',{id:'cluster-'+key},count(n));
const fraction=(used,total)=>used==null || total==null ? '—' : count(used)+' / '+count(total);
const memoryText=m=>m?.used==null ? '—' : bytes(m.used)+' / '+bytes(m.total);
const usagePercent=(used,total)=>used!=null && total ? (Number(used)/Number(total)*100).toFixed(1)+'%' : '';

function overview({queue:q,capacity:c}) {
  const metric=(label,main,note)=>el('div',{},el('span',{},label),main,el('small',{},note));
  const waiting=(key,n)=>[value(key,n),' requested'];
  const memory=c?.memory;
  const ratio=usagePercent(memory?.used,memory?.total);
  return el('div',{class:'cluster-overview'},
    metric('GPUs allocated',value('gpus',q?.gpus),waiting('pending-gpus',q?.pending_gpus)),
    metric('CPUs allocated',value('cpus',q?.cpus),waiting('pending-cpus',q?.pending_cpus)),
    metric('Running jobs',value('running',q?.running),[value('pending',q?.pending),' pending']),
    metric('Nodes',value('nodes',c?.nodes),c ?
      `${c.states.idle} idle · ${c.states.mixed} mixed · ${c.states.allocated} full · ${c.states.down+c.states.other} other` : 'Inventory unavailable'),
    metric('Memory in use · est.',el('strong',{},bytes(memory?.used)),ratio ?
      [ratio+' of '+bytes(memory.total),el('span',{class:'cluster-memory'},el('i',{style:{width:ratio}}))] : 'No reading'));
}

function resourceChart(model,colors,inspect) {
  const {queue,capacity}=model;
  if(!capacity) return empty('Node inventory unavailable. Capacity and GPU model bars need a node reading.');
  const labels={unattributed:'Other allocations',unavailable:'Blocked',unknown:'Unknown',candidate:'Free'};
  const usedKeys=new Set();
  let mismatch=false;
  const lines=[['cpus','CPUs',capacity.cpu],['gpus','GPUs',capacity.gpu],
    ...capacity.models.map(r=>[r.model,modelLabel(r.model),r])];
  function line([key,label,r]) {
    const layer=allocationParts(queue?.users,r,key);
    mismatch ||= layer.mismatch;
    const segment=(type,n,title,user)=>n && r.total ? el('span',{
      class:'cluster-piece '+type,style:{width:(n/r.total*100)+'%',...(user ? {backgroundColor:colors.get(user)} : {})},
      title,'data-cluster-user':user,onpointerenter:()=>inspect(user || '')}) : null;
    const segments=layer.parts.map(({user,value})=>segment('assigned',value,user+' · '+count(value)+' '+label,user));
    for(const [type,title] of Object.entries(labels)) {
      const n=type==='unattributed' ? layer.unattributed : r[type];
      if(n) usedKeys.add(type);
      segments.push(segment(type,n,title+' · '+count(n)+' '+label));
    }
    const available=r.total==null ? null : r.candidate;
    const blocked=r.total==null ? null : r.unavailable;
    return el('tr',{},el('th',{scope:'row'},label),
      el('td',{},el('div',{class:'cluster-track','aria-hidden':'true'},segments)),
      el('td',{},fraction(r.allocated,r.total)),
      el('td',{class:'cluster-percent'},usagePercent(r.allocated,r.total) || '—'),el('td',{},count(blocked)),
      el('td',{},el('strong',{},count(available))));
  }
  const rendered=lines.map(line);
  return el('div',{class:'cluster-capacity'},
    el('div',{class:'cluster-toolbar'},el('h3',{},'Node capacity'),
      el('span',{class:'source-stamp','data-queue-check':'nodes'})),
    el('table',{'aria-label':'CPU and GPU capacity by model'},
      el('thead',{},el('tr',{},el('th',{colSpan:2},'Resource'),el('th',{},'Used / total'),
        el('th',{class:'cluster-percent'},'Used %'),el('th',{},'Blocked'),el('th',{},'Free'))),
      el('tbody',{onpointerleave:()=>inspect('')},rendered)),
    el('div',{class:'cluster-key'},el('span',{},el('i',{class:'assigned'}),'By user'),
      [...usedKeys].map(key=>el('span',{},el('i',{class:key}),labels[key]))),
    el('div',{id:'cluster-detail'}),
    el('p',{class:'help'},capacity.saturated ? count(capacity.saturated)+
      (capacity.saturated===1 ? ' GPU is' : ' GPUs are')+' blocked on nodes with no CPUs free. ' : '',
      'Blocked counts include node state and memory limits.'),
    mismatch ? el('p',{class:'warning-text help'},'Queue counts exceed a node reading. Affected bars show node totals only.') : null,
    usedKeys.has('unattributed') ? el('p',{class:'help'},'Other allocations can come from shared nodes, an unknown GPU model or different check times.') : null);
}

function partitions(model) {
  if(!model.breakdown.length) return null;
  const rows=model.breakdown.map(({partition,queue:q,capacity:c})=>[
    partition,count(c?.nodes), c ? [c.states.idle,c.states.mixed,c.states.allocated,c.states.down,c.states.other].join(' / ') : '—',
    fraction(c?.cpu.allocated,c?.cpu.total),memoryText(c?.memory),
    fraction(c?.gpu.allocated,c?.gpu.total),count(c?.gpu.unavailable),count(c?.gpu.candidate),
    count(q?.running),count(q?.pending),count(q?.pending_gpus)]);
  return disclosure('cluster-breakdown','All partitions · '+model.partitions.length,
    table(['Partition','Nodes','Idle / mixed / full / down / other','CPUs used / total','Memory used / total',
      'GPUs used / total','Blocked GPUs','Free GPUs','Running','Pending','GPUs requested'],rows,'Cluster capacity and queue by partition'),
    el('p',{class:'help'},'Capacity includes all work on each partition’s nodes. Queue counts follow job partitions. ',
      'Shared nodes and jobs targeting multiple partitions can appear in several rows. Combined totals count each once. ',
      'Down includes drained and maintenance nodes. Other includes reserved and planned nodes. Memory use is configured RAM minus OS-reported free memory.'));
}

function gpuList(row) {
  return Object.entries(row.models).map(([key,n])=>count(n)+' × '+modelLabel(key)).join(', ');
}

function userList(status,queue,colors,inspect) {
  if(!queue) return empty(status.sections.compute.refreshing ? 'Checking the cluster queue…' :
    'Cluster queue unavailable. See collection details for the latest check.');
  if(!queue.users.length) return empty('No running or pending jobs in this selection.');
  const members=new Set(status.sections.compute.data.lab?.members?.map(m=>m.name));
  const region=el('div',{id:'cluster-users',class:'table-scroll',tabindex:0,role:'region','aria-label':'Cluster allocations by username'});
  const total=el('h3',{id:'cluster-user-count'});
  const types=[...new Set(queue.users.flatMap(r=>Object.keys(r.models)))].sort();
  const choices=[['all','All users'],['gpu-users','GPU users'],['pending','With pending jobs'],...types.map(k=>[k,modelLabel(k)])];
  if(!choices.some(([key])=>key===state.filter)) state.filter='all';
  const filter=el('select',{id:'cluster-filter','aria-label':'Filter users by jobs or GPU model',
    onchange:e=>{state.filter=e.target.value;draw();}},
    choices.map(([key,label])=>el('option',{value:key,selected:state.filter===key},label)));
  const search=el('input',{id:'cluster-search',type:'search','aria-label':'Search cluster usernames',
    placeholder:'Find a user',value:state.search,autocomplete:'off',oninput:e=>{state.search=e.target.value;draw();}});
  function header(key,label) {
    const sorted=state.sort===key;
    return el('th',{scope:'col','aria-sort':sorted ? state.descending ? 'descending' : 'ascending' : undefined},
      el('button',{id:'cluster-sort-'+key,type:'button',onclick:()=>{
        state.descending=sorted ? !state.descending : key!=='user';
        state.sort=key;
        draw();
      }},label,sorted ? el('span',{'aria-hidden':'true'},state.descending ? ' ↓' : ' ↑') : null));
  }
  const peak=key=>Math.max(1,...queue.users.map(r=>r[key] || 0));
  const gpuMax=peak('gpus'),cpuMax=peak('cpus');
  const amount=(n,max,kind)=>el('td',{class:'cluster-amount'},
    n>0 ? el('i',{class:kind,style:{width:(n*100/max)+'%'},'aria-hidden':'true'}) : null,
    el('span',{},count(n)));
  function row(r) {
    const label=r.user===status.account ? 'You' : r.user===status.service_account ? 'Service' : members.has(r.user) ? 'Lab' : '';
    const button=el('button',{type:'button',id:'cluster-user-'+r.user,'aria-pressed':String(r.user===state.pinned),
      title:'Highlight allocations · '+[...r.partitions].join(', '),onclick:()=>{
        state.pinned=state.pinned===r.user ? '' : r.user;
        inspect('');
      }},el('i',{style:{backgroundColor:colors.get(r.user)},'aria-hidden':'true'}),r.user,
      label ? el('small',{},' '+label) : null);
    return el('tr',{'data-cluster-user':r.user,onpointerenter:()=>inspect(r.user)},
      el('td',{},button),amount(r.gpus,gpuMax,'gpu'),amount(r.cpus,cpuMax,'cpu'),
      el('td',{class:'cluster-models'},gpuList(r) || '—'),el('td',{},count(r.running)),el('td',{},count(r.pending)),
      el('td',{},count(r.pending_gpus)),el('td',{},count(r.pending_cpus)));
  }
  function draw() {
    const focus=document.activeElement?.id;
    const users=selectUsers(queue.users,state);
    total.textContent=(users.length===queue.users.length ? count(users.length) :
      count(users.length)+' of '+count(queue.users.length))+(queue.users.length===1 ? ' user' : ' users');
    region.replaceChildren(el('table',{'aria-label':'Queue by user'},el('thead',{},el('tr',{},
      header('user','User'),header('gpus','GPUs'),header('cpus','CPUs'),el('th',{scope:'col'},'GPU models'),
      header('running','Running'),header('pending','Pending'),header('pending_gpus','GPU req.'),header('pending_cpus','CPU req.'))),
      el('tbody',{onpointerleave:()=>inspect('')},users.map(row))));
    if(!users.length) region.append(empty('No matching users. Try another username or filter.'));
    region.scrollTop=0;
    if(focus?.startsWith('cluster-sort-')) document.getElementById(focus)?.focus({preventScroll:true});
    inspect('');
  }
  draw();
  return el('div',{class:'cluster-ranking'},el('div',{class:'cluster-toolbar'},total,el('div',{},search,filter)),region,
    el('p',{class:'help'},'Select a column to sort. Requested GPUs and CPUs belong to pending jobs. ',
      'User filters affect this list only.',el('span',{class:'cluster-scroll-hint'},' Scroll across for queue details.')));
}

export function renderCluster(status,refreshStamps) {
  const panel=document.getElementById('cluster-panel');
  const data=status.sections.compute.data;
  const defaults=status.default_partitions;
  let model=clusterModel(data,state.scope,defaults);
  if(!['all','default'].includes(state.scope) && !model.partitions.includes(state.scope)) {
    state.scope='all';
    model=clusterModel(data,state.scope,defaults);
  }
  const users=model.queue?.users || [];
  const colors=new Map(users.map((r,i)=>[r.user,userColor(i)]));
  if(!colors.has(state.pinned)) state.pinned='';
  const inspect=name=>{
    const label=panel.querySelector('#cluster-detail');
    if(!label) return;
    const user=users.find(r=>r.user===(name || state.pinned));
    label.textContent=user ? [user.user,count(user.cpus)+' CPUs',gpuList(user) || count(user.gpus)+' GPUs',
      [...user.partitions].join(', ')].join(' · ') : 'Hover over a bar or select a username to highlight allocations.';
    panel.classList.toggle('inspecting',Boolean(user));
    for(const node of panel.querySelectorAll('[data-cluster-user]')) {
      node.classList.toggle('matched',node.dataset.clusterUser===user?.user);
      if(node.tagName==='TR') node.querySelector('button').setAttribute('aria-pressed',String(node.dataset.clusterUser===state.pinned));
    }
  };
  const scopes=[['all','All partitions'],['default',defaults.join(' + ')],...model.partitions.map(p=>[p,p])];
  const selector=el('select',{id:'cluster-partition','aria-label':'Cluster usage partition',onchange:event=>{
    state.scope=event.target.value;
    renderCluster(status,refreshStamps);
    refreshStamps();
    document.getElementById('cluster-partition').focus({preventScroll:true});
  }},scopes.map(([key,label])=>el('option',{value:key,selected:state.scope===key},label)));
  const opened=panel.querySelector('#cluster-breakdown')?.open;
  const heading=el('div',{class:'panel-heading'},
    el('div',{},el('p',{class:'eyebrow'},'FRCE · LIVE QUEUE'),el('h2',{id:'cluster-title'},'Cluster usage by user')),
    el('div',{class:'cluster-controls'},selector,el('span',{id:'cluster-stamp',class:'source-stamp','data-queue-check':'cluster_users'})));
  panel.replaceChildren(heading,overview(model),
    el('div',{class:'panel-content'},
      el('div',{class:'cluster-columns'},resourceChart(model,colors,inspect),userList(status,model.queue,colors,inspect)),
      el('p',{class:'help cluster-explanation'},
        'Running allocations across all users, including all service account jobs. Pending arrays can share a queue record. ',
        data?.cluster?.other_records ? count(data.cluster.other_records)+' other job states excluded cluster-wide. ' : '',
        'Each node is counted once. Changing the partition here leaves lab jobs and availability filters unchanged.'),
      partitions(model)));
  if(opened && panel.querySelector('#cluster-breakdown')) panel.querySelector('#cluster-breakdown').open=true;
  inspect('');
}

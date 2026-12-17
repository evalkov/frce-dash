import {el, count, bytes, sumResource, badge, empty, muted, resourceBar, table, disclosure, observedTime} from './ui.js';
import {frceHardware, hardwareDetails} from './availability.js';
import {partitionLimits} from './fit.js';

export function computeSummary(snapshot, view) {
  const data = snapshot.sections.compute.data;
  if (!data?.nodes) return null;
  const nodes = data.nodes.filter(n => n.partitions.some(p => view.partitions.has(p)));
  return {nodes, cpu: sumResource(nodes.map(n => n.cpu)), gpu: sumResource(nodes.map(n => n.gpu)),
    cpuMaintenance: nodes.filter(n => n.gpu_capable === false && n.category === 'maintenance').length,
    unknownMaintenance: nodes.filter(n => n.gpu_capable == null && n.category === 'maintenance').length,
    gpuMaintenance: nodes.filter(n => n.gpu_capable && n.category === 'maintenance').length};
}

export function modelAvailability(nodes, model) {
  const cards=nodes.flatMap(n=>n.gpus.filter(item=>item.model===model).map(item=>({...item,node:n.name})));
  const available=cards.filter(item=>item.candidate>0).sort((a,b)=>b.candidate-a.candidate || a.node.localeCompare(b.node));
  return {...sumResource(cards), availableNodes:available.length, peak:available[0]?.candidate ?? 0,
    peakNode:available[0]?.node ?? null};
}

function available(value) {
  return el('strong',{class:value ? 'available-count' : 'subtle'},count(value));
}

function fitChoice(kind,value) {
  const model=kind==='model', label=model ? value.toUpperCase() : value;
  const style=model ? 'model-name' : 'mono';
  if(model && ['gpu','unknown','any'].includes(value)) return el('strong',{class:style},label);
  const action=model ? `Check job fit with ${label} GPUs` : `Check CPU-only fit on ${label}`;
  return el('button',{type:'button',class:'capacity-choice '+style,id:'capacity-'+kind+'-'+value,'data-fit-kind':kind,value,
    'aria-label':action,title:action,'aria-controls':'planner-fit'},label);
}

function breakdown(resource,label) {
  return el('div',{class:'allocation-cell'},
    el('span',{},`${count(resource.allocated)} / ${count(resource.total)}`),
    resourceBar(resource,label),
    resource.unknown ? el('small',{class:'block'},`${count(resource.unknown)} unknown`) : null);
}

function nodeInventory(nodes,model) {
  const rows=nodes.map(n=>({n,gpu:model==='all' ? n.gpu : n.gpus.find(g=>g.model===model)}))
    .filter(row=>row.gpu)
    .sort((a,b)=>b.gpu.candidate-a.gpu.candidate || b.n.cpu.candidate-a.n.cpu.candidate || a.n.name.localeCompare(b.n.name))
    .map(({n,gpu})=>{
      const free=n.memory_total_bytes!=null && n.memory_allocated_bytes!=null ?
        BigInt(n.memory_total_bytes)-BigInt(n.memory_allocated_bytes) : null;
      const types=n.gpus.filter(item=>model==='all' || item.model===model).map(item=>item.model.toUpperCase());
      return [el('strong',{class:'mono'},n.name),n.partitions.join(', '),
        el('div',{},badge(n.category,stateTone(n.category)),el('small',{class:'block'},n.state.join(' + '))),
        types.join(', ') || '—',gpu.total ? available(gpu.candidate) : '—',available(n.cpu.candidate),
        free!=null && free>=0n ? bytes(free) : '—',
        `${count(n.cpu.allocated)} / ${count(n.cpu.total)}`,
        gpu.total ? `${count(gpu.allocated)} / ${count(gpu.total)}` : '—',
        el('span',{class:'reason'},n.reason || n.diagnostics.join(' · ') || '—')];
    });
  return disclosure('node-inventory',`Node inventory · ${rows.length} nodes`,
    muted('Sorted by available GPUs, then CPUs. The model filter applies to GPU counts. Memory shows unallocated scheduler capacity.'),
    table(['Node','Partitions','State','Model','Free GPUs','Free CPUs','Free memory','CPUs alloc/total','GPUs alloc/total','Reason'],rows,'Detailed node inventory'));
}

function policyViews(snapshot,limits) {
  const {qos,combined,models,fresh,observed}=limits;
  const partitions=snapshot.sections.policy?.data?.partitions || [];
  const caps=models.map(({model,ceiling})=>el('span',{},model.toUpperCase(),' ',el('strong',{},count(ceiling))));
  const stamp=observed ? el('span',{class:fresh ? 'help' : 'help warning-text'},
    fresh ? 'Checked ' : 'Cached ',observedTime(observed)) : null;
  const note=el('div',{class:'compute-policy-note'},
    el('div',{class:'policy-heading'},el('h3',{},'GPU partition · Slurm QoS'),stamp),
    fresh && qos ? [
      el('p',{id:'gpu-combined'},combined==null ? 'Combined GPU cap unreported' :
        [el('strong',{},count(combined),' GPUs per user'),' across all models']),
      caps.length ? el('div',{class:'gpu-ceilings'},el('span',{class:'help'},'Per-model ceilings'),caps) : null
    ] : el('p',{class:'help warning-text',id:'policy-freshness'},
      'Personal partition eligibility is unverified. Current GPU limits are unavailable.'),
    el('p',{class:'help'},'Per-user limits come from Slurm. Running jobs count toward the same limits.'));
  const detail=disclosure('compute-policy','Slurm limits & partition access',
    el('p',{class:fresh ? 'help' : 'help warning-text'},!fresh ? 'Policy unavailable or cached. ' : '',
      'The lower of the model and combined caps applies to a model-specific request. These ceilings assume no other GPUs in use. Other account and job rules can reduce them.'),
    qos ? table(['GPU partition QoS','Combined cap / user','Model cap / user','Ceiling / user'],
      [['All models',count(combined),'—',count(combined)],...models.map(({model,limit,ceiling})=>
        [model.toUpperCase(),count(combined),count(limit),el('strong',{},count(ceiling))])],
      'Reported GPU partition QoS limits') : muted('No verified GPU partition QoS limits.'),
    table(['Partition','State','Visible account ACL','Partition QoS'],partitions.map(p=>[p.name,p.state?.join(' + ') || 'unknown',
      fresh ? p.access : 'unverified',p.qos || 'not reported']),'Reported partition access policy'));
  return {note,detail};
}

export function renderCompute(snapshot,view,onChange,online=true) {
  const section = snapshot.sections.compute;
  const summary = computeSummary(snapshot, view);
  const limits=partitionLimits(snapshot,'gpu',online);
  const {note,detail}=policyViews(snapshot,limits);
  const hardware=hardwareDetails(section,online);
  if (!summary) return {filters:[],content:el('div',{},empty(section.refreshing ? 'Checking Slurm…' :
    'No Slurm reading available. See collection details for the connection status.'),note),details:[hardware,detail]};
  const allNodes = section.data.nodes;
  const states = summary.nodes.reduce((counts,node) => ({...counts,[node.category]:(counts[node.category] || 0)+1}), {});
  const stateCounts = el('div', {class:'state-counts', 'aria-label':'Selected unique node states'},
    el('span', {class:'help'}, `${summary.nodes.length} unique nodes`),
    Object.entries(states).sort((a,b)=>stateRank(a[0])-stateRank(b[0])).map(([state,total]) => badge(`${total} ${state}`,stateTone(state))));
  const policy = snapshot.sections.policy;
  const partitionNames = [...new Set(allNodes.flatMap(n => n.partitions))].sort();
  const filter = disclosure('partition-picker', `Partitions · ${[...view.partitions].join(' + ') || 'none selected'}`,
    el('div', {class: 'partition-options'}, partitionNames.map(name => {
      const access = limits.fresh ? policy.data?.partitions?.find(p => p.name === name)?.access : 'unverified';
      return el('label', {class: 'partition-option'}, el('input', {id: `partition-${name}`, type: 'checkbox', checked: view.partitions.has(name),
        onchange: event => { event.target.checked ? view.partitions.add(name) : view.partitions.delete(name); onChange(); }}),
        name, access === 'restricted' || access === 'unverified' ? badge(access, 'warning') : null);
    })));
  const partitionRows = [...view.partitions].map(name => {
    const nodes = summary.nodes.filter(n => n.partitions.includes(name));
    const cpu = sumResource(nodes.map(n => n.cpu));
    const partitionPolicy = policy.data?.partitions?.find(p => p.name === name);
    const access = limits.fresh ? partitionPolicy?.access || 'unverified' : 'unverified';
    const maint = nodes.filter(n => n.category === 'maintenance').length;
    return [fitChoice('partition',name), count(nodes.length), available(cpu.candidate),
      breakdown(cpu, `${name} CPUs`),count(cpu.unavailable),
      el('div', {class: 'cell-tags'}, maint ? badge(`${maint} maint.`, 'warning') : '—',
        access !== 'visible ACL permits' ? badge(access, 'warning') : null,
        partitionPolicy?.state?.length && !partitionPolicy.state.includes('UP') ? badge(partitionPolicy.state.join(' + '), 'warning') : null)];
  });
  const models = [...new Set(summary.nodes.flatMap(n => n.gpus.map(g => g.model)))];
  if (view.model !== 'all' && !models.includes(view.model)) view.model='all';
  const order = [...frceHardware.keys()];
  models.sort((a,b) => (order.includes(a) ? order.indexOf(a) : 100) - (order.includes(b) ? order.indexOf(b) : 100) || a.localeCompare(b));
  const gpuRows = models.filter(model => view.model === 'all' || model === view.model).map(model => {
    const affected = summary.nodes.filter(n => n.gpus.some(g => g.model === model));
    const maintained = affected.filter(n => n.category === 'maintenance').length;
    const data = modelAvailability(affected,model);
    return [el('div', {},fitChoice('model',model),
      frceHardware.has(model) ? el('small',{class:'block gpu-vram',title:'VRAM per GPU from the FRCE hardware guide'},
        frceHardware.get(model).vram+' GB VRAM') : null),
      available(data.candidate),el('span',{},count(data.peak),
        data.peakNode ? el('small',{class:'peak-node mono'},data.peakNode) : null),`${data.availableNodes} / ${affected.length}`,
      breakdown(data,model),el('div',{},el('span',{},count(data.unavailable)),
        maintained ? el('small',{class:'block',title:'Nodes in maintenance'},`${maintained} maint.`) : null)];
  });
  const selector=el('label',{class:'select-label'},'Show ',
    el('select',{id:'gpu-model','aria-label':'GPU model table filter',onchange:event=>{view.model=event.target.value;onChange();}},
      el('option',{value:'all',selected:view.model==='all'},'All models'),models.map(m=>el('option',{value:m,selected:view.model===m},m.toUpperCase()))));
  const cpus=el('div',{class:'resource-column cpu-column'},
    el('div',{class:'subheading'},el('h3',{},'CPUs by partition'),el('span',{class:'help'},'Logical CPUs')),
    partitionRows.length ? table(['Partition','Nodes','Free','Allocated / total','Blocked','Status'],partitionRows,'CPU allocation by partition') :
      muted('Select a partition to check capacity.'),
    note);
  const gpus=el('div',{class:'resource-column gpu-column'},
    el('div',{class:'subheading'},el('h3',{},'GPUs by model'),selector),
    gpuRows.length ? table(['Model','Free','Max on one node','Nodes with free GPUs','Allocated / total','Blocked'],gpuRows,'GPU allocations by model') :
      muted('No GPU models in this selection.'));
  return {filters:[filter,stateCounts],content:el('div',{class:'availability-grid'},gpus,cpus),
    details:[muted('Partitions can overlap. Totals count each node once. Free counts exclude blocked and unknown resources.'),
      nodeInventory(summary.nodes,view.model),hardware,detail]};
}

function stateRank(state) { return ['maintenance','down','drained','unavailable','reserved','unknown','mixed','allocated','idle'].indexOf(state); }
function stateTone(state) { return state === 'down' ? 'critical' : ['maintenance','drained','reserved','unavailable'].includes(state) ? 'warning' : 'neutral'; }

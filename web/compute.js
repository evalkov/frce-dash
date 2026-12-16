import {el, count, bytes, sumResource, badge, empty, muted, resourceBar, table, disclosure, fresh, observedTime} from './ui.js';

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

export function renderCompute(snapshot, view, onChange) {
  const section = snapshot.sections.compute;
  const summary = computeSummary(snapshot, view);
  if (!summary) return empty(section.refreshing ? 'Checking Slurm…' : 'No Slurm reading available. See collection details for the connection status.');
  const allNodes = section.data.nodes;
  const states = summary.nodes.reduce((counts,node) => ({...counts,[node.category]:(counts[node.category] || 0)+1}), {});
  const stateCounts = el('div', {class:'state-counts', 'aria-label':'Selected unique node states'},
    el('span', {class:'help'}, `${summary.nodes.length} unique nodes`),
    Object.entries(states).sort((a,b)=>stateRank(a[0])-stateRank(b[0])).map(([state,total]) => badge(`${total} ${state}`,stateTone(state))));
  const policy = snapshot.sections.policy;
  const partitionNames = [...new Set(allNodes.flatMap(n => n.partitions))].sort();
  const filter = disclosure('partition-picker', `Partitions · ${[...view.partitions].join(' + ') || 'none selected'}`,
    el('div', {class: 'partition-options'}, partitionNames.map(name => {
      const access = fresh(policy) ? policy.data?.partitions.find(p => p.name === name)?.access : 'unverified';
      return el('label', {class: 'partition-option'}, el('input', {id: `partition-${name}`, type: 'checkbox', checked: view.partitions.has(name),
        onchange: event => { event.target.checked ? view.partitions.add(name) : view.partitions.delete(name); onChange(); }}),
        name, access === 'restricted' || access === 'unverified' ? badge(access, 'warning') : null);
    })));
  const partitionRows = [...view.partitions].map(name => {
    const nodes = summary.nodes.filter(n => n.partitions.includes(name));
    const cpu = sumResource(nodes.map(n => n.cpu));
    const partitionPolicy = policy.data?.partitions.find(p => p.name === name);
    const access = fresh(policy) ? partitionPolicy?.access || 'unverified' : 'unverified';
    const maint = nodes.filter(n => n.category === 'maintenance').length;
    return [el('strong', {class: 'mono'}, name), count(nodes.length), available(cpu.candidate),
      breakdown(cpu, `${name} CPUs`),count(cpu.unavailable),
      el('div', {class: 'cell-tags'}, maint ? badge(`${maint} maint.`, 'warning') : '—',
        access !== 'visible ACL permits' ? badge(access, 'warning') : null,
        partitionPolicy?.state?.length && !partitionPolicy.state.includes('UP') ? badge(partitionPolicy.state.join(' + '), 'warning') : null)];
  });
  const models = [...new Set(summary.nodes.flatMap(n => n.gpus.map(g => g.model)))];
  if (view.model !== 'all' && !models.includes(view.model)) view.model='all';
  const order = ['h200', 'a100', 'l40s', 'v100', 'p100'];
  models.sort((a,b) => (order.includes(a) ? order.indexOf(a) : 100) - (order.includes(b) ? order.indexOf(b) : 100) || a.localeCompare(b));
  const gpuRows = models.filter(model => view.model === 'all' || model === view.model).map(model => {
    const affected = summary.nodes.filter(n => n.gpus.some(g => g.model === model));
    const maintained = affected.filter(n => n.category === 'maintenance').length;
    const data = modelAvailability(affected,model);
    return [el('div', {}, el('strong', {class: 'model-name'}, model.toUpperCase()),
      maintained ? el('small',{class:'block'},`${maintained} maint.`) : null),
      available(data.candidate),el('span',{},count(data.peak),
        data.peakNode ? el('small',{class:'peak-node mono'},data.peakNode) : null),`${data.availableNodes} / ${affected.length}`,
      breakdown(data,model),count(data.unavailable)];
  });
  const gpuPartition = policy.data?.partitions.find(p => p.name === 'gpu');
  const qos = gpuPartition && policy.data.qos[gpuPartition.qos];
  const policyDetail = disclosure('compute-policy', 'Reported policy limits & access scope',
    qos ? table(['GPU partition QoS','Reported cap / user'], [['All GPU models combined', count(qos.gpu_limit)], ...Object.entries(qos.gpu_types).map(([model,limit]) => [model.toUpperCase(),count(limit)])], 'Reported GPU partition QoS limits') : muted('No verified GPU partition QoS limits.'),
    muted('The overall GPU cap applies across every model at once. Model caps are not separate entitlements. Association, account, job QoS, reservations and scheduling constraints may further restrict a job.'),
    table(['Partition','State','Visible account ACL','Partition QoS'], (policy.data?.partitions || []).map(p => [p.name,p.state.join(' + ') || 'unknown',fresh(policy) ? p.access : `${p.access} (cached)`,p.qos || 'not reported']), 'Reported partition access policy'));
  const selector=el('label',{class:'select-label'},'Model ',
    el('select',{id:'gpu-model','aria-label':'GPU model table filter',onchange:event=>{view.model=event.target.value;onChange();}},
      el('option',{value:'all',selected:view.model==='all'},'All models'),models.map(m=>el('option',{value:m,selected:view.model===m},m.toUpperCase()))));
  const cpus=el('div',{class:'resource-column'},
    el('div',{class:'subheading'},el('h3',{},'CPUs by partition'),el('span',{class:'help'},'Logical CPUs')),
    partitionRows.length ? table(['Partition','Nodes','Free','Allocated / total','Blocked','Status'],partitionRows,'CPU allocation by partition') :
      muted('Select a partition to check capacity.'),
    muted('Totals count each node once. Partition rows can overlap.'),
    el('div',{class:'compute-policy-note'},
      el('h3',{},'GPU partition limits'),
      qos ? el('p',{class:'help'},el('strong',{},count(qos.gpu_limit),' GPUs per user'),
        ' across all models · observed ',observedTime(policy.last_success_at)) : muted('Personal policy limits have not been verified.'),
      el('p',{id:'policy-freshness',class:'warning-text help'},!fresh(policy) ? 'Personal partition eligibility is unverified because policy data is incomplete or stale.' : '')));
  const gpus=el('div',{class:'resource-column'},
    el('div',{class:'subheading'},el('h3',{},'GPUs by model'),selector),
    gpuRows.length ? table(['Model','Free','Max on one node','Nodes with free GPUs','Allocated / total','Blocked'],gpuRows,'GPU allocations by model') :
      muted('No GPU models in this selection.'));
  return el('div',{},
    el('div',{class:'availability-filters'},filter,stateCounts),
    el('div',{class:'availability-grid'},gpus,cpus),
    el('div',{class:'legend'},Object.entries({allocated:'Allocated',candidate:'Free',unavailable:'Blocked',unknown:'Unknown'}).map(([key,label])=>
      el('span',{},el('i',{class:`legend-dot ${key}`,'aria-hidden':'true'}),label))),
    muted('Free counts exclude known node, CPU and memory blockers. Access rules, reservations and job requirements can still delay a start.'),
    nodeInventory(summary.nodes,view.model),policyDetail);
}

function stateRank(state) { return ['maintenance','down','drained','unavailable','reserved','unknown','mixed','allocated','idle'].indexOf(state); }
function stateTone(state) { return state === 'down' ? 'critical' : ['maintenance','drained','reserved','unavailable'].includes(state) ? 'warning' : 'neutral'; }

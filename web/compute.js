import {el, count, sumResource, badge, empty, muted, resourceBar, table, disclosure, fresh, observedTime} from './ui.js';

export function computeSummary(snapshot, view) {
  const data = snapshot.sections.compute.data;
  if (!data?.nodes) return null;
  const nodes = data.nodes.filter(n => n.partitions.some(p => view.partitions.has(p)));
  return {nodes, cpu: sumResource(nodes.map(n => n.cpu)), gpu: sumResource(nodes.map(n => n.gpu)),
    cpuMaintenance: nodes.filter(n => n.gpu_capable === false && n.category === 'maintenance').length,
    unknownMaintenance: nodes.filter(n => n.gpu_capable == null && n.category === 'maintenance').length,
    gpuMaintenance: nodes.filter(n => n.gpu_capable && n.category === 'maintenance').length};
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
    return [el('span', {class: 'mono'}, name), count(nodes.length),
      el('div', {class: 'allocation-cell'}, el('span', {}, `${count(cpu.allocated)} / ${count(cpu.total)}`), resourceBar(cpu, `${name} CPUs`)),
      el('span', {class: 'numeric'}, count(cpu.candidate)),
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
    const data = sumResource(summary.nodes.flatMap(n => n.gpus.filter(g => g.model === model)));
    return [el('div', {}, el('strong', {class: 'model-name'}, model.toUpperCase()), el('small', {class:'block'}, `${affected.length} nodes${maintained ? ` · ${maintained} maint.` : ''}`)),
      el('div', {class: 'allocation-cell'}, el('span', {}, `${count(data.allocated)} / ${count(data.total)}`), resourceBar(data, model)),
      el('span', {class: 'numeric'}, count(data.candidate)),
      el('span', {class: data.unavailable ? 'warning-text numeric' : 'numeric'}, count(data.unavailable)),
      data.unknown ? badge(`${count(data.unknown)} unknown`) : null];
  });
  const own = section.data.own;
  const gpuPartition = policy.data?.partitions.find(p => p.name === 'gpu');
  const qos = gpuPartition && policy.data.qos[gpuPartition.qos];
  const ownPanel = el('div', {class: 'own-allocation'},
    el('div', {}, el('h3', {}, 'Your allocations'), el('p', {class: 'help'}, 'All partitions · allocated resources')),
    el('div', {class: 'own-values'}, el('span', {}, el('strong', {}, count(own?.cpus)), ' CPUs'), el('span', {}, el('strong', {}, count(own?.gpus)), ' GPUs')),
    el('p', {class: 'help wide'}, own ? [`${count(own.running_records)} active job records · ${count(own.pending_records)} pending records · observed `, observedTime(section.data.checks?.jobs?.last_success_at)] : 'Personal allocation could not be checked.'),
    el('p', {class: 'help wide'}, qos ? [`Reported GPU partition QoS: ${count(qos.gpu_limit)} GPUs/user overall · observed `, observedTime(policy.last_success_at), '. Other job and account limits may apply.'] : 'Personal policy limits have not been verified.'));
  const policyDetail = disclosure('compute-policy', 'Reported policy limits & access scope',
    qos ? table(['GPU partition QoS','Reported cap / user'], [['All GPU models combined', count(qos.gpu_limit)], ...Object.entries(qos.gpu_types).map(([model,limit]) => [model.toUpperCase(),count(limit)])], 'Reported GPU partition QoS limits') : muted('No verified GPU partition QoS limits.'),
    muted('The overall GPU cap applies across every model at once. Model caps are not separate entitlements. Association, account, job QoS, reservations and scheduling constraints may further restrict a job.'),
    table(['Partition','State','Visible account ACL','Partition QoS'], (policy.data?.partitions || []).map(p => [p.name,p.state.join(' + ') || 'unknown',fresh(policy) ? p.access : `${p.access} (cached)`,p.qos || 'not reported']), 'Reported partition access policy'));
  const nodeRows = [...summary.nodes].filter(n => view.model === 'all' || n.gpus.some(g => g.model === view.model))
    .sort((a,b) => stateRank(a.category) - stateRank(b.category) || a.name.localeCompare(b.name))
    .map(n => [el('span', {class: 'mono'}, n.name), n.partitions.join(', '),
      el('div', {}, badge(n.category, stateTone(n.category)), el('small', {class: 'block'}, n.state.join(' + '))),
      `${count(n.cpu.allocated)} / ${count(n.cpu.total)}`,
      n.gpu.total ? `${count(n.gpu.allocated)} / ${count(n.gpu.total)}` : '—',
      el('span', {class: 'reason'}, n.reason || n.diagnostics.join('; ') || '—')]);
  return el('div', {}, filter, stateCounts,
    el('div', {class: 'subheading'}, el('h3', {}, 'Slurm CPUs'), el('span', {class: 'help'}, 'Logical CPUs · allocation / total')),
    table(['Partition', 'Nodes', 'Allocated', 'Candidate', 'Status'], partitionRows, 'CPU allocation by partition'),
    el('div', {class: 'subheading'}, el('h3', {}, 'GPUs by model'), el('label', {class: 'select-label'}, 'Show ',
      el('select', {id: 'gpu-model', 'aria-label': 'GPU model table filter', onchange: event => {view.model=event.target.value; onChange();}},
        el('option', {value:'all', selected:view.model==='all'}, 'All models'), models.map(m => el('option', {value:m,selected:view.model===m}, m.toUpperCase()))))),
    gpuRows.length ? table(['Model', 'Allocated', 'Candidate', 'Unavailable', ''], gpuRows, 'GPU allocations by model') : muted('No GPU models in this selection.'),
    el('div', {class: 'legend'}, ['allocated','candidate','unavailable','unknown'].map(key => el('span', {}, el('i', {class:`legend-dot ${key}`, 'aria-hidden':'true'}), key === 'candidate' ? 'Candidate unused' : key[0].toUpperCase()+key.slice(1)))),
    muted('Candidate capacity excludes known node, CPU and memory blockers. Partition state, access and policy limits still apply; this does not predict when a job will start.'),
    el('p', {id:'policy-freshness',class:'warning-text help'}, !fresh(policy) ? 'Personal partition eligibility is unverified because policy data is incomplete or stale.' : ''),
    ownPanel, policyDetail,
    disclosure('node-inventory', `Node inventory · ${nodeRows.length} nodes`,
      muted('Totals count unique nodes; partition rows can overlap. The GPU model filter also filters this inventory.'),
      table(['Node','Partitions','State','CPUs alloc/total','GPUs alloc/total','Reason'], nodeRows, 'Detailed node inventory')));
}

function stateRank(state) { return ['maintenance','down','drained','unavailable','reserved','unknown','mixed','allocated','idle'].indexOf(state); }
function stateTone(state) { return state === 'down' ? 'critical' : ['maintenance','drained','reserved','unavailable'].includes(state) ? 'warning' : 'neutral'; }

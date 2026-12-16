import {hasService,profileKey} from './scope.js';
import {el} from './ui.js';

const labels={cpu:'CPU only',gpu:'Any GPU',mixed:'Mixed models',unknown:'Unknown'};
export const requestLabel=model=>Object.hasOwn(labels,model) ? labels[model] : model.toUpperCase();

export function planningData(status, online=true, now=Date.now(), records=null) {
  const {planning,compute,lab_history}=status.sections;
  const history=planning?.data;
  const when=history?.observed_at;
  const available=Array.isArray(history?.buckets) && Array.isArray(history?.members) && Number.isFinite(Date.parse(when));
  const cached=available && (!online || !['ok','partial'].includes(planning.collection_state) ||
    Math.abs(now-Date.parse(when))>(planning.cadence_seconds || 3600)*2000);
  // A live roster may change while the hourly report is still cached.
  // Do not assign a previous owner's measurements to a reused account.
  const roster=compute?.data?.lab?.members || history?.members || lab_history?.data?.members ||
    [status.account,...(hasService(status) ? [status.service_account] : [])].filter(Boolean).map(name=>({name}));
  const members=roster.filter(m=>!m.former && (!status.personal_only || m.name===status.account)).map(m=>({...m,
    label:hasService(status) && m.name===status.service_account && m.name!==status.account ? 'CryoSPARC' : m.label || m.name}));
  const matched=new Set();
  if(available) {
    for(const m of members) {
      if(history.members.some(h=>!h.former && h.name===m.name && h.id===m.id)) matched.add(m.name);
    }
  }
  const buckets=available ? (records ?? history.buckets).filter(b=>b && matched.has(b.account)) : [];
  const partial=available && (planning.collection_state==='partial' || Boolean(history.skipped) ||
    matched.size<members.length || buckets.length!==(records ?? history.buckets).length);
  return {available,cached,partial,members,buckets,when,profile:profileKey(status),personal:status.personal_only};
}

export function filteredBuckets(data,state) {
  return data.buckets.filter(b=>(!state.account || b.account===state.account) &&
    (!state.partition || b.partition===state.partition) && (!state.model || b.model===state.model) &&
    (!state.gpus || String(b.gpus)===state.gpus));
}

const filterProfiles=new WeakMap();
export function planningFilters(data,state,onChange,prefix) {
  if(data.profile) {
    if(filterProfiles.has(state) && filterProfiles.get(state)!==data.profile) {
      for(const key of ['account','partition','model','gpus']) if(Object.hasOwn(state,key)) state[key]='';
    }
    filterProfiles.set(state,data.profile);
  }
  const field=(key,label,any,options)=>{
    const control=el('select',{id:prefix+'-'+key,onchange:event=>{
      state[key]=event.target.value;
      onChange();
    }},el('option',{value:''},any),options.map(([value,text])=>el('option',{value},text)));
    // Keep temporarily missing selections explicit instead of widening scope.
    if(state[key] && !options.some(([value])=>value===state[key])) {
      control.append(el('option',{value:state[key]},state[key]+' · unavailable'));
    }
    control.value=state[key] || '';
    return el('label',{},label,control);
  };
  const unique=key=>[...new Set(data.buckets.map(b=>b[key]).filter(v=>v!=null))];
  return el('div',{class:'planning-filters'},
    !data.personal && field('account','Account','Whole lab',data.members.map(m=>[m.name,m.label])),
    field('partition','Partition','All partitions',unique('partition').sort().map(p=>[p,p])),
    field('model','Requested hardware','All hardware',unique('model').sort().map(m=>[m,requestLabel(m)])),
    Object.hasOwn(state,'gpus') && field('gpus','GPUs per job','Any count',unique('gpus')
      .sort((a,b)=>a-b).map(n=>[String(n),n===0 ? '0 · CPU only' : String(n)])));
}

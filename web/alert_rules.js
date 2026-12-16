import {fitAnalysis} from './fit.js';
import {labModel} from './lab.js';

const DAY=86400000;
const ids=['gpu','pool','failures'];
const integer=n=>Number.isSafeInteger(n) && n>=0;
const object=value=>value && typeof value==='object' && !Array.isArray(value) ? value : {};
const timestamp=value=>typeof value==='string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const own=(value,key,fallback)=>Object.hasOwn(object(value),key) ? value[key] : fallback;
// FNV-1a 64-bit makes stored identity keys opaque. It is not anonymization.
function opaque(value) {
  let hash=14695981039346656037n;
  for(const byte of new TextEncoder().encode(value)) hash=BigInt.asUintN(64,(hash^BigInt(byte))*1099511628211n);
  return hash.toString(16).padStart(16,'0');
}

export function defaultRules() {
  return {gpu:{enabled:false,gpus:1,cpus:8,memory:64,model:'any',partition:'gpu'},
    pool:{enabled:false,pool:'1',percent:90},failures:{enabled:false},
    quiet:{enabled:false,start:'22:00',end:'08:00'}};
}

function numeric(value,max,decimals=0) {
  if(!['number','string'].includes(typeof value) || String(value).trim()==='') return null;
  if(typeof value==='string' && !/^\d+(?:\.\d+)?$/.test(value.trim())) return null;
  const n=Number(value), scale=10**decimals;
  return Number.isFinite(n) && n>=1 && n<=max && Math.abs(n*scale-Math.round(n*scale))<1e-8 ? n : null;
}
const choice=value=>typeof value==='string' && /^[A-Za-z0-9_.+-]{1,64}$/.test(value.trim()) ? value.trim() : '';
const clock=value=>typeof value==='string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : '';

// Unknown keys are discarded. Invalid edited values remain invalid instead of
// silently substituting a smaller request or a lower capacity threshold.
export function normalizeRules(input) {
  const defaults=defaultRules(), rules=object(input), gpu=object(rules.gpu), pool=object(rules.pool), quiet=object(rules.quiet);
  return {gpu:{enabled:gpu.enabled===true,gpus:numeric(own(gpu,'gpus',defaults.gpu.gpus),64),
    cpus:numeric(own(gpu,'cpus',defaults.gpu.cpus),65536),memory:numeric(own(gpu,'memory',defaults.gpu.memory),1048576),
    model:choice(own(gpu,'model','any')),partition:choice(own(gpu,'partition','gpu'))},
    pool:{enabled:pool.enabled===true,pool:['1','2','3'].includes(String(own(pool,'pool','1'))) ? String(own(pool,'pool','1')) : '',
      percent:numeric(own(pool,'percent',90),100,2)},
    failures:{enabled:rules.failures?.enabled===true},
    quiet:{enabled:quiet.enabled===true,start:clock(own(quiet,'start',defaults.quiet.start)),end:clock(own(quiet,'end',defaults.quiet.end))}};
}

const quietValid=quiet=>!quiet.enabled || !!(quiet.start && quiet.end && quiet.start!==quiet.end);
export function quietActive(input,now=Date.now()) {
  const quiet=normalizeRules({quiet:input}).quiet;
  if(!quiet.enabled) return false;
  if(!quietValid(quiet) || !Number.isFinite(now) || !Number.isFinite(new Date(now).getTime())) return true;
  const parts=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit',hourCycle:'h23'})
    .formatToParts(new Date(now));
  const time=parts.find(p=>p.type==='hour').value+':'+parts.find(p=>p.type==='minute').value;
  return quiet.start<quiet.end ? time>=quiet.start && time<quiet.end : time>=quiet.start || time<quiet.end;
}

function fresh(when,cadence,online,now) {
  const at=timestamp(when), interval=Number(cadence);
  return !!(online && at!=null && interval>0 && Number.isFinite(interval) && now>=at && now-at<=interval*2000);
}
function sources(section,keys,online,now) {
  if(section?.collection_state!=='ok') return null;
  const marks={};
  for(const key of keys) {
    const check=key==='section' ? {state:section.collection_state,last_success_at:section.last_success_at} : section.data?.checks?.[key];
    if(check?.state!=='ok' || !fresh(check.last_success_at,section.cadence_seconds,online,now)) return null;
    marks[key]=timestamp(check.last_success_at);
  }
  return marks;
}
const observed=marks=>new Date(Math.min(...Object.values(marks))).toISOString();
const invalid=message=>({valid:false,current:false,active:null,observed_at:null,message});
const unavailable=message=>({valid:true,current:false,active:null,observed_at:null,message});

function gpuReading(status,rule,online,now) {
  if([rule.gpus,rule.cpus,rule.memory].some(n=>n==null) || !rule.model || !rule.partition)
    return invalid('Enter a valid single-node GPU, CPU and RAM request.');
  const compute=status.sections?.compute, policy=status.sections?.policy;
  const nodes=sources(compute,['nodes'],online,now), limits=sources(policy,['section'],online,now);
  const analysis=fitAnalysis(status,rule,online,now);
  if(!nodes || !limits || !analysis.source.available || !analysis.source.current || !analysis.policy.verified || analysis.unknown.length)
    return unavailable('GPU alert paused until node resources and account policy are fresh and complete.');
  const marks={nodes:nodes.nodes,policy:limits.section}, matches=analysis.matches.length;
  return {valid:true,current:true,active:matches>0,observed_at:observed(marks),marks,matches,
    message:matches ? `${matches} node${matches===1 ? '' : 's'} match the requested resources together. Scheduler start is not guaranteed.` :
      'No verified single-node match for this request.'};
}

function poolReading(status,rule,online,now) {
  if(!rule.pool || rule.percent==null) return invalid('Choose Pool 1, 2 or 3 and a threshold from 1 to 100%.');
  const section=status.sections?.beegfs, marks=sources(section,['pools','storage_targets','mirrors'],online,now);
  const pool=section?.data?.pools?.find(p=>String(p.id)===rule.pool);
  if(!marks || !pool?.complete || pool.capacity_scope!=='reported target capacity' ||
    !integer(pool.expected_count) || pool.expected_count===0 || pool.reported_count!==pool.expected_count)
    return unavailable('Pool alert paused until shared capacity and target coverage are fresh and complete.');
  let used,total;
  try {
    if([pool.used_bytes,pool.total_bytes,pool.usable_free_bytes].some(n=>typeof n!=='string' || !/^\d+$/.test(n))) throw Error();
    used=BigInt(pool.used_bytes);total=BigInt(pool.total_bytes);
    if(total<=0n || used>total || BigInt(pool.usable_free_bytes)!==total-used) throw Error();
  } catch {return unavailable('Pool capacity is incomplete or inconsistent.');}
  const used_percent=Number(used*10000n/total)/100;
  const active=used*10000n>=total*BigInt(Math.round(rule.percent*100));
  return {valid:true,current:true,active,observed_at:observed(marks),marks,used_percent,
    message:`Pool ${rule.pool} is approximately ${used_percent.toFixed(2)}% used. Threshold ${rule.percent}%.`};
}

function pairs(value,when) {
  if(!Array.isArray(value) || value.length>86400) return null;
  let previous=0;
  for(const pair of value) {
    if(!Array.isArray(pair) || pair.length!==2 || !integer(pair[0]) || pair[0]<=previous ||
      !integer(pair[1]) || pair[1]===0 || pair[0]*1000>when || pair[0]*1000<=when-DAY) return null;
    previous=pair[0];
  }
  return value.map(pair=>[...pair]);
}

function failureReading(status,online,now) {
  const compute=status.sections?.compute;
  const roster=sources(compute,['lab_jobs'],online,now);
  if(!roster || !Array.isArray(compute.data?.lab?.members) || !compute.data.lab.members.length)
    return unavailable('Failure alert paused until the current lab roster is verified.');
  let model;
  try {model=labModel(status);} catch {return unavailable('Lab failure readings are incomplete.');}
  if(!model.rows.length) return unavailable('Current lab failure readings are unavailable.');
  const accounts=[], marks={roster:roster.lab_jobs};
  for(const member of model.rows) {
    const section=status.sections[member.owner ? 'history' : 'lab_history'];
    const reading=member.reading, check=sources(section,['section'],online,now);
    const at=timestamp(reading?.observed_at);
    const recent=at!=null ? pairs(reading?.failures?.recent,at) : null;
    if(!check || !fresh(reading?.observed_at,section?.cadence_seconds,online,now) ||
      !recent || (reading.skipped ?? 0)!==0 || (reading.failures.undated ?? 0)!==0)
      return unavailable('Failure alert paused until every current account has complete, fresh accounting.');
    const key=opaque(JSON.stringify([member.name,member.id ?? null]));
    accounts.push({key,at,recent});marks[key]=at;
  }
  const recent_count=accounts.reduce((sum,a)=>sum+a.recent.filter(([second])=>second*1000>now-DAY).reduce((n,[,count])=>n+count,0),0);
  if(!integer(recent_count)) return unavailable('Failure counts exceed the supported exact range.');
  return {valid:true,current:true,active:recent_count>0,observed_at:observed(marks),marks,accounts,recent_count,new_count:0,
    message:`${recent_count} failed attempt${recent_count===1 ? '' : 's'} in the latest 24-hour readings.`};
}

function blank(spec,sequence=0) {
  return {spec,sequence,marks:null,latched:false,pending:false,last:null,accounts:{}};
}
function restored(input,spec) {
  const source=object(input);
  if(source.spec!==spec || !integer(source.sequence)) return blank(spec);
  if(source.marks!==null && (!Object.keys(object(source.marks)).length ||
    Object.values(source.marks).some(n=>!integer(n)))) return blank(spec,source.sequence);
  if(typeof source.latched!=='boolean' || typeof source.pending!=='boolean') return blank(spec,source.sequence);
  if(source.last!==null && (!object(source.last).current || typeof source.last.active!=='boolean')) return blank(spec,source.sequence);
  const accounts={};
  for(const [key,value] of Object.entries(object(source.accounts))) {
    if(!/^[0-9a-f]{16}$/.test(key)) return blank(spec,source.sequence);
    const row=object(value);
    if(!integer(row.at) || !pairs(row.recent,row.at) || !pairs(row.seen,row.at) || !Array.isArray(row.pending)) return blank(spec,source.sequence);
    if(row.pending.some(p=>!Array.isArray(p) || p.length!==3 || !p.every(integer) || !p[0] || !p[2])) return blank(spec,source.sequence);
    accounts[key]={at:row.at,recent:row.recent.map(p=>[...p]),seen:row.seen.map(p=>[...p]),pending:row.pending.map(p=>[...p])};
  }
  return {...blank(spec,source.sequence),marks:source.marks && {...source.marks},latched:source.latched,pending:source.pending,
    last:source.last && {...source.last},accounts};
}
const ordering=(before,after)=>!before ? 'new' : Object.keys(before).some(k=>after[k]!=null && after[k]<before[k]) ? 'old' :
  Object.keys(after).length===Object.keys(before).length && Object.keys(after).every(k=>after[k]===before[k]) ? 'same' : 'new';
function publicReading(reading) {
  const {marks,accounts,...result}=reading;
  return result;
}
function event(rule,state,reading,now,deferred,count) {
  state.sequence++;
  const title={gpu:'Matching GPU resources',pool:'Shared pool threshold reached',failures:'New lab failures'}[rule];
  return {id:`${rule}-${opaque(state.spec)}-${now}-${state.sequence}`,rule,at:new Date(now).toISOString(),observed_at:reading.observed_at,
    title,message:rule==='failures' ? `${count} newly observed failed lab attempt${count===1 ? '' : 's'} in the last 24 hours.` : reading.message,
    deferred,...(rule==='failures' ? {count} : {})};
}

function condition(rule,state,reading,quiet,now,events) {
  const order=ordering(state.marks,reading.marks);
  if(order==='old') return {...reading,current:false,active:null,message:'An older observation was ignored.'};
  if(order==='same') reading={...reading,...state.last};
  else {
    state.marks={...reading.marks};state.last=publicReading(reading);
    if(!reading.active) {state.latched=false;state.pending=false;}
  }
  if(reading.active && !state.latched) {
    if(quiet) state.pending=true;
    else {events.push(event(rule,state,reading,now,state.pending));state.latched=true;state.pending=false;}
  }
  return {...reading,deferred:state.pending};
}

function failures(state,reading,quiet,now,events) {
  if(ordering(state.marks,reading.marks)==='old') return {...reading,current:false,active:null,message:'An older observation was ignored.'};
  const accounts={};let added=0,recentCount=0,pendingCount=0;
  const hadPending=Object.values(state.accounts).some(a=>a.pending.length);
  for(const sample of reading.accounts) {
    const previous=state.accounts[sample.key];
    const recent=previous?.at===sample.at ? previous.recent.map(p=>[...p]) : sample.recent;
    const seen=new Map((previous?.seen || []).filter(([second])=>second*1000>sample.at-DAY));
    const waiting=new Map((previous?.pending || []).map(([second,base,count])=>[second,{base,count}]));
    const current=new Map(recent);
    for(const [second,value] of waiting) {
      value.count=Math.min(value.count,Math.max(0,(current.get(second) || 0)-value.base));
      if(!value.count || second*1000<=now-DAY) waiting.delete(second);
    }
    for(const [second,count] of recent) {
      const known=seen.get(second) || 0;
      if(previous && sample.at>previous.at && count>known && second*1000>now-DAY) {
        const delta=count-known, existing=waiting.get(second);
        added+=delta;waiting.set(second,{base:existing?.base ?? known,count:(existing?.count || 0)+delta});
      }
      seen.set(second,Math.max(known,count));
      if(second*1000>now-DAY) recentCount+=count;
    }
    const pending=[...waiting].map(([second,{base,count}])=>[second,base,count]);
    pendingCount+=pending.reduce((n,[,,count])=>n+count,0);
    accounts[sample.key]={at:sample.at,recent,seen:[...seen].sort((a,b)=>a[0]-b[0]),pending};
  }
  state.accounts=accounts;state.marks={...reading.marks};
  const result={...reading,recent_count:recentCount,new_count:added,pending_count:pendingCount,active:recentCount>0,deferred:quiet && pendingCount>0,
    message:`${recentCount} failed attempt${recentCount===1 ? '' : 's'} in the latest 24-hour readings.`};
  if(pendingCount && !quiet) {
    events.push(event('failures',state,result,now,hadPending,pendingCount));
    for(const account of Object.values(state.accounts)) account.pending=[];
    result.pending_count=0;
  }
  return result;
}

// State is JSON-safe and opaque to the UI. A changed rule or malformed saved
// rule state resets only that rule. No input objects or DOM are mutated.
export function evaluateAlerts(status,online,settings,input,now=Date.now()) {
  const rules=normalizeRules(settings), quiet=quietActive(rules.quiet,now), events=[], readings={};
  const saved=input?.version===1 ? object(input.rules) : {}, state={version:1,rules:{}};
  for(const id of ids) {
    const rule=rules[id], spec=JSON.stringify(rule);
    const current=restored(saved[id],spec);state.rules[id]=current;
    if(!rule.enabled) {state.rules[id]=blank(spec,current.sequence);readings[id]={enabled:false,...unavailable('Disabled')};continue;}
    let reading;
    try {
      reading=!Number.isFinite(now) ? invalid('Current time is unavailable.') : id==='gpu' ? gpuReading(status || {},rule,online,now) :
        id==='pool' ? poolReading(status || {},rule,online,now) : failureReading(status || {},online,now);
    } catch {reading=unavailable('Source readings are incomplete or inconsistent.');}
    if(!quietValid(rules.quiet)) reading={...reading,valid:false,current:false,message:'Quiet hours are invalid. Alerts are paused.'};
    if(reading.current) reading=id==='failures' ? failures(current,reading,quiet,now,events) : condition(id,current,reading,quiet,now,events);
    readings[id]={enabled:true,...publicReading(reading)};
  }
  return {state,readings,events,quiet};
}

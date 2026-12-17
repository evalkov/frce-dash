import {bytes, el, empty, observedTime, percent} from './ui.js';
import {storageDates} from './trends.js';
import {signedBytes} from './sunburst.js';

const day=86400000;
const counter=value=>typeof value==='string' && /^\d+$/.test(value) ? BigInt(value) : null;

function sharedSources(status) {
  const {beegfs,filesystems}=status.sections;
  const sources=[];
  for(const pool of beegfs?.data?.pools || []) {
    if(pool.state==='empty') continue;
    const total=counter(pool.total_bytes),used=counter(pool.used_bytes);
    const verified=pool.complete && pool.capacity_scope==='reported target capacity' &&
      total>0n && used!=null && counter(pool.usable_free_bytes)===total-used;
    const label=status.pool_labels?.[pool.id];
    sources.push({id:'pool-'+pool.id,name:'Pool '+pool.id+(label ? ' · '+label : ''),group:'beegfs',
      section:beegfs,checks:['pools','storage_targets','mirrors'],total,used,verified,
      // Each FRCE target reports both free and total to 0.1 GiB. Two
      // differences of rounded quantities can move by 0.2 GiB per target.
      resolution:BigInt(Math.ceil((pool.reported_count || 0)*1024**3/5)),
      at:beegfs.data.checks?.storage_targets?.last_success_at});
  }
  for(const fs of filesystems?.data?.locations || []) {
    if(fs.id==='home' || fs.same_filesystem_as || !['nfs','nfs4','cifs'].includes(fs.filesystem_type)) continue;
    const used=counter(fs.used_bytes),available=counter(fs.available_bytes),reserved=counter(fs.reserved_bytes);
    const total=used!=null && available!=null ? used+available : null;
    const verified=fs.state==='ok' && fs.backend && fs.mountpoint && total>0n &&
      reserved!=null && total+reserved===counter(fs.total_bytes);
    sources.push({id:'fs-'+fs.id,name:fs.label,group:'filesystems',section:filesystems,
      checks:[fs.id],at:fs.observed_at,total,used,verified});
  }
  return sources;
}

function forecast(source,history,dates,threshold,now,online,errors) {
  const {id,name,at,section,group,checks,used,total}=source;
  const model={id,name,at,total,used,days:0,gaps:false,etaDays:null,rate:null};
  if(!source.verified) return {...model,total:null,used:null,state:'unverified'};

  // The database rotates a series when its inventory or capacity changes.
  // Older usage charts have no scope evidence and cannot supply a baseline.
  const byDate=new Map((history?.['capacity-'+id] || []).map(d=>[d.date,d]));
  const points=[];
  for(const date of dates) {
    const d=byDate.get(date);
    if(!d) continue;
    if(counter(d.total_bytes)!==total || counter(d.first_bytes)==null || counter(d.first_bytes)>total ||
       counter(d.used_bytes)==null || counter(d.used_bytes)>total) points.length=0;
    else points.push(d);
  }
  const first=points[0],last=points.at(-1);
  model.days=points.length;
  model.gaps=Boolean(first && dates.indexOf(last.date)-dates.indexOf(first.date)+1>points.length);
  model.measured=dates.map(date=>points.some(d=>d.date===date));
  const recent=stamp=>Math.abs(now-Date.parse(stamp))<=section.cadence_seconds*2000;
  if(!online || !recent(at) || !['ok','partial'].includes(section.collection_state) ||
     !checks.every(key=>{
       const check=section.data.checks?.[key];
       return check?.state==='ok' && recent(check.last_success_at);
     })) return {...model,state:'cached'};

  // Round the threshold up to a whole byte without converting capacity to a float.
  const limit=(total*BigInt(Math.round(threshold*1e6))+99999999n)/100000000n;
  const reached=used>=limit;
  if(errors.includes(group) || errors.includes('read') ||
     (last && (Date.parse(last.observed_at)!==Date.parse(at) || counter(last.used_bytes)!==used))) {
    return {...model,state:reached ? 'reached' : 'mismatch'};
  }
  const elapsed=Date.parse(at)-Date.parse(first?.first_at);
  if(points.length<3 || !(elapsed>=2*day)) return {...model,state:reached ? 'reached' : 'building'};

  const delta=used-counter(first.first_bytes);
  if(source.resolution && delta && (delta<0n ? -delta : delta)<=source.resolution) {
    return {...model,state:reached ? 'reached' : 'rounded'};
  }
  model.delta=delta;
  model.rate=delta*BigInt(day)/BigInt(elapsed);
  if(reached) return {...model,state:'reached'};
  if(delta<=0n) return {...model,state:delta===0n ? 'steady' : 'falling'};
  return {...model,state:'growing',etaDays:Number(limit-used)/Number(delta)*elapsed/day};
}

export function runwayModel(status,online=true,now=Date.now()) {
  const dates=storageDates('7d',now);
  const critical=status.capacity_thresholds?.critical_free_percent;
  const threshold=Number.isFinite(critical) && critical>0 && critical<100 ? 100-critical : 95;
  const rows=sharedSources(status).map(source=>forecast(source,status.storage_history,dates,
    threshold,now,online,status.storage_history_errors || []));
  return {threshold,rows};
}

function outlook(row,threshold) {
  const days=row.etaDays;
  if(days!=null) {
    if(days<1) return 'Under a day';
    if(days>365) return 'Over a year';
    const whole=Math.round(days);
    return whole===1 ? 'About a day' : 'About '+whole+' days';
  }
  return {unverified:'Capacity unverified',cached:'Cached · no forecast',reached:'At or above '+threshold+'%',
    mismatch:'History unavailable',building:'Building history',steady:'Usage steady',falling:'Usage declining',
    rounded:'Within rounding range'}[row.state];
}

function renderRow(row,threshold) {
  const {id,name,total,used,days,gaps,state,rate}=row;
  const pct=percent(used,total);
  const coverage=days+' of 7 days'+(gaps ? ' · gaps' : '');
  const change=rate===0n && row.delta!==0n ? (row.delta>0n ? '+<1 B' : '−<1 B') : signedBytes(rate);
  const result=outlook(row,threshold);
  return el('article',{id:'runway-'+id,class:'runway-row','data-state':state},
    el('div',{class:'runway-capacity'},
      el('h4',{},name),
      pct==null ? null : [
        el('div',{class:'runway-track','aria-hidden':'true'},
          el('span',{style:{width:pct+'%'}}),el('i',{style:{left:threshold+'%'}})),
        el('small',{},pct.toFixed(1)+'% used · '+bytes(used)+' / '+bytes(total))]),
    el('div',{class:'runway-change'},rate==null ? null : el('strong',{},change+'/day'),
      row.measured ? el('div',{class:'runway-days','aria-hidden':'true'},
        row.measured.map(measured=>el('span',{class:measured ? 'measured' : ''}))) : null,
      el('small',{},row.measured ? coverage : 'No verified history')),
    el('div',{class:'runway-outlook'},el('strong',{},result),
      el('small',{},row.at ? ['Read ',observedTime(row.at)] : 'No reading')));
}

export function renderRunway(status,online,caption=()=>{}) {
  const {threshold,rows}=runwayModel(status,online);
  const urgent=rows.filter(row=>row.state==='reached' || row.etaDays!=null)
    .sort((a,b)=>(a.etaDays ?? 0)-(b.etaDays ?? 0))[0];
  caption(urgent ? urgent.name+' · '+outlook(urgent,threshold)+(urgent.state==='reached' ? '' : ' to '+threshold+'%') :
    'Time to '+threshold+'% used · shared pools and network locations');
  return el('section',{id:'runway','aria-labelledby':'forecast-toggle'},
    el('p',{class:'help'},'Estimated time to ',threshold,'% used if the past week’s net growth continues. ',
      'These totals cover all users.'),
    rows.length ? el('div',{class:'runway-heading','aria-hidden':'true'},el('span',{},'Shared capacity'),
      el('span',{},'Net growth'),el('span',{},'Time to '+threshold+'%')) : null,
    rows.length ? rows.map(row=>renderRow(row,threshold)) : empty('Waiting for shared storage readings.'),
    el('p',{class:'help runway-method'},'Estimates need 3 measured days spanning at least 48 hours in the last 7 Eastern calendar days. ',
      'Gaps count toward elapsed time. Material capacity or inventory changes restart the estimate. ',
      'BeeGFS changes within rounding range have no forecast. Network shares exclude reserved space.'));
}

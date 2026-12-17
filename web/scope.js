// No account, service or folder is implied by an incomplete snapshot.
export const labName=status=>typeof status?.lab_name==='string' && status.lab_name.trim() ? status.lab_name.trim() : 'My account';
export const labRoot=status=>typeof status?.beegfs_path==='string' && status.beegfs_path.startsWith('/') ? status.beegfs_path.replace(/\/+$/,'') : '';
export const profileKey=status=>String(status?.profile_id || status?.config_id || 'legacy');
export const hasService=status=>!status?.personal_only &&
  (typeof status?.service_account==='string' && Boolean(status.service_account) && status.service_account!==status.account);
export const preferredGpu=status=>typeof status?.preferences?.gpu==='string' ? status.preferences.gpu.toLowerCase() : 'all';
export const preferredRange=(status,key,fallback,allowed)=>allowed.includes(status?.preferences?.[key]) ? status.preferences[key] : fallback;

// Work on date labels, independent of the hour lost or gained at daylight saving.
export function calendarDates(range,endDate) {
  const end=new Date(endDate+'T00:00:00Z');
  const start=new Date(end);
  if(range==='3m') {
    start.setUTCMonth(start.getUTCMonth()-3,1);
    const lastDay=new Date(Date.UTC(start.getUTCFullYear(),start.getUTCMonth()+1,0)).getUTCDate();
    start.setUTCDate(Math.min(end.getUTCDate(),lastDay));
  } else start.setUTCDate(start.getUTCDate()-(range==='7d' ? 6 : 29));
  const dates=[];
  for(let d=+start;d<=+end;d+=86400000) dates.push(new Date(d).toISOString().slice(0,10));
  return dates;
}

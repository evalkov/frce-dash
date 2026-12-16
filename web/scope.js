// Absent fields preserve dashboards saved before profile configuration existed.
export const labName=status=>typeof status?.lab_name==='string' && status.lab_name.trim() ? status.lab_name.trim() : 'Valkov lab';
export const labRoot=status=>typeof status?.beegfs_path==='string' && status.beegfs_path.startsWith('/') ? status.beegfs_path.replace(/\/+$/,'') : '/mnt/beegfs/valkov';
export const profileKey=status=>String(status?.profile_id || status?.config_id || 'legacy');
export const hasService=status=>status?.service_account===undefined ||
  (typeof status.service_account==='string' && Boolean(status.service_account) && status.service_account!==status.account);
export const preferredGpu=status=>typeof status?.preferences?.gpu==='string' ? status.preferences.gpu.toLowerCase() : 'all';
export const preferredRange=(status,key,fallback,allowed)=>allowed.includes(status?.preferences?.[key]) ? status.preferences[key] : fallback;

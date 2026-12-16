// No account, service or folder is implied by an incomplete snapshot.
export const labName=status=>typeof status?.lab_name==='string' && status.lab_name.trim() ? status.lab_name.trim() : 'My account';
export const labRoot=status=>typeof status?.beegfs_path==='string' && status.beegfs_path.startsWith('/') ? status.beegfs_path.replace(/\/+$/,'') : '';
export const profileKey=status=>String(status?.profile_id || status?.config_id || 'legacy');
export const hasService=status=>!status?.personal_only &&
  (typeof status?.service_account==='string' && Boolean(status.service_account) && status.service_account!==status.account);
export const preferredGpu=status=>typeof status?.preferences?.gpu==='string' ? status.preferences.gpu.toLowerCase() : 'all';
export const preferredRange=(status,key,fallback,allowed)=>allowed.includes(status?.preferences?.[key]) ? status.preferences[key] : fallback;

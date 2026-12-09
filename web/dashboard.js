let token = null;
let status = null;
let pending = false;
const byId = id => document.getElementById(id);

async function readStatus() {
  const response = await fetch('/api/status', {cache: 'no-store'});
  if (!response.ok) throw new Error('The local dashboard service is unavailable.');
  status = await response.json();
  byId('account-label').textContent = `${status.account} · FRCE`;
  byId('connection').textContent = Object.values(status.sections).some(s => s.refreshing) ? 'Checking sources' : 'Connected';
  const rows = Object.entries(status.sections).map(([name, section]) => {
    const row = document.createElement('div');
    row.className = 'source-row';
    row.textContent = `${name} · ${section.source} · ${section.refreshing ? 'checking' : section.collection_state} · ${section.last_success_at || 'No successful reading yet'}`;
    return row;
  });
  byId('sources-content').replaceChildren(...rows);
  byId('notice').textContent = '';
}

async function refresh(force = false) {
  if (pending) return;
  pending = true;
  try {
    if (!token) {
      const session = await fetch('/api/session', {cache: 'no-store'});
      token = (await session.json()).token;
    }
    await readStatus();
    const response = await fetch('/api/refresh', {method: 'POST',
      headers: {'Content-Type': 'application/json', 'X-Dashboard-Token': token}, body: JSON.stringify({force})});
    if (!response.ok) { token = null; throw new Error('Refresh failed. Please try again.'); }
    await readStatus();
  } catch (error) {
    byId('connection').textContent = 'Disconnected';
    byId('notice').textContent = `${error.message} Reopen Open FRCE Dashboard.command if the service has stopped.`;
  } finally { pending = false; }
}

byId('refresh').addEventListener('click', () => refresh(true));
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(false); });
setInterval(() => {
  if (document.hidden) return;
  if (status && Object.values(status.sections).some(s => s.refreshing)) readStatus().catch(() => {});
}, 1500);
setInterval(() => { if (!document.hidden && byId('auto-refresh').checked) refresh(false); }, 15000);
refresh(true);

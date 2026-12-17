export const el = (tag, attributes = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (key === 'style') Object.assign(node.style, value);
    else if (key in node && !key.startsWith('aria-')) node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child != null && child !== false) node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
};

export const count = value => value == null ? '—' : Number(value).toLocaleString();
export const dateTime = value => value ? new Date(value).toLocaleString([], {dateStyle:'medium',timeStyle:'long'}) : 'none';
export const shortDate = value => new Date(value).toLocaleDateString([], {month:'short',day:'numeric'});
export const observedTime = (value, attributes={}) => el('time', {dateTime:value || '', 'data-relative-time':'', title:dateTime(value), ...attributes}, age(value));
const safeId = value => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
export function bytes(value) {
  if (value == null) return '—';
  try {
    const raw = BigInt(value);
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
    let divisor = 1n, unit = 0;
    while (raw >= divisor * 1024n && unit < units.length - 1) { divisor *= 1024n; unit++; }
    if (!unit) return `${raw.toLocaleString()} B`;
    if (unit===4 && raw<10n*divisor) {
      const hundredths=(raw*100n+divisor/2n)/divisor;
      return `${hundredths/100n}.${(hundredths/10n)%10n}${hundredths%10n || ''} TiB`;
    }
    const tenths = (raw * 10n + divisor / 2n) / divisor;
    return `${(tenths / 10n).toLocaleString()}.${tenths % 10n} ${units[unit]}`;
  } catch { return '—'; }
}

export function percent(used, total) {
  if (used == null || total == null || Number(total) <= 0) return null;
  return Math.max(0, Math.min(100, Number(used) / Number(total) * 100));
}

export function sumResource(items) {
  const sum = key => items.reduce((total, item) => total + (item?.[key] ?? 0), 0);
  return {total: items.some(i => i?.total == null) ? null : sum('total'),
    allocated: items.some(i => i?.allocated == null) ? null : sum('allocated'),
    knownAllocated: sum('allocated'), candidate: sum('candidate'), unavailable: sum('unavailable'), unknown: sum('unknown')};
}

// Tolerate the same minute of clock skew as the single-node planner.
const CLOCK_SKEW_MS = 60000;
export function isRecent(timestamp, cadence, now = Date.now()) {
  const elapsed = now - Date.parse(timestamp);
  const windowMs = Number(cadence) * 2000;
  return Number.isFinite(windowMs) && windowMs > 0 && elapsed >= -CLOCK_SKEW_MS && elapsed <= windowMs;
}

export function age(timestamp) {
  if (!timestamp) return 'not checked';
  const elapsed = Date.now() - Date.parse(timestamp);
  if (elapsed < -CLOCK_SKEW_MS) return 'ahead of local clock';
  const seconds = Math.max(0, Math.floor(elapsed / 1000));
  if (!Number.isFinite(seconds)) return 'unknown age';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function fresh(section) {
  return section?.collection_state === 'ok' && isRecent(section.last_success_at, section.cadence_seconds);
}

export function stamp(section) {
  if (section?.refreshing) return `Checking…${section.last_success_at ? ` · last ${age(section.last_success_at)}` : ''}`;
  if (!section?.last_success_at) return section?.collection_state === 'error' ? 'Check failed' : 'Not verified yet';
  return `${fresh(section) ? 'Checked' : 'Last good check'} ${age(section.last_success_at)}`;
}

export const badge = (text, tone = 'neutral') => el('span', {class: `badge ${tone}`}, text);
export const empty = text => el('p', {class: 'empty'}, text);
export const muted = text => el('p', {class: 'help'}, text);

export function resourceBar(resource, label = 'Resources') {
  const allocated = resource?.knownAllocated ?? resource?.allocated;
  const share = percent(allocated, resource?.total);
  if (share == null) return null;
  const description = `${label} · ${count(allocated)} of ${count(resource.total)} allocated (${share.toFixed(1)}%) · ` +
    `${count(resource.candidate)} free · ${count(resource.unavailable)} blocked · ${count(resource.unknown)} unknown`;
  return el('div', {class: 'meter', role: 'img', 'aria-label': description, title: description},
    el('span', {class: 'segment allocated', style: {width: share+'%'}}));
}

export function table(headers, rows, label) {
  return el('div', {id:`table-${safeId(label)}`, class: 'table-scroll', tabindex: '0', role: 'region', 'aria-label': label},
    el('table', {}, el('thead', {}, el('tr', {}, headers.map(h => el('th', {scope: 'col'}, h)))),
      el('tbody', {}, rows.map(row => el('tr', {}, row.map(cell => el('td', {}, cell)))))));
}

export const disclosure = (id, title, ...content) => el('details', {id, class: 'detail-block'}, el('summary', {id:`${id}-summary`}, title), el('div', {class: 'detail-content'}, ...content));
const metricPaths = {
  jobs: 'M2 12h4l4-9 4 18 4-9h4',
  cpu: 'M5 5h14v14H5z M9 9h6v6H9z M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3M19 9h3m-3 6h3',
  gpu: 'M2 4v16M2 6h19v10H2m5 0v3h7v-3M12 11a3 3 0 1 1-6 0 3 3 0 0 1 6 0M16 10h2m-2 3h2',
  pool: 'M3 6a9 3 0 0 0 18 0 9 3 0 0 0-18 0v12a9 3 0 0 0 18 0V6M3 12a9 3 0 0 0 18 0',
  folder: 'M2 6q0-2 2-2h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2z',
};

export function metric(label, value, detail, anchor, kind) {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(icon.namespaceURI, 'path');
  path.setAttribute('d', metricPaths[kind]);
  icon.append(path);
  return el('a', {id:'metric-'+safeId(label), class:'metric', href:anchor},
    el('span', {class:'metric-label'}, icon, label), el('strong', {class:'metric-value'}, value),
    el('span', {class:'metric-detail'}, detail));
}

// Re-render time-sensitive results only when a section or one of its
// independent checks crosses the freshness boundary.
export function ageKey(status,online,groups) {
  const flags=[online];
  for(const name of groups) {
    const section=status.sections[name];
    if(!section) continue;
    flags.push(fresh(section),isRecent(section.data?.observed_at,section.cadence_seconds));
    for(const check of Object.values(section?.data?.checks || {})) {
      flags.push(isRecent(check?.last_success_at,section.cadence_seconds));
    }
  }
  return flags.join();
}

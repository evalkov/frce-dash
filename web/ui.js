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

export function age(timestamp) {
  if (!timestamp) return 'not checked';
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(timestamp)) / 1000));
  if (!Number.isFinite(seconds)) return 'unknown age';
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function fresh(section) {
  return section?.collection_state === 'ok' && section.last_success_at &&
    Date.now() - Date.parse(section.last_success_at) <= section.cadence_seconds * 2000;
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
  if (!resource?.total) return el('div', {class: 'meter empty-meter', 'aria-label': 'No measured capacity'});
  const values = {allocated: resource.knownAllocated ?? resource.allocated ?? 0, candidate: resource.candidate ?? 0,
    unavailable: resource.unavailable ?? 0, unknown: resource.unknown ?? 0};
  return el('div', {class: 'meter', role: 'img', 'aria-label': `${label}: ` + Object.entries(values).map(([k, v]) => `${count(v)} ${k}`).join(', ')},
    Object.entries(values).filter(([,v]) => v > 0).map(([key, value]) => el('span', {class: `segment ${key}`, style: {width: `${percent(value, resource.total)}%`}})));
}

export function table(headers, rows, label) {
  return el('div', {id:`table-${safeId(label)}`, class: 'table-scroll', tabindex: '0', role: 'region', 'aria-label': label},
    el('table', {}, el('thead', {}, el('tr', {}, headers.map(h => el('th', {scope: 'col'}, h)))),
      el('tbody', {}, rows.map(row => el('tr', {}, row.map(cell => el('td', {}, cell)))))));
}

export const disclosure = (id, title, ...content) => el('details', {id, class: 'detail-block'}, el('summary', {id:`${id}-summary`}, title), el('div', {class: 'detail-content'}, ...content));
export const metric = (label, value, detail, anchor, tone = '') => el('a', {id:`metric-${safeId(label)}`, class: `metric ${tone}`, href: anchor},
  el('span', {class: 'metric-label'}, label), el('strong', {class: 'metric-value'}, value), el('span', {class: 'metric-detail'}, detail));

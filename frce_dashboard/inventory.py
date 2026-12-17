"""Bounded, local views of independent all-pools and Pool 1 snapshots."""

from contextlib import closing
from functools import lru_cache
import json
import sqlite3

from .service import configuration_id


PAGE = 20
GAP_PAGE = 50
RINGS = 3
BRANCHES = 10
GIB = 1024**3


def inventory_path(config, cache, pool='all'):
    if pool not in ('all', '1'):
        raise ValueError('Unknown BeeGFS pool.')
    scope = {key: config[key] for key in ('account', 'beegfs_path', 'hosts', 'lab_group')}
    # Preserve the original all-pools filename for existing installations.
    kind = 'inventory' if pool == 'all' else 'inventory-pool1'
    return cache.with_name(f'{cache.stem}-{kind}-{configuration_id(scope)}.sqlite')


def inventory_version(config, cache, pool='all'):
    if config.get('beegfs_path'):
        try:
            return str(inventory_path(config, cache, pool).stat().st_mtime_ns)
        except FileNotFoundError:
            pass
    return None


def _node(row):
    # Byte counters must survive JSON values larger than Number.MAX_SAFE_INTEGER.
    return dict(id=row['id'], name=row['name'], size=str(row['size']), files=row['files'],
                own=str(row['own']), own_files=row['own_files'], newest=row['newest'],
                gaps=row['gaps'], descendants=row['last']-row['first']+1 if row['first'] else 0)


def _tree(db, selected, metric):
    # A ring has a fixed denominator. Keep the omitted siblings as a single
    # slice, and do not spend the branch budget expanding invisible slivers.
    minimum = selected[metric] / 200

    def branch(row, depth):
        node = _node(row)
        if not row['first'] or depth == RINGS or not row[metric]:
            return node
        args = (row['id'],)
        count = db.execute('SELECT count(*) FROM nodes WHERE parent=?', args).fetchone()[0]
        rows = db.execute(f'''SELECT * FROM nodes WHERE parent=? AND {metric}>=?
                              ORDER BY {metric} DESC, id LIMIT ?''', (*args, minimum, BRANCHES)).fetchall()
        node['children'] = [branch(child, depth+1) for child in rows]
        if count > len(rows):
            node['other'] = dict(count=count-len(rows), offset=len(rows),
                size=str(row['size']-row['own']-sum(c['size'] for c in rows)),
                files=row['files']-row['own_files']-sum(c['files'] for c in rows))
        return node

    return branch(selected, 0)


def _gap_scope(selected):
    # Rows are attached to the nearest indexed folder. An unreadable child
    # may have no entry of its own, including when the selection is a leaf.
    if selected['id'] == 1:
        return '1', []
    return '(node=? OR node BETWEEN ? AND ?)', [selected['id'], selected['first'], selected['last']]


def _gap_counts(db, info, selected):
    if selected['id'] == 1:
        return info['gap_counts']
    if not selected['gaps']:
        return {}
    scope, params = _gap_scope(selected)
    return dict(db.execute(f'SELECT kind,count(*) FROM scan_gaps WHERE {scope} GROUP BY kind', params))


def _gap_page(db, info, selected, kind, offset, search, version):
    if 'gap_counts' not in info:
        raise ValueError('Re-import this snapshot to list individual paths.')
    scope, params = _gap_scope(selected)
    if kind != 'all':
        scope += ' AND kind=?'
        params.append(kind)
    if search:
        scope += ' AND instr(lower(path),lower(?))>0'
        params.append(search)
    total = db.execute('SELECT count(*) FROM scan_gaps WHERE '+scope, params).fetchone()[0]
    if offset >= total:
        offset = max(0, (total-1)//GAP_PAGE*GAP_PAGE)
    rows = db.execute(f'''SELECT path,reason,kind FROM scan_gaps WHERE {scope}
                          ORDER BY path,reason,rowid LIMIT ? OFFSET ?''', (*params, GAP_PAGE, offset))
    return dict(pool=info['pool'], root=info['root'], job=info['job'], id=selected['id'], version=version,
                rows=[dict(row) for row in rows], total=total, offset=offset, limit=GAP_PAGE)


def _view(db, info, selected, metric, mode, large, offset, search):
    @lru_cache(maxsize=1024)
    def crumb(key):
        row = db.execute('SELECT name,parent,size,files FROM nodes WHERE id=?', (key,)).fetchone()
        if row is None or not 0 <= row['parent'] < key:
            raise ValueError('Invalid folder ancestry.')
        return row['parent'], dict(id=key, name=row['name'], size=str(row['size']), files=row['files'])

    def lineage(key):
        path = []
        while key:
            key, item = crumb(key)
            path.append(item)
        path.reverse()
        return path

    key = selected['id']
    trail = lineage(key)
    direct = mode == 'direct'
    field = ('own' if metric == 'size' else 'own_files') if direct else metric
    # A search or direct ranking spans all levels of this branch. An ordinary
    # list only includes immediate children, so its shares can be added.
    if mode != 'children' or search:
        condition = '(id BETWEEN ? AND ? OR id=?)'
        params = [selected['first'] or 0, selected['last'] or 0, key]
        if direct:
            condition += f' AND {field}>0'
        if search:
            condition += ' AND instr(lower(name),lower(?))>0'
            params.append(search)
    else:
        condition, params = 'parent=?', [key]
    if large:
        condition += ' AND ' + ('own' if direct else 'size') + '>?'
        params.append(GIB)
    total = db.execute('SELECT count(*) FROM nodes WHERE '+condition, params).fetchone()[0]
    if offset >= total:
        offset = max(0, (total-1)//PAGE*PAGE)
    rows = db.execute(f'''SELECT * FROM nodes WHERE {condition}
                          ORDER BY {field} DESC, id LIMIT ? OFFSET ?''', (*params, PAGE, offset))
    page = []
    for row in rows:
        item = _node(row)
        relative = lineage(row['id'])[len(trail):]
        item['relative'] = '/'.join(crumb['name'] for crumb in relative)
        item['branch'] = relative[0]['id'] if relative else None
        if direct:
            stamp = db.execute('SELECT latest FROM dates WHERE id=?', (row['id'],)).fetchone()
            item['newest'] = stamp[0] if stamp else (None if row['first'] else row['newest'])
        page.append(item)
    return dict(snapshot=info, trail=trail, tree=_tree(db, selected, metric), rows=page,
                total=total, offset=offset, limit=PAGE, metric=metric, mode=mode, direct=direct, large=large, search=search)


def _matching_folder(config, cache, pool, trail):
    """Resolve by ancestor names. Row IDs are private to a single snapshot."""
    version = inventory_version(config, cache, pool)
    if not version:
        return None
    target = inventory_path(config, cache, pool)
    try:
        with closing(sqlite3.connect(target.as_uri()+'?mode=ro&immutable=1', uri=True)) as db:
            info = json.loads(db.execute('SELECT data FROM snapshot').fetchone()[0])
            if info.get('pool', 'all') != pool or info['root'] != config['beegfs_path'].rstrip('/'):
                return None
            node = db.execute('SELECT id,size,files FROM nodes WHERE id=1').fetchone()
            if node is None:
                return None
            # Account usage is compared to the saved root, even while drilling
            # into a subfolder or matching the nearest available ancestor.
            root_size = str(node[1])
            depth = 0
            for part in trail[1:]:
                child = db.execute('SELECT id,size,files FROM nodes WHERE parent=? AND name=?',
                                   (node[0], part['name'])).fetchone()
                if not child:
                    break
                node = child
                depth += 1
            if version == inventory_version(config, cache, pool):
                return dict(pool=pool, version=version, id=node[0], exact=depth==len(trail)-1,
                            size=str(node[1]), files=node[2], root_size=root_size, finished=info['finished'])
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
        # An unavailable sibling snapshot must never hide the selected one.
        return None


def read_inventory(config, cache, query):
    if any(len(values)!=1 for values in query.values()):
        raise ValueError('Invalid snapshot query.')
    args = {k: v[0] for k, v in query.items()}
    key, offset = int(args.get('id', '1')), int(args.get('offset', '0'))
    metric = args.get('metric', 'size')
    mode, large, search = args.get('mode', 'children'), args.get('large', '0'), args.get('q', '').strip()
    gaps = mode == 'gaps'
    allowed = {'id','mode','offset','q','version','pool'} | ({'kind'} if gaps else {'metric','large'})
    kind = args.get('kind', 'all')
    if (set(args) - allowed or mode not in ('children','all','direct','gaps')
            or kind not in ('all','denied','unverified','pending','other')
            or metric not in ('size','files') or large not in ('0','1')
            or not 1 <= key < 2**63 or not 0 <= offset < 2**31
            or len(search) > (4096 if gaps else 128) or '\0' in search):
        raise ValueError('Invalid snapshot query.')
    pool = args.get('pool', 'all')
    version = inventory_version(config, cache, pool)
    if not version:
        return None
    if args.get('version', version) != version:
        raise ValueError('The snapshot changed. Reload the dashboard.')
    target = inventory_path(config, cache, pool)
    with closing(sqlite3.connect(target.as_uri()+'?mode=ro&immutable=1', uri=True)) as db:
        db.row_factory = sqlite3.Row
        info = json.loads(db.execute('SELECT data FROM snapshot').fetchone()[0])
        info.setdefault('pool', 'all')
        if (info['pool'] != pool or info['root'] != config['beegfs_path'].rstrip('/')
                or version != inventory_version(config, cache, pool)):
            raise ValueError('The snapshot changed. Reload the dashboard.')
        row = db.execute('SELECT * FROM nodes WHERE id=?', (key,)).fetchone()
        if not row:
            raise ValueError('This folder is outside the snapshot.')
        if gaps:
            return _gap_page(db, info, row, kind, offset, search, version)
        view = _view(db, info, row, metric, mode, large=='1', offset, search)
        if 'gap_counts' in info:
            view['gap_counts'] = _gap_counts(db, info, row)
    view['alternate'] = _matching_folder(config, cache, '1' if pool == 'all' else 'all', view['trail'])
    return view

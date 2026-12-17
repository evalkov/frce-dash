"""Index a completed BeeGFS report locally. No traversal or job submission."""

from contextlib import closing, contextmanager
from datetime import datetime, date
import fcntl
import gzip
import json
import math
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
from urllib.parse import quote_from_bytes
from zoneinfo import ZoneInfo

from .inventory import inventory_path

GIB = 1024**3
REPORTS = ('summary.md', 'errors.tsv', 'folders_direct.tsv', 'all_dirs.tsv.gz')


@contextmanager
def report_lock(receipt):
    """Protect a single map from concurrent submissions and imports."""
    receipt.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with receipt.with_suffix('.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
        else:
            yield True


def import_job(profiles, job, pool='all'):
    if profiles.setup or not profiles.config.get('beegfs_path'):
        raise ValueError('Choose a BeeGFS folder in Profile & lab before importing a scan.')
    if not re.fullmatch(r'[1-9][0-9]{0,17}', job or ''):
        raise ValueError('Specify the numeric Slurm job ID with --job-id.')
    config = profiles.config
    cache, _ = profiles.paths(config)
    receipt = inventory_path(config, cache, pool).with_suffix('.job.json')
    with report_lock(receipt) as acquired:
        if not acquired:
            raise ValueError('Another dashboard is updating this map. Try again after it finishes.')
        result = fetch_report(config, cache, job, pool)
        if pool == '1':
            try:
                pending = json.loads(receipt.read_text())
                if isinstance(pending, dict) and pending.get('job') == job:
                    receipt.unlink(missing_ok=True)
            except (OSError, ValueError):
                pass
    return result


def fetch_report(config, cache, job, pool):
    if not re.fullmatch(r'[1-9][0-9]{0,17}', job or ''):
        raise ValueError('Specify the numeric Slurm job ID with --job-id.')
    target = inventory_path(config, cache, pool)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Use the same validated account and fixed scratch location as the app.
    prefix = 'pool1_results' if pool == '1' else 'results'
    reports = ('pool1.json', *REPORTS[1:]) if pool == '1' else REPORTS
    remote = f"{config['hosts']['compute']}:/scratch/cluster_scratch/{config['account']}/beegfs_scan/{prefix}_{job}"
    with tempfile.TemporaryDirectory(dir=target.parent) as staging:
        subprocess.run(['scp', '-q', '-B', '-o', 'StrictHostKeyChecking=yes', '-o', 'ControlPath=none',
                        '-o', 'ConnectTimeout=12', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3',
                        *(f'{remote}/{name}' for name in reports), staging], check=True, timeout=300)
        return build_inventory(Path(staging), target, config['beegfs_path'].rstrip('/'), job, pool)


def _pool1_summary(directory, root, job):
    info = json.loads((directory / 'pool1.json').read_text())
    counts = ('checked_files', 'checked_dirs', 'unverified', 'unreadable', 'pending', 'folders',
              'files', 'bytes', 'big_direct', 'big_total')
    fields = {'pool', 'job', 'root', 'finished', 'targets', 'gib', 'linked_gib', 'partial', *counts}
    if (not isinstance(info, dict) or set(info) != fields or info['pool'] != '1'
            or info['job'] != job or info['root'] != root):
        raise ValueError('The Pool 1 report does not match this job and BeeGFS folder.')
    targets = info.pop('targets')
    if (not isinstance(targets, list) or not targets
            or any(type(n) is not int or not 1 <= n <= 65535 for n in targets)
            or len(set(targets)) != len(targets)):
        raise ValueError('Missing or invalid Pool 1 target membership.')
    if (any(type(info[k]) is not int or info[k] < 0 for k in counts)
            or any(type(info[k]) not in (int, float) or not math.isfinite(info[k]) or info[k] < 0
                   for k in ('gib', 'linked_gib'))
            or not isinstance(info['finished'], str) or not datetime.fromisoformat(info['finished']).tzinfo
            or info['partial'] is not bool(info['pending']) or not 1 <= info['folders'] <= info['checked_dirs']
            or info['unverified'] > info['unreadable']
            or info['files'] + info['unverified'] > info['checked_files']
            or info['linked_gib'] > info['gib'] or info['gib'] != round(info['bytes']/GIB, 1)):
        raise ValueError('Invalid Pool 1 scan totals.')
    info['target_count'] = len(targets)
    return info


def _summary(directory, root, job):
    text = (directory / 'summary.md').read_text(errors='replace').split('\n## ', 1)[0]

    def field(pattern):
        match = re.search('^' + pattern + '$', text, re.M)
        if not match:
            raise ValueError('Unexpected or incomplete scan summary.')
        return match.groups()

    if field(r'# Disk usage: `(.+)`')[0] != root:
        raise ValueError('The scan root does not match this profile’s BeeGFS folder.')
    status, = field(r'- Status: (COMPLETE|PARTIAL, [0-9]+ folders not scanned)')
    finished, = field(r'- Finished: (.+)')
    stamp = datetime.strptime(finished, '%Y-%m-%d %H:%M').replace(tzinfo=ZoneInfo('America/New_York'))
    size, files, folders = field(r'- Total: ([0-9.]+) GiB in (\d+) files and (\d+) folders')
    unreadable, = field(r'- Entries that could not be read: (\d+)')
    linked, = field(r'- Data in hard-linked files, counted once per link: ([0-9.]+) GiB')
    big, recursive = field(r'- Folders over 1 GiB: (\d+) by own files, (\d+) including subfolders')
    return dict(root=root, job=job, finished=stamp.isoformat(), partial=status!='COMPLETE',
                pending=int(status.split()[1]) if status!='COMPLETE' else 0,
                unreadable=int(unreadable), linked_gib=float(linked), gib=float(size),
                files=int(files), folders=int(folders), big_direct=int(big), big_total=int(recursive))


_RAW_NAME = '[bytes] '
_RAW_COMPONENT = '/' + _RAW_NAME
_NON_UTF8 = re.compile(r'[\udc80-\udcff]')


def _display_name(name):
    # SQLite TEXT cannot bind surrogateescaped Unix names. Reserve a label and
    # quote the original bytes, including real names that start with the label.
    if name.startswith(_RAW_NAME) or _NON_UTF8.search(name):
        return _RAW_NAME + quote_from_bytes(name.encode('utf-8', 'surrogateescape'))
    return name


def _path(raw, info):
    root = info['root']
    # Reverse the scanner's escaping for literal backslashes, tabs and newlines.
    path = raw
    if '\\' in raw:
        path = re.sub(r'\\([\\tn])', lambda m: {'t':'\t', 'n':'\n', '\\':'\\'}[m[1]], raw)
    if (path != root and not path.startswith(root + '/')) or any(
            p in path + '/' for p in ('//', '/../', '/./', '\0')):
        raise ValueError('Unexpected path in scan report.')
    if _RAW_COMPONENT in path or (not path.isascii() and _NON_UTF8.search(path)):
        info['encoded_prefix'] = _RAW_NAME
        return root + '/'.join(map(_display_name, path[len(root):].split('/')))
    return path


def _index(db, directory, info):
    db.execute('''CREATE TABLE nodes (
        id INTEGER PRIMARY KEY, parent INTEGER, name TEXT, own INTEGER, size INTEGER,
        own_files INTEGER, files INTEGER, newest TEXT, first INTEGER, last INTEGER,
        gaps INTEGER DEFAULT 0, UNIQUE(parent, name))''')
    root = info['root']
    # Sorted paths put a directory's descendants in one contiguous interval,
    # even when siblings like "run-2" sort between "run" and "run/child".
    # Keep only the open ancestors in memory, with sums for reconciliation.
    stack = []
    direct = total = size_sum = file_sum = number = 0

    def close_branch(end):
        path, key, first, remaining, files = stack.pop()
        if remaining or files:
            raise ValueError('Folder totals do not match the scan records.')
        db.execute('UPDATE nodes SET first=?, last=? WHERE id=?', (first, end, key))

    with gzip.open(directory / 'all_dirs.tsv.gz', 'rt', encoding='utf-8', errors='surrogateescape', newline='\n') as source:
        if source.readline() != 'direct_bytes\ttotal_bytes\tdirect_files\ttotal_files\tnewest_file\tpath\n':
            raise ValueError('Unrecognized directory inventory.')
        for number, line in enumerate(source, 1):
            own, size, n, files, newest, raw = line.rstrip('\n').split('\t')
            own, size, n, files = map(int, (own, size, n, files))
            if not (0 <= own <= size and 0 <= n <= files):
                raise ValueError('Invalid scan totals.')
            newest = None if newest == '-' else date.fromisoformat(newest).isoformat()
            path = _path(raw, info)
            parent, _, name = path.rpartition('/')
            if number == 1:
                if (path != root or files != info['files'] or round(size / GIB, 1) != info['gib']
                        or size != info.get('bytes', size)):
                    raise ValueError('Directory inventory does not match the summary.')
                parent_id = 0
            else:
                while stack and parent != stack[-1][0] and not parent.startswith(stack[-1][0] + '/'):
                    close_branch(number - 1)
                if not stack or stack[-1][0] != parent:
                    key = stack[-1][1] if stack else 0
                    node = db.execute('SELECT id, size-own, files-own_files FROM nodes WHERE parent=? AND name=?',
                                      (key, parent.rsplit('/', 1)[-1])).fetchone()
                    if not node or (stack and parent.rpartition('/')[0] != stack[-1][0]) or (not stack and parent != root):
                        raise ValueError('Missing parent in directory inventory.')
                    stack.append([parent, node[0], number, node[1], node[2]])
                parent_id = stack[-1][1]
                stack[-1][3] -= size
                stack[-1][4] -= files
            db.execute('INSERT INTO nodes(id,parent,name,own,size,own_files,files,newest) VALUES(?,?,?,?,?,?,?,?)',
                       (number, parent_id, name, own, size, n, files, newest))
            direct += own > GIB
            total += size > GIB
            size_sum += own
            file_sum += n
    while stack:
        close_branch(number)
    if (number, file_sum, direct, total) != (info['folders'], info['files'], info['big_direct'], info['big_total']) or (
            not number or size_sum != db.execute('SELECT size FROM nodes WHERE id=1').fetchone()[0]):
        raise ValueError('Incomplete inventory. The previous snapshot has been kept.')


def _gap_kind(reason):
    if reason.casefold() in ('permission denied', 'operation not permitted'):
        return 'denied'
    if reason == 'unverified placement':
        return 'unverified'
    if reason == 'not scanned: time limit':
        return 'pending'
    return 'other'


def _annotate(db, directory, info):
    root = info['root']

    def ancestors(path):
        key = 1
        yield key
        if path == root:
            return
        for name in path[len(root)+1:].split('/'):
            row = db.execute('SELECT id FROM nodes WHERE parent=? AND name=?', (key, name)).fetchone()
            if not row:
                break
            key = row[0]
            yield key

    # A blocked directory usually has no node of its own. Associate each
    # original path with the nearest indexed ancestor, even for root-only gaps.
    db.execute('''CREATE TABLE scan_gaps(
        node INTEGER NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, reason TEXT NOT NULL)''')
    groups = {}
    kinds = {}
    with (directory / 'errors.tsv').open(encoding='utf-8', errors='surrogateescape', newline='\n') as report:
        for line in report:
            reason, raw = line.rstrip('\n').split('\t', 1)
            reason = reason.encode('utf-8', 'surrogateescape').decode('utf-8', 'replace')
            path = _path(raw, info)
            ids = list(ancestors(path))
            kind = _gap_kind(reason)
            kinds[kind] = kinds.get(kind, 0) + 1
            db.execute('INSERT INTO scan_gaps VALUES(?,?,?,?)', (ids[-1], kind, path, reason))
            db.executemany('UPDATE nodes SET gaps=gaps+1 WHERE id=?', ((i,) for i in ids))
            group = path[len(root)+1:].partition('/')[0] or root
            row = groups.setdefault(group, dict(name=group, id=ids[1] if len(ids)>1 else None, count=0))
            row['count'] += 1
    pending = kinds.get('pending', 0)
    unverified = kinds.get('unverified', 0)
    errors = sum(kinds.values()) - pending
    if ((errors, pending) != (info['unreadable'], info['pending'])
            or unverified != info.get('unverified', unverified)):
        raise ValueError('Coverage counts do not match the scan summary.')
    info['gaps'] = sorted(groups.values(), key=lambda g: -g['count'])
    info['gap_counts'] = kinds
    db.execute('CREATE INDEX gaps_by_node ON scan_gaps(node,kind)')
    # The compressed inventory's date includes descendants. The direct report
    # supplies a separate date only for folders with over 1 GiB of own files.
    db.execute('CREATE TABLE dates(id INTEGER PRIMARY KEY, latest TEXT)')
    with (directory / 'folders_direct.tsv').open(encoding='utf-8', errors='surrogateescape', newline='\n') as report:
        if report.readline() != 'GiB\tfiles\tnewest_file\tpath\n':
            raise ValueError('Unrecognized direct folder report.')
        for line in report:
            gib, files, latest, raw = line.rstrip('\n').split('\t')
            path = _path(raw, info)
            ids = list(ancestors(path))
            size, n = db.execute('SELECT own,own_files FROM nodes WHERE id=?', (ids[-1],)).fetchone()
            if (len(ids) != path.count('/')-root.count('/')+1 or size <= GIB
                    or int(files) != n or float(gib) != float(f'{size/GIB:.2f}')):
                raise ValueError('Direct sizes do not match the inventory.')
            db.execute('INSERT INTO dates VALUES(?,?)', (ids[-1], None if latest=='-' else date.fromisoformat(latest).isoformat()))
    if db.execute('SELECT count(*) FROM dates').fetchone()[0] != info['big_direct']:
        raise ValueError('Incomplete direct folder report.')


def build_inventory(directory, target, root, job, pool='all'):
    if pool not in ('all', '1'):
        raise ValueError('Unknown BeeGFS pool.')
    info = (_pool1_summary if pool == '1' else _summary)(directory, root, job)
    info['pool'] = pool
    with tempfile.TemporaryDirectory(dir=target.parent) as private:
        temporary = Path(private) / 'inventory.sqlite'
        temporary.touch(mode=0o600)
        with closing(sqlite3.connect(temporary)) as db, db:
            db.execute('PRAGMA temp_store=MEMORY')
            _index(db, directory, info)
            _annotate(db, directory, info)
            for field in ('size', 'files'):
                db.execute(f'CREATE INDEX child_{field} ON nodes(parent, {field} DESC)')
            db.execute('CREATE TABLE snapshot(data TEXT)')
            db.execute('INSERT INTO snapshot VALUES (?)', (json.dumps(info),))
        temporary.replace(target)
    return info

"""Three-level maps from bounded checks and the read-only local file index."""

from concurrent.futures import ThreadPoolExecutor
from itertools import groupby
import json
from operator import itemgetter
import os
import subprocess
import time
import zlib

from .folder_history import MAX_FOLDER_LEVEL, iso
from .folder_index import file_uid
from .folder_scan import preflight
from .index_scan import IndexSession, ScanCancelled


def collect_levels(config, stopped, progress, budget=45, preflight_fn=preflight, session_factory=IndexSession,
                   previous=None):
    """Use one read-only stream per access account under a common deadline."""
    started = time.time()
    deadline = time.monotonic() + budget
    targets, discovery = preflight_fn(config)
    root = config['beegfs_path'].rstrip('/')
    if discovery['gaps']:
        raise ValueError('Lab folder discovery incomplete')
    if previous and set(previous['targets']) != set(targets):
        raise ValueError('Pool 1 membership changed between passes')
    scopes = discovery['scopes']

    def worker(service):
        selected = [scope for scope in scopes if bool(scope['service']) == service]
        covered, files, gaps = {}, [], []
        if not selected:
            return covered, files, gaps
        last = 0
        try:
            with session_factory(config, discovery['host'], targets, service, stopped, deadline) as session:
                command = dict(op='levels', scopes=selected)
                if previous:
                    command['covered'] = previous['covered']
                for event in session.request(command):
                    kind = event['kind']
                    if kind in ('heartbeat', 'done'):
                        continue
                    path = event['path']
                    folder = os.path.dirname(path) if kind == 'file' else path
                    if (os.path.normpath(path) != path or not (folder == root or folder.startswith(root+'/'))
                            or folder[len(root):].count('/') > MAX_FOLDER_LEVEL):
                        raise ValueError('Invalid path in three-level response')
                    if kind == 'covered':
                        covered[path] = time.time()
                    elif kind == 'gap':
                        gaps.append(dict(path=path, message=event['message'][:500]))
                    elif kind == 'file' and event['placement'] == 'pool1':
                        files.append((path, event['identity'], int(event['allocated']), float(event['modified']),
                                      event.get('uid'), event.get('verified', time.time())))
                    else:
                        raise ValueError('Unexpected three-level response')
                    if time.monotonic()-last >= 1:
                        last = time.monotonic()
                        progress(service, len(covered), len(files))
        except ScanCancelled:
            raise
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            # Remote timeout rounds down to whole seconds.
            timed_out = isinstance(exc, TimeoutError) or time.monotonic() >= deadline - 1
            reason = 'Three-level time limit reached' if timed_out else str(exc)
            gaps.append(dict(path=root, message=reason[:500]))
        progress(service, len(covered), len(files))
        return covered, files, gaps

    covered, files, gaps = {}, [], []
    with ThreadPoolExecutor(max_workers=2) as executor:
        for measured, records, errors in executor.map(worker, (False, True)):
            covered.update(measured)
            files.extend(records)
            gaps.extend(errors)
    if stopped():
        raise ScanCancelled()
    if previous:
        started = previous['started']
        prior = set(previous['covered'])
        files.extend(row for row in previous['files'] if os.path.dirname(row[0]) in prior)
        for path in prior:
            covered[path] = previous.get('checked_at', {}).get(path, previous['finished'])
    if not covered:
        raise ValueError(gaps[0]['message'] if gaps else 'No folders verified')
    after, final = preflight_fn(config)
    if set(after) != set(targets):
        raise ValueError('Pool 1 membership changed during the scan')
    def scope_keys(items):
        return {(r['path'], r['shallow'], r['service']) for r in items}

    if final['gaps'] or scope_keys(final['scopes']) != scope_keys(scopes):
        gaps.append(dict(path=root, message='Directory list changed during this check'))
    timed_out = any(g['message'] == 'Three-level time limit reached' for g in gaps)
    return dict(started=started, finished=time.time(), targets=targets, covered=sorted(covered), timed_out=timed_out,
                files=files, gaps=gaps, checked_at=covered)


def _load_cache(history, targets):
    """One compact record per lab. Empty directory checks also supersede old files."""
    with history.connect() as db:
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='level_cache'").fetchone():
            row = db.execute('SELECT readings FROM level_cache WHERE scope=? AND targets=?',
                             (history.scope, targets)).fetchone()
            if row:
                return json.loads(zlib.decompress(row[0]))
    return dict(parents={}, complete_at=None)


def _refresh_cache(history, cache, result):
    # An interrupted listing must not replace previously covered directories.
    # A complete pass also establishes that absent branches are gone.
    if not result['gaps']:
        cache.update(parents={}, complete_at=result['finished'])
    updated = {}
    for path in result['covered']:
        if history.checked_path(path) != path or path[len(history.root):].count('/') > MAX_FOLDER_LEVEL:
            raise ValueError('Folder outside three-level view')
        checked = result.get('checked_at', {}).get(path, result['finished'])
        updated[path] = (checked, [])
    for path, identity, size, modified, *extra in result['files']:
        parent, name = os.path.split(path)
        if parent not in updated:
            continue
        uid = extra[0] if extra else None
        verified = extra[1] if len(extra) > 1 else updated[parent][0]
        if uid is not None and (type(uid) is not int or not 0 <= uid < 2**32):
            raise ValueError('Invalid file owner')
        if not 0 <= size < 2**63 or not name or name in ('.', '..'):
            raise ValueError('Invalid shallow file')
        updated[parent][1].append((name, str(identity), size, modified, uid, verified))
    cache['parents'].update(updated)


def _superseded(db, parent, checked, completed):
    # A newer listing wins even if it found no files or reused old placements.
    directory = db.execute('SELECT checked_at FROM directories WHERE path=?', (parent,)).fetchone()
    if directory is not None:
        if directory[0] is not None and directory[0] >= checked:
            return True
    else:
        if completed is not None and completed >= checked:
            return True
        # During indexing, only a newer listing that checked children can
        # establish absence. A shallow parent lists its direct files only.
        ancestor = os.path.dirname(parent)
        while ancestor not in ('', '/'):
            row = db.execute('SELECT checked_at,shallow,stamp FROM directories WHERE path=?',
                             (ancestor,)).fetchone()
            if row is not None:
                if row['stamp'] and not row['shallow'] and row['checked_at'] >= checked:
                    return True
                break
            ancestor = os.path.dirname(ancestor)
    return db.execute('SELECT 1 FROM entries WHERE parent=? AND verified>=? LIMIT 1',
                      (parent, checked)).fetchone() is not None


def _alias(old, new):
    """Use a stable path for matching hard links and newer evidence for conflicts."""
    if old is None:
        return new
    if old[2:5] == new[2:5]:
        canonical = old if old[0] < new[0] else new
        return (*canonical[:-1], max(old[-1], new[-1]))
    return min(old, new, key=lambda row: (-row[-1], row[0]))


def _shallow_files(db, cache, include_index, completed):
    """Choose the newest listing for each directory, retaining hard-link aliases in storage."""
    files = {}
    db.execute('CREATE TEMP TABLE refreshed(parent TEXT PRIMARY KEY) WITHOUT ROWID')
    if completed is not None and (cache['complete_at'] or 0) <= completed:
        cache['complete_at'] = None
    for parent in list(cache['parents']):
        checked, records = cache['parents'][parent]
        if include_index and _superseded(db, parent, checked, completed):
            if completed is not None and cache['complete_at'] is None:
                del cache['parents'][parent]
            continue
        db.execute('INSERT INTO refreshed VALUES (?)', (parent,))
        for name, identity, size, modified, uid, verified in records:
            row = (parent+'/'+name, parent, size, modified, uid, verified)
            files[identity] = _alias(files.get(identity), row)
    return files


def _aggregate(db, root, cache, include_index, completed, started, finished, stopped):
    totals = {root: [0, 0, 0, 0]}
    owners = {}
    verified_bytes = verified_files = cached_files = 0
    oldest = newest = None
    recent_since = finished - 7*86400

    def visible(parent):
        parts = parent[len(root)+1:].split('/', MAX_FOLDER_LEVEL)
        if len(parts) <= MAX_FOLDER_LEVEL:
            return parent
        return root + '/' + '/'.join(parts[:MAX_FOLDER_LEVEL])

    def add(record):
        nonlocal verified_bytes, verified_files, cached_files, oldest, newest
        _, parent, size, modified, uid, verified = record
        path = visible(parent)
        row = totals.setdefault(path, [0, 0, 0, 0])
        row[0] += size
        if path == parent:
            row[1] += size
        if recent_since <= modified <= finished:
            row[2] += size
        row[3] += 1
        owners[uid] = owners.get(uid, 0) + size
        if verified >= started:
            verified_files += 1
            verified_bytes += size
        else:
            cached_files += 1
            oldest = min(oldest, verified) if oldest is not None else verified
            newest = max(newest, verified) if newest is not None else verified

    shallow = _shallow_files(db, cache, include_index, completed)
    if include_index:
        # Group identities in a single streaming read. A target change
        # invalidates old placements (verified=0).
        rows = db.execute("""SELECT identity,path,parent,allocated,modified,stamp,verified
            FROM entries WHERE placement='pool1' AND verified>0
            AND parent NOT IN (SELECT parent FROM refreshed)
            ORDER BY identity""")
        complete_at = cache['complete_at']
        for i, (identity, aliases) in enumerate(groupby(rows, itemgetter(0))):
            if i and i % 32768 == 0 and stopped():
                raise ScanCancelled()
            chosen = shallow.pop(identity, None)
            for _, path, parent, size, modified, stamp, verified in aliases:
                if complete_at and verified < complete_at and visible(parent) not in cache['parents']:
                    continue
                chosen = _alias(chosen, (path, parent, size, modified, file_uid(stamp), verified))
            if chosen is not None:
                add(chosen)
    for record in shallow.values():
        add(record)

    for depth in range(MAX_FOLDER_LEVEL, 0, -1):
        for path in [p for p in totals if p[len(root):].count('/') == depth]:
            parent = totals.setdefault(os.path.dirname(path), [0, 0, 0, 0])
            for i in (0, 2, 3):
                parent[i] += totals[path][i]
    unknown = owners.pop(None, 0)
    evidence = dict(estimated=True, unfinished=True, level=MAX_FOLDER_LEVEL,
                    verified_files=verified_files, verified_bytes=str(verified_bytes),
                    cached_files=cached_files, cached_bytes=str(totals[root][0]-verified_bytes),
                    cached_from=iso(oldest), cached_until=iso(newest), recent_since=iso(recent_since),
                    unknown_owner_bytes=str(unknown),
                    owner_bytes={str(uid): str(size) for uid, size in owners.items()})
    return totals, evidence


def _publish(history, index, started, finished, stopped, result=None):
    # Processing the file index must never hold a lock on the history map.
    with index.connect() as db:
        db.execute('BEGIN')
        state = index._state(db)
        indexed_targets = state.get('targets', [])
        targets = sorted(set(result['targets'] if result else indexed_targets))
        if not targets:
            raise ValueError('Pool 1 targets unavailable')
        key = json.dumps(targets)
        cache = _load_cache(history, key)
        prior_coverage = (len(cache['parents']), cache['complete_at'])
        completed = None
        if result:
            _refresh_cache(history, cache, result)
        else:
            pending = db.execute('SELECT COUNT(*) FROM pending').fetchone()[0]
            error_count = db.execute('SELECT COUNT(*) FROM errors').fetchone()[0]
            if not state.get('active', True) and not pending and not error_count:
                completed = state.get('finished', finished)
        totals, evidence = _aggregate(db, history.root, cache, set(targets) == set(indexed_targets), completed,
                                      started, finished, stopped)
        evidence['last_full_at'] = iso(state.get('last_full_at'))
        evidence['last_full_complete'] = state.get('last_full_complete', False)
        if result:
            evidence.update(mode='levels', checked_folders=len(result['covered']), check_gaps=len(result['gaps']))
            message = 'Only direct files through level 3 were checked. Deeper coverage is incomplete.'
            errors = result['gaps'][:999]
        else:
            checked = db.execute('SELECT COUNT(*) FROM directories WHERE checked_at>=?', (started,)).fetchone()[0]
            errors = [dict(r) for r in db.execute('SELECT path,message FROM errors LIMIT 999')]
            evidence.update(mode='background', checked_folders=checked, pending_folders=pending,
                            check_gaps=error_count, unfinished=completed is None)
            message = f'Partial background update. {pending} folders pending, {error_count} errors.'
    gaps = [dict(path=history.root, message=message), *errors] if completed is None else []
    readings = None
    if result or prior_coverage != (len(cache['parents']), cache['complete_at']):
        readings = zlib.compress(json.dumps(cache, separators=(',', ':')).encode(), level=1)
    if stopped():
        raise ScanCancelled()
    # Commit the immutable chart and its supporting shallow observations together.
    with history.connect() as db:
        scan = db.execute("""INSERT INTO scans(scope,started,finished,state,gaps)
                          VALUES (?,?,?,?,?)""",
                          (history.scope, started, finished, 'partial' if gaps else 'complete',
                           json.dumps(gaps))).lastrowid
        if readings is not None:
            db.execute("""CREATE TABLE IF NOT EXISTS level_cache (
                scope TEXT PRIMARY KEY, targets TEXT, readings BLOB)""")
            db.execute('INSERT OR REPLACE INTO level_cache VALUES (?,?,?)', (history.scope, key, readings))
        db.execute('INSERT INTO scan_metadata VALUES (?,?)', (scan, json.dumps(evidence)))
        db.executemany('INSERT INTO dirs VALUES (?,?,?,?,?,?,?,?)',
                       ((scan, p, os.path.dirname(p) if p != history.root else '', p.count('/'), *v)
                        for p, v in totals.items()))
        history.prune(db, finished)
        if stopped():
            raise ScanCancelled()
    return evidence


def publish_levels(history, index, result, stopped=lambda: False):
    """Publish covered direct files together with retained estimates for other paths."""
    return _publish(history, index, result['started'], result['finished'], stopped, result)


def publish_background(history, index, started, stopped=lambda: False):
    """Publish a checkpoint from committed local observations only."""
    return _publish(history, index, started, time.time(), stopped)

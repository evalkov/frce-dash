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
from .index_probe import RECENT_DEPTH
from .index_scan import IndexSession, ScanCancelled
from .recent_scan import highlights


def _readable_scopes(root, discovery):
    """Isolate failed top-level listings only when the root has already routed them."""
    blocked = {g['path'] for g in discovery['gaps']}
    scopes = discovery['scopes']
    if blocked:
        routed = {s['path'] for s in scopes if s['shallow'] and os.path.dirname(s['path']) == root
                  and os.path.normpath(s['path']) == s['path']}
        if not blocked <= routed or not any(s['path'] == root and s['shallow'] for s in scopes):
            raise ValueError('Lab folder discovery incomplete')
        scopes = [s for s in scopes if s['path'] not in blocked and os.path.dirname(s['path']) not in blocked]
    # A continuation must compare against the original account assignments.
    return [dict(scope) for scope in scopes], blocked


def _fits(command):
    # IndexSession sends ASCII-escaped JSON with a trailing newline.
    return len(json.dumps(command)) < 1_000_000


def _level_command(scopes, service, discover, previous):
    selected = [s for s in scopes if bool(s['service']) == service]
    command = dict(op='levels', scopes=selected)
    if discover:
        command['discover'] = True
        if previous and previous.get('remaining'):
            queued = previous['remaining'][service]
            # Only an interrupted, non-shallow parent can rediscover a completed child.
            skip = [p for p in previous['covered'] if queued.get(os.path.dirname(p)) is False]
            resumes = [dict(path=p, shallow=shallow) for p, shallow in queued.items()]
            candidate = dict(command, scopes=resumes, skip=skip)
            if _fits(candidate):
                return candidate
    if previous:
        # If the outstanding queue is too big, rediscover it without repeating file checks.
        command['covered'] = previous['covered']
    return command


def can_continue(result):
    if not result.get('remaining'):
        return len(json.dumps(result['covered'])) < 850000
    return any(result['remaining'].values()) and all(
        _fits(_level_command(result['scopes'], service, True, result)) for service in (False, True))


def collect_levels(config, stopped, progress, budget=45, preflight_fn=preflight, session_factory=IndexSession,
                   previous=None, preview=None, recent_hints=None):
    """Use one read-only stream per access account under a common deadline."""
    if stopped():
        raise ScanCancelled()
    started = time.time()
    deadline = time.monotonic() + budget
    targets, discovery = preflight_fn(config)
    if stopped():
        raise ScanCancelled()
    root = config['beegfs_path'].rstrip('/')
    scopes, blocked = _readable_scopes(root, discovery)
    recent = recent_hints is not None
    timeout_message = 'Recent scan time limit reached' if recent else 'Three-level time limit reached'
    if recent and (preview is None or previous):
        raise ValueError('A recent check needs a fresh preview')
    checks = scopes
    if previous and set(previous['targets']) != set(targets):
        raise ValueError('Pool 1 membership changed between passes')
    def scope_keys(items):
        return {(s['path'], s['shallow'], s['service']) for s in items}
    if previous and previous.get('scopes') and (scope_keys(previous['scopes']) != scope_keys(scopes)
                                               or previous.get('blocked', set()) != blocked):
        raise ValueError('Folder access changed between passes. Please start a new scan.')
    if preview is not None:
        checks = preview.begin(targets, scopes, started, recent_hints=recent_hints)
        for gap in discovery['gaps']:
            preview.gap(gap['path'], gap['message'][:500])
    for scope in scopes:
        scope.pop('modified', None)
    if stopped():
        raise ScanCancelled()
    remaining = {False:{}, True:{}}

    def worker(service):
        covered, files, gaps = {}, [], []
        command = _level_command(checks, service, preview is not None, previous)
        if recent:
            command['recent'] = True
        selected = command['scopes']
        if not selected:
            return covered, files, gaps
        queue = remaining[service]
        if preview is not None:
            queue.update((s['path'], s['shallow']) for s in selected)
        pending = {}
        last = 0
        try:
            with session_factory(config, discovery['host'], targets, service, stopped, deadline) as session:
                for event in session.request(command):
                    kind = event['kind']
                    if kind in ('heartbeat', 'done'):
                        continue
                    path = event['path']
                    folder = os.path.dirname(path) if kind == 'file' else path
                    if (os.path.normpath(path) != path or not (folder == root or folder.startswith(root+'/'))
                            or folder[len(root):].count('/') > (RECENT_DEPTH if recent else MAX_FOLDER_LEVEL)):
                        raise ValueError('Invalid path in folder response')
                    if recent and folder not in queue and not (kind == 'discovered' and any(
                            not s['shallow'] and path.startswith(s['path']+'/') for s in selected)):
                        raise ValueError('Unexpected folder outside the recent check')
                    if kind == 'discovered' and preview is not None:
                        preview.discover(path)
                        queue.setdefault(path, False)
                    elif kind == 'covered':
                        covered[path] = time.time()
                        if preview is not None:
                            queue.pop(path, None)
                            preview.replace(path, pending.pop(path, []))
                    elif kind == 'gap':
                        gaps.append(dict(path=path, message=event['message'][:500]))
                        if preview is not None:
                            preview.gap(path, gaps[-1]['message'])
                    elif kind == 'file' and event['placement'] == 'pool1':
                        record = (path, str(event['identity']), int(event['allocated']), float(event['modified']),
                                  event.get('uid'), float(event.get('verified', time.time())))
                        if not 0 <= record[2] < 2**63:
                            raise ValueError('Invalid file allocation')
                        files.append(record)
                        if preview is not None:
                            pending.setdefault(folder, []).append(record)
                    else:
                        raise ValueError('Unexpected folder response')
                    if time.monotonic()-last >= 1:
                        last = time.monotonic()
                        progress(service, len(covered), len(files))
        except ScanCancelled:
            raise
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            # Remote timeout rounds down to whole seconds.
            timed_out = isinstance(exc, TimeoutError) or time.monotonic() >= deadline - 1
            reason = timeout_message if timed_out else str(exc)
            gaps.append(dict(path=root, message=reason[:500]))
        progress(service, len(covered), len(files))
        return covered, files, gaps

    covered, files, gaps = {}, [], list(discovery['gaps'])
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
    final_scopes, final_blocked = _readable_scopes(root, final)
    if final_blocked != blocked or scope_keys(final_scopes) != scope_keys(scopes):
        gaps.append(dict(path=root, message='Directory list changed during this check'))
    timed_out = any(g['message'] == timeout_message for g in gaps)
    if recent and timed_out:
        gaps = [g for g in gaps if g['message'] != timeout_message]
    return dict(started=started, finished=time.time(), targets=targets, covered=sorted(covered), timed_out=timed_out,
                files=files, gaps=gaps, checked_at=covered, scopes=scopes, blocked=blocked, recent=recent,
                remaining=remaining if preview is not None and not recent else None)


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
    recent = result.get('recent', False)
    if not recent and not result['gaps']:
        # A complete three-level pass only establishes absence down to the
        # third ring. Keep deeper readings under branches that still exist.
        present = set(result['covered'])
        deeper = {p: entry for p, entry in cache['parents'].items()
                  if p not in present and _visible(history.root, p) in present}
        cache.update(parents=deeper, complete_at=result['finished'])
    updated = {}
    for path in result['covered']:
        if (history.checked_path(path) != path or
                path[len(history.root):].count('/') > (RECENT_DEPTH if recent else MAX_FOLDER_LEVEL)):
            raise ValueError('Folder outside scan depth')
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


def _shallow_records(db, cache, include_index, completed):
    """Choose the newest listing for each directory, retaining hard-link aliases in storage."""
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
            yield identity, (parent+'/'+name, parent, size, modified, uid, verified)


def _visible(root, parent):
    parts = parent[len(root)+1:].split('/', MAX_FOLDER_LEVEL)
    if len(parts) <= MAX_FOLDER_LEVEL:
        return parent
    return root + '/' + '/'.join(parts[:MAX_FOLDER_LEVEL])


def _indexed_records(db, root, cache, stopped):
    """Stream eligible indexed aliases in identity order after the shallow listings."""
    rows = db.execute("""SELECT identity,path,parent,allocated,modified,stamp,verified
        FROM entries WHERE placement='pool1' AND verified>0
        AND parent NOT IN (SELECT parent FROM refreshed)
        ORDER BY identity""")
    complete_at = cache['complete_at']
    for i, (identity, path, parent, size, modified, stamp, verified) in enumerate(rows):
        if i and i % 32768 == 0 and stopped():
            raise ScanCancelled()
        if complete_at and verified < complete_at and _visible(root, parent) not in cache['parents']:
            continue
        yield identity, (path, parent, size, modified, file_uid(stamp), verified)


def _aggregate(db, root, cache, include_index, completed, started, finished, stopped, recent=False):
    totals = {root: [0, 0, 0, 0]}
    owners = {}
    verified_bytes = verified_files = cached_files = 0
    oldest = newest = None
    recent_since = finished - 7*86400
    fresh = {}

    def add(record):
        nonlocal verified_bytes, verified_files, cached_files, oldest, newest
        _, parent, size, modified, uid, verified = record
        path = _visible(root, parent)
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
            if recent:
                fresh[path] = fresh.get(path, 0) + size
        else:
            cached_files += 1
            oldest = min(oldest, verified) if oldest is not None else verified
            newest = max(newest, verified) if newest is not None else verified

    shallow = {}
    for identity, record in _shallow_records(db, cache, include_index, completed):
        shallow[identity] = _alias(shallow.get(identity), record)
    if include_index:
        for identity, aliases in groupby(_indexed_records(db, root, cache, stopped), itemgetter(0)):
            chosen = shallow.pop(identity, None)
            for _, record in aliases:
                chosen = _alias(chosen, record)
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
    if recent:
        evidence['highlights'] = highlights(fresh)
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
        recent = bool(result and result.get('recent'))
        totals, evidence = _aggregate(db, history.root, cache, set(targets) == set(indexed_targets), completed,
                                      started, finished, stopped, recent)
        evidence['last_full_at'] = iso(state.get('last_full_at'))
        evidence['last_full_complete'] = state.get('last_full_complete', False)
        if result:
            evidence.update(mode='recent' if recent else 'levels', checked_folders=len(result['covered']),
                            check_gaps=len(result['gaps']))
            if recent:
                evidence['timed_out'] = result.get('timed_out', False)
                message = 'Only selected active folders were checked. Other locations may be missing or out of date.'
            else:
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

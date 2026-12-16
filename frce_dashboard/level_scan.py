"""Manual three-level refresh. Never advance or modify the recursive inventory."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
import subprocess
import time

from .folder_history import MAX_FOLDER_LEVEL, iso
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
        covered, files, gaps = set(), [], []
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
                        covered.add(path)
                    elif kind == 'gap':
                        gaps.append(dict(path=path, message=event['message'][:500]))
                    elif kind == 'file' and event['placement'] == 'pool1':
                        files.append((path, event['identity'], int(event['allocated']), float(event['modified'])))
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

    covered, files, gaps = set(), [], []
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
        covered.update(prior)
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
                files=files, gaps=gaps)


def publish_levels(history, index, result, stopped=lambda: False):
    """Refresh only covered direct files. Roll older local allocations into level 3."""
    root = history.root
    started, finished = result['started'], result['finished']
    covered = set(result['covered'])
    for path in covered:
        if history.checked_path(path) != path or path[len(root):].count('/') > MAX_FOLDER_LEVEL:
            raise ValueError('Folder outside three-level view')
    fresh = {}
    for path, identity, size, modified in sorted(result['files']):
        parent = os.path.dirname(path)
        if parent in covered and size >= 0:
            fresh.setdefault(identity, (parent, size, modified))
    totals = {root: [0, 0, 0, 0]}

    def visible_path(parent):
        if parent == root:
            return root
        parts = parent[len(root)+1:].split('/', MAX_FOLDER_LEVEL)
        return root + '/' + '/'.join(parts[:MAX_FOLDER_LEVEL])

    def add(parent, size, modified):
        # Direct allocation is only the part stored at this exact level.
        path = visible_path(parent)
        row = totals.setdefault(path, [0, 0, 0, 0])
        row[0] += size
        if path == parent:
            row[1] += size
        if finished-7*86400 <= modified <= finished:
            row[2] += size
        row[3] += 1

    for parent, size, modified in fresh.values():
        add(parent, size, modified)
    verified_bytes = sum(row[0] for row in totals.values())
    cached_files = 0
    oldest = newest = None
    # This reads saved metadata only. Avoid counting aliases from both sources.
    with index.connect() as db:
        state = index._state(db)
        if set(state.get('targets', [])) == set(result['targets']):
            db.execute('CREATE TEMP TABLE refreshed(path TEXT PRIMARY KEY)')
            db.executemany('INSERT INTO refreshed VALUES (?)', ((p,) for p in covered))
            # SQLite's single MIN selects the other fields from the same
            # canonical file row, as in the full inventory.
            rows = db.execute("""SELECT MIN(path),identity,parent,allocated,modified,verified
                FROM entries WHERE placement='pool1' AND parent NOT IN (SELECT path FROM refreshed)
                GROUP BY identity""")
            for _, identity, parent, size, modified, verified in rows:
                if identity in fresh:
                    continue
                if not result['gaps'] and visible_path(parent) not in covered:
                    continue
                add(parent, size, modified)
                cached_files += 1
                oldest = min(oldest, verified) if oldest is not None else verified
                newest = max(newest, verified) if newest is not None else verified
    if stopped():
        raise ScanCancelled()
    for depth in range(MAX_FOLDER_LEVEL, 0, -1):
        for path in [p for p in totals if p[len(root):].count('/') == depth]:
            parent = totals.setdefault(os.path.dirname(path), [0, 0, 0, 0])
            for i in (0, 2, 3):
                parent[i] += totals[path][i]
    gaps = [dict(path=root, message='Only direct files through level 3 were checked. Deeper coverage is incomplete.')]
    gaps.extend(result['gaps'][:999])
    evidence = dict(mode='levels', estimated=True, unfinished=True, level=MAX_FOLDER_LEVEL,
                    checked_folders=len(covered), check_gaps=len(result['gaps']),
                    verified_files=len(fresh), verified_bytes=str(verified_bytes),
                    cached_files=cached_files, cached_bytes=str(totals[root][0]-verified_bytes),
                    cached_from=iso(oldest), cached_until=iso(newest),
                    recent_since=iso(finished-7*86400), last_full_at=iso(state.get('last_full_at')))
    # Publish the new map in one short transaction. Never replace the deep queue.
    with history.connect() as db:
        scan = db.execute("""INSERT INTO scans(scope,started,finished,state,gaps)
                          VALUES (?,?,?,'partial',?)""",
                          (history.scope, started, finished, json.dumps(gaps))).lastrowid
        db.execute('INSERT INTO scan_metadata VALUES (?,?)', (scan, json.dumps(evidence)))
        db.executemany('INSERT INTO dirs VALUES (?,?,?,?,?,?,?,?)',
                       ((scan, p, os.path.dirname(p) if p != root else '', p.count('/'), *v)
                        for p, v in totals.items()))
        history.prune(db, finished)
        if stopped():
            raise ScanCancelled()
    return evidence

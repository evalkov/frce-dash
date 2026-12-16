"""Coarse Pool 1 signals from published checkpoints, independent of remote scans."""

import heapq
import json

from .folder_history import iso


DAY = 86400
WEEK = 7 * DAY


def _checkpoint(db, scan_id):
    # Keep large JSON coverage records out of the date-ordering queries.
    scan = db.execute("""SELECT s.*,m.details FROM scans s
                         LEFT JOIN scan_metadata m ON s.id=m.scan WHERE s.id=?""",
                      (scan_id,)).fetchone()
    return scan, json.loads(scan['details'] or '{}')


def _projects(db, scan, root):
    # Use dirs_children(scan,parent) to read exactly two levels. The cryoem
    # parent would duplicate its projects, so omit it and its direct files.
    cryo = root + '/cryoem'
    return {row['path']: row for row in db.execute(
        'SELECT path,bytes,recent FROM dirs WHERE scan=? AND parent IN (?,?) AND path!=?',
        (scan, root, cryo, cryo))}


def _folders(db, scan, root, level):
    if level is None:
        return _projects(db, scan, root), {}
    # CROSS JOIN keeps SQLite probing dirs_children by (scan,parent) for
    # each parent. Deeper files are already included in each folder's bytes.
    levels = db.execute("""
        WITH RECURSIVE levels(path,level,bytes,direct_bytes,recent) AS (
            SELECT path,0,bytes,direct_bytes,recent FROM dirs
            WHERE scan=:scan AND path=:root
            UNION ALL
            SELECT d.path,l.level+1,d.bytes,d.direct_bytes,d.recent
            FROM levels AS l CROSS JOIN dirs AS d ON d.scan=:scan AND d.parent=l.path
            WHERE l.level<:level)
        SELECT * FROM levels""", dict(scan=scan, root=root, level=level))
    folders = {}
    root_bytes = above_bytes = 0
    for row in levels:
        if row['level'] == 0:
            root_bytes = row['bytes']
        if row['level'] < level:
            above_bytes += row['direct_bytes']
        else:
            folders[row['path']] = row
    return folders, dict(root_bytes=str(root_bytes), above_bytes=str(above_bytes))


def _blocked(scan, evidence, root, level):
    """Map coverage gaps to the displayed level, keeping shallower gaps intact."""
    blocked = set()
    if evidence.get('unfinished'):
        return {root}
    paths = [gap['path'] for gap in json.loads(scan['gaps'])]
    paths.extend(s['path'] for s in evidence.get('scope_dates', []) if s.get('unindexed'))
    if scan['state'] == 'partial' and not paths:
        return {root}
    for path in paths:
        if path == root:
            return {root}
        parts = path[len(root)+1:].split('/', 3)
        depth = level or (2 if parts[0] == 'cryoem' else 1)
        blocked.add(root + '/' + '/'.join(parts[:depth]))
    return blocked


def _covered(path, root, excluded):
    while path and path != root:
        if path in excluded:
            return False
        path = path.rpartition('/')[0]
    return path == root


def _candidates(db, scope, latest, level):
    start = latest['started']
    if level is not None:
        # A scan can take hours to publish. Compare actual observation dates.
        end = latest['finished']
        return db.execute("""
            SELECT id FROM scans
            WHERE scope=? AND state IN ('complete','partial') AND finished BETWEEN ? AND ?
            ORDER BY state='complete' DESC, finished DESC, id DESC""",
            (scope, end - 8*DAY, min(start, end - WEEK)))
    # Legacy projects also allow a shorter, explicitly dated comparison.
    return db.execute("""
        SELECT id FROM scans
        WHERE scope=? AND state IN ('complete','partial') AND finished <= ?
          AND started BETWEEN ? AND ?
        ORDER BY started<=? DESC, state='complete' DESC, ABS(started-?), id DESC""",
        (scope, start, start - 8*DAY, start - DAY, start - WEEK, start - WEEK))


def _baseline(db, history, latest, current, blocked, level):
    root = history.root
    if root in blocked:
        return None, {}, set(), False
    for candidate in _candidates(db, history.scope, latest, level):
        scan, evidence = _checkpoint(db, candidate['id'])
        excluded = blocked | _blocked(scan, evidence, root, level)
        if root in excluded:
            continue
        previous, _ = _folders(db, scan['id'], root, level)
        comparable = current.keys() | previous.keys()
        if excluded:
            comparable = {p for p in comparable if _covered(p, root, excluded)}
        if comparable:
            return iso(scan['finished']), previous, comparable, bool(evidence.get('estimated'))
    return None, {}, set(), False


def project_activity(history, level=None, order='growth', offset=0):
    """Return the six highest-ranked projects or one page at a single lab depth."""
    if level is not None and (type(level) is not int or level not in (1, 2, 3)):
        raise ValueError('Invalid folder level')
    if order not in ('growth', 'usage', 'recent'):
        raise ValueError('Invalid folder order')
    if type(offset) is not int or not 0 <= offset <= 1_000_000:
        raise ValueError('Invalid folder offset')
    root = history.root
    with history.connect() as db:
        # A publisher may hold the history lock. Let the caller keep its previous
        # estimate during a long write. Read the rows and coverage in one snapshot.
        db.execute('PRAGMA busy_timeout=250')
        db.execute('BEGIN')
        latest = db.execute("""
            SELECT id FROM scans
            WHERE scope=? AND state IN ('complete','partial') AND finished IS NOT NULL
            ORDER BY started DESC,id DESC LIMIT 1""", (history.scope,)).fetchone()
        if not latest:
            return None
        latest, evidence = _checkpoint(db, latest['id'])
        blocked = _blocked(latest, evidence, root, level)
        current, totals = _folders(db, latest['id'], root, level)
        baseline_at, previous, comparable, estimated = _baseline(
            db, history, latest, current, blocked, level)

    def project(path):
        usage, recent = (current[path]['bytes'], current[path]['recent']) if path in current else (0, 0)
        delta = None
        if path in comparable:
            delta = usage - (previous[path]['bytes'] if path in previous else 0)
        return path, usage, recent, delta

    def rank(row):
        path, usage, recent, delta = row
        if order == 'usage':
            return -usage, -recent, path
        if order == 'recent':
            return -recent, -usage, path
        return -max(0, delta or 0), -recent, -usage, path

    # Only compare missing folders when the enclosing region is known on both sides.
    paths = current.keys() | comparable
    count = 6 if level is None else 5
    top = []
    if offset < len(paths):
        top = heapq.nsmallest(offset + count, map(project, paths), key=rank)[offset:]
    if level is not None:
        totals.update(level=level, order=order, offset=offset, total=len(paths))
    rows = [dict(path=path, bytes=str(usage), recent_bytes=str(recent),
                 delta=str(delta) if delta is not None else None)
            for path, usage, recent, delta in top]
    checks = [s['oldest_check'] for s in evidence.get('scope_dates', []) if s.get('oldest_check')]
    if evidence.get('mode') in ('levels','background'):
        totals['refresh'] = {key: evidence.get(key) for key in (
            'mode','verified_bytes', 'cached_bytes', 'checked_folders', 'check_gaps',
            'pending_folders','cached_from', 'cached_until')}
    if 'owner_bytes' in evidence:
        totals['ownership'] = {key: evidence[key] for key in ('owner_bytes','unknown_owner_bytes')}
    return dict(root=root, started_at=iso(latest['started']), finished_at=iso(latest['finished']),
                recent_since=evidence.get('recent_since') or iso(latest['started'] - WEEK),
                oldest_check=min(checks, default=evidence.get('cached_from')),
                partial=bool(blocked), baseline_at=baseline_at,
                estimated=estimated or bool(evidence.get('estimated')), rows=rows, **totals)

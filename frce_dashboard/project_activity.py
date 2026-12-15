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


def _blocked(scan, evidence, root):
    """Map coverage gaps to the project level once, including gaps above a project."""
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
        parts = path[len(root)+1:].split('/', 2)
        blocked.add(root + '/' + '/'.join(parts[:2] if parts[0] == 'cryoem' else parts[:1]))
    return blocked


def _baseline(db, history, latest, current, blocked):
    root = history.root
    if root in blocked:
        return None, {}, set(), False
    # Prefer a weekly comparison. During the first week, show a shorter
    # interval with the actual baseline date once two daily passes exist.
    start = latest['started']
    candidates = db.execute("""
        SELECT id FROM scans
        WHERE scope=? AND state IN ('complete','partial') AND finished <= ?
          AND started BETWEEN ? AND ?
        ORDER BY started<=? DESC, state='complete' DESC, ABS(started-?), id DESC""",
        (history.scope, start, start - 8*DAY, start - DAY, start - WEEK, start - WEEK))
    for candidate in candidates:
        scan, evidence = _checkpoint(db, candidate['id'])
        excluded = blocked | _blocked(scan, evidence, root)
        if root in excluded:
            continue
        previous = _projects(db, scan['id'], root)
        comparable = (current.keys() | previous.keys()) - excluded
        if root + '/cryoem' in excluded:
            comparable = {p for p in comparable if not p.startswith(root + '/cryoem/')}
        if comparable:
            return iso(scan['finished']), previous, comparable, bool(evidence.get('estimated'))
    return None, {}, set(), False


def project_activity(history):
    """Rank up to six projects using compatible growth, then recent file allocation."""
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
        blocked = _blocked(latest, evidence, root)
        current = _projects(db, latest['id'], root)
        baseline_at, previous, comparable, estimated = _baseline(db, history, latest, current, blocked)

    def project(path):
        usage, recent = (current[path]['bytes'], current[path]['recent']) if path in current else (0, 0)
        delta = None
        if path in comparable:
            delta = usage - (previous[path]['bytes'] if path in previous else 0)
        return path, usage, recent, delta

    def rank(row):
        path, usage, recent, delta = row
        return -max(0, delta or 0), -recent, -usage, path

    # Only compare missing folders when the enclosing region is known on both sides.
    top = heapq.nsmallest(6, map(project, current.keys() | comparable), key=rank)
    rows = [dict(path=path, bytes=str(usage), recent_bytes=str(recent),
                 delta=str(delta) if delta is not None else None)
            for path, usage, recent, delta in top]
    checks = [s['oldest_check'] for s in evidence.get('scope_dates', []) if s.get('oldest_check')]
    return dict(root=root, started_at=iso(latest['started']), finished_at=iso(latest['finished']),
                recent_since=iso(latest['started'] - WEEK), oldest_check=min(checks, default=None),
                partial=bool(blocked), baseline_at=baseline_at,
                estimated=estimated or bool(evidence.get('estimated')), rows=rows)

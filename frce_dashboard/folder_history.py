"""Local folder observations, exact integer accounting, and dated comparisons."""

from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import PurePosixPath
import sqlite3
import time


MAX_FOLDER_LEVEL = 3


def iso(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat() if value is not None else None


def folder_tree(root, level, children, complete, estimated):
    """Spend the 120 named slots one ring at a time, sharing each ring among parents."""
    if root is None:
        return None

    def node(row, depth):
        path = row['path']
        return dict(path=path, level=depth, name=PurePosixPath(path).name, bytes=str(row['bytes']),
                    direct_bytes=str(row['direct_bytes']), recent_bytes=str(row['recent']),
                    files=row['files'], complete=complete(path), children=[], estimated=estimated)

    tree = node(root, level)
    ring = [tree]
    remaining = 119
    for depth in range(level+1, MAX_FOLDER_LEVEL+1):
        groups = [(parent, children(parent['path'])) for parent in ring]
        ring = []
        for k in range(8):
            for parent, rows in groups:
                if k < len(rows) and remaining:
                    child = node(rows[k], depth)
                    parent['children'].append(child)
                    ring.append(child)
                    remaining -= 1
        for parent, rows in groups:
            rest = rows[len(parent['children']):]
            if rest:
                parent['children'].append(dict(path=None, name=f'Other ({len(rest)} folders)',
                    bytes=str(sum(r['bytes'] for r in rest)), files=sum(r['files'] for r in rest),
                    recent_bytes=str(sum(r['recent'] for r in rest)), direct_bytes='0',
                    children=[], other=True, parent=parent['path']))
    return tree


class FolderHistory:
    def __init__(self, path, root, scope):
        self.path, self.root, self.scope = path, root.rstrip('/'), scope
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        descriptor = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
        os.fchmod(descriptor, 0o600)
        os.close(descriptor)
        with self.connect() as db:
            db.executescript('''
                CREATE TABLE IF NOT EXISTS scans (
                    id INTEGER PRIMARY KEY, scope TEXT, started REAL, finished REAL,
                    state TEXT, gaps TEXT DEFAULT '[]');
                CREATE TABLE IF NOT EXISTS files (
                    scan INTEGER, identity TEXT, path TEXT, parent TEXT,
                    allocated INTEGER, logical INTEGER, modified REAL,
                    PRIMARY KEY (scan, identity));
                CREATE TABLE IF NOT EXISTS dirs (
                    scan INTEGER, path TEXT, parent TEXT, depth INTEGER,
                    bytes INTEGER, direct_bytes INTEGER, recent INTEGER, files INTEGER,
                    PRIMARY KEY (scan, path));
                CREATE INDEX IF NOT EXISTS dirs_children ON dirs(scan,parent);
                CREATE TABLE IF NOT EXISTS scan_metadata (scan INTEGER PRIMARY KEY,details TEXT);
            ''')

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=20)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def checked_path(self, path):
        if (not isinstance(path, str) or '\0' in path or '..' in PurePosixPath(path).parts
                or not (path == self.root or path.startswith(self.root + '/'))):
            raise ValueError('Folder path must stay within the configured lab root')
        return str(PurePosixPath(path))

    def begin(self, when=None):
        with self.connect() as db:
            return db.execute('INSERT INTO scans(scope,started,state) VALUES (?,?,?)',
                              (self.scope, time.time() if when is None else when, 'running')).lastrowid

    def recover(self):
        """Called only while holding the exclusive scan lock; retain saved maps."""
        with self.connect() as db:
            db.execute("UPDATE scans SET state='interrupted',finished=? WHERE state='running'", (time.time(),))
            db.execute('DELETE FROM files')

    def add_files(self, scan, records):
        rows = []
        for item in records:
            path = self.checked_path(item['path'])
            allocated, logical = int(item['allocated']), int(item['logical'])
            if not 0 <= allocated < 2**63 or not 0 <= logical < 2**63:
                raise ValueError('Invalid file size')
            rows.append((scan, str(item['identity']), path, str(PurePosixPath(path).parent),
                         allocated, logical, float(item['modified'])))
        with self.connect() as db:
            db.executemany('''INSERT INTO files VALUES (?,?,?,?,?,?,?)
                ON CONFLICT(scan,identity) DO UPDATE SET path=excluded.path,
                parent=excluded.parent,allocated=excluded.allocated,logical=excluded.logical,
                modified=excluded.modified WHERE excluded.path < files.path''', rows)

    def publish_index(self,scan,index,when=None,state=None,final=False):
        with self.connect() as db:
            started=db.execute('SELECT started FROM scans WHERE id=?',(scan,)).fetchone()[0]
            evidence=index.evidence(started)
            evidence['last_full_at']=iso(evidence['last_full_at'])
            for scope in evidence['scope_dates']:
                for key in ('oldest_check','newest_check','oldest_full_check'):
                    scope[key]=iso(scope[key])
            db.execute('ATTACH DATABASE ? AS inventory',(str(index.path),))
            db.execute('DELETE FROM files WHERE scan=?',(scan,))
            # Keep every alias in the current index; select its canonical path
            # only when producing an additive observation for history/charting.
            db.execute('''INSERT INTO files SELECT ?,identity,path,parent,allocated,logical,modified
                FROM inventory.entries WHERE placement='pool1' AND path IN
                (SELECT MIN(path) FROM inventory.entries WHERE placement='pool1' GROUP BY identity)''',(scan,))
            db.execute('INSERT OR REPLACE INTO scan_metadata VALUES (?,?)',(scan,json.dumps(evidence)))
        gaps=index.gaps()
        self.finish(scan,when,state or ('partial' if gaps or not final else 'complete'),gaps,final)

    def finish(self, scan, when=None, state='complete', gaps=None, final=True):
        when = time.time() if when is None else when
        gaps = gaps or []
        for gap in gaps:
            self.checked_path(gap['path'])
        with self.connect() as db:
            started = db.execute('SELECT started FROM scans WHERE id=?', (scan,)).fetchone()[0]
            if state in ('complete', 'partial'):
                db.execute('DELETE FROM dirs WHERE scan=?', (scan,))
                # First group direct files, then roll up directory totals, not file paths.
                totals = {self.root: [0, 0, 0, 0]}
                for row in db.execute('''SELECT parent,SUM(allocated),
                    SUM(CASE WHEN modified BETWEEN ? AND ? THEN allocated ELSE 0 END),COUNT(*)
                    FROM files WHERE scan=? GROUP BY parent''', (started-7*86400, when, scan)):
                    parent, size, recent, count = row
                    values = totals.setdefault(parent, [0, 0, 0, 0])
                    for index, amount in enumerate((size, size, recent, count)):
                        values[index] += amount
                    while parent != self.root:
                        parent = str(PurePosixPath(parent).parent)
                        totals.setdefault(parent, [0, 0, 0, 0])
                    if len(totals) > 500_000:
                        raise ValueError('Folder count exceeds the bounded inventory limit')
                for path in sorted(totals, key=lambda p: p.count('/'), reverse=True):
                    if path == self.root:
                        continue
                    parent = totals[str(PurePosixPath(path).parent)]
                    for index in (0, 2, 3):
                        parent[index] += totals[path][index]
                db.executemany('INSERT INTO dirs VALUES (?,?,?,?,?,?,?,?)',
                               [(scan, p, str(PurePosixPath(p).parent) if p != self.root else '',
                                 p.count('/'), *values) for p, values in totals.items()])
            db.execute('UPDATE scans SET state=?,finished=?,gaps=? WHERE id=?',
                       (state, when, json.dumps(gaps), scan))
            if final:
                db.execute('DELETE FROM files WHERE scan=?', (scan,))
            self.prune(db, when)

    @staticmethod
    def prune(db, when):
        expired = [r[0] for r in db.execute('SELECT id FROM scans WHERE finished < ?', (when-30*86400,))]
        for identifier in expired:
            db.execute('DELETE FROM dirs WHERE scan=?', (identifier,))
            db.execute('DELETE FROM files WHERE scan=?', (identifier,))
            db.execute('DELETE FROM scans WHERE id=?', (identifier,))
            db.execute('DELETE FROM scan_metadata WHERE scan=?',(identifier,))

    def view(self, path=None, offset=0, order='growth'):
        path = self.checked_path(path or self.root)
        level = path.count('/') - self.root.count('/')
        if level > MAX_FOLDER_LEVEL:
            raise ValueError('Folder view is limited to three levels below the lab root')
        if not isinstance(offset, int) or not 0 <= offset <= 1_000_000:
            raise ValueError('Invalid folder offset')
        if order not in ('growth', 'usage', 'recent'):
            raise ValueError('Invalid folder order')
        with self.connect() as db:
            # Read the chart, comparison, and coverage from one published checkpoint.
            db.execute('BEGIN')
            latest = db.execute('''SELECT * FROM scans WHERE scope=? AND state IN ('complete','partial')
                ORDER BY started DESC,id DESC LIMIT 1''', (self.scope,)).fetchone()
            empty = dict(root=self.root, path=path, tree=None, children=[], changes=[], baseline=None,
                         selected_summary=None, child_count=0,
                         history_state='building', observation=None, gaps=[], first_observed_at=None)
            if latest is None:
                return empty
            gaps = json.loads(latest['gaps'])

            def coverage(scan, errors):
                row = db.execute('SELECT details FROM scan_metadata WHERE scan=?', (scan['id'],)).fetchone()
                details = json.loads(row[0]) if row else {}
                missing = {g['path'] for g in errors}
                missing.update(s['path'] for s in details.get('scope_dates', []) if s.get('unindexed'))
                if details.get('unfinished') or (scan['state'] == 'partial' and not missing):
                    missing = {self.root}
                return details, missing

            def complete(p, missing):
                return not any(p == gap or p.startswith(gap+'/') or gap.startswith(p+'/')
                               for gap in missing)

            evidence, missing = coverage(latest, gaps)
            base, old_evidence, old_missing = None, {}, set()
            if self.root not in missing:
                candidates = db.execute('''SELECT * FROM scans WHERE scope=? AND state IN ('complete','partial')
                    AND started BETWEEN ? AND ? AND finished<=? ORDER BY started DESC,id DESC''',
                    (self.scope, latest['started']-8*86400, latest['started']-7*86400, latest['started']))
                for candidate in candidates:
                    details, excluded = coverage(candidate, json.loads(candidate['gaps']))
                    if self.root in excluded:
                        continue
                    # Prefer complete coverage, then verified placement. A localized
                    # gap in the parent can still leave comparable children.
                    rank = (not complete(path, excluded), bool(details.get('estimated')))
                    if base is None or rank < best:
                        base, old_evidence, old_missing, best = candidate, details, excluded, rank
                    if not any(rank):
                        break
            comparison_estimated = bool(evidence.get('estimated') or old_evidence.get('estimated'))

            def selected(scan):
                return db.execute('SELECT * FROM dirs WHERE scan=? AND path=?',
                                  (scan['id'], path)).fetchone()

            def children(scan, parent):
                return db.execute('SELECT * FROM dirs WHERE scan=? AND parent=? ORDER BY bytes DESC,path',
                                  (scan['id'], parent)).fetchall()

            def change(p, now, old):
                covered = complete(p, missing)
                previous_covered = base is not None and complete(p, old_missing)
                size, previous_size = now['bytes'] if now else 0, old['bytes'] if old else 0
                return dict(path=p, name=PurePosixPath(p).name,
                            bytes=str(size) if now or covered else None,
                            previous_bytes=str(previous_size) if previous_covered else None,
                            delta=str(size - previous_size) if covered and previous_covered else None,
                            recent_bytes=str(now['recent']) if now else None,
                            complete=covered, files=now['files'] if now else 0)

            current_row = selected(latest)
            rows, changes, summary = [], [], None
            if level == MAX_FOLDER_LEVEL:
                old_row = selected(base) if base else None
                if current_row or old_row:
                    summary = change(path, current_row, old_row)
            else:
                rows = children(latest, path)
                current = {r['path']: r for r in rows}
                previous = {r['path']: r for r in children(base, path)} if base else {}
                changes = [change(p, current.get(p), previous.get(p)) for p in current.keys() | previous.keys()]
                sort_field = {'growth':'delta', 'usage':'bytes', 'recent':'recent_bytes'}[order]
                changes.sort(key=lambda r: (-int(r[sort_field] or 0), -int(r['bytes'] or 0), r['path']))
            first = db.execute("SELECT MIN(started) FROM scans WHERE scope=? AND state IN ('complete','partial')", (self.scope,)).fetchone()[0]
            tree = folder_tree(current_row, level, lambda p: rows if p == path else children(latest, p),
                               lambda p: complete(p, missing), bool(evidence.get('estimated')))
            return dict(root=self.root, path=path, tree=tree,
                        selected_summary=summary, changes=changes[offset:offset+100],
                        child_count=len(changes), offset=offset,
                        history_state='ready' if base else 'building', first_observed_at=iso(first),
                        observation=dict(id=latest['id'], started_at=iso(latest['started']),
                                         finished_at=iso(latest['finished']), state=latest['state']),
                        baseline=dict(started_at=iso(base['started']), finished_at=iso(base['finished']), measurement=old_evidence) if base else None,
                        gaps=gaps[:100], gap_count=len(gaps),measurement=evidence,
                        comparison_estimated=comparison_estimated)

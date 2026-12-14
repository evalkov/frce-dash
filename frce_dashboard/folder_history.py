"""Local folder observations, exact integer accounting, and dated comparisons."""

from contextlib import contextmanager
from datetime import datetime, timezone
import json
import os
from pathlib import PurePosixPath
import sqlite3
import time


def iso(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat() if value is not None else None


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
            expired = [r[0] for r in db.execute('SELECT id FROM scans WHERE finished < ?', (when-30*86400,))]
            for identifier in expired:
                db.execute('DELETE FROM dirs WHERE scan=?', (identifier,))
                db.execute('DELETE FROM files WHERE scan=?', (identifier,))
                db.execute('DELETE FROM scans WHERE id=?', (identifier,))
                db.execute('DELETE FROM scan_metadata WHERE scan=?',(identifier,))

    def view(self, path=None, offset=0, order='growth'):
        path = self.checked_path(path or self.root)
        if not isinstance(offset, int) or not 0 <= offset <= 1_000_000:
            raise ValueError('Invalid folder offset')
        if order not in ('growth', 'usage', 'recent'):
            raise ValueError('Invalid folder order')
        with self.connect() as db:
            latest = db.execute('''SELECT * FROM scans WHERE scope=? AND state IN ('complete','partial')
                ORDER BY started DESC,id DESC LIMIT 1''', (self.scope,)).fetchone()
            empty = dict(root=self.root, path=path, tree=None, children=[], changes=[], baseline=None,
                         history_state='building', observation=None, gaps=[], first_observed_at=None)
            if latest is None:
                return empty
            candidates = db.execute('''SELECT * FROM scans WHERE scope=? AND state IN ('complete','partial')
                AND started BETWEEN ? AND ? ORDER BY started DESC''',
                                   (self.scope, latest['started']-8*86400, latest['started']-7*86400)).fetchall()
            gaps = json.loads(latest['gaps'])

            def complete(p, errors):
                return not any(p == g['path'] or p.startswith(g['path']+'/') or
                               g['path'].startswith(p+'/') for g in errors)

            def measurement(observation):
                row=db.execute('SELECT details FROM scan_metadata WHERE scan=?',(observation['id'],)).fetchone() if observation else None
                return json.loads(row[0]) if row else {}

            usable=[candidate for candidate in candidates if complete(path,json.loads(candidate['gaps']))]
            base=next((candidate for candidate in usable if not measurement(candidate).get('estimated')),
                      usable[0] if usable else candidates[0] if candidates else None)
            evidence=measurement(latest)
            comparison_estimated=bool(evidence.get('estimated') or measurement(base).get('estimated'))
            old_gaps = json.loads(base['gaps']) if base else []

            budget = [120]

            def node(p, depth=0):
                row = db.execute('SELECT * FROM dirs WHERE scan=? AND path=?', (latest['id'], p)).fetchone()
                if row is None:
                    return None
                budget[0] -= 1
                result = dict(path=p, name=PurePosixPath(p).name, bytes=str(row['bytes']),
                              direct_bytes=str(row['direct_bytes']), recent_bytes=str(row['recent']),
                              files=row['files'], complete=complete(p, gaps), children=[])
                result['estimated']=bool(evidence.get('estimated'))
                if depth < 3 and budget[0] > 0:
                    rows = db.execute('SELECT path,bytes FROM dirs WHERE scan=? AND parent=? ORDER BY bytes DESC,path',
                                      (latest['id'], p)).fetchall()
                    shown = rows[:min(8, budget[0])]
                    for child in shown:
                        if budget[0] <= 0:
                            break
                        result['children'].append(node(child['path'], depth+1))
                    omitted = rows[len(result['children']):]
                    if omitted:
                        result['children'].append(dict(path=None, name=f'Other ({len(omitted)} folders)',
                                                       bytes=str(sum(r['bytes'] for r in omitted)), children=[],
                                                       direct_bytes='0', other=True, parent=p))
                return result

            current = {r['path']: r for r in db.execute('SELECT * FROM dirs WHERE scan=? AND parent=?', (latest['id'], path))}
            previous = {r['path']: r for r in db.execute('SELECT * FROM dirs WHERE scan=? AND parent=?', (base['id'], path))} if base else {}
            changes = []
            for p in current.keys() | previous.keys():
                now, old = current.get(p), previous.get(p)
                valid = complete(p, gaps) and (base is not None and complete(p, old_gaps))
                changes.append(dict(path=p, name=PurePosixPath(p).name,
                                    bytes=str(now['bytes']) if now else ('0' if complete(p, gaps) else None),
                                    previous_bytes=str(old['bytes'] if old else 0) if base and complete(p, old_gaps) else None,
                                    delta=str((now['bytes'] if now else 0)-(old['bytes'] if old else 0)) if valid else None,
                                    recent_bytes=str(now['recent']) if now else None,
                                    complete=complete(p, gaps), files=now['files'] if now else 0))
            sort_field = {'growth':'delta', 'usage':'bytes', 'recent':'recent_bytes'}[order]
            changes.sort(key=lambda r: (-int(r[sort_field] or 0), -int(r['bytes'] or 0), r['path']))
            first = db.execute("SELECT MIN(started) FROM scans WHERE scope=? AND state IN ('complete','partial')", (self.scope,)).fetchone()[0]
            return dict(root=self.root, path=path, tree=node(path), changes=changes[offset:offset+100],
                        child_count=len(changes), offset=offset,
                        history_state='ready' if base else 'building', first_observed_at=iso(first),
                        observation=dict(id=latest['id'], started_at=iso(latest['started']),
                                         finished_at=iso(latest['finished']), state=latest['state']),
                        baseline=dict(started_at=iso(base['started']), finished_at=iso(base['finished']),measurement=measurement(base)) if base else None,
                        gaps=gaps[:100], gap_count=len(gaps),measurement=evidence,
                        comparison_estimated=comparison_estimated)

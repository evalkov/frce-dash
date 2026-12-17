"""A disposable folder map for the running manual scan. Never a history sample."""

from collections import Counter, defaultdict
from itertools import groupby
import json
import os
import sqlite3
import threading
import time

from .folder_history import MAX_FOLDER_LEVEL, folder_tree, iso
from .index_probe import RECENT_DEPTH
from .index_scan import ScanCancelled
from .level_scan import _alias, _indexed_records, _load_cache, _shallow_records, _visible
from .recent_scan import highlights, recent_scopes


def _winner(records):
    chosen = None
    for record in records:
        chosen = _alias(chosen, record)
    return chosen


class FolderPreview:
    """Merge validated listings, retaining all aliases until their parent is rechecked."""

    def __init__(self, history, index, stopped):
        self.history, self.index, self.stopped = history, index, stopped
        self.root = history.root
        self.db = None
        self.writer = threading.Lock()   # Both access accounts share one identity space.
        self.lock = threading.Lock()     # Views only read the small directory totals.
        self.ready = False
        self.recent = False
        self.verified = Counter()
        self.rows = {}
        self.cached_times = Counter()
        self.children = defaultdict(set)
        self.seen, self.checked, self.gaps = set(), set(), {}
        self.revision = 0
        self.last_view = None
        self.first_display = None

    def begin(self, targets, scopes, started, recent_hints=None):
        if not self.ready:
            self.started = started
            self.recent = recent_hints is not None
            self._row(self.root)
            # Anonymous SQLite storage can spill to disk. Never copy a deep file
            # inventory into Python dictionaries or walk it again for each poll.
            self.db = sqlite3.connect('', check_same_thread=False)
            self.db.executescript("""
                CREATE TABLE aliases(identity TEXT, path TEXT, parent TEXT, size INTEGER,
                                     modified REAL, uid INTEGER, verified REAL);
                CREATE INDEX by_identity ON aliases(identity);
                CREATE INDEX by_parent ON aliases(parent);
            """)
            cache = _load_cache(self.history, json.dumps(sorted(set(targets))))
            with self.index.connect() as index:
                index.execute('BEGIN')
                compatible = set(targets) == set(self.index._state(index).get('targets', []))
                records = _shallow_records(index, cache, compatible, None)
                self._insert(records)
                if compatible:
                    self._insert(_indexed_records(index, self.root, cache, self.stopped))
            rows = self.db.execute('SELECT * FROM aliases ORDER BY identity')
            for i, (_, group) in enumerate(groupby(rows, key=lambda row: row[0])):
                if i % 8192 == 0 and self.stopped():
                    raise ScanCancelled()
                self._add(_winner(row[1:] for row in group), 1)
            self.warm = self.rows[self.root]['bytes'] > 0
        if self.recent:
            # Rank each file once at its deepest visible folder. Parent totals
            # would spend multiple slots on the same large run.
            weights = ((p, row['recent'] - sum(self.rows[c]['recent'] for c in self.children.get(p, ())))
                       for p, row in self.rows.items())
            scopes = recent_scopes(self.root, scopes, recent_hints, weights, started)
            if not scopes:
                raise ValueError('No recent folders found. Try Scan 3 levels to build a wider map.')
        with self.lock:
            for scope in scopes:
                self._discover(scope['path'])
            self.ready = True
        return scopes

    def close(self):
        if self.db is not None:
            self.db.close()

    def _insert(self, records):
        def rows():
            for i, (identity, record) in enumerate(records):
                if i % 4096 == 0 and self.stopped():
                    raise ScanCancelled()
                yield identity, *record
        self.db.executemany('INSERT INTO aliases VALUES (?,?,?,?,?,?,?)', rows())

    def _row(self, path):
        if path not in self.rows:
            if (self.history.checked_path(path) != path or
                    path[len(self.root):].count('/') > MAX_FOLDER_LEVEL):
                raise ValueError('Invalid folder in preview')
            self.rows[path] = dict(path=path, bytes=0, direct_bytes=0, recent=0, files=0,
                                   fresh=0, waiting=0, gaps=0)
            if path != self.root:
                self.children[os.path.dirname(path)].add(path)
        return self.rows[path]

    def _ancestors(self, path):
        path = _visible(self.root, path)
        while True:
            yield self._row(path)
            if path == self.root:
                break
            path = os.path.dirname(path)

    def _add(self, record, sign):
        _, parent, size, modified, _, verified = record
        path = _visible(self.root, parent)
        amount = size * sign
        if self.recent and verified >= self.started:
            self.verified[path] += amount
        if verified < self.started and size:
            second = int(verified)
            self.cached_times[second] += sign
            if not self.cached_times[second]:
                del self.cached_times[second]
        if path == parent:
            self._row(path)['direct_bytes'] += amount
        for row in self._ancestors(path):
            row['bytes'] += amount
            row['files'] += sign
            if verified >= self.started:
                row['fresh'] += amount
            if self.started - 7*86400 <= modified <= max(self.started, verified):
                row['recent'] += amount

    def _discover(self, path):
        if path in self.seen:
            return
        if (self.history.checked_path(path) != path or
                path[len(self.root):].count('/') > (RECENT_DEPTH if self.recent else MAX_FOLDER_LEVEL)):
            raise ValueError('Invalid folder in preview')
        self.seen.add(path)
        for row in self._ancestors(path):
            row['waiting'] += 1
        self.revision += 1

    def discover(self, path):
        with self.lock:
            self._discover(path)

    def gap(self, path, message):
        with self.lock:
            self._discover(path)
            if path not in self.gaps:
                for row in self._ancestors(path):
                    row['gaps'] += 1
                    if path not in self.checked:
                        row['waiting'] -= 1
            self.gaps[path] = message
            self.revision += 1

    def _winners(self, identities):
        for i, identity in enumerate(identities):
            if i % 4096 == 0 and self.stopped():
                raise ScanCancelled()
            records = self.db.execute('SELECT path,parent,size,modified,uid,verified FROM aliases WHERE identity=?',
                                      (identity,))
            chosen = _winner(records)
            if chosen is not None:
                yield chosen

    def replace(self, path, records):
        """Only a complete listing may supersede a previous one, including an empty listing."""
        with self.writer:
            affected = {r[0] for r in self.db.execute('SELECT identity FROM aliases WHERE parent=?', (path,))}
            affected.update(r[1] for r in records)
            before = list(self._winners(affected))
            self.db.execute('DELETE FROM aliases WHERE parent=?', (path,))
            self._insert((identity, (name, path, size, modified, uid, verified))
                         for name, identity, size, modified, uid, verified in records)
            after = list(self._winners(affected))
            with self.lock:
                self._discover(path)
                for record in before:
                    self._add(record, -1)
                for record in after:
                    self._add(record, 1)
                for row in self._ancestors(path):
                    if path in self.gaps:
                        row['gaps'] -= 1
                    elif path not in self.checked:
                        row['waiting'] -= 1
                self.gaps.pop(path, None)
                self.checked.add(path)
                self.revision += 1

    def view(self, path, offset):
        with self.lock:
            if not self.ready or self.stopped():
                return None
            now = time.monotonic()
            total = self.rows[self.root]
            # Coalesce identical requests across tabs. Never delay a new result.
            rings = MAX_FOLDER_LEVEL - path[len(self.root):].count('/')
            if not self.warm and path == self.root:
                if total['bytes'] > total['direct_bytes'] and self.first_display is None:
                    self.first_display = now
                rings = min(rings, 1 + int((now-self.first_display)/3)) if self.first_display is not None else 1
            key = (path, offset, self.revision, rings)
            if self.last_view and self.last_view[0] == key:
                return self.last_view[1]
            result = self._view(path, offset)
            result['measurement']['rings'] = rings
            self.last_view = key, result
            return result

    def _view(self, path, offset):
        depth = path[len(self.root):].count('/')
        selected = self.rows.get(path)
        root = self.rows[self.root]

        def children(parent):
            return sorted((self.rows[p] for p in self.children.get(parent, ())),
                          key=lambda row: (-row['bytes'], row['path']))

        def summary(row):
            p = row['path']
            if row['gaps']:
                status = 'gap'
            elif row['bytes'] > row['fresh']:
                status = 'mixed' if row['fresh'] else 'cached'
            elif row['waiting'] and not row['bytes']:
                status = 'pending'
            else:
                status = 'checked'
            unknown = not row['bytes'] and status in ('pending', 'gap')
            return dict(path=p, name=os.path.basename(p), bytes=None if unknown else str(row['bytes']),
                        recent_bytes=None if unknown else str(row['recent']), files=row['files'],
                        pending_folders=row['waiting'],
                        cached_bytes=str(row['bytes']-row['fresh']), status=status, complete=False,
                        previous_bytes=None, delta=None)

        rows = children(path)
        tree = folder_tree(selected, depth, lambda p: [r for r in children(p) if r['bytes']],
                           lambda p: False, True)
        gaps = [dict(path=p, message=m) for p, m in list(self.gaps.items())[:100]]
        measurement = dict(mode='preview', estimated=True, unfinished=True, revision=self.revision,
                           started_at=iso(self.started), warm=self.warm,
                           verified_bytes=str(root['fresh']), cached_bytes=str(root['bytes']-root['fresh']),
                           cached_from=iso(min(self.cached_times, default=None)),
                           cached_until=iso(max(self.cached_times, default=None)),
                           checked_folders=len(self.checked), pending_folders=root['waiting'],
                           check_gaps=len(self.gaps))
        if self.recent:
            measurement['highlights'] = highlights(self.verified)
        return dict(tree=tree, measurement=measurement, offset=offset, child_count=len(rows),
                    changes=[summary(r) for r in rows[offset:offset+100]],
                    selected_summary=summary(selected) if selected and depth==MAX_FOLDER_LEVEL else None,
                    gaps=gaps, gap_count=len(self.gaps), baseline=None, comparison_estimated=True)

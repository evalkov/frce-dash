"""Bounded, fair selection from the existing resumable folder work queue."""

from collections import Counter
from itertools import zip_longest
import json
import time


BATCH = 32
FIFO = 8
OWNERS = 8


def _mix(groups):
    """Take one folder per branch before taking a second from any branch."""
    for row in zip_longest(*groups):
        for path in row:
            if path is not None:
                yield path


def _pending(db, paths):
    if not paths:
        return set()
    placeholders = ','.join('?' for _ in paths)
    return {r[0] for r in db.execute(
        f'SELECT path FROM pending WHERE path IN ({placeholders})', tuple(paths))}


class PriorityQueue:
    """Use under the inventory worker lock, following FolderIndex.begin()."""

    def __init__(self, index, hints=()):
        self.index = index
        self.cryo = index.root + '/cryoem'
        self.hints = []
        self.seeds = {}
        for path in hints:
            try:
                if index.checked(path) != path or not 1 <= path[len(index.root):].count('/') <= 3:
                    continue
            except ValueError:
                continue
            if path not in self.hints:
                self.hints.append(path)
            while path != index.root:
                self.seeds[path] = None
                path = path.rpartition('/')[0]
            self.seeds[index.root] = None
            if len(self.hints) >= 16:
                break

        cutoff = time.time() - 3600
        self.branches, self.projects = Counter(), Counter()
        self.previous = []
        with index.connect() as db:
            # Aggregate once per worker. Check eligibility per parent, before
            # applying the limit, so inaccessible files cannot fill every slot.
            self.owners = [r[0] for r in db.execute("""
                SELECT parent FROM entries
                WHERE placement='pool1' AND allocated>0 AND IFNULL(INSTR(stamp,':uid='),0)=0
                GROUP BY parent
                HAVING NOT EXISTS (SELECT 1 FROM errors WHERE path=entries.parent)
                   AND EXISTS (SELECT 1 FROM directories WHERE path=entries.parent AND checked_at<?)
                ORDER BY TOTAL(allocated) DESC,parent LIMIT ?""", (cutoff, OWNERS))]
            # Never manufacture a directory from a hint. Only its already-known
            # ancestors can discover a missing child through normal inspection.
            db.executemany("""
                INSERT OR IGNORE INTO pending(path)
                SELECT path FROM directories d WHERE path=? AND checked_at<?
                AND NOT EXISTS (SELECT 1 FROM errors WHERE path=d.path)""",
                ((path, cutoff) for path in [*self.seeds, *self.owners]))
            # Partition by lab branch, splitting cryoem into projects. Counts
            # use disjoint ranges of the pending(path) covering index once.
            for row in db.execute('SELECT path,parent FROM directories WHERE parent IN (?,?)',
                                  (index.root, self.cryo)):
                path = row['path']
                if path == self.cryo:
                    continue
                count = db.execute("""
                    SELECT COUNT(*) + EXISTS(SELECT 1 FROM pending WHERE path=?)
                    FROM pending WHERE path>=? AND path<?""", (path, path+'/', path+'0')).fetchone()[0]
                if count:
                    target = self.projects if row['parent'] == self.cryo else self.branches
                    target[path] = count
            self.last_id = db.execute('SELECT IFNULL(MAX(id),0) FROM pending').fetchone()[0]
            # A very large directory can exhaust an entire worker budget. Keep
            # it selected but give other folders a turn first on a restart.
            head = db.execute('SELECT id,path FROM pending ORDER BY id LIMIT 1').fetchone()
            self.head = head['path'] if head else None
            self.defer = 0
            if head:
                saved = db.execute("SELECT value FROM metadata WHERE key='priority_head'").fetchone()
                if saved:
                    prior, skips = json.loads(saved[0])
                    if prior == head['id']:
                        self.defer = min(FIFO, skips+1)
                db.execute("INSERT OR REPLACE INTO metadata VALUES ('priority_head',?)",
                           (json.dumps([head['id'], self.defer]),))

    def _adjust(self, path, change):
        if path == self.index.root:
            return
        parts = path[len(self.index.root)+1:].split('/', 2)
        cryo = parts[0] == 'cryoem'
        level = 2 if cryo else 1
        if len(parts) >= level:
            counts = self.projects if cryo else self.branches
            key = self.index.root + '/' + '/'.join(parts[:level])
            counts[key] += change
            if counts[key] <= 0:
                del counts[key]

    def _groups(self, db, prefixes, counts=None):
        groups = []
        exact = _pending(db, prefixes)
        for path in prefixes:
            rows = [r[0] for r in db.execute("""
                SELECT path FROM pending WHERE path>=? AND path<? ORDER BY path LIMIT ?""",
                (path+'/', path+'0', BATCH))]
            if not rows and path not in exact and counts is not None:
                # A removed or inaccessible subtree may disappear all at once.
                counts.pop(path, None)
            if path in exact:
                rows.insert(0, path)
            groups.append(rows)
        return _mix(groups)

    def tasks(self):
        with self.index.connect() as db:
            fifo = [r[0] for r in db.execute(
                'SELECT path FROM pending WHERE id>0 ORDER BY id LIMIT ?', (BATCH,))]
            if not fifo:
                return []
            # Track completed selections and newly discovered children with
            # bounded seeks. Only ranking uses these counts, never coverage.
            live = _pending(db, [*self.previous, *self.seeds, *self.owners])
            for path in self.previous:
                if path not in live:
                    self._adjust(path, -1)
            for row in db.execute('SELECT id,path FROM pending WHERE id>? ORDER BY id LIMIT 256',
                                  (self.last_id,)):
                self.last_id = row['id']
                self._adjust(row['path'], 1)

            chosen = dict.fromkeys(fifo[:FIFO])
            recent = (path for path in self.seeds if path in live)
            owners = (path for path in self.owners if path in live)
            active = self._groups(db, self.hints)
            cryo = self._groups(db, [p for p, _ in self.projects.most_common(4)], self.projects)
            large = self._groups(db, [p for p, _ in self.branches.most_common(4)], self.branches)
            groups = (recent, active, cryo, large, owners)
            for group, quota in zip(groups, (4, 4, 4, 4, OWNERS)):
                target = len(chosen) + quota
                for path in group:
                    chosen[path] = None
                    if len(chosen) >= target:
                        break
            for group in (_mix(groups), fifo):
                for path in group:
                    if len(chosen) == BATCH:
                        break
                    chosen[path] = None
            self.previous = list(chosen)
            if self.defer and fifo[0] == self.head:
                split = min(self.defer, len(chosen)-1)
                self.previous = self.previous[split:] + self.previous[:split]
            placeholders = ','.join('?' for _ in chosen)
            rows = {r['path']: dict(r) for r in db.execute(
                f'SELECT * FROM directories WHERE path IN ({placeholders})', self.previous)}
            return [rows[path] for path in self.previous]

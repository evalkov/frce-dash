"""Replay a fixed tree through the real listing, batching and placement code."""

from collections import Counter, deque
from contextlib import nullcontext
from random import Random
from statistics import median
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from frce_dashboard import index_probe
from frce_dashboard.index_probe import Inspector, LevelQueue
from frce_dashboard.recent_scan import recent_scopes


class BreadthFirst(LevelQueue):
    def __init__(self, root):
        super().__init__(root)
        self.tasks = deque()

    def add(self, path, shallow=False):
        self.tasks.append((path, shallow, path[len(self.root):].count('/')))
        return True

    def __iter__(self):
        while self.tasks:
            yield self.tasks.popleft()


class Entry:
    def __init__(self, path, size=0):
        self.path, self.size = path, size

    def is_file(self, **kwargs):
        return bool(self.size)

    def is_dir(self, **kwargs):
        return not self.size

    def stat(self, **kwargs):
        return SimpleNamespace(st_mtime=1_999_990)


def inventory():
    tree = {'/lab': []}
    for i, weight in enumerate([1, 1, 1, 1, 1, 3, 5, 32]):
        branch = f'/lab/b{i}'
        tree['/lab'].append(Entry(branch))
        tree[branch] = [Entry(f'{branch}/p{n}') for n in range(24)]
        for project in tree[branch]:
            tree[project.path] = [Entry(f'{project.path}/r{n}') for n in range(3)]
            for run in tree[project.path]:
                tree[run.path] = [Entry(f'{run.path}/data', weight * 2**20)]
    tree['/lab/b7/p23/r2'][0].size += 2**30
    return tree


def replay(tree, seed=None, active=None):
    # Freeze the clock so the elapsed-time flush cannot depend on machine speed.
    queue = BreadthFirst if seed is None else lambda root: LevelQueue(root, Random(seed))
    sizes = {entry.path:entry.size for entries in tree.values() for entry in entries if entry.size}
    opened, batches, mapped, readings = [], [], Counter(), []
    def listing(path):
        opened.append(path)
        return nullcontext(tree[path])
    def placements(paths):
        batches.append(len(paths))
        return dict.fromkeys(paths, 'pool1')
    def emit(event):
        if event['kind'] == 'file':
            path = event['path']
            mapped[path] += event['allocated']
            readings.append((len(opened), path.split('/')[2], event['allocated']))
        elif event['kind'] != 'covered':
            raise AssertionError(event)

    probe = Inspector(dict(root='/'), placements)
    probe.root = '/lab'
    probe.directory = lambda path: dict(stamp=path)
    probe.file = lambda path: dict(path=path, stamp=path, allocated=sizes[path])
    probe.metrics = dict(placement_files=0)
    scopes = [dict(path=probe.root, shallow=False, service=False)]
    if active:
        scopes = recent_scopes(probe.root, scopes, [active], [], 2_000_000)
        sizes = {p: n for p, n in sizes.items() if p.startswith(active.rsplit('/',1)[0]+'/')}
    with patch.object(index_probe, 'LevelQueue', queue), patch.object(index_probe.os, 'scandir', listing), \
            patch.object(index_probe.time, 'time', lambda:2_000_000), \
            patch.object(index_probe.time, 'monotonic', lambda:0):
        probe.levels(scopes, emit, recent=bool(active))

    assert (active or sorted(opened) == sorted(tree)) and mapped == sizes
    assert sum(batches) == len(sizes) and max(batches) <= 256
    totals, leaders, early = Counter(), {}, set()
    for visited, branch, size in readings:
        totals[branch] += size
        leaders[visited] = totals.most_common(1)[0][0]
        if visited <= 128:
            early.add(branch)
    top = [name for name, size in totals.most_common(3)]
    stable = min(n for n in leaders if all(b == top[0] for k,b in leaders.items() if k >= n))
    return dict(first=min(leaders), stable=stable, top_three=len(early.intersection(top)),
                batches=len(batches), total=sum(totals.values()))


class RotationReplayTests(unittest.TestCase):
    def test_active_run_prioritizes_the_right_project_without_counting_other_branches(self):
        result = replay(inventory(), active='/lab/b7/p23/r2')
        self.assertEqual((result['first'], result['batches']), (4, 1))
        self.assertEqual(result['total'], 2**30 + 3*32*2**20)

    def test_same_bytes_and_early_coverage_across_orders(self):
        tree = inventory()
        baseline = replay(tree)
        trials = [replay(tree, seed) for seed in range(100)]
        self.assertEqual({r['total'] for r in trials}, {baseline['total']})
        self.assertLessEqual(max(r['batches'] for r in trials), baseline['batches'])
        self.assertLess(max(r['stable'] for r in trials), baseline['first'])
        self.assertEqual(min(r['top_three'] for r in trials), 3)
        self.assertEqual(baseline['top_three'], 0)


if __name__ == '__main__':
    fixture = inventory()
    print('Level order', replay(fixture))
    trials = [replay(fixture, seed) for seed in range(100)]
    print('Rotation, median', {k:median(r[k] for r in trials) for k in trials[0]})
    print('Recent scan with an active run', replay(fixture, active='/lab/b7/p23/r2'))

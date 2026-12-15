import json
from pathlib import Path
import sqlite3
import tempfile
import time
import unittest

from frce_dashboard.folder_history import FolderHistory, iso
from frce_dashboard.project_activity import project_activity


ROOT = '/lab'
NOW = 12_000_000
WEEK = 7 * 86400


class ProjectActivityTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.history = FolderHistory(Path(directory.name) / 'history.sqlite', ROOT, 'lab-scopes')

    def save(self, at, sizes, *, missing=(), old=(), metadata=None):
        scan = self.history.begin(at)
        self.history.add_files(scan, [
            dict(path=f'{ROOT}/{path}/data', identity=path, allocated=size,
                 logical=size, modified=at-WEEK-1 if path in old else at)
            for path, size in sizes.items()
        ])
        gaps = [dict(path=f'{ROOT}/{part}', message='unavailable') for part in missing]
        self.history.finish(scan, at+60, 'partial' if gaps else 'complete', gaps)
        if metadata:
            with self.history.connect() as db:
                db.execute('INSERT INTO scan_metadata VALUES (?,?)', (scan, json.dumps(metadata)))

    def test_no_usable_checkpoint(self):
        self.history.begin(NOW)
        self.assertIsNone(project_activity(self.history))

    def test_busy_checkpoint_can_be_skipped_and_read_again_after_publication(self):
        self.save(NOW, {'one': 100})
        with self.history.connect() as publisher:
            publisher.execute('BEGIN EXCLUSIVE')
            started = time.monotonic()
            with self.assertRaises(sqlite3.OperationalError):
                project_activity(self.history)
            self.assertLess(time.monotonic()-started, 2, 'A busy checkpoint must fail fast')
        self.assertEqual(project_activity(self.history)['rows'][0]['path'], '/lab/one')

    def test_ranks_nonoverlapping_projects_by_recent_allocation_with_true_dates(self):
        self.save(NOW, {'cryoem/A/job1': 73, 'cryoem/A/job2': 51, 'cryoem/B': 98,
                        'large/archive': 1000, 'lab_user/files': 6}, old={'large/archive'},
                  missing=['cryoem/B/denied'], metadata={'estimated': True, 'scope_dates': [
                      {'path': ROOT+'/large', 'oldest_check': iso(NOW)},
                      {'path': ROOT+'/cryoem/B', 'oldest_check': iso(NOW-1800)}]})
        view = project_activity(self.history)
        self.assertEqual([r['path'] for r in view['rows']],
                         ['/lab/cryoem/A', '/lab/cryoem/B', '/lab/lab_user', '/lab/large'])
        self.assertEqual(view['rows'][0]['recent_bytes'], '124')
        self.assertEqual(view['rows'][-1]['recent_bytes'], '0')
        self.assertTrue(all(r['delta'] is None for r in view['rows']))
        self.assertEqual(view['recent_since'], iso(NOW-WEEK))
        self.assertEqual(view['started_at'], iso(NOW))
        self.assertEqual(view['finished_at'], iso(NOW+60))
        self.assertEqual(view['oldest_check'], iso(NOW-1800))
        self.assertTrue(view['estimated'])
        self.assertTrue(view['partial'])

    def test_growth_precedes_modification_and_retains_exact_bytes_and_signed_changes(self):
        self.save(NOW-WEEK, {'first': 2**54, 'active': 400, 'gone': 100}, metadata={'estimated': True})
        self.save(NOW, {'first': 2**54 + 7, 'active': 400, 'new': 8}, old={'first', 'new'})
        view = project_activity(self.history)
        self.assertTrue(view['estimated'])
        self.assertEqual(view['baseline_at'], iso(NOW-WEEK+60))
        self.assertEqual([r['delta'] for r in view['rows']], ['8', '7', '0', '-100'])
        self.assertEqual(view['rows'][1]['bytes'], str(2**54 + 7))
        self.assertEqual(view['rows'][-1]['bytes'], '0')

    def test_limits_results_after_ranking_and_ignores_unrelated_history(self):
        self.save(NOW-WEEK-86401, {'a': 5})
        self.save(NOW, {f'p{x}': x for x in range(10)})
        self.history.begin(NOW+100)
        other = FolderHistory(self.history.path, ROOT, 'another-scope')
        other.finish(other.begin(NOW+200), NOW+210)
        view = project_activity(self.history)
        self.assertEqual([r['bytes'] for r in view['rows']], ['9', '8', '7', '6', '5', '4'])
        self.assertIsNone(view['baseline_at'])

    def test_uses_a_shorter_dated_comparison_until_a_week_is_available(self):
        self.save(NOW-3*86400, {'project': 50})
        self.save(NOW-86400, {'project': 80})
        self.save(NOW, {'project': 120})
        report = project_activity(self.history)
        self.assertEqual(report['baseline_at'], iso(NOW-3*86400+60))
        self.assertEqual(report['rows'][0]['delta'], '70')
        self.save(NOW+4*86400, {'project': 150})
        self.assertEqual(project_activity(self.history)['rows'][0]['delta'], '100')

    def test_unindexed_projects_do_not_receive_deltas_for_cached_sizes(self):
        self.save(NOW-WEEK, {'a': 5, 'other': 3})
        self.save(NOW, {'a': 6, 'other': 88},
                  metadata={'scope_dates': [{'path': '/lab/other', 'unindexed': 45}]})
        view = project_activity(self.history)
        self.assertTrue(view['partial'])
        self.assertEqual([r['delta'] for r in view['rows']], ['1', None])

    def test_prefers_older_complete_baseline_over_newer_incomplete_observation(self):
        self.save(NOW-WEEK-3600, {'a': 5, 'b': 5})
        self.save(NOW-WEEK, {'a': 12, 'b': 15}, missing=['b/denied'])
        self.save(NOW, {'a': 20, 'b': 20})
        view = project_activity(self.history)
        self.assertEqual([r['delta'] for r in view['rows']], ['15', '15'])
        self.assertEqual(view['baseline_at'], iso(NOW-WEEK-3600+60))

    def test_gaps_on_either_side_suppress_affected_deltas_and_false_deletions(self):
        self.save(NOW-WEEK, {'gone': 150, 'ok': 1}, missing=['cryoem', 'unreadable'])
        self.save(NOW, {'cryoem/A': 20, 'ok': 11, 'unreadable': 24}, missing=['gone/sub'])
        rows = project_activity(self.history)['rows']
        self.assertEqual({r['path']: r['delta'] for r in rows},
                         {'/lab/ok': '10', '/lab/cryoem/A': None, '/lab/unreadable': None})

    def test_unfinished_bootstrap_on_either_side_never_counts_discovery_as_growth(self):
        self.save(NOW-WEEK, {'project': 10}, metadata={'unfinished': True})
        self.save(NOW, {'project': 100})
        self.assertIsNone(project_activity(self.history)['rows'][0]['delta'])
        self.save(NOW+WEEK, {'project': 400}, metadata={'unfinished': True})
        view = project_activity(self.history)
        self.assertIsNone(view['rows'][0]['delta'])
        self.assertIsNone(view['baseline_at'])
        self.assertTrue(view['partial'])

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

    def save(self, at, sizes, *, missing=(), old=(), metadata=None, duration=60):
        scan = self.history.begin(at)
        self.history.add_files(scan, [
            dict(path=f'{ROOT}/{path}/data' if path else ROOT+'/data', identity=path, allocated=size,
                 logical=size, modified=at-WEEK-1 if path in old else at)
            for path, size in sizes.items()
        ])
        gaps = [dict(path=f'{ROOT}/{part}', message='unavailable') for part in missing]
        self.history.finish(scan, at+duration, 'partial' if gaps else 'complete', gaps)
        if metadata:
            with self.history.connect() as db:
                db.execute('INSERT INTO scan_metadata VALUES (?,?)', (scan, json.dumps(metadata)))

    def test_no_usable_checkpoint(self):
        self.history.begin(NOW)
        self.assertIsNone(project_activity(self.history))
        self.assertIsNone(project_activity(self.history, level=3))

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
        self.save(NOW, {'projects/A/job1': 73, 'projects/A/job2': 51, 'projects/B': 98,
                        'large/archive': 1000, 'lab_user/files': 6}, old={'large/archive'},
                  missing=['projects/B/denied'], metadata={'estimated': True, 'scope_dates': [
                      {'path': ROOT+'/large', 'oldest_check': iso(NOW)},
                      {'path': ROOT+'/projects/B', 'oldest_check': iso(NOW-1800)}]})
        view = project_activity(self.history)
        self.assertEqual([r['path'] for r in view['rows']],
                         ['/lab/projects', '/lab/lab_user', '/lab/large'])
        self.assertEqual(view['rows'][0]['recent_bytes'], '222')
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
        self.save(NOW-WEEK, {'gone': 150, 'ok': 1}, missing=['projects', 'unreadable'])
        self.save(NOW, {'projects/A': 20, 'ok': 11, 'unreadable': 24}, missing=['gone/sub'])
        rows = project_activity(self.history)['rows']
        self.assertEqual({r['path']: r['delta'] for r in rows},
                         {'/lab/ok': '10', '/lab/projects': None, '/lab/unreadable': None})

    def test_unfinished_bootstrap_on_either_side_never_counts_discovery_as_growth(self):
        self.save(NOW-WEEK, {'project': 10}, metadata={'unfinished': True})
        self.save(NOW, {'project': 100})
        self.assertIsNone(project_activity(self.history)['rows'][0]['delta'])
        self.save(NOW+WEEK, {'project': 400}, metadata={'unfinished': True})
        view = project_activity(self.history)
        self.assertIsNone(view['rows'][0]['delta'])
        self.assertIsNone(view['baseline_at'])
        self.assertTrue(view['partial'])

    def test_depth_limits_display_only_and_accounts_for_files_above_each_level(self):
        self.save(NOW, {'': 2, 'a': 5, 'a/b': 7, 'a/b/c': 11, 'a/b/c/sub/sub': 31,
                        'a/b/d': 19, 'projects/P2/J8/maps/data': 2**54})
        for depth, above, expected in (
            (1, 2, {'a': 73, 'projects': 2**54}),
            (2, 7, {'a/b': 68, 'projects/P2': 2**54}),
            (3, 14, {'a/b/c': 42, 'a/b/d': 19, 'projects/P2/J8': 2**54}),
        ):
            with self.subTest(level=depth):
                view = project_activity(self.history, level=depth)
                self.assertEqual(view['level'], depth)
                self.assertEqual(view['above_bytes'], str(above))
                self.assertEqual(view['root_bytes'], str(2**54 + 75))
                self.assertEqual({r['path']: r['bytes'] for r in view['rows']},
                                 {ROOT+'/'+name: str(size) for name, size in expected.items()})

    def test_level_growth_uses_checkpoint_dates_and_rejects_shorter_comparisons(self):
        self.save(NOW-WEEK-1800, {'p/job': 50}, duration=3700)  # finish within seven days
        self.save(NOW-2*86400, {'p/job': 80})
        self.save(NOW, {'p/job': 150})
        view = project_activity(self.history, level=2)
        self.assertIsNone(view['baseline_at'])
        self.assertIsNone(view['rows'][0]['delta'])
        self.save(NOW+WEEK, {'p/job': 101}, duration=900)
        view = project_activity(self.history, level=2)
        self.assertEqual(view['baseline_at'], iso(NOW+60))
        self.assertEqual(view['rows'][0]['delta'], '-49')

    def test_level_growth_prefers_complete_coverage_within_eight_days_only(self):
        self.save(NOW-WEEK-86401, {'p': 5})
        self.save(NOW, {'p': 100})
        self.assertIsNone(project_activity(self.history, level=1)['baseline_at'])
        self.save(NOW+86400, {'p': 120}, missing=['q'])
        self.save(NOW+WEEK+86400, {'p': 160})
        view = project_activity(self.history, level=1)
        self.assertEqual(view['baseline_at'], iso(NOW+60))
        self.assertEqual(view['rows'][0]['delta'], '60')

    def test_empty_level_still_reports_all_bytes_above_it(self):
        self.save(NOW, {'': 4, 'a': 9, 'b/c': 12})
        view = project_activity(self.history, level=3)
        self.assertEqual((view['rows'], view['total']), ([], 0))
        self.assertEqual((view['above_bytes'], view['root_bytes']), ('25', '25'))

    def test_level_growth_distinguishes_observed_deletions_from_missing_coverage(self):
        self.save(NOW-WEEK, {'a/s/p': 33, 'gone/s/p': 4, 'unknown/s/p': 5},
                  missing=['a/s/p/denied', 'old'])
        self.save(NOW, {'a/s/p': 35, 'new/s/p': 9, 'old/s/p': 7, 'other/s/p': 6},
                  missing=['unknown/s'], metadata={'scope_dates': [
                      {'path': ROOT+'/other', 'unindexed': 1}]})
        view = project_activity(self.history, level=3)
        self.assertEqual(view['rows'][0]['path'], '/lab/new/s/p')
        self.assertEqual({r['path']: r['delta'] for r in view['rows']},
                         {'/lab/a/s/p': None, '/lab/gone/s/p': '-4', '/lab/new/s/p': '9',
                          '/lab/old/s/p': None, '/lab/other/s/p': None})
        self.assertTrue(view['partial'])

    def test_level_growth_ignores_unfinished_coverage_and_shorter_readings(self):
        self.save(NOW-WEEK, {'a/b/c': 100}, metadata={'unfinished': True})
        self.save(NOW-86400, {'a/b/c': 120})
        self.save(NOW, {'a/b/c': 200})
        self.assertIsNone(project_activity(self.history, level=3)['rows'][0]['delta'])
        self.save(NOW+WEEK, {'a/b/c': 900}, metadata={'unfinished': True})
        self.assertIsNone(project_activity(self.history, level=3)['rows'][0]['delta'])

    def test_level_paging_and_sorting_use_all_paths_before_slicing(self):
        self.save(NOW-WEEK, {f'a/b/p{i}': i+1 for i in range(9)})
        self.save(NOW, {**{f'a/b/p{i}': i+1 for i in range(9)}, 'a/b/p0': 8}, old={'a/b/p8'})
        view = project_activity(self.history, level=3)
        self.assertEqual(view['rows'][0]['delta'], '7')
        self.assertEqual((view['total'], len(view['rows']), view['offset'], view['order']),
                         (9, 5, 0, 'growth'))
        by_size = project_activity(self.history, level=3, order='usage')['rows']
        self.assertEqual(by_size[0]['path'], '/lab/a/b/p8')
        by_recent = project_activity(self.history, level=3, order='recent')['rows']
        self.assertEqual(by_recent[0]['recent_bytes'], '8')
        rest = project_activity(self.history, level=3, order='usage', offset=5)
        self.assertEqual((rest['total'], rest['offset'], len(rest['rows'])), (9, 5, 4))
        self.assertEqual(len({r['path'] for r in by_size + rest['rows']}), 9)

    def test_rejects_invalid_level_order_or_offset_before_loading_history(self):
        for params in [{'level': x} for x in (False, 0, 4, '1', 2.0)] + [
            {'level': 1, 'order': 'path'}, {'level': 1, 'offset': -1},
            {'level': 1, 'offset': False}, {'level': 1, 'offset': 1.5},
            {'level': 1, 'offset': 1_000_001},
        ]:
            with self.subTest(params=params), self.assertRaises(ValueError):
                project_activity(self.history, **params)

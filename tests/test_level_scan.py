from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from frce_dashboard.folder_history import FolderHistory, iso
from frce_dashboard.folder_index import FolderIndex
from frce_dashboard.folders import FolderMonitor
from frce_dashboard.index_scan import ScanCancelled
from frce_dashboard.level_scan import collect_levels, publish_background, publish_levels
from frce_dashboard.project_activity import project_activity

ROOT = '/lab'
NOW = 2_000_000


class LevelScanTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.index = FolderIndex(Path(tmp.name)/'index.sqlite', ROOT)
        self.history = FolderHistory(Path(tmp.name)/'history.sqlite', ROOT, 'fixture')
        self.index.begin([10], [dict(path=ROOT, shallow=False, service=False)], now=NOW-100)
        self.job = ROOT+'/a/b/c'
        self.result = dict(started=NOW, finished=NOW+15, targets=[10], gaps=[],
                           covered=[ROOT, ROOT+'/a', ROOT+'/a/b', self.job],
                           files=[(self.job+'/output', 'id1', 180, NOW)])

    def seed(self, path, identity, size, uid=None, verified=NOW-20, placement='pool1'):
        stamp = 'file' if uid is None else f'file:uid={uid}'
        with self.index.connect() as db:
            db.execute("INSERT INTO entries VALUES(?,?,?,?,?,?,?,?,?)",
                       (path, path.rsplit('/',1)[0], identity, size, size, NOW-10, stamp, placement, verified))

    def background(self, start=NOW, end=NOW+60, stopped=lambda: False):
        with patch('frce_dashboard.level_scan.time.time', return_value=end):
            return publish_background(self.history, self.index, start, stopped)

    def test_background_rollup_is_atomic_across_same_start_checkpoints(self):
        self.seed(self.job+'/deep/old', 'old', 50)
        self.seed(self.job+'/deep/alias', 'old', 50)
        self.seed(self.job+'/deep/new', 'new', 75, uid=42, verified=NOW+2)
        self.seed(self.job+'/direct', 'direct', 25, uid=0, verified=NOW-10)
        self.seed(self.job+'/empty', 'watch', 0, placement='watch')
        with self.index.connect() as db:
            db.execute('UPDATE directories SET checked_at=?', (NOW+1,))
            db.execute('INSERT INTO errors VALUES (?,?)', (ROOT+'/private', 'Access denied'))
        before = self.index.status()
        evidence = self.background()
        first = self.history.view(self.job)
        self.assertEqual(first['measurement'], evidence)
        self.assertEqual(evidence['mode'], 'background')
        self.assertTrue(evidence['estimated'] and evidence['unfinished'])
        self.assertEqual((evidence['checked_folders'], evidence['pending_folders'], evidence['check_gaps']),
                         (1, 1, 1))
        self.assertEqual([g['path'] for g in first['gaps']], [ROOT, ROOT+'/private'])
        self.assertEqual((first['tree']['bytes'], first['tree']['direct_bytes'], first['tree']['files']),
                         ('150', '25', 3))
        self.assertEqual(evidence['owner_bytes'], {'0': '25', '42': '75'})
        self.assertEqual(evidence['unknown_owner_bytes'], '50')
        self.assertEqual((evidence['verified_bytes'], evidence['cached_bytes']), ('75', '75'))
        self.assertEqual((evidence['cached_from'], evidence['cached_until']), (iso(NOW-20), iso(NOW-10)))
        self.seed(self.job+'/other', 'other', 20, uid=42, verified=NOW+61)
        second = self.background(end=NOW+120)
        latest = self.history.view(self.job)
        self.assertEqual(latest['tree']['bytes'], '170')
        self.assertGreater(latest['observation']['id'], first['observation']['id'])
        self.assertEqual(second['owner_bytes']['42'], '95')
        self.assertEqual(self.index.status(), before)
        self.background(start=NOW+7*86400, end=NOW+7*86400+120)
        self.assertIsNone(self.history.view(self.job)['selected_summary']['delta'])
        self.assertIsNone(project_activity(self.history, 3)['rows'][0]['delta'])

    def test_partial_directories_survive_restarts_and_empty_rechecks_supersede_old_data(self):
        self.seed(self.job+'/output', 'id1', 10)
        self.result.update(files=[(self.job+'/output', 'id1', 180, NOW, 101, NOW+1)],
                           gaps=[dict(path=ROOT+'/other', message='Not reached')])
        first = publish_levels(self.history, self.index, self.result)
        self.assertEqual(first['owner_bytes'], {'101': '180'})
        other = dict(self.result, started=NOW+20, finished=NOW+30, covered=[ROOT+'/other'],
                     gaps=[dict(path=self.job, message='Access denied')],
                     files=[(ROOT+'/other/output', 'id2', 45, NOW, 102),
                            (self.job+'/partial', 'id3', 999, NOW)])
        second = publish_levels(self.history, self.index, other)
        self.assertEqual((second['verified_bytes'], second['cached_bytes']), ('45', '180'))
        self.history = FolderHistory(self.history.path, ROOT, self.history.scope)
        evidence = self.background(NOW+31)
        self.assertEqual(evidence['owner_bytes'], {'101': '180', '102': '45'})
        self.assertEqual((evidence['verified_bytes'], evidence['cached_bytes']), ('0', '225'))
        self.assertEqual(evidence['cached_from'], iso(NOW+1))
        empty = dict(self.result, started=NOW+61, finished=NOW+70, covered=[self.job], files=[])
        publish_levels(self.history, self.index, empty)
        self.background(NOW+71, NOW+80)
        self.assertEqual(self.history.view()['tree']['bytes'], '45')

    def test_new_index_check_supersedes_direct_cache_even_after_deletion(self):
        self.result['files'].append((ROOT+'/removed', 'old', 30, NOW, 102))
        publish_levels(self.history, self.index, self.result)
        self.index.stage(ROOT)
        self.index.commit(ROOT, 'checked', True, True, now=NOW+25)
        self.seed(self.job+'/new', 'new', 40, uid=11, verified=NOW+30)
        self.background(NOW+20)
        self.assertEqual(self.history.view()['tree']['bytes'], '40')
        self.assertEqual(self.history.view()['measurement']['owner_bytes'], {'11': '40'})

    def test_newer_alias_wins_across_shallow_and_indexed_owners_without_double_counting(self):
        self.seed(self.job+'/deep/a', 'id1', 100, uid=8)
        self.result['files'] = [(self.job+'/file', 'id1', 180, NOW, 9, NOW+1)]
        publish_levels(self.history, self.index, self.result)
        self.assertEqual(self.background(NOW+16)['owner_bytes'], {'9': '180'})
        self.seed(self.job+'/deep/z', 'id1', 230, uid=10, verified=NOW+30)
        self.assertEqual(self.background(NOW+16)['owner_bytes'], {'10': '230'})
        self.assertEqual(self.history.view()['tree']['files'], 1)

    def test_matching_hard_links_stay_at_the_canonical_path_as_other_aliases_are_rechecked(self):
        self.seed(ROOT+'/a/data', 'id1', 100, uid=11)
        self.seed(ROOT+'/z/data', 'id1', 100, uid=11, verified=NOW+2)
        measurement = self.background()
        self.assertEqual(measurement['verified_bytes'], '100')
        self.assertEqual([r['path'] for r in self.history.view()['changes']], [ROOT+'/a'])

    def test_rechecked_parent_confirms_deletion_before_the_cycle_finishes(self):
        publish_levels(self.history, self.index, self.result)
        self.index.stage(ROOT)
        self.index.stage_children([dict(path=ROOT+'/other', identity='folder')])
        self.index.commit(ROOT, 'checked', True, True, now=NOW+20)
        self.assertTrue(self.background(NOW+16)['unfinished'])
        self.assertEqual(self.history.view()['tree']['bytes'], '0')

    def test_background_ignores_cache_and_invalidated_placements_after_target_change(self):
        self.seed(self.job+'/deep/data', 'old', 100, uid=8)
        publish_levels(self.history, self.index, self.result)
        self.index.begin([11], [dict(path=ROOT, shallow=False, service=False)], now=NOW+20)
        self.seed(self.job+'/new', 'current', 65, uid=9, verified=NOW+25)
        evidence = self.background(NOW+20)
        self.assertEqual(self.history.view()['tree']['bytes'], '65')
        self.assertEqual(evidence['owner_bytes'], {'9': '65'})

    def test_finished_cycles_restore_comparisons_and_clear_confirmed_absences(self):
        publish_levels(self.history, self.index, self.result)

        def finish(batch, size):
            self.index.begin([10], [dict(path=ROOT, shallow=False, service=False)], full=True, now=batch)
            self.index.stage(ROOT)
            self.index.stage_children([dict(path=ROOT+'/kept', identity='folder')])
            self.index.commit(ROOT, 'checked', True, True, now=batch+2)
            self.index.stage(ROOT+'/kept')
            self.index.stage_files([dict(path=ROOT+'/kept/file', identity='file', allocated=size,
                                         logical=size, modified=batch, stamp='current', placement='pool1',
                                         verified=batch+3, uid=22)])
            self.index.commit(ROOT+'/kept', 'checked', True, True, now=batch+4)
            self.index.finish(batch+5)
            return self.background(batch, batch+6)

        first = finish(NOW+20, 50)
        self.assertFalse(first['unfinished'])
        self.assertEqual(self.history.view()['observation']['state'], 'complete')
        self.assertEqual(self.history.view()['gaps'], [])
        self.assertEqual(self.history.view()['tree']['bytes'], '50')
        self.index.begin([10], [dict(path=ROOT, shallow=False, service=False)], now=NOW+100)
        self.background(NOW+100, NOW+150)
        self.assertEqual(self.history.view()['tree']['bytes'], '50', 'Do not resurrect the removed project')
        finish(NOW+20+7*86400, 90)
        self.assertEqual(self.history.view()['changes'][0]['delta'], '40')
        self.assertEqual(project_activity(self.history, 1)['rows'][0]['delta'], '40')

    def test_finished_cycle_with_coverage_errors_remains_partial(self):
        self.index.fail(ROOT, 'Permission denied')
        self.index.finish(NOW+5)
        self.assertTrue(self.background()['unfinished'])
        self.assertEqual(self.history.view()['observation']['state'], 'partial')

    def test_cancel_preserves_previous_shallow_cache_and_map(self):
        publish_levels(self.history, self.index, self.result)
        with self.assertRaises(ScanCancelled):
            publish_levels(self.history, self.index, dict(self.result, files=[]), iter([False,True]).__next__)
        self.assertEqual(self.background(NOW+20)['cached_bytes'], '180')
        previous = self.history.view()['observation']
        with self.assertRaises(ScanCancelled):
            self.background(NOW+30, stopped=iter([False,True]).__next__)
        self.assertEqual(self.history.view()['observation'], previous)

    def test_rolls_up_fresh_and_cached_once_without_modifying_deep_queue(self):
        self.seed(self.job+'/output','id1',90)
        self.seed(self.job+'/deleted','id2',500)
        self.seed(self.job+'/nested/hardlink','id1',90)
        self.seed(self.job+'/nested/data','id3',200)
        self.seed(self.job+'/nested/link','id3',200)
        before = self.index.status()
        publish_levels(self.history,self.index,self.result)
        view = self.history.view(self.job)
        self.assertEqual(self.index.status(),before)
        self.assertEqual(len(list(self.index.files())),5)
        self.assertEqual(view['tree']['bytes'],'380')
        self.assertEqual(view['tree']['direct_bytes'],'180')
        self.assertEqual(view['tree']['children'],[])
        self.assertEqual(view['measurement']['verified_bytes'],'180')
        self.assertEqual(view['measurement']['cached_bytes'],'200')
        self.assertFalse(view['tree']['complete'])
        report = project_activity(self.history,3)
        self.assertEqual(report['root_bytes'],'380')
        self.assertEqual(report['refresh']['verified_bytes'],'180')
        self.assertEqual(report['refresh']['cached_bytes'],'200')
        self.assertEqual(report['recent_since'],view['measurement']['recent_since'])
        with self.history.connect() as db:
            self.assertEqual(db.execute('SELECT MAX(depth) FROM dirs').fetchone()[0],4)

    def test_incomplete_listing_cannot_replace_a_cached_size_or_give_a_delta(self):
        self.seed(self.job+'/output','id1',90)
        self.result['covered'].remove(self.job)
        self.result['gaps'] = [dict(path=self.job,message='Access denied')]
        publish_levels(self.history,self.index,self.result)
        self.assertEqual(self.history.view()['tree']['bytes'],'90')
        self.result.update(started=NOW+604800,finished=NOW+604815,gaps=[])
        self.result['covered'].append(self.job)
        publish_levels(self.history,self.index,self.result)
        self.assertIsNone(project_activity(self.history,3)['rows'][0]['delta'])
        self.assertEqual(self.history.view()['tree']['bytes'],'180')

    def test_changed_pool_membership_suppresses_unverified_cache(self):
        self.seed(self.job+'/nested/data','id3',200)
        self.result['targets'] = [11]
        publish_levels(self.history,self.index,self.result)
        self.assertEqual(self.history.view()['tree']['bytes'],'180')

    def test_new_directory_below_level_three_is_rejected(self):
        self.result['covered'].append(self.job+'/nested')
        with self.assertRaises(ValueError):
            publish_levels(self.history,self.index,self.result)
        self.assertIsNone(self.history.view()['tree'])

    def test_uses_both_accounts_and_never_requests_deep_mode(self):
        scopes = [dict(path=ROOT,service=False,shallow=True),dict(path=ROOT+'/a',service=True,shallow=False)]
        config = dict(beegfs_path=ROOT)
        requests = []
        class Session:
            def __init__(self,config,host,targets,service,stopped,deadline):
                self.service=service
            def __enter__(self): return self
            def __exit__(self,*args): pass
            def request(self,cmd):
                requests.append((self.service,cmd))
                if self.service:
                    yield dict(kind='file', path=ROOT+'/a/data', identity='a', allocated=100,
                               placement='pool1', modified=NOW, verified=NOW+10, uid=987)
                yield dict(kind='covered',path=cmd['scopes'][0]['path'])
                yield dict(kind='done')
        result=collect_levels(config,lambda:False,lambda *args:None,
            preflight_fn=lambda config:([10],dict(scopes=scopes,host='test',gaps=[])),session_factory=Session)
        self.assertEqual(result['covered'],[ROOT,ROOT+'/a'])
        self.assertEqual(result['files'],[(ROOT+'/a/data','a',100,NOW,987,NOW+10)])
        self.assertEqual(publish_levels(self.history, self.index, result)['owner_bytes'], {'987':'100'})
        self.assertEqual(sorted(requests),[(bool(i),dict(op='levels',scopes=[s])) for i,s in enumerate(scopes)])

    def monitor(self):
        config = dict(beegfs_path=ROOT, hosts=dict(storage='test'), service_account='service')
        return FolderMonitor(config, self.history.path.parent)

    def test_manual_request_publishes_before_continuation_and_never_resumes_deep_scan(self):
        monitor = self.monitor()
        first = dict(self.result, timed_out=True)
        final = dict(first, finished=NOW+60, timed_out=True,
                     files=first['files']+[(self.job+'/other','id2',50,NOW)])
        published = []
        def collect(config, stopped, progress, preview=None, **options):
            if not options:
                return first
            published.append((monitor.view()['tree']['bytes'],options['previous']))
            return final
        with patch('frce_dashboard.folders.collect_levels',side_effect=collect) as run:
            self.assertTrue(monitor.start_levels())
            monitor.thread.join(5)
            self.assertFalse(monitor.running)
            self.assertEqual(run.call_count,2)
            self.assertEqual(published,[('180',first)])
            self.assertEqual(monitor.view()['tree']['bytes'],'230')
            self.assertFalse(monitor.start())
            self.assertFalse(monitor.progress_path.exists())

    def test_large_completed_list_can_resume_from_a_small_frontier(self):
        monitor = self.monitor()
        scopes = [dict(path=ROOT, shallow=True, service=False)]
        done = [ROOT+'/a/'+str(n)+'x'*180 for n in range(6000)]
        first = dict(self.result, timed_out=True, scopes=scopes, covered=done,
                     remaining={False:{ROOT+'/b':False}, True:{}})
        final = dict(first, timed_out=False)
        with patch('frce_dashboard.folders.publish_levels'), \
                patch('frce_dashboard.folders.collect_levels', side_effect=[first,final]) as collect:
            self.assertTrue(monitor.start_levels())
            monitor.thread.join(4)
            self.assertEqual(collect.call_count,2)
            self.assertIs(collect.call_args.kwargs['previous'], first)

    def test_shallow_scan_holds_the_same_lock_and_can_be_stopped(self):
        monitor = self.monitor()
        other = self.monitor()
        started = threading.Event()
        def collect(config, stopped, progress, preview=None):
            progress(False,4,9)
            started.set()
            if monitor.level_stop.wait(3) and stopped():
                raise ScanCancelled()
            raise AssertionError('Stop was not requested')
        with patch('frce_dashboard.folders.collect_levels',side_effect=collect):
            self.assertTrue(monitor.start_levels())
            try:
                self.assertTrue(started.wait(2))
                self.assertEqual(monitor.view()['level_check'],dict(running=True,checked=4))
                self.assertFalse(other.start_levels())
                self.assertFalse(other.start(force=True))
            finally:
                monitor.cancel()
                monitor.thread.join(5)
        self.assertFalse(monitor.running)
        self.assertTrue(monitor.level_check['stopped'])
        self.assertIsNone(monitor.view()['observation'])
        self.assertFalse(monitor.cancel_path.exists())

    def test_cancel_during_publication_rolls_back(self):
        with self.assertRaises(ScanCancelled):
            publish_levels(self.history,self.index,self.result,stopped=iter([False,True]).__next__)
        self.assertIsNone(self.history.view()['tree'])

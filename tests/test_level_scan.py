from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from frce_dashboard.folder_history import FolderHistory
from frce_dashboard.folder_index import FolderIndex
from frce_dashboard.folders import FolderMonitor
from frce_dashboard.index_scan import ScanCancelled
from frce_dashboard.level_scan import collect_levels, publish_levels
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

    def seed(self, path, identity, size):
        with self.index.connect() as db:
            db.execute("INSERT INTO entries VALUES(?,?,?,?,?,?,?,?,?)",
                       (path, path.rsplit('/',1)[0], identity, size, size, NOW-10, 'file', 'pool1', NOW-20))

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
                yield dict(kind='covered',path=cmd['scopes'][0]['path'])
                yield dict(kind='done')
        result=collect_levels(config,lambda:False,lambda *args:None,
            preflight_fn=lambda config:([10],dict(scopes=scopes,host='test',gaps=[])),session_factory=Session)
        self.assertEqual(result['covered'],[ROOT,ROOT+'/a'])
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
        def collect(config, stopped, progress, **options):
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

    def test_shallow_scan_holds_the_same_lock_and_can_be_stopped(self):
        monitor = self.monitor()
        other = self.monitor()
        started = threading.Event()
        def collect(config, stopped, progress):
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

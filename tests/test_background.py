from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from frce_dashboard.folders import FolderMonitor


ROOT = '/lab'
CONFIG = dict(beegfs_path=ROOT, hosts={'storage': 'test'}, service_account='cryo')
SCOPES = [dict(path=ROOT, shallow=False, service=False)]


class BackgroundTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.directory = Path(folder.name)
        self.monitor = FolderMonitor(CONFIG, self.directory)
        self.addCleanup(self.monitor.close)

    @staticmethod
    def collect(config, index, stopped, emit, *, budget, hints):
        index.begin([11], SCOPES)
        emit(dict(kind='progress', completed=0, total=1, batch_checked=0, path=ROOT, mode='full'))
        index.stage(ROOT)
        index.stage_files([dict(path=ROOT+'/example', identity='a', allocated=1024, logical=30,
                                modified=time.time(), stamp='inode', uid=81,
                                placement='pool1', verified=time.time())])
        index.stage_children([dict(path=ROOT+'/project',identity='b')])
        index.commit(ROOT,'stamp',True,True)
        emit(dict(kind='progress', completed=1, total=2, batch_checked=1, path=ROOT))
        raise TimeoutError('Budget expired')

    def test_one_request_publishes_and_waits_for_visible_client_after_cooldown(self):
        other = FolderMonitor(CONFIG, self.directory)
        self.addCleanup(other.close)
        with patch('frce_dashboard.folders.collect_indexed',side_effect=self.collect) as run:
            self.assertFalse(self.monitor.view()['background']['enabled'])
            self.assertFalse(self.monitor.background())
            self.assertTrue(self.monitor.background(True,hints=[ROOT+'/active']))
            self.monitor.thread.join(4)
            self.assertFalse(self.monitor.running)
            self.assertEqual(run.call_args.kwargs['budget'],600)
            self.assertIn(ROOT+'/active',run.call_args.kwargs['hints'])
            view = other.view()
            self.assertEqual(view['scan']['state'],'partial')
            self.assertEqual(view['scan']['batch_checked'],1)
            self.assertTrue(view['background']['enabled'])
            self.assertIsNotNone(view['background']['next_at'])
            self.assertEqual(view['tree']['bytes'],'1024')
            self.assertEqual(view['measurement']['owner_bytes'],{'81':'1024'})
            self.assertEqual(view['scan']['total'],2)
            self.assertFalse(other.background())
            self.assertFalse(other.background(True))
            self.assertFalse(other.start_levels())
            self.assertFalse(other.start(force=True))
            self.assertEqual(run.call_count,1)
            with patch('frce_dashboard.folders.time.time',return_value=time.time()+120):
                self.assertTrue(other.background())
                other.thread.join(4)
            self.assertEqual(run.call_count,2)
            self.monitor.background(False)
            self.assertFalse(other.view()['background']['enabled'])
            self.assertFalse(other.background())

    def test_cross_tab_pause_during_running_scan_does_not_restart(self):
        other = FolderMonitor(CONFIG, self.directory)
        ready = threading.Event()
        def blocked(config, index, stopped, emit, **kwargs):
            index.begin([11],SCOPES)
            ready.set()
            end = time.monotonic()+2
            while not stopped() and time.monotonic()<end:
                time.sleep(.01)
        with patch('frce_dashboard.folders.collect_indexed',side_effect=blocked) as run:
            self.assertTrue(self.monitor.background(True))
            self.assertTrue(ready.wait(2))
            self.assertTrue(other.view()['scan']['background'])
            self.assertFalse(other.background())
            other.cancel()
            self.monitor.thread.join(4)
            self.assertFalse(self.monitor.running)
            self.assertEqual(self.monitor.status()['state'],'cancelled')
            self.assertFalse(self.monitor.view()['background']['enabled'])
            self.assertFalse(other.background())
            self.assertEqual(self.monitor.index.status()['pending'],1)
            self.assertEqual(run.call_count,1)

    def test_failed_preflight_backs_off_without_replacing_saved_readings(self):
        old=self.monitor.history.begin()
        self.monitor.history.finish(old)
        with patch('frce_dashboard.folders.collect_indexed',side_effect=OSError('offline')):
            self.assertTrue(self.monitor.background(True))
            self.monitor.thread.join(4)
            result=self.monitor.view()
            self.assertEqual(result['observation']['id'],old)
            self.assertEqual(result['scan']['state'],'error')
            self.assertFalse(self.monitor.background())
            self.assertGreater(self.monitor.status()['next_batch'],time.time()+300)

    def test_completed_batch_waits_a_day_and_does_not_reset_finished_queue(self):
        def finish(config,index,stopped,emit,**kwargs):
            index.begin([11],SCOPES)
            index.stage(ROOT)
            index.commit(ROOT,'stamp',True,True)
            index.finish()
            emit(dict(kind='progress',completed=1,total=1,batch_checked=1,path=ROOT))
        with patch('frce_dashboard.folders.collect_indexed',side_effect=finish) as run:
            self.assertTrue(self.monitor.background(True))
            self.monitor.thread.join(4)
            self.assertGreater(self.monitor.status()['next_batch'],time.time()+86000)
            self.assertFalse(self.monitor.background())
            self.assertEqual(run.call_count,1)
            self.assertFalse(self.monitor.index.status()['active'])

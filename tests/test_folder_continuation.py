import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from frce_dashboard.folders import FolderMonitor


ROOT = '/mnt/beegfs/valkov'
CONFIG = dict(beegfs_path=ROOT, hosts={'storage': 'frce-xfer'}, service_account='cryosparc')
SCOPE = dict(path=ROOT, shallow=False, service=False)


class ContinuationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.monitor = FolderMonitor(CONFIG, Path(self.temp.name))

    def tearDown(self):
        self.monitor.close()
        self.temp.cleanup()

    def test_timeout_resumes_saved_queue_after_one_minute_across_service_restart(self):
        tasks = []
        def collect(config, index, stopped, emit, full=False):
            index.begin([11], [SCOPE])
            tasks.append([task['path'] for task in index.tasks()])
            path = tasks[-1][0]
            index.stage(path)
            if path == ROOT:
                index.stage_children([dict(path=ROOT+'/child', identity='child')])
            index.commit(path, 'unchanged', True, True)
            emit(dict(kind='progress', path=path, completed=len(tasks), total=2, mode='full'))
            if len(tasks) == 1:
                raise TimeoutError('Folder update reached its two-hour budget')
            index.finish()
        with patch('frce_dashboard.folders.collect_indexed', collect), patch('frce_dashboard.folders.time.time', return_value=1_000_000) as clock:
            self.assertTrue(self.monitor.start())
            self.monitor.thread.join(timeout=3)
            self.assertEqual(self.monitor.view()['scan']['resume_at'], 1_000_060)
            restored = FolderMonitor(CONFIG, Path(self.temp.name))
            try:
                clock.return_value = 1_000_059
                self.assertFalse(restored.start(), 'Automatic continuation must respect its pause')
                clock.return_value = 1_000_060
                self.assertTrue(restored.start(), 'A resumable timeout must not wait another 24 hours')
                restored.thread.join(timeout=3)
                self.assertEqual(tasks, [[ROOT], [ROOT+'/child']])
                self.assertEqual(restored.index.status()['completed'], 2)
                self.assertEqual(restored.status()['state'], 'complete')
                self.assertIsNone(restored.view()['scan']['resume_at'])
                self.assertFalse(restored.start(), 'Completed work returns to the daily cadence')
            finally:
                restored.close()

    def test_cancelled_failed_and_finished_partial_scans_do_not_auto_continue(self):
        self.monitor.index.begin([11], [SCOPE])
        for state in ('cancelled', 'error', 'interrupted'):
            with self.subTest(state=state):
                self.monitor.progress_path.write_text(json.dumps(dict(
                    state=state, started=time.time()-7200, updated=time.time()-61)))
                self.assertIsNone(self.monitor.view()['scan']['resume_at'])
                self.assertFalse(self.monitor.start())
        self.monitor.index.fail(ROOT, 'Permission denied')
        self.monitor.index.finish()
        self.monitor.progress_path.write_text(json.dumps(dict(
            state='partial', started=time.time()-7200, updated=time.time()-61)))
        self.assertIsNone(self.monitor.view()['scan']['resume_at'])
        self.assertFalse(self.monitor.start(), 'Coverage failures must not create an automatic retry loop')

    def test_cancel_at_timeout_stops_automatic_continuation(self):
        def collect(config, index, stopped, emit, full=False):
            index.begin([11], [SCOPE])
            emit(dict(kind='progress', path=ROOT, completed=0, total=1, mode='full'))
            self.monitor.cancel()
            raise TimeoutError('Folder update reached its two-hour budget')
        with patch('frce_dashboard.folders.collect_indexed', collect):
            self.assertTrue(self.monitor.start())
            self.monitor.thread.join(timeout=3)
        self.assertEqual(self.monitor.status()['state'], 'cancelled')
        self.assertIsNone(self.monitor.view()['scan']['resume_at'])
        self.assertFalse(self.monitor.start())

    def test_cancel_during_timeout_publication_stops_continuation(self):
        def collect(config, index, stopped, emit, full=False):
            index.begin([11], [SCOPE])
            emit(dict(kind='progress', path=ROOT, completed=0, total=1, mode='full'))
            raise TimeoutError('Folder update reached its two-hour budget')
        publish = self.monitor.history.publish_index
        running = []
        def cancel_while_publishing(*args, **kwargs):
            running.append(self.monitor.running)
            self.monitor.cancel()
            return publish(*args, **kwargs)
        with patch('frce_dashboard.folders.collect_indexed', collect), patch.object(self.monitor.history, 'publish_index', cancel_while_publishing):
            self.assertTrue(self.monitor.start())
            self.monitor.thread.join(timeout=3)
        self.assertEqual(running, [True])
        self.assertEqual(self.monitor.status()['state'], 'cancelled')
        self.assertIsNone(self.monitor.view()['scan']['resume_at'])
        self.assertIsNone(self.monitor.history.view()['observation'])
        self.assertFalse(self.monitor.start())

    def test_cancel_already_paused_batch_survives_service_restart(self):
        self.monitor.index.begin([11], [SCOPE])
        self.monitor.progress_path.write_text(json.dumps(dict(state='partial', token='previous-batch',
            started=time.time()-7200, updated=time.time()-61)))
        self.assertIsNotNone(self.monitor.view()['scan']['resume_at'])
        self.monitor.cancel()
        restored = FolderMonitor(CONFIG, Path(self.temp.name))
        self.assertEqual(restored.status()['state'], 'cancelled')
        self.assertIsNone(restored.view()['scan']['resume_at'])
        self.assertFalse(restored.start())


if __name__ == '__main__':
    unittest.main()

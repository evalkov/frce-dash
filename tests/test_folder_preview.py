import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from frce_dashboard.folders import FolderMonitor
from frce_dashboard.folder_history import iso
from frce_dashboard.folder_preview import FolderPreview
from frce_dashboard.index_scan import ScanCancelled
from frce_dashboard.level_scan import collect_levels, publish_levels
from frce_dashboard.project_activity import project_activity


ROOT = '/lab'
SCOPE = dict(path=ROOT, shallow=True, service=False)


def folder(name, service=False):
    return dict(path=ROOT + '/' + name, service=service, shallow=False)


def file(name, identity, size):
    return dict(kind='file', path=ROOT + '/' + name, identity=identity, allocated=size,
                placement='pool1', modified=1234, uid=41)


def covered(name):
    return dict(kind='covered', path=ROOT + '/' + name)


class LiveMapTests(unittest.TestCase):
    def setUp(self):
        temp = self.enterContext(tempfile.TemporaryDirectory())
        self.monitor = FolderMonitor(dict(beegfs_path=ROOT, hosts=dict(storage='test'),
                                          service_account='example'), Path(temp))
        self.scopes = [SCOPE, folder('a'), folder('b'), folder('c')]
        self.started = threading.Event()
        self.release = threading.Event()
        self.targets = [1]
        self.events = []

    def seed(self):
        then = time.time() - 86400
        result = dict(started=then, finished=then+10, targets=[1], gaps=[],
                      covered=[ROOT, ROOT+'/a', ROOT+'/b', ROOT+'/c'],
                      files=[(ROOT+'/a/old', 'old', 30, then),
                             (ROOT+'/b/data', 'data', 50, then),
                             (ROOT+'/c/data', 'data', 50, then)])
        publish_levels(self.monitor.history, self.monitor.index, result)

    def run_until_blocked(self):
        fixture = self

        class Session:
            def __init__(self, config, host, targets, service, stopped, deadline):
                self.service = service

            def __enter__(self):
                return self

            def __exit__(self, *args):
                pass

            def request(self, cmd):
                yield dict(kind='covered', path=ROOT)
                yield from fixture.events
                fixture.started.set()
                fixture.release.wait(8)
                yield dict(kind='done', complete=True)

        def preflight(config):
            return list(self.targets), dict(scopes=self.scopes, gaps=[], host='example')

        def collect(*args, **kwargs):
            return collect_levels(*args, **kwargs, session_factory=Session, preflight_fn=preflight)

        self.enterContext(patch('frce_dashboard.folders.collect_levels', side_effect=collect))
        self.addCleanup(self.finish)
        self.assertTrue(self.monitor.start_levels())
        self.assertTrue(self.started.wait(3), self.monitor.level_check)

    def finish(self):
        self.release.set()
        self.monitor.thread.join(4)
        self.assertFalse(self.monitor.running)

    def test_early_map_rolls_up_descendants_and_keeps_unknowns_out_of_sectors(self):
        self.events = [file('a/project/job/one', 'alias', 400), covered('a/project/job'),
                       file('b/link', 'alias', 400), file('b/other', 'other', 20), covered('b'),
                       file('c/not-finished', 'inflight', 5000)]
        self.run_until_blocked()
        view = self.monitor.view()
        self.assertIsNotNone(view['tree'], 'A fast branch must be visible before the last listing closes')
        self.assertEqual(view['measurement']['mode'], 'preview')
        self.assertEqual(view['tree']['bytes'], '420')
        self.assertEqual([c['bytes'] for c in view['tree']['children']], ['400', '20'])
        self.assertEqual([(r['name'], r['bytes']) for r in view['changes']],
                         [('a', '400'), ('b', '20'), ('c', None)])
        self.assertEqual(view['changes'][2]['status'], 'pending')
        self.assertEqual(view['changes'][0]['pending_folders'], 1)
        self.assertEqual(view['changes'][1]['pending_folders'], 0)
        self.assertIsNone(self.monitor.view(ROOT+'/a/project/job')['selected_summary']['delta'])
        self.assertIsNone(self.monitor.view(order='growth')['tree'])
        self.assertIsNone(project_activity(self.monitor.history, 1))
        self.assertIsNone(self.monitor.history.view()['observation'])
        self.monitor.cancel()
        self.assertIsNone(self.monitor.view()['tree'])
        self.finish()
        self.assertTrue(self.monitor.level_check['stopped'])
        self.assertIsNone(self.monitor.view()['tree'])

    def test_continuation_uses_the_remaining_queue_for_each_account(self):
        requests = []
        scopes = [SCOPE, folder('a'), folder('b', service=True)]
        def preflight(config):
            return [1], dict(scopes=scopes, gaps=[], host='example')
        class Session:
            def __init__(self, config, host, targets, service, stopped, deadline):
                self.branch = 'b' if service else 'a'

            def __enter__(self): return self
            def __exit__(self, *args): pass
            def request(self, cmd):
                requests.append((self.branch, cmd))
                name = self.branch + '/job'
                if not any(s['path'].endswith('/job') for s in cmd['scopes']):
                    if self.branch == 'a':
                        yield dict(kind='covered', path=ROOT)
                    if cmd.get('discover'):
                        yield dict(kind='discovered', path=ROOT+'/'+name)
                    yield file(self.branch+'/x', self.branch, 21)
                    yield covered(self.branch)
                    raise TimeoutError()
                yield file(name+'/x', name, 40)
                yield covered(name)
                yield dict(kind='done')

        preview = FolderPreview(self.monitor.history, self.monitor.index, lambda:False)
        self.addCleanup(preview.close)
        options = dict(preflight_fn=preflight, session_factory=Session, preview=preview)
        first = collect_levels(self.monitor.config, lambda:False, lambda *args:None, **options)
        self.assertTrue(first['timed_out'])
        self.assertEqual(preview.view(ROOT+'/a',0)['changes'][0]['status'], 'pending')
        final = collect_levels(self.monitor.config, lambda:False, lambda *args:None, previous=first, **options)
        self.assertFalse(final['timed_out'])
        for branch,cmd in requests[2:]:
            self.assertEqual([s['path'] for s in cmd['scopes']], [ROOT+'/'+branch+'/job'])
        self.assertEqual(len(requests), 4)
        self.assertEqual(len(final['files']),4)
        self.assertEqual(preview.view(ROOT,0)['tree']['bytes'], '122')
        self.assertEqual(preview.view(ROOT,0)['measurement']['pending_folders'], 0)
        self.assertFalse(final['gaps'])
        publish_levels(self.monitor.history,self.monitor.index,final)
        self.assertEqual(self.monitor.view()['tree']['bytes'], '122')
        scopes[1] = folder('a', service=True)
        with self.assertRaisesRegex(ValueError, 'access changed'):
            collect_levels(self.monitor.config, lambda:False, lambda *args:None, previous=first, **options)
        self.assertEqual(len(requests),4)

    def test_stopping_before_preview_setup_skips_the_index_and_remote_sessions(self):
        preview = FolderPreview(self.monitor.history, self.monitor.index, lambda:True)
        self.addCleanup(preview.close)
        with patch.object(self.monitor.index, 'connect', side_effect=AssertionError('read index')), \
                self.assertRaises(ScanCancelled):
            collect_levels(self.monitor.config, lambda:True, lambda *args:None, preview=preview,
                           preflight_fn=lambda c:([1],dict(scopes=self.scopes,gaps=[],host='example')))
        self.assertIsNone(preview.db)

    def test_failed_or_unfinished_listing_keeps_saved_bytes_and_empty_recheck_reassigns_link(self):
        self.seed()
        self.events = [file('a/new', 'fresh', 40), covered('a'), covered('b'),
                       file('c/incomplete', 'inflight', 999),
                       dict(kind='gap', path=ROOT+'/c', message='Access denied')]
        self.run_until_blocked()
        live = self.monitor.view()
        self.assertEqual(live['tree']['bytes'], '90')
        self.assertEqual(live['measurement']['verified_bytes'], '40')
        self.assertEqual(live['measurement']['cached_bytes'], '50')
        self.assertEqual(live['measurement']['check_gaps'], 1)
        self.assertEqual(live['changes'][0]['name'], 'c')
        self.assertEqual(live['changes'][0]['status'], 'gap')
        self.assertEqual(project_activity(self.monitor.history, 1)['root_bytes'], '80')
        self.finish()
        saved = self.monitor.view()
        self.assertEqual(saved['measurement']['mode'], 'levels')
        self.assertEqual(saved['tree']['bytes'], '90')

    def test_a_failed_final_target_check_discards_live_data_and_keeps_the_checkpoint(self):
        self.seed()
        self.targets = [2]
        self.events = [file('b/x', 'fresh', 11), covered('b')]
        self.run_until_blocked()
        self.assertEqual(self.monitor.view()['tree']['bytes'], '11')
        self.targets = [3]
        self.finish()
        self.assertIn('membership changed', self.monitor.level_check['error'])
        self.assertEqual(self.monitor.view()['tree']['bytes'], '80')

    def test_unreadable_branch_does_not_hide_accessible_siblings_or_replace_cached_sizes(self):
        self.seed()
        scopes = [SCOPE, folder('a'), dict(folder('b'), shallow=True), folder('c')]
        gap = dict(path=ROOT+'/b', message='Permission denied')
        def preflight(config):
            return [1], dict(scopes=scopes, gaps=[gap], host='example')

        requests = []
        class Session:
            def __init__(self, *args): pass
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def request(self, cmd):
                requests.extend(s['path'] for s in cmd['scopes'])
                yield dict(kind='covered', path=ROOT)
                yield file('a/new','new',40)
                yield covered('a')
                yield covered('c')
                yield dict(kind='done')

        preview = FolderPreview(self.monitor.history, self.monitor.index, lambda:False)
        self.addCleanup(preview.close)
        options = dict(preflight_fn=preflight, session_factory=Session, preview=preview)
        result = collect_levels(self.monitor.config, lambda:False, lambda *args:None, **options)
        self.assertEqual(requests, [ROOT, ROOT+'/a', ROOT+'/c'])
        self.assertEqual(result['gaps'], [gap])
        live = preview.view(ROOT,0)
        self.assertEqual(live['tree']['bytes'], '90')
        self.assertEqual(live['changes'][0]['status'], 'gap')
        self.assertEqual(live['measurement']['pending_folders'], 0)
        publish_levels(self.monitor.history,self.monitor.index,result)
        self.assertEqual(self.monitor.view()['tree']['bytes'], '90')
        self.assertEqual(self.monitor.view()['measurement']['check_gaps'], 1)

        for unsafe in [ROOT, ROOT+'/unknown', '/another']:
            gap['path'] = unsafe
            with self.assertRaisesRegex(ValueError, 'discovery incomplete'):
                collect_levels(self.monitor.config, lambda:False, lambda *args:None, **options)

    def test_first_preview_expands_by_ring_and_cached_views_keep_available_details(self):
        preview = FolderPreview(self.monitor.history, self.monitor.index, lambda:False)
        self.addCleanup(preview.close)
        now=time.time()
        preview.begin([1], self.scopes, now)
        preview.replace(ROOT+'/a/project/run', [(ROOT+'/a/project/run/item','item',77,now,41,now)])
        with patch('frce_dashboard.folder_preview.time.monotonic') as clock:
            for t, rings in [(1,1),(4.2,2),(7.4,3)]:
                clock.return_value=t
                self.assertEqual(preview.view(ROOT,0)['measurement']['rings'], rings)
                self.assertEqual(preview.view(ROOT+'/a',0)['measurement']['rings'], 2)
        self.seed()
        warm = FolderPreview(self.monitor.history, self.monitor.index, lambda:False)
        self.addCleanup(warm.close)
        warm.begin([1], self.scopes, time.time())
        self.assertEqual(warm.view(ROOT,0)['measurement']['rings'], 3)

    def test_saved_dates_change_when_the_oldest_listing_is_rechecked(self):
        preview = FolderPreview(self.monitor.history, self.monitor.index, lambda:False)
        self.addCleanup(preview.close)
        when = int(time.time())-86400
        result = dict(started=when, finished=when+20, targets=[1], gaps=[],
                      covered=[ROOT, ROOT+'/a', ROOT+'/b'],
                      files=[(ROOT+'/a/old','old',30,when,41,when),
                             (ROOT+'/b/data','data',50,when,41,when+10)])
        publish_levels(self.monitor.history, self.monitor.index, result)
        preview.begin([1], self.scopes, time.time())
        self.assertEqual(preview.view(ROOT,0)['measurement']['cached_from'], iso(when))
        preview.replace(ROOT+'/a', [])
        m=preview.view(ROOT,0)['measurement']
        self.assertEqual(m['cached_from'], iso(when+10))
        self.assertEqual(m['cached_until'], iso(when+10))
        self.assertEqual(m['cached_bytes'], '50')
        preview.replace(ROOT+'/b', [])
        self.assertIsNone(preview.view(ROOT,0)['measurement']['cached_from'])

    def test_invalid_cache_parent_is_rejected_before_it_can_be_counted(self):
        preview = FolderPreview(self.monitor.history, self.monitor.index, lambda:False)
        self.addCleanup(preview.close)
        preview.begin([1], self.scopes, time.time())
        with self.assertRaises(ValueError):
            preview.replace('/outside', [])

    def test_deep_savings_and_rechecked_aliases_have_one_owner_and_never_modify_the_queue(self):
        index = self.monitor.index
        past = time.time()-600
        index.begin([1], [SCOPE], now=past)
        with index.connect() as db:
            for suffix, identity, size in [('a/p/run/deep/data','deep',60),
                                            ('b/old','old',50),('c/p/job/sub/link','dup',20)]:
                path = ROOT+'/'+suffix
                db.execute('INSERT INTO entries VALUES (?,?,?,?,?,?,?,?,?)',
                           (path, path.rpartition('/')[0], identity, size, size,
                            past, 'stamp:uid=41', 'pool1', past))
        before = index.status()
        self.events = [file('a/data','dup',35), covered('a'), covered('b'), covered('a/p'),
                       covered('a/p/run'), covered('c'), covered('c/p'), covered('c/p/job')]
        self.run_until_blocked()
        live = self.monitor.view()
        self.assertEqual(live['tree']['bytes'], '95')
        self.assertEqual(live['measurement']['cached_bytes'], '60')
        self.assertEqual(self.monitor.view(ROOT+'/a/p/run')['tree']['bytes'], '60')
        self.finish()
        self.assertEqual(self.monitor.view()['tree']['bytes'], '95')
        self.assertEqual(index.status(), before)

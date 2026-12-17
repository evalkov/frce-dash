"""A recent-folder check must improve a partial map without replacing unvisited branches."""

import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from frce_dashboard.folder_history import iso
from frce_dashboard.folder_preview import FolderPreview
from frce_dashboard.folders import FolderMonitor
from frce_dashboard.index_probe import Inspector
from frce_dashboard.level_scan import collect_levels, publish_levels
from frce_dashboard.project_activity import project_activity


ROOT = '/lab'
WEEK = 7*86400


def scope(path, service=False, shallow=False, **extras):
    return dict(path=path, service=service, shallow=shallow, **extras)


class RecentSelectionTests(unittest.TestCase):
    def test_hints_require_recent_server_observations_and_in_scope_paths(self):
        from frce_dashboard.recent_scan import recent_hints
        now = time.time()
        compute = dict(last_success_at=iso(now-30), data=dict(
            own=dict(rows=[dict(folder='/lab/a/b/c/d', pending=False),
                           dict(folder='/lab/pending', pending=True),
                           dict(folder='/lab2/unrelated', pending=False)]),
            cryosparc=dict(rows=[dict(folder='/lab/team/running', pending=False),
                                 dict(folder='/lab/../other', pending=False)])))
        quotas = dict(data=dict(project_hints=dict(root=ROOT, rows=[
            dict(path='/lab/latest', modified_at=iso(now-1)),
            dict(path='/lab/old', modified_at=iso(now-WEEK-2)),
            dict(path='/lab/future', modified_at=iso(now+900)),
            dict(path='/lab/latest', modified_at=iso(now-3)),
            dict(path='/lab/missing', modified_at=None)])))
        sections = dict(quotas=quotas, compute=compute)
        self.assertEqual(recent_hints(sections, ROOT), ['/lab/a/b/c', '/lab/team/running', '/lab/latest'])
        compute['last_success_at'] = iso(now-WEEK)
        quotas['data']['project_hints']['root'] = '/other'
        self.assertEqual(recent_hints(sections, ROOT), [])

    def test_newest_projects_and_known_large_runs_share_the_first_batch(self):
        from frce_dashboard.recent_scan import recent_scopes
        now = time.time()
        roots = [scope(ROOT, shallow=True), scope('/lab/team', shallow=True),
                 scope('/lab/team/data', service=True), scope('/lab/single'),
                 scope('/lab/single/new', modified=now-1), scope('/lab/old', modified=now-WEEK-1)]
        weights = [('/lab/team/data/run'+str(i), i) for i in range(1, 601)]
        weights += [('/lab/team/blocked/run', 10000), ('/lab/single/../escape', 9000),
                    ('/lab2/foreign', 8000), ('/lab/team/data/empty', 0)]
        found = recent_scopes(ROOT, roots, ['/lab/single/live', '/lab/team/blocked', '/lab/single/live'],
                              weights, now)
        paths = [s['path'] for s in found]
        self.assertCountEqual(paths[:3], ['/lab/team/data/run600', '/lab/single/live', '/lab/single/new'])
        self.assertEqual(len(paths), len(set(paths)))
        self.assertLessEqual(len(paths), 48)
        self.assertEqual([s['service'] for s in found], [p.startswith('/lab/team/') for p in paths])
        self.assertTrue(all(p.startswith('/lab/team/data/run') for p in paths[3:-1]))
        self.assertEqual(paths[-1], '/lab/team/data')
        self.assertNotIn('/lab/old', paths)

    def test_recent_job_hints_include_lab_members_and_respect_each_queues_own_timestamp(self):
        from frce_dashboard.recent_scan import recent_hints
        now = time.time()
        def jobs(*paths):
            return dict(rows=[dict(folder=p, pending=False) for p in paths])
        data = dict(own=jobs('/lab/old'), cryosparc=jobs('/lab/shared/new'),
                    lab=dict(accounts=[jobs('/elsewhere/project', '/lab/member/new'), jobs('/lab/team/job')]),
                    checks=dict(jobs=dict(last_success_at=iso(now-7200)),
                                cryosparc_jobs=dict(last_success_at=iso(now-120)),
                                lab_jobs=dict(last_success_at=iso(now-30))))
        sections = dict(compute=dict(last_success_at=iso(now-30), data=data))
        self.assertEqual(recent_hints(sections, ROOT), ['/lab/shared/new', '/lab/member/new', '/lab/team/job'])
        data['checks']['lab_jobs']['last_success_at'] = None
        self.assertEqual(recent_hints(sections, ROOT), ['/lab/shared/new'])


class RecentProbeTests(unittest.TestCase):
    def test_busy_projects_share_a_bounded_queue_without_losing_their_latest_runs(self):
        from frce_dashboard.index_probe import RecentQueue
        events = []
        queue = RecentQueue(ROOT, events.append)
        now = time.time()-1
        for i in range(18):
            queue.add(f'/lab/g/project{i}')
        paths = []
        for path, shallow, depth in queue:
            paths.append(path)
            if depth == 2:
                queue.newest([(now-i, path+'/run'+str(i)) for i in range(50)], depth)
        self.assertEqual(len(paths), 192)
        self.assertEqual(len(set(paths)), len(paths))
        self.assertCountEqual([p for p in paths if '/run' in p], events)
        for i in range(18):
            self.assertIn(f'/lab/g/project{i}/run0', paths)
            self.assertNotIn(f'/lab/g/project{i}/run49', paths)

    def test_wide_folder_keeps_its_last_reading_and_does_not_exhaust_the_placement_budget(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            big = root/'busy'
            small = root/'small'
            big.mkdir()
            small.mkdir()
            for i in range(2049):
                (big/str(i)).touch()
            (small/'saved').write_bytes(b'x')
            queries = []
            def placements(paths):
                queries.extend(paths)
                return dict.fromkeys(paths, 'pool1')
            events = []
            probe = Inspector(dict(root=str(root)), placements)
            probe.execute(dict(op='levels', recent=True, discover=True,
                               scopes=[scope(str(big)), scope(str(small))]), events.append)
            self.assertEqual([e['path'] for e in events if e['kind']=='gap'], [str(big)])
            self.assertEqual([e['path'] for e in events if e['kind']=='covered'], [str(small)])
            self.assertEqual(queries, [str(small/'saved')])

    def test_cold_scan_finds_recent_children_and_confirms_placement_two_levels_deeper(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            base = root/'projects'/'a'
            run = base/'new'
            data = run/'output'/'one'
            (data/'two').mkdir(parents=True)
            (data/'two'/'too-deep').touch()
            (data/'large').write_bytes(b'123')
            (data/'other-pool').write_bytes(b'456')
            (base/'old').mkdir()
            (base/'old'/'skip').touch()
            (run/'alias').symlink_to(base/'old')
            (root/'private').mkdir()
            (root/'private'/'skipped').touch()
            then = time.time()-2*WEEK
            for old in [base/'old', run/'output', data]:
                os.utime(old, (then, then))
            queries = []
            def placements(paths):
                queries.extend(paths)
                return {p: 'other' if p.endswith('other-pool') else 'pool1' for p in paths}
            probe = Inspector(dict(root=str(root)), placements)
            events = []
            result = probe.execute(dict(op='levels', recent=True, discover=True,
                                        scopes=[scope(str(root), shallow=True), scope(str(base))]), events.append)
            self.assertTrue(result['complete'], events)
            self.assertCountEqual(queries, [str(data/'large'), str(data/'other-pool')])
            self.assertEqual([e['path'] for e in events if e['kind']=='file'], [str(data/'large')])
            self.assertCountEqual([e['path'] for e in events if e['kind']=='covered'],
                                  list(map(str, (root, base, run, run/'output', data))))


class RecentMapTests(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.monitor = FolderMonitor(dict(beegfs_path=ROOT, hosts=dict(storage='fixture'), service_account='shared'),
                                     Path(tmp))
        self.addCleanup(self.monitor.close)
        self.history, self.index = self.monitor.history, self.monitor.index
        self.run_path = '/lab/a/b/c'
        self.deep = self.run_path+'/out/raw'
        self.now = time.time()-100
        self.seed = dict(started=self.now, finished=self.now+10, targets=[11], gaps=[],
                         covered=[ROOT, '/lab/a', '/lab/a/b', self.run_path, '/lab/other'],
                         files=[(self.run_path+'/data', 'one', 90, self.now, 1),
                                ('/lab/other/file', 'two', 30, self.now-2*WEEK, 2)])
        publish_levels(self.history, self.index, self.seed)

    def test_targeted_success_keeps_cached_siblings_merges_deep_files_and_deduplicates(self):
        original = self.index.status()
        fresh = dict(started=self.now+20, finished=self.now+30, targets=[11], recent=True, gaps=[],
                     covered=[self.deep], files=[(self.deep+'/new', 'three', 200, self.now, 3),
                                                  (self.deep+'/alias', 'one', 90, self.now, 1)])
        evidence = publish_levels(self.history, self.index, fresh)
        view = self.history.view()
        self.assertEqual(view['observation']['state'], 'partial')
        self.assertEqual(view['tree']['bytes'], '320')
        self.assertEqual(view['tree']['recent_bytes'], '290')
        self.assertEqual(evidence['mode'], 'recent')
        self.assertEqual((evidence['verified_bytes'], evidence['cached_bytes']), ('290', '30'))
        self.assertEqual(evidence['highlights'], [dict(path=self.run_path, verified_bytes='290')])
        self.assertEqual(self.history.view(self.run_path)['tree']['direct_bytes'], '90')
        self.assertEqual(project_activity(self.history, 3)['refresh']['mode'], 'recent')
        self.assertIsNone(view['baseline'])
        self.assertEqual(original, self.index.status())
        # A later shallow pass cannot invalidate earlier evidence below a surviving run.
        again = dict(self.seed, started=self.now+40, finished=self.now+50)
        publish_levels(self.history, self.index, again)
        self.assertEqual(self.history.view()['tree']['bytes'], '320')
        # A complete shallow pass can establish that the whole branch was removed.
        publish_levels(self.history, self.index, dict(again, started=self.now+60, finished=self.now+70,
                                                    covered=[ROOT, '/lab/other'], files=self.seed['files'][1:]))
        self.assertEqual(self.history.view()['tree']['bytes'], '30')

    def test_routed_scan_orders_by_recent_files_and_keeps_open_listings_out_of_preview(self):
        preview = FolderPreview(self.history, self.index, lambda: False)
        self.addCleanup(preview.close)
        scopes = [scope(ROOT, shallow=True), scope('/lab/a', shallow=True),
                  scope('/lab/a/b', service=True), scope('/lab/other')]
        requests = []
        totals = []
        path, deep = self.run_path, self.deep
        class Session:
            def __init__(self, config, host, targets, service, stopped, deadline):
                self.service = service
            def __enter__(self):
                return self
            def __exit__(self, *args):
                pass
            def request(self, cmd):
                requests.append((self.service, cmd))
                yield dict(kind='discovered', path=deep)
                yield dict(kind='file', path=deep+'/add', identity='four', allocated=70,
                           modified=time.time(), placement='pool1')
                totals.append(preview.view(ROOT, 0)['tree']['bytes'])
                yield dict(kind='covered', path=deep)
                totals.append(preview.view(ROOT, 0)['tree']['bytes'])
                yield dict(kind='gap', path=path, message='Directory changed')
                yield dict(kind='covered', path='/lab/a/b')
                yield dict(kind='done')
        result = collect_levels(self.monitor.config, lambda: False, lambda *a: None, recent_hints=[],
                                preview=preview, session_factory=Session,
                                preflight_fn=lambda c: ([11], dict(scopes=scopes, host='test', gaps=[])))
        self.assertEqual(len(requests), 1)
        service, cmd = requests[0]
        self.assertTrue(service and cmd['recent'])
        self.assertEqual([r['path'] for r in cmd['scopes']], [path, '/lab/a/b'])
        self.assertEqual(totals, ['120', '190'])
        self.assertEqual(self.history.view()['tree']['bytes'], '120')
        live = preview.view(ROOT, 0)['measurement']
        self.assertEqual(live['highlights'], [dict(path=path, verified_bytes='70')])
        saved = publish_levels(self.history, self.index, result)
        self.assertEqual(live['highlights'], saved['highlights'])
        self.assertEqual(saved['cached_bytes'], '120')
        self.assertEqual(self.history.view(path)['tree']['bytes'], '160')

    def test_recent_action_never_resumes_or_schedules_a_later_scan(self):
        result = dict(self.seed, recent=True, timed_out=True, started=self.now+40, finished=self.now+41,
                      covered=[self.run_path], files=self.seed['files'][:1])
        with patch('frce_dashboard.folders.collect_levels', return_value=result) as collect:
            self.assertTrue(self.monitor.start_levels(recent_hints=['/lab/a/b']))
            self.monitor.thread.join(3)
            self.assertFalse(self.monitor.running)
            self.assertEqual(collect.call_count, 1)
            self.assertEqual(collect.call_args.kwargs['budget'], 30)
            self.assertEqual(collect.call_args.kwargs['recent_hints'], ['/lab/a/b'])
        self.assertFalse(self.monitor.view()['background']['enabled'])
        self.assertEqual(self.monitor.view()['tree']['bytes'], '120')
        self.assertTrue(self.monitor.view()['measurement']['timed_out'])

    def test_without_evidence_or_with_cancel_previous_map_stays_in_place(self):
        import threading
        original = self.history.view()['observation']
        preview = FolderPreview(self.history, self.index, lambda: False)
        self.addCleanup(preview.close)
        scopes = [scope(ROOT, shallow=True), scope('/lab/a')]
        with self.assertRaisesRegex(ValueError, 'No recent folders'):
            preview.begin([11], scopes, self.now+2*WEEK, recent_hints=[])
        entered = threading.Event()
        def collect(config, stopped, progress, **kwargs):
            from frce_dashboard.index_scan import ScanCancelled
            current = kwargs['preview']
            current.begin([11], scopes, time.time(), recent_hints=[])
            current.replace(self.run_path, [])
            entered.set()
            self.monitor.level_stop.wait(3)
            if stopped():
                raise ScanCancelled()
            raise AssertionError('Expected cancellation')
        with patch('frce_dashboard.folders.collect_levels', side_effect=collect):
            self.assertTrue(self.monitor.start_levels(recent_hints=[]))
            try:
                self.assertTrue(entered.wait(2))
                self.assertEqual(self.monitor.view()['tree']['bytes'], '30')
                self.assertFalse(self.monitor.start_levels())
                self.assertFalse(self.monitor.start(force=True))
                self.assertFalse(self.monitor.background(enabled=True))
            finally:
                self.monitor.cancel()
                self.monitor.thread.join(3)
        self.assertTrue(self.monitor.level_check['stopped'])
        self.assertEqual(self.monitor.view()['observation'], original)
        self.assertEqual(self.monitor.view()['tree']['bytes'], '120')

    def test_a_change_of_pool_targets_aborts_the_recent_check(self):
        preview = FolderPreview(self.history, self.index, lambda: False)
        self.addCleanup(preview.close)
        targets = iter([[11], [12]])
        def preflight(config):
            return next(targets), dict(scopes=[scope('/lab/a')], host='test', gaps=[])
        class Session:
            def __init__(self, *args):
                pass
            def __enter__(self):
                return self
            def __exit__(self, *args):
                pass
            def request(self, cmd):
                yield dict(kind='covered', path=cmd['scopes'][0]['path'])
                yield dict(kind='done')
        with self.assertRaisesRegex(ValueError, 'membership changed'):
            collect_levels(self.monitor.config, lambda: False, lambda *a: None, preview=preview, recent_hints=[],
                           preflight_fn=preflight, session_factory=Session)
        self.assertEqual(self.monitor.view()['tree']['bytes'], '120')

import http.client
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

from frce_dashboard.collector import load_config
from frce_dashboard.service import Dashboard
from frce_dashboard.server import create_server


CONFIG = Path(__file__).parents[1] / 'tests/fixtures/config.json'


class DashboardTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.clock = [1000.0]
        self.failure = False
        self.calls = []
        def fetch(group):
            self.calls.append(group)
            if self.failure:
                raise TimeoutError('SSH unavailable')
            return dict(data={'capacity_bytes': '11847705391267841'}, diagnostics=[], collection_state='ok')
        self.dashboard = Dashboard(load_config(CONFIG), Path(self.folder.name) / 'cache.json',
                                   collect=fetch, clock=lambda: self.clock[0])

    def tearDown(self):
        self.dashboard.close()
        self.folder.cleanup()

    def test_failure_keeps_data_and_original_success_time(self):
        self.dashboard.refresh(True, ['compute'])
        self.dashboard.wait()
        before = self.dashboard.snapshot()['sections']['compute']
        self.clock[0] += 60
        self.failure = True
        self.dashboard.refresh(True, ['compute'])
        self.dashboard.wait()
        after = self.dashboard.snapshot()['sections']['compute']
        self.assertEqual(after['data'], before['data'])
        self.assertEqual(after['last_success_at'], before['last_success_at'])
        self.assertEqual(after['collection_state'], 'error')
        self.assertIn('SSH unavailable', str(after['diagnostics']))

    def test_unusable_snapshot_does_not_prevent_startup(self):
        valid = self.dashboard.snapshot()
        path = self.dashboard.cache_path
        bad_quotas = dict(valid['sections']['quotas'], data=['bad'])
        for stale in (None, [], dict(valid, sections=None), dict(valid, sections=[]),
                      dict(valid, sections=dict(valid['sections'], quotas=bad_quotas))):
            with self.subTest(kind=type(stale).__name__):
                path.write_text(json.dumps(stale))
                restored = Dashboard(self.dashboard.config, path)
                self.addCleanup(restored.close)
                self.assertIsNone(restored.snapshot()['sections']['compute']['data'])
                self.assertIsNone(restored.snapshot()['sections']['quotas']['data'])

    def test_invalid_cached_sources_do_not_hide_healthy_neighbors(self):
        from frce_dashboard.sources import Sources

        self.dashboard.refresh(True, ['policy'])
        self.dashboard.wait()
        saved = self.dashboard.snapshot()
        bad = {'compute': dict(nodes=[None]), 'quotas': dict(pools={'1': []}),
               'filesystems': dict(locations=[None]), 'beegfs': dict(checks={'mount': None})}
        for key, payload in bad.items():
            saved['sections'][key].update(collection_state='ok', data={'checks': {}, **payload})
        path = self.dashboard.cache_path
        path.write_text(json.dumps(saved))
        restored = Dashboard(self.dashboard.config, path)
        self.addCleanup(restored.close)
        sections = restored.snapshot()['sections']
        Sources(restored.config).seed(sections)
        self.assertEqual(sections['policy']['data'], saved['sections']['policy']['data'])
        for key in bad:
            self.assertIsNone(sections[key]['data'], key)

    def test_cache_is_scoped_to_configuration(self):
        self.dashboard.refresh(True, ['compute'])
        self.dashboard.wait()
        second = Dashboard(load_config(CONFIG), self.dashboard.cache_path)
        self.addCleanup(second.close)
        self.assertIsNotNone(second.snapshot()['sections']['compute']['data'])
        changed = load_config(CONFIG)
        changed['account'] = 'different_user'
        third = Dashboard(changed, self.dashboard.cache_path)
        self.addCleanup(third.close)
        self.assertIsNone(third.snapshot()['sections']['compute']['data'])

    def test_retaining_a_policy_snapshot_cannot_give_old_limits_new_source_dates(self):
        old_time, new_time = '2026-12-09T18:00:00Z', '2026-12-09T19:00:00Z'
        self.dashboard.collect = lambda group: dict(collection_state='ok', data=dict(qos={'gpu':22},
            checks={'qos':dict(state='ok',last_success_at=old_time,last_attempt_at=old_time)}))
        self.dashboard.refresh(True, ['policy']); self.dashboard.wait()
        self.clock[0] += 60
        self.dashboard.collect = lambda group: dict(collection_state='error', data=None,
            diagnostics=['Associations unavailable; retaining policy snapshot'],
            checks={'qos':dict(state='ok',last_success_at=new_time,last_attempt_at=new_time)})
        self.dashboard.refresh(True, ['policy']); self.dashboard.wait()
        section = self.dashboard.snapshot()['sections']['policy']
        self.assertEqual(section['data']['qos']['gpu'], 22)
        self.assertEqual(section['data']['checks']['qos']['last_success_at'], old_time)
        self.assertEqual(section['data']['checks']['qos']['last_attempt_at'], new_time)
        self.assertEqual(section['data']['checks']['qos']['state'], 'cached')

    def test_coalesces_inflight_requests_and_enforces_cadence(self):
        release = threading.Event()
        self.dashboard.collect = lambda group: (release.wait(2) or True) and dict(data={}, collection_state='ok')
        self.assertEqual(self.dashboard.refresh(True, ['compute']), ['compute'])
        self.assertEqual(self.dashboard.refresh(True, ['compute']), [])
        release.set()
        self.dashboard.wait()
        self.assertEqual(self.dashboard.refresh(True, ['compute']), [])
        self.clock[0] += 20
        self.assertEqual(self.dashboard.refresh(False, ['compute']), [])
        self.assertEqual(self.dashboard.refresh(True, ['compute']), ['compute'])

    def test_rejects_unknown_collector(self):
        with self.assertRaises(ValueError):
            self.dashboard.refresh(True, ['shell'])

    def test_partial_storage_sources_publish_independent_history_across_restarts(self):
        dashboard = self.dashboard
        home = next(r for r in dashboard.config['locations'] if r['id']=='home')
        stamp = '2026-12-14T10:01:11+00:00'
        check = dict(state='ok', last_success_at=stamp)
        readings = {
            'filesystems': dict(locations=[dict(home, state='ok', observed_at=stamp,
                                    filesystem_type='nfs', used_bytes='100')], checks=dict(home=check)),
            'quotas': dict(pools={'1':dict(you=dict(name=dashboard.config['account'], id=15, used_bytes='62'),
                                          service=dict(name=dashboard.config['service_account'], id=16, used_bytes='23'))},
                           checks=dict(users_1=check))
        }
        dashboard.collect = lambda group: dict(collection_state='partial', data=readings[group])
        dashboard.refresh(True, ['quotas', 'filesystems'])
        dashboard.wait()
        before = dashboard.snapshot()
        for field in ['storage_history', 'storage_hours']:
            self.assertEqual({k:v[0]['used_bytes'] for k,v in before[field].items()},
                             {'1-you':'62', '1-service':'23', 'fs-home':'100'})
            self.assertNotIn(field, json.loads(dashboard.cache_path.read_text()))
        self.assertEqual(before['storage_history_errors'], [])
        restarted = Dashboard(dashboard.config, dashboard.cache_path,
                              collect=lambda group: dict(collection_state='error', data=None))
        self.addCleanup(restarted.close)
        restarted.refresh(True, ['quotas', 'filesystems'])
        restarted.wait()
        for field in ['storage_history', 'storage_hours']:
            self.assertEqual(restarted.snapshot()[field], before[field])
        other = Dashboard(dict(dashboard.config, account='someone_else'), dashboard.cache_path)
        self.addCleanup(other.close)
        self.assertEqual(other.snapshot()['storage_history'], {})
        self.assertEqual(other.snapshot()['storage_hours'], {})

    def test_history_write_failure_keeps_live_capacity_and_recovers(self):
        dashboard = self.dashboard
        with patch.object(dashboard.storage, 'record', side_effect=OSError('read only')):
            dashboard.refresh(True, ['filesystems'])
            dashboard.wait()
        snapshot = dashboard.snapshot()
        self.assertEqual(snapshot['sections']['filesystems']['collection_state'], 'ok')
        self.assertEqual(snapshot['storage_history_errors'], ['filesystems'])
        self.clock[0] += 20
        dashboard.refresh(True, ['filesystems'])
        dashboard.wait()
        self.assertEqual(dashboard.snapshot()['storage_history_errors'], [])

    def test_all_groups_start_deadlines_without_waiting_for_other_collectors(self):
        barrier = threading.Barrier(len(self.dashboard.snapshot()['sections']), timeout=1)
        def collect(group):
            barrier.wait()
            return dict(data={'group':group}, collection_state='ok')
        self.dashboard.collect = collect
        self.dashboard.refresh(True)
        self.dashboard.wait(2)
        self.assertTrue(all(section['collection_state']=='ok' for section in self.dashboard.snapshot()['sections'].values()))


class HTTPTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.dashboard = Dashboard(load_config(CONFIG), Path(self.folder.name) / 'state.json')
        self.server = create_server(self.dashboard, port=0)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.origin = f'http://127.0.0.1:{self.server.server_port}'

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.dashboard.close()
        self.folder.cleanup()

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=2)
        connection.request(method, path, body, headers or {})
        response = connection.getresponse()
        payload = response.read()
        code = response.status
        connection.close()
        return code, payload

    def test_assets_and_status_are_local_only(self):
        self.assertEqual(self.request('GET', '/')[0], 200)
        for asset in ('accounts.js','lab.js','lab.css','cluster.js','cluster.css'):
            self.assertEqual(self.request('GET', '/'+asset)[0], 200)
        code, data = self.request('GET', '/api/status')
        self.assertEqual(code, 200)
        self.assertEqual(json.loads(data)['account'], 'example_owner')
        self.assertEqual(self.request('GET', '/config.json')[0], 404)
        self.assertEqual(self.request('GET', '/api/status', headers={'Host': 'evil.example'})[0], 403)

    def test_inventory_is_local_read_only_and_has_no_arbitrary_path_input(self):
        for asset in ['inventory.js', 'inventory_chart.js', 'inventory_gaps.js', 'inventory.css']:
            self.assertEqual(self.request('GET', '/'+asset)[0], 200)
        route = '/api/inventory'
        self.assertEqual(self.request('GET', route), (200, b'null'))
        for query in ['path=/tmp/file', 'id=1&id=2', 'large=5', 'metric=size;drop', 'mode=raw']:
            self.assertEqual(self.request('GET', route+'?'+query)[0], 400)
        self.assertEqual(self.request('GET', route, headers={'Host':'other.invalid'})[0], 403)
        self.assertEqual(self.request('POST', route)[0], 403)

    def test_sampling_requires_a_valid_session_and_one_boolean(self):
        _, data = self.request('GET', '/api/session')
        headers = {'Origin': self.origin, 'X-Dashboard-Token': json.loads(data)['token']}
        path = '/api/sampling'
        body = '{"enabled":true}'
        self.assertEqual(self.request('POST', path, body)[0], 403)
        self.assertEqual(self.request('POST', path, body, dict(headers, Origin='https://wrong.test'))[0], 403)
        for invalid in ['{}', '[]', '{"enabled":1}', '{"enabled":true,"scan":true}']:
            self.assertEqual(self.request('POST', path, invalid, headers)[0], 400)
        self.assertFalse(self.dashboard.snapshot()['sampling']['enabled'])
        self.assertEqual(self.request('POST', path, body, headers)[0], 200)
        self.assertTrue(self.dashboard.snapshot()['sampling']['enabled'])
        self.assertEqual(self.request('POST', path, '{"enabled":false}', headers)[0], 200)
        self.assertFalse(self.dashboard.snapshot()['sampling']['enabled'])

    def test_refresh_requires_origin_token_and_known_groups(self):
        _, data = self.request('GET', '/api/session')
        token = json.loads(data)['token']
        headers = {'Origin': self.origin, 'X-Dashboard-Token': token, 'Content-Type': 'application/json'}
        self.assertEqual(self.request('POST', '/api/refresh', '{}')[0], 403)
        self.assertEqual(self.request('POST', '/api/refresh', '{}', dict(headers, Origin='https://evil.example'))[0], 403)
        self.assertEqual(self.request('POST', '/api/refresh', '{', headers)[0], 400)
        self.assertEqual(self.request('POST', '/api/refresh', '{"groups":["shell"]}', headers)[0], 400)
        self.assertEqual(self.request('POST', '/api/refresh', '{"groups":["compute"]}', headers)[0], 202)

    def test_folder_endpoints_validate_actions_and_paths(self):
        from frce_dashboard.folders import FolderMonitor
        self.assertEqual(self.request('GET', '/api/project-activity'), (200, b'null'))
        monitor = FolderMonitor(self.dashboard.config, Path(self.folder.name), collect=lambda *args: None)
        self.dashboard.folders = monitor
        try:
            self.assertEqual(self.request('GET', '/api/project-activity'), (200, b'null'))
            self.assertEqual(self.request('GET', '/api/project-activity?level=3&order=usage&offset=0'), (200, b'null'))
            for query in ['level=0','level=4','level=x','level=1&level=3','order=bad','offset=-1','path=/etc']:
                self.assertEqual(self.request('GET', '/api/project-activity?'+query)[0], 400)
            self.assertFalse(monitor.running)
            self.assertEqual(self.request('GET', '/api/folders')[0], 200)
            self.assertEqual(self.request('GET', '/api/folders?path=/etc')[0], 400)
            third = '/api/folders?path=' + monitor.history.root + '/projects/project/job'
            self.assertEqual(self.request('GET', third)[0], 200)
            self.assertEqual(self.request('GET', third + '/maps')[0], 400)
            self.assertEqual(self.request('POST', '/api/folders/scan', '{}')[0], 403)
            _, data = self.request('GET', '/api/session')
            headers = {'Origin':self.origin, 'X-Dashboard-Token':json.loads(data)['token']}
            self.assertEqual(self.request('POST', '/api/folders/scan', '{"path":"/etc"}', headers)[0], 400)
            self.assertEqual(self.request('POST', '/api/folders/scan', '{"force":"yes"}', headers)[0], 400)
            self.assertEqual(self.request('POST', '/api/folders/scan', '{"full":"yes"}', headers)[0], 400)
            for body in ['{}','{"force":false}','{"force":false,"full":true}']:
                code, result = self.request('POST', '/api/folders/scan', body, headers)
                self.assertEqual((code, json.loads(result)), (202, {'started':False}))
                self.assertFalse(monitor.progress_path.exists())
            code, result = self.request('POST', '/api/folders/scan', '{"force":true,"full":true}', headers)
            self.assertEqual((code, json.loads(result)), (202, {'started':True}))
            self.assertEqual(self.request('POST', '/api/folders/cancel', '{}', headers)[0], 202)
        finally:
            monitor.close()

    def test_folder_levels_require_an_authenticated_manual_request(self):
        from frce_dashboard.folders import FolderMonitor
        monitor = FolderMonitor(self.dashboard.config, Path(self.folder.name))
        self.dashboard.folders = monitor
        self.addCleanup(monitor.close)
        endpoint = '/api/folders/levels'
        manual = '{"force":true}'
        _, session = self.request('GET', '/api/session')
        headers = {'Origin': self.origin, 'X-Dashboard-Token': json.loads(session)['token']}
        with patch.object(monitor, 'start_levels', return_value=True) as start_levels, \
                patch.object(monitor, 'start') as start_recursive:
            self.assertEqual(self.request('POST', endpoint, manual, {'Origin': self.origin})[0], 403)
            for body in ['{}', '{"force":false}', '{"force":"yes"}', '{"force":true,"full":true}']:
                with self.subTest(body=body):
                    self.assertEqual(self.request('POST', endpoint, body, headers)[0], 400)
            start_levels.assert_not_called()
            code, response = self.request('POST', endpoint, manual, headers)
            self.assertEqual((code, json.loads(response)), (202, {'started': True}))
            start_levels.assert_called_once_with()
            start_recursive.assert_not_called()

    def test_recent_scan_is_manual_and_paths_come_only_from_local_observations(self):
        from frce_dashboard.folders import FolderMonitor
        from frce_dashboard.folder_history import iso
        monitor = FolderMonitor(self.dashboard.config, Path(self.folder.name))
        self.dashboard.folders = monitor
        self.addCleanup(monitor.close)
        endpoint = '/api/folders/recent'
        _, session = self.request('GET', '/api/session')
        headers = {'Origin': self.origin, 'X-Dashboard-Token': json.loads(session)['token']}
        root = monitor.history.root
        hint = root + '/group/new'
        self.dashboard._snapshot['sections']['quotas']['data'] = dict(project_hints=dict(
            root=root, rows=[dict(path=hint, modified_at=iso(time.time()-1))]))
        with patch.object(monitor, 'start_levels', return_value=True) as start, patch.object(monitor, 'start') as deep:
            self.assertEqual(self.request('POST', endpoint, '{"force":true}')[0], 403)
            for invalid in ['{}','{"force":false}','{"force":1}','{"force":true,"path":"/tmp"}',
                            '{"force":true,"full":false}']:
                self.assertEqual(self.request('POST', endpoint, invalid, headers)[0], 400)
            start.assert_not_called()
            status, data = self.request('POST', endpoint, '{"force":true}', headers)
            self.assertEqual((status, json.loads(data)), (202, {'started':True}))
            start.assert_called_once_with(recent_hints=[hint])
            deep.assert_not_called()

    def test_background_api_is_opt_in_and_never_accepts_client_paths(self):
        from frce_dashboard.folders import FolderMonitor
        monitor = FolderMonitor(self.dashboard.config, Path(self.folder.name))
        self.dashboard.folders = monitor
        self.addCleanup(monitor.close)
        endpoint = '/api/folders/background'
        _, session = self.request('GET', '/api/session')
        headers = {'Origin':self.origin,'X-Dashboard-Token':json.loads(session)['token']}
        self.assertEqual(self.request('POST',endpoint,'{"enabled":true}')[0],403)
        for invalid in ['{}','{"enabled":1}','{"continue":false}','{"continue":1}',
                        '{"enabled":true,"path":"/tmp"}','{"enabled":true,"continue":true}']:
            with self.subTest(body=invalid):
                self.assertEqual(self.request('POST',endpoint,invalid,headers)[0],400)
        code,result = self.request('POST',endpoint,'{"continue":true}',headers)
        self.assertEqual((code,json.loads(result)), (202,{'started':False}))
        self.assertFalse(monitor.background_path.exists())
        hint=monitor.history.root+'/projects/recent'
        self.dashboard._snapshot['sections']['quotas']['data']={'project_hints':{'rows':[{'path':hint}]}}
        with patch.object(monitor,'background',return_value=True) as background:
            code,result = self.request('POST',endpoint,'{"enabled":true}',headers)
            self.assertEqual((code,json.loads(result)),(202,{'started':True}))
            background.assert_called_once_with(True,hints=[hint])
        self.assertEqual(self.request('POST',endpoint,'{"enabled":false}',headers)[0],202)
        self.assertFalse(monitor.view()['background']['enabled'])


if __name__ == '__main__':
    unittest.main()

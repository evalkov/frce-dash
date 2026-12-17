import json
from pathlib import Path
import tempfile
import socket
import threading
import time
import unittest
import urllib.request
from unittest.mock import Mock, patch

from frce_dashboard.launch import ensure_service, find_service, service_identity
from frce_dashboard.collector import load_config, with_former_members
from frce_dashboard.server import create_server, run_server
from frce_dashboard.service import Dashboard
from frce_dashboard.settings import LocalDashboard, Profiles


ROOT = Path(__file__).resolve().parents[1]


class LaunchTests(unittest.TestCase):
    def test_setup_cannot_reuse_a_different_installations_private_profile(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        cache = root / 'latest.json'
        first, second = root/'a.json', root/'b.json'
        for location in (first, second):
            location.write_bytes((ROOT/'config.json').read_bytes())

        def identity(path, cache_path=cache):
            dashboard = LocalDashboard(Profiles(path, cache_path))
            self.addCleanup(dashboard.close)
            self.assertTrue(dashboard.profiles.setup)
            return dashboard.identity['config_id']

        self.assertEqual(identity(first), identity(first))
        # The service always receives a resolved cache, even when its launcher
        # was passed a relative path or a directory alias such as /var on macOS.
        alias = root/'alias'
        alias.symlink_to(root.resolve(), target_is_directory=True)
        self.assertEqual(identity(first, alias/cache.name), identity(first, cache.resolve()))
        self.assertNotEqual(identity(first), identity(second))
        self.assertNotEqual(identity(first), identity(first, root/'alternate.json'))

    @patch('frce_dashboard.launch.service_identity')
    def test_spillover_after_ten_old_builds_and_reuse_at_end_of_range(self, identify):
        old = dict(app_id='frce-dashboard-v1', config_id='lab', build_id='old')
        occupied = {port:old for port in range(8765, 8775)}
        identify.side_effect = occupied.get
        self.assertEqual(find_service('lab', 'new', 8765), (None, 8775))
        self.assertEqual(identify.call_count, 20)
        occupied[8784] = dict(old, build_id='new')
        self.assertEqual(find_service('lab', 'new', 8765), ('http://127.0.0.1:8784', 8775))

    @patch('frce_dashboard.launch.service_identity')
    def test_search_stops_at_the_last_valid_port(self, identify):
        identify.return_value = dict(other_service=True)
        self.assertEqual(find_service('lab', 'new', 65534), (None, None))
        self.assertEqual([c.args[0] for c in identify.call_args_list], [65534, 65535])

    def test_identity_discovery_does_not_count_as_activity_or_copy_the_status(self):
        with tempfile.TemporaryDirectory() as directory:
            clock = Mock(return_value=10)
            dashboard = Dashboard(load_config(ROOT / 'tests/fixtures/config.json'), Path(directory) / 'cache.json', clock=clock)
            self.addCleanup(dashboard.close)
            status = dashboard.snapshot()
            expected = {key:status[key] for key in ('app_id', 'config_id', 'build_id')}
            with patch('frce_dashboard.server.ThreadingHTTPServer') as server, \
                    patch.object(dashboard, 'snapshot', wraps=dashboard.snapshot) as snapshot:
                create_server(dashboard)
                handler = server.call_args.args[1]
                request = Mock(path='/api/identity')
                request.allowed_host.return_value = True
                clock.return_value = 30
                handler.do_GET(request)
                request.send_json.assert_called_once_with(200, expected)
                self.assertEqual(dashboard.last_seen, 10)
                snapshot.assert_not_called()
                request.path = '/api/session'
                handler.do_GET(request)
                self.assertEqual(dashboard.last_seen, 30)

    def test_existing_matching_service_is_reused_without_spawning(self):
        with tempfile.TemporaryDirectory() as directory:
            config_path = Path(directory) / 'config.json'
            config_path.write_bytes((ROOT / 'tests/fixtures/config.json').read_bytes())
            config = load_config(config_path)
            local = config_path.with_name('former-members.local.json')
            local.write_text(json.dumps(dict(account=config['account'], group=config['lab_group'],
                                             members=[dict(name='alum', id=42)])))
            dashboard = Dashboard(with_former_members(config, config_path), Path(directory) / 'cache.json')
            server = create_server(dashboard, 0)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with patch('frce_dashboard.launch.subprocess.Popen') as spawn:
                    one = ensure_service(config_path, server.server_port, open_browser=False)
                    two = ensure_service(config_path, server.server_port, open_browser=False)
                    self.assertEqual(one, two)
                    self.assertEqual(one, f'http://127.0.0.1:{server.server_port}')
                    spawn.assert_not_called()
                local.unlink()
                updated = Dashboard(with_former_members(config, config_path), dashboard.cache_path)
                self.addCleanup(updated.close)
                self.assertNotEqual(updated.config_id, dashboard.config_id)
                self.assertEqual(updated.storage.path, dashboard.storage.path)
                found, _ = find_service(updated.config_id, dashboard.snapshot()['build_id'], server.server_port)
                self.assertIsNone(found)
            finally:
                server.shutdown(); server.server_close(); thread.join(); dashboard.close()

    def test_an_unrelated_listener_or_different_config_is_not_reused(self):
        with patch('frce_dashboard.launch.service_identity') as identity:
            identity.side_effect = lambda port: ({'app_id':'other'} if port == 8765 else
                {'app_id':'frce-dashboard-v1','config_id':'different','build_id':'build'} if port == 8766 else None)
            found, available = find_service('expected', 'build', 8765)
            self.assertIsNone(found)
            self.assertEqual(available, 8767)

    def test_open_waits_for_a_cold_bookmark_instead_of_starting_a_second_copy(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        profiles = Profiles(ROOT/'config.json', folder/'latest.json')
        view = LocalDashboard(profiles)
        self.addCleanup(view.close)
        server = create_server(view, 0)
        self.addCleanup(server.server_close)
        server.timeout = 2
        # The OS queues the request while Python loads the saved dashboard.
        worker = threading.Timer(0.7, server.handle_request)
        worker.start()
        self.addCleanup(worker.join, 3)
        with patch('frce_dashboard.bookmark.for_installation') as agent, \
                patch('frce_dashboard.launch.subprocess.Popen', side_effect=AssertionError('Second copy')):
            agent.return_value.status.return_value = dict(supported=True, enabled=True)
            url = ensure_service(profiles.path, server.server_port, open_browser=False, cache_path=profiles.cache)
        self.assertEqual(url, f'http://127.0.0.1:{server.server_port}')

    def test_idle_service_exits_but_recent_browser_reads_keep_it_alive(self):
        with tempfile.TemporaryDirectory() as directory:
            dashboard = Dashboard(load_config(ROOT / 'tests/fixtures/config.json'), Path(directory) / 'cache.json')
            server = create_server(dashboard, 0)
            thread = threading.Thread(target=run_server, args=(server, dashboard, 0.35), daemon=True)
            thread.start()
            try:
                for _ in range(4):
                    time.sleep(0.12)
                    with urllib.request.urlopen(f'http://127.0.0.1:{server.server_port}/api/status') as response:
                        self.assertEqual(json.load(response)['app_id'],'frce-dashboard-v1')
                self.assertTrue(thread.is_alive())
                thread.join(2)
                self.assertFalse(thread.is_alive())
            finally:
                if thread.is_alive(): server.shutdown()
                dashboard.close()

    def test_unrelated_slow_stream_cannot_hold_the_launcher_open(self):
        listener = socket.socket()
        listener.bind(('127.0.0.1', 0)); listener.listen(1)
        port = listener.getsockname()[1]
        def drip():
            connection, _ = listener.accept()
            with connection:
                connection.recv(1024)
                try:
                    for char in b'HTTP/1.1 200 OK\r\n':
                        connection.send(bytes([char])); time.sleep(0.08)
                except OSError:
                    pass
        thread = threading.Thread(target=drip, daemon=True); thread.start()
        try:
            started = time.monotonic()
            self.assertEqual(service_identity(port), {'other_service': True})
            self.assertLess(time.monotonic()-started, 1)
        finally:
            listener.close(); thread.join(2)


if __name__ == '__main__':
    unittest.main()

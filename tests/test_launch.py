import json
from pathlib import Path
import tempfile
import socket
import threading
import time
import unittest
import urllib.request
from unittest.mock import patch

from frce_dashboard.launch import ensure_service, find_service, service_identity
from frce_dashboard.collector import load_config
from frce_dashboard.server import create_server, run_server
from frce_dashboard.service import Dashboard


ROOT = Path(__file__).resolve().parents[1]


class LaunchTests(unittest.TestCase):
    def test_existing_matching_service_is_reused_without_spawning(self):
        with tempfile.TemporaryDirectory() as directory:
            dashboard = Dashboard(load_config(ROOT / 'config.json'), Path(directory) / 'cache.json')
            server = create_server(dashboard, 0)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with patch('frce_dashboard.launch.subprocess.Popen') as spawn:
                    one = ensure_service(ROOT / 'config.json', server.server_port, open_browser=False)
                    two = ensure_service(ROOT / 'config.json', server.server_port, open_browser=False)
                    self.assertEqual(one, two)
                    self.assertEqual(one, f'http://127.0.0.1:{server.server_port}')
                    spawn.assert_not_called()
            finally:
                server.shutdown(); server.server_close(); thread.join(); dashboard.close()

    def test_an_unrelated_listener_or_different_config_is_not_reused(self):
        with patch('frce_dashboard.launch.service_identity') as identity:
            identity.side_effect = lambda port: ({'app_id':'other'} if port == 8765 else
                {'app_id':'frce-dashboard-v1','config_id':'different','build_id':'build'} if port == 8766 else None)
            found, available = find_service('expected', 'build', 8765)
            self.assertIsNone(found)
            self.assertEqual(available, 8767)

    def test_idle_service_exits_but_recent_browser_reads_keep_it_alive(self):
        with tempfile.TemporaryDirectory() as directory:
            dashboard = Dashboard(load_config(ROOT / 'config.json'), Path(directory) / 'cache.json')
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

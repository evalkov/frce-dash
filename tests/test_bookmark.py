"""Local listener handoff and per-user macOS settings, without touching launchd."""

from http.client import HTTPConnection
import json
import os
from pathlib import Path
import plistlib
import socket
import tempfile
import threading
import unittest
from unittest.mock import patch

from frce_dashboard import bookmark
from frce_dashboard.server import create_server, run_server
from frce_dashboard.settings import LocalDashboard, Profiles, ROOT


class ListenerTests(unittest.TestCase):
    def setUp(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.view = LocalDashboard(Profiles(ROOT/'config.json', folder/'latest.json'))
        self.addCleanup(self.view.close)
        self.listener = self.enterContext(socket.socket())
        self.listener.bind(('127.0.0.1', 0))
        self.port = self.listener.getsockname()[1]

    def activate(self, port=None):
        descriptor = os.dup(self.listener.fileno())
        with patch.object(bookmark, '_descriptors', return_value=[descriptor]):
            return bookmark.listener(port or self.port)

    def test_two_cold_starts_on_the_same_bookmark_after_idle_without_collecting(self):
        # A browser connects before the worker even exists. The OS holds the
        # listening socket across two independent idle exits.
        self.listener.listen()
        self.enterContext(patch('subprocess.Popen', side_effect=AssertionError('Unexpected process')))
        for _ in range(2):
            client = HTTPConnection('127.0.0.1', self.port, timeout=3)
            self.addCleanup(client.close)
            client.request('GET', '/api/session')
            with self.activate() as sock:
                server = create_server(self.view, self.port, listener=sock)
                thread = threading.Thread(target=run_server, args=(server, self.view, .12), daemon=True)
                thread.start()
                try:
                    response = client.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertTrue(json.load(response)['setup'])
                    thread.join(2)
                    self.assertFalse(thread.is_alive())
                    self.assertEqual(sock.fileno(), -1)
                finally:
                    if thread.is_alive():
                        server.shutdown()
        self.assertEqual(self.listener.getsockname(), ('127.0.0.1', self.port))

    def test_rejects_wrong_port_and_extra_descriptors_without_leaking(self):
        self.listener.listen()
        with self.assertRaises(RuntimeError):
            self.activate(self.port+1)
        for count in (0, 2):
            fds = [os.dup(self.listener.fileno()) for _ in range(count)]
            with patch.object(bookmark, '_descriptors', return_value=fds), self.assertRaises(RuntimeError):
                bookmark.listener(self.port)
            for fd in fds:
                with self.assertRaises(OSError):
                    os.fstat(fd)

    def test_rejects_an_externally_accessible_listener(self):
        with socket.socket() as external:
            external.bind(('0.0.0.0', 0))
            external.listen()
            fd = os.dup(external.fileno())
            with patch.object(bookmark, '_descriptors', return_value=[fd]), self.assertRaises(RuntimeError):
                bookmark.listener(external.getsockname()[1])
            with self.assertRaises(OSError):
                os.fstat(fd)


class AgentTests(unittest.TestCase):
    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.path = directory/'LaunchAgents'/'bookmark.plist'
        self.enterContext(patch.object(bookmark, 'PLIST', self.path))
        self.enterContext(patch.object(bookmark.sys, 'platform', 'darwin'))
        self.ctl = self.enterContext(patch.object(bookmark, '_launchctl', return_value=False))

    def test_user_opt_in_uses_a_single_loopback_socket_and_no_timer(self):
        agent = bookmark.Agent(activated=False)
        self.assertFalse(agent.status()['enabled'])
        self.assertFalse(self.path.exists())
        self.assertTrue(agent.configure(True)['enabled'])
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        spec = plistlib.loads(self.path.read_bytes())
        self.assertEqual(spec['WorkingDirectory'], str(ROOT))
        self.assertEqual(spec['Label'], bookmark.LABEL)
        self.assertEqual(spec['Sockets'], {'Dashboard': dict(SockNodeName='127.0.0.1',
                         SockServiceName=8765, SockFamily='IPv4', SockType='stream')})
        self.assertTrue(Path(spec['ProgramArguments'][0]).is_absolute())
        self.assertEqual(spec['ProgramArguments'][-4:], ['-m','frce_dashboard','serve','--launchd'])
        for key in ['KeepAlive','RunAtLoad','StartInterval','StartCalendarInterval','EnvironmentVariables']:
            self.assertNotIn(key,spec)
        self.assertFalse(any(args.args[0]=='bootstrap' for args in self.ctl.call_args_list))
        self.ctl.reset_mock()
        self.ctl.return_value = True
        agent.retire()
        self.ctl.assert_called_once_with('bootstrap', f'gui/{os.getuid()}', str(self.path))

    def test_disabling_before_idle_and_reenabling_before_idle_need_no_handoff(self):
        manual = bookmark.Agent(activated=False)
        manual.configure(True)
        manual.configure(False)
        self.assertFalse(self.path.exists())
        self.ctl.reset_mock()
        manual.retire()
        self.ctl.assert_not_called()
        manual.configure(True)
        managed = bookmark.Agent(activated=True)
        self.ctl.reset_mock()
        managed.configure(False)
        managed.configure(True)
        managed.retire()
        self.ctl.assert_not_called()

    def test_disable_stops_only_the_managed_job_after_the_session(self):
        bookmark.Agent(activated=False).configure(True)
        managed = bookmark.Agent(activated=True)
        self.ctl.reset_mock()
        self.assertFalse(managed.configure(False)['enabled'])
        self.assertFalse(self.path.exists())
        self.ctl.assert_not_called()
        self.ctl.return_value = True
        managed.retire()
        self.ctl.assert_called_once_with('bootout', f'gui/{os.getuid()}/{bookmark.LABEL}')

    def test_foreign_files_symlinks_and_loaded_jobs_are_never_replaced_or_removed(self):
        agent = bookmark.Agent(activated=False)
        self.path.parent.mkdir()
        for contents in (b'not a plist', b'<?xml version="1.0"?><plist>',
                         plistlib.dumps({'Label':bookmark.LABEL,'WorkingDirectory':'/other'})):
            self.path.write_bytes(contents)
            self.assertFalse(agent.status()['supported'])
            agent.retire()
            self.ctl.assert_not_called()
            for value in (True,False):
                with self.assertRaises(ValueError):
                    agent.configure(value)
                self.assertEqual(self.path.read_bytes(),contents)
        self.path.unlink()
        elsewhere = self.path.with_suffix('.other')
        self.path.symlink_to(elsewhere)
        with self.assertRaises(ValueError):
            agent.configure(True)
        self.assertFalse(elsewhere.exists())
        self.path.unlink()
        self.ctl.return_value = True
        with self.assertRaises(ValueError):
            agent.configure(True)
        self.assertFalse(self.path.exists())

    def test_only_standard_mac_installation_can_offer_the_option(self):
        profiles = Profiles(ROOT/'config.json', self.path.parent/'latest.json')
        self.assertIsNone(bookmark.for_installation(profiles, 8765))
        with patch('frce_dashboard.launch.CACHE_DIR', self.path.parent):
            self.assertIsNotNone(bookmark.for_installation(profiles, 8765))
            self.assertIsNone(bookmark.for_installation(profiles, 8766))
            with patch.object(bookmark.sys,'platform','linux'):
                self.assertIsNone(bookmark.for_installation(profiles, 8765))
            profiles.path = self.path.parent/'another.json'
            self.assertIsNone(bookmark.for_installation(profiles, 8765))


class EntrypointTests(unittest.TestCase):
    def run_worker(self, activated):
        from frce_dashboard import __main__ as cli
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        args = ['frce_dashboard', 'serve', '--port', '8765', '--cache', str(folder/'cache.json')]
        if activated:
            args.append('--launchd')
        with patch('sys.argv', args), patch.object(bookmark, 'for_installation') as factory, \
                patch.object(bookmark, 'listener') as native, patch.object(cli, 'create_server') as create, \
                patch.object(cli, 'run_server') as serve, patch('webbrowser.open') as browser, patch('builtins.print'):
            cli.main()
            factory.assert_called_once()
            self.assertEqual(factory.call_args.kwargs['activated'], activated)
            agent = factory.return_value
            self.assertIs(create.call_args.kwargs['bookmark'], agent)
            if activated:
                native.assert_called_once_with(8765)
                self.assertIs(create.call_args.kwargs['listener'], native.return_value)
            else:
                native.assert_not_called()
            serve.assert_called_once()
            agent.retire.assert_called_once_with()
            browser.assert_not_called()

    def test_worker_uses_the_launchd_socket_without_opening_a_browser(self):
        self.run_worker(True)

    def test_manual_server_can_hand_off_its_socket_after_exit(self):
        self.run_worker(False)

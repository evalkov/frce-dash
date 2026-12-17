"""Exercise the settings HTTP boundary with disposable profiles and no FRCE calls."""

from contextlib import closing
from copy import deepcopy
from http.client import HTTPConnection
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch

from frce_dashboard.server import create_server
from frce_dashboard.settings import LocalDashboard, Profiles, ROOT


SETTINGS = '/api/settings'
DETECT = SETTINGS + '/detect'
CONFIG = dict(account='alice', service_account='worker', lab_group='alpha',
              beegfs_path='/mnt/beegfs/alpha', beegfs_config='/etc/beegfs.conf',
              hosts=dict(compute='compute', storage='storage'), default_partitions=['normal'],
              pool_labels={'1': 'Fast'}, capacity_thresholds=dict(critical_free_percent=5, warning_free_percent=15),
              cadence=dict(compute=60, beegfs=120, quotas=300, filesystems=120, policy=600),
              locations=[dict(id=key, label=key.title(), host='storage', path=path) for key, path in
                         [('home', '/home/alice'), ('beegfs', '/mnt/beegfs/alpha'),
                          ('scratch', '/scratch/cluster_scratch/alice')]])


def editable(settings):
    return {key: deepcopy(settings[key]) for key in ('revision', 'profile', 'former_members', 'preferences')}


class SettingsAPITests(unittest.TestCase):
    def start(self, fresh=False, bookmark=None):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.cache = directory/'latest.json'
        self.path = directory/'config.json'
        self.path.write_text(json.dumps(CONFIG))
        self.detect = self.enterContext(patch('frce_dashboard.settings.discover_profile'))
        self.enterContext(patch('frce_dashboard.sources.collect_ssh', side_effect=AssertionError('Unexpected SSH')))
        if fresh:
            # Test the shipped-config branch without reading a real user's private roster.
            with patch('frce_dashboard.settings.load_config', return_value=deepcopy(CONFIG)), \
                    patch('frce_dashboard.settings.with_former_members', side_effect=lambda config, path: config):
                profiles = Profiles(ROOT/'config.json', self.cache)
        else:
            profiles = Profiles(self.path, self.cache)
        self.assertEqual(profiles.file.parent, directory)
        dashboard = LocalDashboard(profiles)
        self.addCleanup(dashboard.close)
        self.server = self.enterContext(create_server(dashboard, 0, bookmark=bookmark))
        thread = threading.Thread(target=self.server.serve_forever, kwargs={'poll_interval': .01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)
        session = self.request('/api/session')
        self.assertIs(session['setup'], fresh)
        self.headers = {'Origin': f'http://127.0.0.1:{self.server.server_port}',
                        'X-Dashboard-Token': session['token'], 'Content-Type': 'application/json'}
        settings = self.request(SETTINGS)
        self.assertIs(settings['setup'], fresh)
        return editable(settings)

    def request(self, path, body=None, *, headers=None, expect=200):
        method = 'GET' if body is None else 'POST'
        if method == 'POST':
            if headers is None:
                headers = self.headers
            if not isinstance(body, bytes):
                body = json.dumps(body).encode()
        with closing(HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)) as client:
            client.request(method, path, body=body, headers=headers or {})
            response = client.getresponse()
            result = json.loads(response.read())
            self.assertEqual(response.status, expect, result)
            self.assertEqual(response.getheader('Cache-Control'), 'no-store')
            return result

    def test_session_origin_and_loopback_host_required_for_saves_and_detection(self):
        data = self.start()
        self.request(SETTINGS, headers={'Host': 'other.invalid'}, expect=403)
        for path, body in ((SETTINGS, data), (DETECT, {})):
            for override in ({'Host': 'other.invalid'}, {'Origin': 'https://other.invalid'},
                             {'X-Dashboard-Token': 'wrong'}, {'Origin': None}, {'X-Dashboard-Token': None}):
                with self.subTest(path=path, override=override):
                    headers = {k: v for k, v in (self.headers | override).items() if v is not None}
                    self.request(path, body, headers=headers, expect=403)
        self.detect.assert_not_called()
        self.assertEqual(self.request(SETTINGS)['revision'], data['revision'])

    def test_bookmark_requires_session_exact_action_and_current_profile(self):
        agent = Mock()
        agent.status.return_value = dict(supported=True, enabled=False)
        data = self.start(bookmark=agent)
        path = SETTINGS+'/bookmark'
        self.assertEqual(self.request(SETTINGS)['bookmark'], agent.status.return_value)
        enable = dict(enabled=True, revision=data['revision'])
        for override in ({'Origin': 'https://example.org'}, {'X-Dashboard-Token':'other'}):
            self.request(path, enable, headers={**self.headers, **override}, expect=403)
        for bad in ({}, dict(enable, enabled=1), dict(enable, port=8080),
                    dict(enable, path='/tmp/other'), dict(enable, revision='stale')):
            self.request(path, bad, expect=400)
        agent.configure.assert_not_called()
        for enabled in (True, False):
            agent.configure.return_value = dict(supported=True, enabled=enabled)
            self.assertEqual(self.request(path, dict(enable, enabled=enabled)), agent.configure.return_value)
            agent.configure.assert_called_with(enabled)
        self.assertEqual(self.request(SETTINGS)['revision'], data['revision'])
        self.assertFalse(self.request('/api/status')['sampling']['enabled'])

    def test_custom_installation_cannot_register_a_login_item(self):
        data = self.start()
        self.assertIsNone(self.request(SETTINGS).get('bookmark'))
        self.request(SETTINGS+'/bookmark', dict(enabled=True, revision=data['revision']), expect=400)

    def test_pool1_job_endpoint_allows_only_current_profile_and_explicit_actions(self):
        data=self.start()
        url='/api/inventory/pool1'
        start=dict(action='start',revision=data['revision'])
        with patch('frce_dashboard.pool_inventory._submit',return_value='1234') as submit:
            self.assertEqual(self.request('/api/status')['pool1_scan']['state'],'idle')
            self.assertEqual(self.request(url,dict(start,action='check'))['state'],'idle')
            for invalid in ({},dict(start,action='cancel'),dict(start,job='123'),
                            dict(start,root='/mnt/beegfs/elsewhere'),dict(start,workers=200)):
                self.request(url,invalid,expect=400)
            self.request(url,start,headers={},expect=403)
            self.request(url,start,headers=dict(self.headers,Origin='https://other.invalid'),expect=403)
            self.request(url,dict(start,revision='stale'),expect=409)
            submit.assert_not_called()
            self.assertEqual(self.request(url,start),dict(job='1234',state='queued'))
            self.assertEqual(self.request(url,start),dict(job='1234',state='queued'))
            submit.assert_called_once()
            self.assertEqual(self.request('/api/status')['pool1_scan']['job'],'1234')
            self.request('/api/folders/background',{'continue':True},expect=409)
            self.request('/api/folders/scan',{},expect=409)

    def test_bounded_settings_payload_and_exact_keys(self):
        data = self.start()
        for invalid in ({}, [], dict(data, hosts={'compute': 'other'}), dict(data, preferences={'theme': 'invalid'}),
                        {k: v for k, v in data.items() if k != 'former_members'}):
            self.request(SETTINGS, invalid, expect=400)
        self.request(DETECT, {'host': 'other'}, expect=400)
        self.detect.assert_not_called()
        body = json.dumps(data).encode().ljust(32768)
        self.request(SETTINGS, body + b' ', expect=413)
        self.assertEqual(self.request(SETTINGS)['revision'], data['revision'])
        self.request(SETTINGS, body)

    def test_saved_preferences_reach_status_and_stale_tab_cannot_overwrite_them(self):
        data = self.start()
        stale = deepcopy(data)
        data['preferences'].update(theme='dark', density='compact', scope='personal', hidden=['cluster'])
        result = self.request(SETTINGS, data)
        self.assertFalse(result['changed'])
        self.assertNotEqual(result['revision'], stale['revision'])
        self.request(SETTINGS, stale, expect=400)
        status = self.request('/api/status')
        self.assertEqual(status['settings_revision'], result['revision'])
        self.assertEqual(status['preferences'], data['preferences'])
        self.assertEqual(Profiles(self.path, self.cache).prefs, data['preferences'])

    def test_cadence_switch_reconfigures_sources_and_invalidates_old_session(self):
        data = self.start()
        before = self.request('/api/status')
        data['profile']['cadence']['compute'] = 90
        result = self.request(SETTINGS, data)
        self.assertTrue(result['changed'])
        after = self.request('/api/status')
        self.assertNotEqual(after['config_id'], before['config_id'])
        self.assertEqual(after['profile_id'], before['profile_id'])
        self.assertEqual(after['sections']['compute']['cadence_seconds'], 90)
        self.assertEqual(self.request(SETTINGS)['profile'], data['profile'])
        self.request(DETECT, {}, expect=403)
        self.detect.assert_not_called()
        self.assertNotEqual(self.request('/api/session')['token'], self.headers['X-Dashboard-Token'])

    def test_first_run_blocks_collection_until_verified_profile_is_saved(self):
        data = self.start(fresh=True)
        self.assertEqual(data['profile']['account'], '')
        self.assertEqual(data['former_members'], [])
        self.request('/api/status', expect=409)
        self.request('/api/refresh', {}, expect=409)
        self.request(SETTINGS+'/bookmark', dict(enabled=True, revision=data['revision']), expect=409)
        self.request(SETTINGS, data, expect=400)
        self.detect.return_value = dict(account='bob', home='/home/bob', scratch='/scratch/cluster_scratch/bob',
                                        groups=['beta'], locations=[], beegfs_path='/mnt/beegfs/beta')
        detected = self.request(DETECT, {})
        self.detect.assert_called_once()
        self.assertEqual(detected['groups'], ['beta'])
        self.assertEqual(detected['locations'], [])
        self.assertEqual(detected['profile']['account'], 'bob')
        self.assertEqual(detected['profile']['service_account'], '')
        self.request('/api/status', expect=409)
        data.update({k: detected[k] for k in ('profile', 'preferences', 'former_members')})
        data['profile'].update(lab_name='Beta lab', lab_group='alpha')
        self.request(SETTINGS, data, expect=400)
        data['profile']['lab_group'] = 'beta'
        self.request(SETTINGS, data)
        self.assertFalse(self.request('/api/session')['setup'])
        status = self.request('/api/status')
        self.assertEqual((status['account'], status['lab_name'], status['service_account']), ('bob', 'Beta lab', ''))
        self.assertNotIn('/home/alice', json.dumps(status))

    def test_layout_must_leave_a_section_available_on_this_profile(self):
        data = self.start()
        prefs = data['preferences']
        prefs['hidden'] = [key for key in prefs['order'] if key != 'folders']
        self.request(SETTINGS, data, expect=400)
        self.assertEqual(self.request(SETTINGS)['revision'], data['revision'])
        prefs['hidden'].remove('inventory')
        self.request(SETTINGS, data)

    def test_folder_levels_rejected_while_pool1_submission_is_in_flight(self):
        from concurrent.futures import ThreadPoolExecutor
        from frce_dashboard.index_scan import ScanCancelled

        submitting = threading.Event()
        release = threading.Event()

        def submit(config):
            submitting.set()
            if not release.wait(timeout=5):
                raise TimeoutError('Pool 1 submission was never released')
            return '1234'

        # Keep the real folder admission and scan lock, but stop before any remote work.
        self.enterContext(patch('frce_dashboard.folders.collect_levels', side_effect=ScanCancelled))
        self.enterContext(patch('frce_dashboard.pool_inventory._submit', side_effect=submit))
        data = self.start()
        start = dict(action='start', revision=data['revision'])
        with ThreadPoolExecutor(max_workers=1) as client:
            pending = client.submit(self.request, '/api/inventory/pool1', start)
            try:
                self.assertTrue(submitting.wait(timeout=2), 'Pool 1 submission never started')
                self.assertEqual(self.request('/api/status')['settings_revision'], data['revision'])
                with self.subTest(phase='submitting'):
                    self.request('/api/folders/levels', {'force': True}, expect=409)
            finally:
                release.set()
            self.assertEqual(pending.result(timeout=3), dict(job='1234', state='queued'))
        with self.subTest(phase='queued'):
            self.request('/api/folders/levels', {'force': True}, expect=409)

    def test_failed_pool1_submission_releases_the_folder_guard(self):
        from frce_dashboard.index_scan import ScanCancelled

        data = self.start()
        with patch('frce_dashboard.pool_inventory._submit', side_effect=OSError):
            self.request('/api/inventory/pool1', dict(action='start', revision=data['revision']), expect=503)
        self.enterContext(patch('frce_dashboard.folders.collect_levels', side_effect=ScanCancelled))
        self.assertTrue(self.request('/api/folders/levels', {'force': True}, expect=202)['started'])

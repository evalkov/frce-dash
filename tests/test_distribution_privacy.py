"""Check the shared installation without reading any local dashboard profile."""

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from frce_dashboard.settings import LocalDashboard, Profiles


TEMPLATE = Path(__file__).resolve().parents[1] / 'config.json'
PRIVATE_FIELDS = ('account', 'lab_name', 'lab_group', 'service_account', 'home',
                  'scratch', 'beegfs_path', 'shares', 'former_members')


class DistributionPrivacyTests(unittest.TestCase):
    def setUp(self):
        directory = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.path = directory / 'config.json'
        self.cache = directory / 'latest.json'
        self.path.write_bytes(TEMPLATE.read_bytes())
        self.enterContext(patch('frce_dashboard.settings.ROOT', directory))
        self.ssh = self.enterContext(patch('frce_dashboard.collector.collect_ssh'))

    def test_distributed_template_has_no_identity_or_private_mounts(self):
        config = json.loads(self.path.read_text())
        for key in PRIVATE_FIELDS:
            self.assertFalse(bool(config.get(key)), f'Personal field in template: {key}')
        for host in config['hosts'].values():
            self.assertNotIn('@', host)
        for row in config.get('locations', []):
            self.assertIn(row['id'], {'home', 'scratch', 'beegfs', 'local'})
            self.assertFalse(bool(row.get('aliases')), 'Personal aliases in template')
            if row['id'] != 'local':
                self.assertFalse(bool(row.get('path')), 'Private path in template')

    def test_setup_does_not_open_collectors_or_a_folder_inventory(self):
        with patch('frce_dashboard.sources.Sources') as sources, \
                patch('frce_dashboard.folders.FolderMonitor') as folders:
            dashboard = LocalDashboard(Profiles(self.path, self.cache))
            self.addCleanup(dashboard.close)
            info = dashboard.settings_info()
            self.assertTrue(info['setup'])
            self.assertFalse(info.get('former_members'))
            for key in PRIVATE_FIELDS:
                self.assertFalse(info['profile'].get(key), key)
            self.assertFalse(sources.called, 'Setup created a data collector')
            self.assertFalse(folders.called, 'Setup opened a folder inventory')
            self.ssh.assert_not_called()

    def test_shared_group_does_not_copy_another_accounts_private_defaults(self):
        # An earlier, locally configured installation can still have a populated template.
        config = json.loads(self.path.read_text())
        config.update(account='example_owner', service_account='example_worker',
                      lab_group='common_group', beegfs_path='/mnt/beegfs/example_team')
        config['locations'] = [
            dict(id=key, label=key.title(), path=path, aliases=[], host=config['hosts']['storage'])
            for key, path in [('home', '/home/example_owner'),
                              ('scratch', '/scratch/cluster_scratch/example_owner'),
                              ('beegfs', config['beegfs_path']), ('archive', '/mnt/example_archive')]
        ]
        config['locations'][1]['aliases'] = ['~/private-alias']
        config['locations'].append(dict(id='local', host=config['hosts']['storage'],
                                        label='Private label', path='/scratch/other', aliases=[]))
        self.path.write_text(json.dumps(config))
        identity = dict(account='example_guest', uid=42, home='/home/example_guest',
                        groups=['common_group'], accessible=['archive'])
        self.ssh.return_value = {'identity': dict(stdout=json.dumps(identity), stderr='',
                                                  timed_out=False, exit_code=0)}
        profiles = Profiles(self.path, self.cache)
        result = profiles.detect()
        self.assertEqual(result['profile']['account'], identity['account'])
        for key in ('service_account', 'shares', 'beegfs_path'):
            self.assertFalse(bool(result['profile'].get(key)), f'Inherited field: {key}')
        self.assertFalse(result.get('former_members'))
        payload = {key: result[key] for key in ('profile','former_members','preferences')}
        profiles.commit(*profiles.prepare(dict(payload, revision=profiles.revision)))
        restored = Profiles(self.path, self.cache)
        self.assertEqual([row['id'] for row in restored.config['locations']], ['home', 'scratch'])
        self.assertTrue(all(not row['aliases'] for row in restored.config['locations']))

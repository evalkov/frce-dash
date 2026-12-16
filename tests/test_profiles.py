from copy import deepcopy
import json
from pathlib import Path
import unittest
from unittest.mock import patch

from frce_dashboard.collector import load_config
from frce_dashboard.profiles import build_profile, discover_profile, profile_values


CONFIG = Path(__file__).resolve().parents[1] / 'tests/fixtures/config.json'


def response(**overrides):
    identity = dict(account='alice', uid=81, home='/home/alice', groups=['team','example-research-group'])
    return {'identity': dict(exit_code=0, stderr='', timed_out=False, stdout=json.dumps(dict(identity, **overrides)))}


class ProfileTests(unittest.TestCase):
    def setUp(self):
        self.config = load_config(CONFIG)
        self.values = profile_values(self.config)

    def test_round_trip_preserves_cache_identity_and_known_share_metadata(self):
        self.assertEqual(build_profile(self.config, self.values), self.config)
        self.assertFalse(set(self.values) & {'hosts','beegfs_config','former_members','locations'})
        self.assertNotIn('/scratch/example-local', json.dumps(self.values))
        self.assertEqual(set(self.values['shares'][0]), {'path','label'})
        self.values['shares'][0]['label'] = 'Shared images'
        out = build_profile(self.config, self.values)
        known = self.config['locations'][3]
        self.assertEqual(out['locations'][3], dict(known, label='Shared images'))
        self.assertEqual(self.config, load_config(CONFIG))

    def test_new_lab_no_service_and_fixed_ssh_aliases(self):
        data = dict(self.values,account='alice',home='/home/alice',scratch='/scratch/cluster_scratch/alice',
                    lab_name='Smith group',lab_group='team',beegfs_path='/mnt/beegfs/smith',service_account='',
                    shares=[dict(path='/mnt/other/project',label='Team work')])
        out = build_profile(dict(self.config, former_members=[dict(name='past',id=12)]),data)
        self.assertEqual(out['service_account'],'')
        self.assertEqual(out['lab_name'],'Smith group')
        self.assertNotIn('former_members',out)
        self.assertEqual(out['hosts'],self.config['hosts'])
        self.assertNotIn(self.config['account'],json.dumps(out))
        self.assertNotIn(self.config['beegfs_path'],json.dumps(out))
        self.assertEqual(len(out['locations']),4)
        self.assertTrue(all(not location['aliases'] for location in out['locations']))
        self.assertEqual(out['locations'][3]['host'],self.config['hosts']['storage'])
        self.assertEqual(profile_values(out),data)
        self.assertEqual(build_profile(out,data),out)

    def test_reject_credentials_ssh_overrides_unsafe_paths_or_invalid_controls(self):
        bad=[dict(hosts={'compute':'untrusted'}),dict(password='sensitive'),dict(ssh_key='sensitive'),
             dict(account='-u'),dict(lab_group='team,other'),dict(service_account=self.values['account']),
             dict(lab_name='A\nB'),dict(home='/home/another'),dict(scratch='/scratch/example-local'),
             dict(beegfs_path='/mnt/beegfs'),dict(beegfs_path='/mnt/beegfs/team/../elsewhere'),
             dict(beegfs_path='/'),dict(shares=[dict(label='Other',path='/etc')]),
             dict(shares=[dict(label='A',path='/mnt/data',host='external')]),
             dict(shares=[dict(label='A',path='/mnt/foo')]*2),
             dict(shares=[dict(label='A',path='/mnt/x'+str(i)) for i in range(13)]),
             dict(default_partitions=['-x']),dict(default_partitions=['gpu','gpu']),
             dict(cadence=dict(self.values['cadence'],compute=1)),
             dict(capacity_thresholds={'warning_free_percent':10,'critical_free_percent':15}),
             dict(capacity_thresholds=dict(self.values['capacity_thresholds'],password='sensitive'))]
        for patch_data in bad:
            with self.subTest(keys=list(patch_data)),self.assertRaises(ValueError):
                build_profile(self.config,dict(self.values,**patch_data))

    @patch('frce_dashboard.profiles.collector.collect_ssh')
    def test_discovery_uses_only_two_trusted_hosts_and_does_not_send_private_paths(self,ssh):
        storage = self.config['hosts']['storage']
        def request(host,tasks,timeout):
            self.assertLessEqual(timeout,20)
            self.assertEqual(len(tasks),1)
            argv=tasks[0]['argv']
            self.assertEqual(argv[:3],['python3','-I','-c'])
            compile(argv[3],'<identity>','exec')
            for term in ('os.walk','listdir','scandir','subprocess',*(row['path'] for row in self.config['locations'])):
                self.assertNotIn(term,repr(argv))
            if host==storage:
                return response(home='/users/FRCE/alice',accessible=['archive','unexpected'],
                                beegfs_path='/mnt/beegfs/smith',credential='sensitive')
            return response(groups=['compute-only','example-research-group'])
        ssh.side_effect=request
        found=discover_profile(self.config,'example-research-group')
        self.assertEqual({c.args[0] for c in ssh.call_args_list},set(self.config['hosts'].values()))
        self.assertEqual(found,dict(account='alice',home='/users/FRCE/alice',scratch='/scratch/cluster_scratch/alice',
                                   groups=['example-research-group'],beegfs_path=None,locations=[]))
        data=dict(self.values,account='alice',home=found['home'],scratch=found['scratch'],
                  lab_group=found['groups'][0],beegfs_path='/mnt/beegfs/selected')
        with self.assertRaises(ValueError):
            build_profile(self.config,data)
        profile=build_profile(self.config,data,discovered=found)
        self.assertEqual(profile['locations'][0]['path'],found['home'])
        self.assertEqual(build_profile(profile,profile_values(profile)),profile)

    @patch('frce_dashboard.profiles.collector.collect_ssh')
    def test_mismatched_group_identity_or_unusable_response_never_returns_private_output(self,ssh):
        def bad_request(other):
            ssh.side_effect=lambda host,*args,**kwargs: other if host==self.config['hosts']['storage'] else response()
        for invalid in (response(account='bob'),response(uid=42),response(groups=['unknown']),
                        response(uid=True),response(home='/'),response(value='sensitive'*10000),
                        {'identity':dict(exit_code=1,stderr='sensitive',stdout='sensitive',timed_out=True)}):
            bad_request(invalid)
            with self.assertRaises(ValueError) as error:
                discover_profile(self.config,'team')
            self.assertNotIn('sensitive',str(error.exception))

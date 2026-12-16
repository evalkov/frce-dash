"""Exercise setup for an FRCE login with no lab or shared storage."""
from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

from frce_dashboard.beegfs import normalize_quotas
from frce_dashboard.collector import atomic_json, load_config
from frce_dashboard.efficiency_history import daily_results
from frce_dashboard.lab_slurm import normalize_lab_history, normalize_lab_queue
from frce_dashboard.planning import normalize_planning
from frce_dashboard.service import configuration_id
from frce_dashboard.settings import LocalDashboard, Profiles
from frce_dashboard.sources import Sources


ROOT = Path(__file__).resolve().parents[1]
AT = '2026-12-16T17:00:00+00:00'
OWNER = 'name,id,size,hard,files,hard\nalice,1,130,unlimited,2,unlimited\n'


class AccountSetupTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.path = root/'config.json'
        self.path.write_bytes((ROOT/'config.json').read_bytes())
        self.cache = root/'latest.json'
        self.enterContext(patch('frce_dashboard.settings.ROOT', root))
        self.detect = self.enterContext(patch('frce_dashboard.settings.discover_profile'))
        self.detect.return_value = dict(account='alice', home='/users/alice', scratch='/scratch/cluster_scratch/alice',
                                        groups=[], locations=[], beegfs_path=None)
        self.enterContext(patch('frce_dashboard.sources.collect_ssh', side_effect=AssertionError('Unexpected SSH')))

    def start(self):
        instance = LocalDashboard(Profiles(self.path, self.cache))
        self.addCleanup(instance.close)
        return instance

    def detected(self, dashboard):
        profiles = dashboard.profiles
        result = profiles.detect()
        return dict(revision=profiles.revision, **{k: result[k] for k in ('profile','preferences','former_members')})

    def test_new_account_can_start_without_a_group_root_or_network_shares(self):
        first = self.start()
        data = self.detected(first)
        self.assertFalse(data['profile']['lab_group'])
        self.assertFalse(data['profile']['beegfs_path'])
        self.assertFalse(data['profile']['shares'])
        self.assertTrue(first.save(data)['changed'])
        status = first.snapshot()
        self.assertEqual(status['account'], 'alice')
        self.assertFalse(status['service_account'])
        self.assertTrue(status['personal_only'])
        self.assertFalse(first.folders)
        self.assertEqual({row['path'] for row in status['storage_locations']},
                         {'/users/alice', '/scratch/cluster_scratch/alice'})
        self.assertFalse(first.profiles.schedule_enabled())
        second = self.start()
        self.assertFalse(second.profiles.setup)
        self.assertEqual(second.snapshot()['profile_id'], status['profile_id'])
        self.assertEqual(second.profiles.config, first.profiles.config)
        self.assertEqual(self.path.read_bytes(), (ROOT/'config.json').read_bytes())

    def test_unverified_login_and_unrelated_service_are_rejected(self):
        first = self.start()
        data = self.detected(first)
        for overrides in ({'account':'other'}, {'lab_group':'unknown'}, {'service_account':'worker'},
                          {'home':'/home/other'}, {'beegfs_path':'/mnt/beegfs'}):
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                first.save(dict(data, profile=dict(data['profile'], **overrides)))
        with self.assertRaises(ValueError):
            first.save(dict(data, former_members=[dict(name='former')]))
        self.assertFalse(first.profiles.file.exists())

    def test_group_can_use_jobs_without_a_folder_and_add_a_root_later(self):
        first = self.start()
        self.detect.return_value.update(groups=['team'])
        data = self.detected(first)
        data['profile'].update(lab_group='team', lab_name='Example team', beegfs_path='')
        with self.assertRaises(ValueError):
            first.save(dict(data, profile=dict(data['profile'], service_account='shared')))
        first.save(data)
        previous = first.snapshot()
        self.assertFalse(previous['personal_only'])
        self.assertFalse(first.folders)
        self.assertIn('members_1', dict(Sources(first.profiles.config).commands('quotas')))
        data['revision'] = first.profiles.revision
        data['profile'].update(beegfs_path='/mnt/beegfs/example', service_account='worker',
                               shares=[dict(label='Archive',path='/mnt/example-archive')])
        first.save(data)
        self.assertIsNotNone(first.folders)
        self.assertNotEqual(first.snapshot()['profile_id'], previous['profile_id'])
        self.assertEqual(first.snapshot()['lab_name'], 'Example team')
        self.assertEqual(self.start().profiles.config, first.profiles.config)

    def test_private_legacy_template_preserves_existing_profile_and_cache(self):
        original = load_config(ROOT/'tests/fixtures/config.json')
        old_cache_id = configuration_id(original)
        self.path.write_text(json.dumps(original))
        atomic_json(self.cache, dict(config_id=old_cache_id))
        profiles = Profiles(self.path, self.cache)
        info = profiles.describe()
        payload = {k:info[k] for k in ('revision','profile','preferences','former_members')}
        profiles.commit(*profiles.prepare(payload))
        before = profiles.config
        atomic_json(profiles.file.with_suffix('.template.json'), original)
        self.path.write_bytes((ROOT/'config.json').read_bytes())
        restored = self.start()
        self.assertEqual(before, restored.profiles.config)
        self.assertEqual(restored.snapshot()['profile_id'], old_cache_id)
        self.assertEqual(restored.profiles.paths(restored.profiles.config), (self.cache,old_cache_id))


class PersonalSourcesTests(unittest.TestCase):
    def setUp(self):
        self.config = dict(account='alice', lab_group='', service_account='', beegfs_path='',
                           beegfs_config='/etc/beegfs.conf', hosts=dict(compute='compute',storage='storage'))
        self.sources = Sources(self.config)

    def probe(self, key, section):
        argv = dict(self.sources.commands(section))[key]
        with patch('sys.argv', ['-c', *argv[4:]]), patch('grp.getgrnam', side_effect=AssertionError), \
                patch('pwd.getpwnam', side_effect=KeyError), \
                patch('subprocess.run', return_value=SimpleNamespace(returncode=0,stderr='',stdout='')) as process, \
                redirect_stdout(StringIO()) as output:
            exec(argv[3], {})
        if process.called:
            args = process.call_args.args[0]
            self.assertEqual(args[args.index('-u')+1], 'alice')
        return output.getvalue()

    def test_personal_history_and_planner_never_expand_a_group(self):
        jobs = normalize_lab_queue(self.probe('lab_jobs', 'compute'), self.config)
        self.assertEqual([m['name'] for m in jobs['members']], ['alice'])
        self.assertEqual(jobs['accounts'], [])
        self.assertEqual(normalize_lab_history(self.probe('lab_history', 'lab_history'), self.config, AT)['accounts'], [])
        text = self.probe('planning','planning')
        self.assertEqual(normalize_planning(text, self.config, AT)['buckets'], [])
        self.assertEqual(daily_results(text, self.config, AT, 100, 200)['buckets'], [])
        bogus = json.loads(text)
        bogus['members'].append(dict(name='other',label='other',id=3))
        with self.assertRaises(ValueError):
            normalize_planning(json.dumps(bogus), self.config, AT)

    def test_personal_quotas_never_probe_unconfigured_folders_or_groups(self):
        commands = dict(self.sources.commands('quotas'))
        self.assertEqual(set(commands), {'users_1','users_2'})
        for command in commands.values():
            self.assertEqual(command[-3:], ['--list','alice','--csv'])
        result = normalize_quotas(dict(users_1=OWNER, users_2=OWNER), self.config)
        self.assertEqual(result['diagnostics'], [])
        self.assertEqual(result['pools']['1']['you']['used_bytes'], '130')
        self.assertIsNone(result['pools']['1']['lab'])

"""Profile lifecycle tests use only private fixtures and simulated FRCE identities."""

from copy import deepcopy
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from frce_dashboard.profiles import profile_values
from frce_dashboard.service import configuration_id
from frce_dashboard.settings import LocalDashboard, PANELS, Profiles, preferences


TEMPLATE = Path(__file__).resolve().parents[1] / 'tests/fixtures/config.json'


class SettingsTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name).resolve()
        self.path, self.cache = root/'config.json', root/'latest.json'
        self.path.write_bytes(TEMPLATE.read_bytes())
        self.base = json.loads(self.path.read_text())
        self.original_id = configuration_id(self.base)
        self.cache.write_text(json.dumps(dict(config_id=self.original_id)))
        self.enterContext(patch('frce_dashboard.settings.ROOT',root))
        self.detect = self.enterContext(patch('frce_dashboard.settings.discover_profile'))
        self.sources = self.enterContext(patch('frce_dashboard.sources.Sources'))
        self.monitors = self.enterContext(patch('frce_dashboard.folders.FolderMonitor',
                                                side_effect=lambda *args: Mock(running=False)))

    def profiles(self):
        return Profiles(self.path,self.cache)

    def dashboard(self,profiles):
        dashboard = LocalDashboard(profiles)
        self.addCleanup(dashboard.close)
        return dashboard

    def identity(self,account,group=None):
        return dict(account=account,home='/home/'+account,scratch='/scratch/cluster_scratch/'+account,
                    groups=[group or self.base['lab_group']],locations=[],
                    beegfs_path='/mnt/beegfs/other' if group else self.base['beegfs_path'])

    def payload(self,profiles,account=None,group=None):
        if account:
            self.detect.return_value = self.identity(account,group)
            row = profiles.detect()
        else:
            row = profiles.describe()
        return dict(revision=profiles.revision,**{key:deepcopy(row[key]) for key in
                    ('profile','preferences','former_members')})

    def test_existing_install_and_private_roster_preserve_the_original_history(self):
        roster = [dict(name='alum',id=41,label='Former member')]
        self.path.with_name('former-members.local.json').write_text(json.dumps(dict(
            account=self.base['account'],group=self.base['lab_group'],members=roster)))
        profiles = self.profiles()
        self.assertFalse(profiles.describe()['setup'])
        self.assertTrue(profiles.schedule_enabled())
        data = self.payload(profiles)
        self.assertEqual(data['former_members'],roster)
        profiles.commit(*profiles.prepare(data))
        restored = self.profiles()
        self.assertEqual(restored.config,dict(self.base,former_members=roster))
        self.assertEqual(restored.paths(restored.config),(self.cache,self.original_id))
        self.assertEqual(restored.file.stat().st_mode & 0o777,0o600)
        self.assertEqual(json.loads(self.path.read_text()),self.base)

    def test_first_run_hides_template_identity_and_requires_verified_login_before_saving(self):
        self.cache.unlink()
        profiles = self.profiles()
        description = profiles.describe()
        self.assertTrue(description['setup'])
        for field in ('account','lab_name','lab_group','service_account','home','scratch','beegfs_path','shares'):
            self.assertFalse(description['profile'][field])
        request = self.payload(profiles)
        request['profile'] = profile_values(self.base)
        with self.assertRaises(ValueError):
            profiles.prepare(request)
        request = self.payload(profiles,'alice','other-team')
        values = request['profile']
        self.assertEqual(values['service_account'],'')
        self.assertEqual(values['shares'],[])
        self.assertEqual(values['beegfs_path'],'')
        values.update(lab_name='Other lab',lab_group='other-team')
        profiles.commit(*profiles.prepare(request))
        restored = self.profiles()
        self.assertFalse(restored.setup)
        self.assertFalse(restored.schedule_enabled())
        self.assertEqual(restored.config['service_account'],'')
        self.assertEqual(restored.config['account'],'alice')
        self.assertEqual(set(restored.saved['users']),{'alice'})
        self.assertEqual(profile_values(restored.config),values)
        self.assertNotEqual(restored.paths(restored.config)[0].parent,self.cache.parent)

    def test_client_cannot_supply_identity_or_unverified_membership_or_replay_expired_detection(self):
        profiles = self.profiles()
        request = self.payload(profiles,'alice')
        for change in (dict(account='bob',home='/home/bob',scratch='/scratch/cluster_scratch/bob'),
                       dict(home='/home/another'),dict(lab_group='another-lab'),dict(hosts={'compute':'other'})):
            with self.subTest(change=change),self.assertRaises(ValueError):
                profiles.prepare(dict(request,profile=dict(request['profile'],**change)))
        with self.assertRaises(ValueError):
            profiles.prepare(dict(request,groups=['spoofed']))
        with patch('frce_dashboard.settings.time.monotonic',return_value=profiles.discovery[0]+901):
            with self.assertRaises(ValueError):
                profiles.prepare(request)
        self.assertFalse(profiles.file.exists())

    def test_preferences_persist_and_stale_tab_or_other_writer_cannot_overwrite_them(self):
        profiles,other = self.profiles(),self.profiles()
        original = self.payload(profiles)
        request = deepcopy(original)
        request['preferences'].update(theme='dark',density='compact',accent='teal',scope='personal',gpu='l40s',
                                      range='30d',storage_range='24h',order=list(reversed(PANELS)),
                                      hidden=['jobs','health'],auto_refresh=False)
        profiles.commit(*profiles.prepare(request))
        self.assertEqual(self.profiles().prefs,request['preferences'])
        self.assertNotEqual(profiles.revision,original['revision'])
        for instance in (profiles,other):
            with self.assertRaisesRegex(ValueError,'changed elsewhere'):
                instance.prepare(original)
        for bad in (dict(hidden=PANELS),dict(order=PANELS[:-1]),dict(hidden=['jobs','jobs']),
                    dict(auto_refresh='true'),dict(theme='unknown'),dict(password='secret')):
            with self.subTest(bad=bad),self.assertRaises(ValueError):
                preferences(bad)

    def test_two_services_cannot_both_commit_the_same_revision(self):
        first, second = self.profiles(), self.profiles()
        pending = second.prepare(self.payload(second))
        changes = self.payload(first)
        changes['preferences']['theme'] = 'dark'
        first.commit(*first.prepare(changes))
        with self.assertRaisesRegex(ValueError, 'changed elsewhere'):
            second.commit(*pending)
        self.assertEqual(self.profiles().prefs['theme'], 'dark')

    def test_other_writer_cannot_save_during_schedule_rollback(self):
        profiles = self.profiles()

        def fail(*args):
            other = self.profiles()
            pending = other.prepare(self.payload(other))
            with self.assertRaisesRegex(ValueError, 'saving'):
                other.commit(*pending)
            raise RuntimeError('No scheduler')

        with patch('frce_dashboard.scratch_daily.configure', side_effect=fail):
            with self.assertRaisesRegex(RuntimeError, 'No scheduler'):
                profiles.set_schedule(False)
        self.assertEqual(self.profiles().revision, profiles.revision)

    def test_old_custom_layout_adds_efficiency_once_after_history(self):
        previous=[name for name in reversed(PANELS) if name!='efficiency']
        current=preferences(dict(order=previous,hidden=['planner']))
        self.assertEqual(current['order'][previous.index('history')+1],'efficiency')
        self.assertEqual([name for name in current['order'] if name!='efficiency'],previous)
        self.assertEqual(current['hidden'],['planner'])
        self.assertEqual(preferences(current),current)

    def test_switching_accounts_isolates_history_and_restores_the_previous_profile(self):
        profiles = self.profiles()
        dashboard = self.dashboard(profiles)
        dashboard.set_sampling(True)
        original = dashboard.current
        request = self.payload(profiles)
        request['preferences'].update(theme='dark')
        self.assertFalse(dashboard.save(request)['changed'])
        self.assertIs(dashboard.current,original)
        self.assertEqual(dashboard.snapshot()['preferences']['theme'],'dark')
        changed = self.payload(profiles,'alice')
        self.assertEqual(changed['preferences']['theme'],'system')
        self.assertTrue(dashboard.save(changed)['changed'])
        self.assertNotEqual(dashboard.current.cache_path.parent,original.cache_path.parent)
        self.assertNotEqual(dashboard.current.storage.path,original.storage.path)
        self.assertNotEqual(dashboard.current.storage_id,self.original_id)
        self.assertNotEqual(dashboard.identity['config_id'],original.identity['config_id'])
        self.assertEqual(dashboard.identity['config_id'],configuration_id(profiles.config))
        self.assertFalse(dashboard.snapshot()['sampling']['enabled'])
        self.assertFalse(profiles.schedule_enabled())
        original.folders.close.assert_called_once()
        restored = self.payload(profiles,self.base['account'])
        self.assertEqual(restored['preferences']['theme'],'dark')
        dashboard.save(restored)
        self.assertEqual(dashboard.current.cache_path,self.cache)
        self.assertEqual(dashboard.current.storage.path,original.storage.path)
        self.assertEqual(dashboard.snapshot()['profile_id'],self.original_id)
        self.assertEqual(dashboard.identity['config_id'],original.identity['config_id'])
        self.assertTrue(profiles.schedule_enabled())
        self.sources.return_value.assert_not_called()

    def test_active_scan_protects_lab_switches_but_keeps_running_during_cadence_changes(self):
        profiles = self.profiles()
        dashboard = self.dashboard(profiles)
        dashboard.set_sampling(True)
        original = dashboard.current
        original.folders.running = True
        update = self.payload(profiles)
        update['profile']['beegfs_path']='/mnt/beegfs/other'
        with self.assertRaisesRegex(ValueError,'scan'):
            dashboard.save(update)
        self.assertIs(dashboard.current,original)
        self.assertFalse(profiles.file.exists())
        view = self.payload(profiles)
        view['preferences']['density']='compact'
        dashboard.save(view)
        self.monitors.assert_called_once()
        update = self.payload(profiles)
        update['profile']['cadence']['compute']+=30
        self.assertTrue(dashboard.save(update)['changed'])
        self.assertIs(dashboard.current.folders,original.folders)
        original.folders.close.assert_not_called()
        self.assertTrue(original.retired)
        self.assertEqual(dashboard.current.storage_id,self.original_id)
        self.assertTrue(dashboard.snapshot()['sampling']['enabled'])
        path_change = self.payload(profiles)
        path_change['profile']['beegfs_path']='/mnt/beegfs/another'
        other,_ = profiles.paths(profiles.prepare(path_change)[0])
        self.assertNotEqual(other.parent,self.cache.parent)

    def test_write_failure_does_not_switch_away_from_a_working_dashboard(self):
        profiles = self.profiles()
        dashboard = self.dashboard(profiles)
        original = dashboard.current
        with patch('frce_dashboard.settings.atomic_json',side_effect=OSError('write failed')):
            with self.assertRaises(OSError):
                dashboard.save(self.payload(profiles,'alice'))
        self.assertIs(dashboard.current,original)
        self.assertEqual(profiles.config,self.base)
        original.folders.close.assert_not_called()
        self.assertFalse(profiles.file.exists())

    @patch('frce_dashboard.scratch_daily.configure')
    @patch('frce_dashboard.scratch_daily.installed')
    def test_schedule_requires_supported_installation_and_rolls_back_a_failed_update(self,installed,configure):
        profiles = self.profiles()
        dashboard = self.dashboard(profiles)
        with self.assertRaises(ValueError):
            dashboard.schedule(dict(enabled=False,revision=profiles.revision))
        configure.assert_not_called()
        # Emulate the default installation after constructing the private fixture.
        with patch('frce_dashboard.settings.sys',Mock(platform='darwin')), \
                patch('frce_dashboard.scratch_daily.CONFIG',self.path), \
                patch('frce_dashboard.launch.CACHE_DIR',self.cache.parent):
            installed.return_value = True
            initial = profiles.revision
            self.assertTrue(dashboard.settings_info()['schedule']['enabled'])
            update = dashboard.schedule(dict(enabled=False,revision=initial))
            self.assertFalse(update['schedule']['enabled'])
            configure.assert_called_once_with(False,profiles.config)
            with self.assertRaises(ValueError):
                dashboard.schedule(dict(enabled=True,revision=initial))
            configure.side_effect = RuntimeError('LaunchAgent unavailable')
            with self.assertRaises(ValueError):
                dashboard.schedule(dict(enabled=True,revision=profiles.revision))
            self.assertEqual(profiles.revision,update['revision'])
        self.assertFalse(self.profiles().schedule_enabled())

import contextlib
import io
import json
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from frce_dashboard.collector import load_config
from frce_dashboard.sources import Sources


HEADER = 'name,id,size,hard,files,hard\n'
USERS = HEADER + 'alice,10,100,unlimited,1,unlimited\nservice,11,200,unlimited,2,unlimited\n'
LAB = HEADER + 'team,12,290,unlimited,3,unlimited\n'
MEMBERS = USERS + 'bob,13,9007199254740993,unlimited,4,unlimited\n'
NAMES = ['alice', 'bob', 'carol', 'service']


def batch(csv, when='2026-12-15T12:00:00+00:00'):
    def response(stdout):
        return dict(stdout=stdout, stderr='', exit_code=0, timed_out=False, observed_at=when, duration_ms=300)
    return dict(users_1=response(USERS), users_2=response(USERS), group_1=response(LAB),
                group_2=response(LAB), members_1=response(json.dumps(dict(names=NAMES, csv=csv))))


class MemberQuotaTests(unittest.TestCase):
    def setUp(self):
        config = load_config(Path(__file__).resolve().parents[1] / 'config.json')
        self.config = dict(config, account='alice', service_account='service', lab_group='team')
        self.sources = Sources(self.config)

    def test_remote_probe_targets_only_group_and_configured_users(self):
        argv = dict(self.sources.commands('quotas'))['members_1']
        result = subprocess.CompletedProcess([], 0, stdout=MEMBERS, stderr='')
        members = SimpleNamespace(gr_mem=['bob', 'carol', 'alice'])
        with patch('sys.argv', ['-c', *argv[4:]]), patch('grp.getgrnam', return_value=members) as group, \
                patch('subprocess.run', return_value=result) as run, contextlib.redirect_stdout(io.StringIO()) as output:
            exec(argv[3], {})
        group.assert_called_once_with('team')
        command = run.call_args.args[0]
        self.assertEqual(command[-6:], ['--getquota', '--storagepoolid=1', '--uid', '--list',
                                        'alice,bob,carol,service', '--csv'])
        self.assertLess(run.call_args.kwargs['timeout'], 8)
        self.assertEqual(json.loads(output.getvalue())['names'], NAMES)

    def test_unsafe_or_unbounded_group_never_runs_quota_command(self):
        argv = dict(self.sources.commands('quotas'))['members_1']
        for names in (['-a'], ['bob,admin'], ['user'+str(n) for n in range(65)]):
            with self.subTest(names=names[:1]), patch('sys.argv', ['-c', *argv[4:]]), \
                    patch('grp.getgrnam', return_value=SimpleNamespace(gr_mem=names)), patch('subprocess.run') as run:
                with self.assertRaises((ValueError, SystemExit)):
                    exec(argv[3], {})
                run.assert_not_called()

    @patch('frce_dashboard.sources.collect_ssh')
    def test_reported_subset_preserves_bytes_and_excludes_missing_users(self, ssh):
        ssh.return_value = batch(MEMBERS)
        result = self.sources('quotas')
        self.assertEqual(ssh.call_count, 1)
        self.assertEqual(ssh.call_args.args[0], self.config['hosts']['storage'])
        self.assertEqual(result['collection_state'], 'ok')
        data = result['data']
        members = data['members_1']
        self.assertEqual((members['requested'], members['missing']), (4, 1))
        self.assertEqual({row['name']: row['used_bytes'] for row in members['rows']},
                         {'alice': '100', 'service': '200', 'bob': '9007199254740993'})
        self.assertEqual(data['pools']['1']['lab']['used_bytes'], '290')
        self.assertEqual(data['checks']['members_1']['state'], 'ok')

    @patch('frce_dashboard.sources.collect_ssh')
    def test_invalid_or_failed_response_keeps_cached_members_and_source_date(self, ssh):
        ssh.return_value = batch(MEMBERS)
        previous = self.sources('quotas')
        restored = Sources(self.config)
        restored.seed({'quotas': previous})
        for row in ('other,14', 'bob,14', 'carol,13'):
            with self.subTest(extra=row):
                ssh.return_value = batch(MEMBERS + row + ',1,unlimited,1,unlimited\n', '2026-12-15T12:05:00+00:00')
                result = restored('quotas')
                self.assertEqual(result['collection_state'], 'partial')
                data = result['data']
                self.assertEqual(data['members_1'], previous['data']['members_1'])
                self.assertEqual(data['checks']['members_1']['last_success_at'], '2026-12-15T12:00:00+00:00')
                self.assertEqual(data['checks']['members_1']['state'], 'error')
                self.assertEqual(data['checks']['users_1']['last_success_at'], '2026-12-15T12:05:00+00:00')
        ssh.return_value['members_1'].update(timed_out=True, exit_code=124)
        data = restored('quotas')['data']
        self.assertEqual(data['members_1'], previous['data']['members_1'])
        self.assertTrue(data['checks']['members_1']['timed_out'])

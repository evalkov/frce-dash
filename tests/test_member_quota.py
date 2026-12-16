import contextlib
import io
import json
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from frce_dashboard.collector import load_config
from frce_dashboard.member_quota import member_probe_argv, parse_member_quota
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
        config = load_config(Path(__file__).resolve().parents[1] / 'tests/fixtures/config.json')
        self.config = dict(config, account='alice', service_account='service', lab_group='team')
        self.sources = Sources(self.config)

    def test_remote_probe_targets_only_group_and_configured_users(self):
        argv = dict(self.sources.commands('quotas'))['members_1']
        result = subprocess.CompletedProcess([], 0, stdout=MEMBERS, stderr='')
        members = SimpleNamespace(gr_mem=['bob', 'carol', 'alice'])
        with patch('sys.argv', ['-c', *argv[4:]]), patch('grp.getgrnam', return_value=members) as group, \
                patch('pwd.getpwnam', side_effect=KeyError), \
                patch('subprocess.run', return_value=result) as run, contextlib.redirect_stdout(io.StringIO()) as output:
            exec(argv[3], {})
        group.assert_called_once_with('team')
        command = run.call_args.args[0]
        self.assertEqual(command[-6:], ['--getquota', '--storagepoolid=1', '--uid', '--list',
                                        'alice,bob,carol,service', '--csv'])
        self.assertLess(run.call_args.kwargs['timeout'], 8)
        self.assertEqual(json.loads(output.getvalue())['names'], NAMES)

    def test_pool_two_probe_preserves_directory_uids_even_for_missing_accounts(self):
        argv = member_probe_argv(self.config, ['/usr/bin/beegfs-ctl'], pool=2)
        result = subprocess.CompletedProcess([], 0, stdout=USERS, stderr='')
        def lookup(name):
            return SimpleNamespace(pw_uid={'alice':10, 'carol':14, 'service':11}[name])
        with patch('sys.argv', ['-c', *argv[4:]]), patch('grp.getgrnam', return_value=SimpleNamespace(gr_mem=NAMES)), \
                patch('pwd.getpwnam', side_effect=lookup), patch('subprocess.run', return_value=result) as run, \
                contextlib.redirect_stdout(io.StringIO()) as output:
            exec(argv[3], {})
        self.assertIn('--storagepoolid=2', run.call_args.args[0])
        roster = parse_member_quota(output.getvalue(), self.config)
        self.assertEqual(roster['members'], [dict(name=n,id=i) for n,i in zip(NAMES,[10,None,14,11])])
        self.assertEqual([r['name'] for r in roster['rows']], ['alice','service'])
        self.assertEqual(roster['missing'], 2)
        for pool in (0,3,'2',True):
            with self.subTest(pool=pool), self.assertRaises(ValueError):
                member_probe_argv(self.config, [], pool=pool)

    def test_directory_ids_must_match_reported_users_and_legacy_reports_remain_usable(self):
        legacy = dict(names=NAMES, csv=MEMBERS)
        result = parse_member_quota(json.dumps(legacy),self.config)
        self.assertEqual([r['id'] for r in result['members']], [10,13,None,11])
        for ids in ([10,88,14,11],[10,13,10,11],[10,13,False,11],[10,13,-7,11]):
            with self.subTest(ids=ids), self.assertRaises(ValueError):
                parse_member_quota(json.dumps(dict(legacy,uids=dict(zip(NAMES,ids)))),self.config)

    def former_probe(self, report, pool=1):
        former = [dict(name='retired', id=41, label='Former Member'),
                  dict(name='active', id=None, label='Active Login'),
                  dict(name='unknown', id=None, label='Unknown'),
                  dict(name='renamed', id=43, label='Renamed'),
                  dict(name='reused', id=44, label='Reused'),
                  dict(name='bob', id=13, label='Rejoined'),
                  dict(name='duplicate', id=10, label='Duplicate')]
        config = dict(self.config,former_members=former)
        argv = member_probe_argv(config, ['probe'],pool=pool)
        def by_name(name):
            uid = {'alice':10,'bob':13,'service':11,'active':42,'renamed':98}[name]
            return SimpleNamespace(pw_name=name,pw_uid=uid)
        def by_id(uid):
            return SimpleNamespace(pw_name={42:'active',44:'someone_else'}[uid],pw_uid=uid)
        result = subprocess.CompletedProcess([], 0, stdout=MEMBERS, stderr='')
        optional = subprocess.CompletedProcess([], 0, stdout=report, stderr='') if isinstance(report,str) else report
        with patch('sys.argv', ['-c', *argv[4:]]), patch('grp.getgrnam', return_value=SimpleNamespace(gr_mem=NAMES)), \
                patch('pwd.getpwnam', side_effect=by_name), patch('pwd.getpwuid', side_effect=by_id), \
                patch('subprocess.run', side_effect=[result, optional]) as run, \
                contextlib.redirect_stdout(io.StringIO()) as output:
            exec(argv[3], {})
        current, additional = [call.args[0] for call in run.call_args_list]
        self.assertEqual(current[-2], 'alice,bob,carol,service')
        self.assertIn('--storagepoolid='+str(pool), additional)
        self.assertEqual(set(additional[-2].split(',')), {'41','42'})
        self.assertNotIn('private diagnostic', output.getvalue())
        return parse_member_quota(output.getvalue(),config)

    def test_retired_numeric_quota_and_resolved_login_keep_distinct_account_identities(self):
        for pool in (1,2):
            data = self.former_probe(HEADER+'41,41,990,unlimited,3,unlimited\nactive,42,30,unlimited,1,unlimited\n',pool)
            self.assertEqual([(r['name'],r['id'],r['used_bytes']) for r in data['rows'][-2:]],
                             [('retired',41,'990'),('active',42,'30')])
            self.assertEqual([(r['name'],r['id']) for r in data['members'] if r.get('former')],
                             [('retired',41),('active',42)])
            self.assertEqual(set(data['unavailable_former']),{'unknown','renamed','reused','duplicate'})
            self.assertEqual((data['requested'],data['missing']),(6,1))

    def test_failed_optional_quotas_never_hide_current_members_or_create_zeros(self):
        for response in (subprocess.TimeoutExpired('probe',2),
                         subprocess.CompletedProcess([],1,stdout='',stderr='private diagnostic'),
                         'bad CSV', HEADER, HEADER+'41,42,200,unlimited,1,unlimited\n',
                         HEADER+'stranger,41,10,unlimited,1,unlimited\n'):
            with self.subTest(response=response):
                data = self.former_probe(response)
                self.assertEqual([r['name'] for r in data['rows']], ['alice','service','bob'])
                self.assertTrue({'active','retired'} <= set(data['unavailable_former']))
                self.assertEqual((data['requested'],data['missing']),(6,3))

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

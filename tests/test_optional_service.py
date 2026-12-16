"""A personal account and group are enough to collect a complete lab snapshot."""

from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from frce_dashboard.account_usage import account_usage
from frce_dashboard.beegfs import normalize_quotas
from frce_dashboard.lab_slurm import normalize_lab_history, normalize_lab_queue
from frce_dashboard.member_quota import parse_member_quota
from frce_dashboard.planning import FIELDS, normalize_planning
from frce_dashboard.project_hints import shallow_projects
from frce_dashboard.sources import Sources


CONFIG = dict(account='alice', service_account='', lab_group='team', beegfs_path='/data/team',
              beegfs_config='/etc/beegfs.conf', hosts=dict(compute='compute', storage='storage'))
AT = '2026-12-16T17:00:00+00:00'
HEADER = 'name,id,size,hard,files,hard\n'
OWNER = HEADER + 'alice,1,130,unlimited,2,unlimited\n'
GROUP = HEADER + 'team,2,100,unlimited,2,unlimited\n'


def response(stdout, error=''):
    return dict(stdout=stdout, exit_code=int(bool(error)), stderr=error, timed_out=False,
                observed_at=AT, duration_ms=10)


class OptionalServiceTests(unittest.TestCase):
    def setUp(self):
        self.source = Sources(CONFIG)

    def probe(self, argv, names=(), stdout=''):
        self.assertNotIn('', argv)
        result = SimpleNamespace(returncode=0, stderr='', stdout=stdout)
        with patch('sys.argv', ['-c', *argv[4:]]), patch('grp.getgrnam', return_value=SimpleNamespace(gr_mem=names)), \
                patch('pwd.getpwnam', side_effect=KeyError), patch('subprocess.run', return_value=result) as run, \
                redirect_stdout(StringIO()) as output:
            exec(argv[3], {})
        if run.called:
            run.assert_called_once()
        return run.call_args.args[0] if run.called else None, output.getvalue()

    @patch('frce_dashboard.sources.collect_ssh')
    def test_owner_only_group_never_sends_an_empty_user_filter(self, ssh):
        commands = dict(self.source.commands('compute'))
        self.assertEqual(commands['jobs'], ['squeue', '--json', '--user=alice'])
        self.assertNotIn('cryosparc_jobs', commands)
        cmd, lab = self.probe(commands['lab_jobs'])
        self.assertIsNone(cmd)
        cmd, text = self.probe(dict(self.source.commands('lab_history'))['lab_history'])
        self.assertIsNone(cmd)
        self.assertEqual(normalize_lab_history(text, CONFIG, AT)['accounts'], [])
        node = dict(name='n', state=['IDLE'], cpus=8, alloc_cpus=0, effective_cpus=8,
                    real_memory=1000, alloc_memory=0, tres='cpu=8', tres_used='cpu=0')
        ssh.return_value = dict(nodes=response(json.dumps(dict(nodes=[node]))), jobs=response('{"jobs":[]}'),
                                lab_jobs=response(lab), cluster_users=response('{"rows":[],"other_records":0}'))
        result = self.source('compute')
        self.assertEqual(result['collection_state'], 'ok', result['diagnostics'])
        data = result['data']
        self.assertNotIn('cryosparc_jobs', data['checks'])
        self.assertIsNone(data['cryosparc'])
        self.assertEqual(data['own']['account'], 'alice')
        self.assertEqual([m['name'] for m in data['lab']['members']], ['alice'])
        self.assertEqual(data['lab']['accounts'], [])
        self.assertIn('user=alice', dict(self.source.commands('policy'))['associations'])
        # A previous queue snapshot cannot re-enable a disabled service on restart.
        data['cryosparc'] = dict(account='other', rows=[dict(name='private')])
        data['checks']['cryosparc_jobs'] = data['checks']['jobs']
        restored = Sources(CONFIG)
        restored.seed({'compute': result})
        restarted = restored('compute')['data']
        self.assertIsNone(restarted['cryosparc'])
        self.assertNotIn('cryosparc_jobs', restarted['checks'])

    def test_ordinary_lab_members_keep_jobs_history_and_planning(self):
        names = ['bob', 'alice']
        jobs = json.dumps(dict(jobs=[dict(user_name='bob', job_state='RUNNING', tres_alloc_str='cpu=3')]))
        cmd, text = self.probe(dict(self.source.commands('compute'))['lab_jobs'], names, jobs)
        self.assertEqual(cmd, ['squeue', '--json', '--user=bob'])
        self.assertEqual(normalize_lab_queue(text, CONFIG)['accounts'][0]['cpus'], 3)
        history = '1|73|bob|COMPLETED|1797438990|1797439360|370|3|cpu=3|/home/bob||'
        cmd, text = self.probe(dict(self.source.commands('lab_history'))['lab_history'], names, history)
        self.assertEqual(cmd[cmd.index('-u')+1], 'bob')
        self.assertEqual(normalize_lab_history(text, CONFIG, AT)['accounts'][0]['allocations'], 1)
        row = dict(DBIndex='1', JobIDRaw='73', User='alice', State='COMPLETED', Partition='normal',
                   Start='1797438990', End='1797439360', ElapsedRaw='370', AllocCPUS='4', AllocTRES='cpu=4')
        cmd, text = self.probe(dict(self.source.commands('planning'))['planning'], names,
                               '|'.join(row.get(key,'') for key in FIELDS))
        self.assertEqual(cmd[cmd.index('-u')+1], 'alice,bob')
        self.assertEqual(normalize_planning(text, CONFIG, AT)['buckets'][0]['account'], 'alice')

    def test_disabling_service_does_not_relax_owner_or_roster_validation(self):
        for change in (dict(account=''), dict(service_account='alice'), dict(service_account='bob,carol')):
            for group in ('compute', 'planning', 'lab_history', 'quotas'):
                with self.subTest(change=change, group=group), self.assertRaises(ValueError):
                    Sources(dict(CONFIG, **change)).commands(group)
        for task in (dict(self.source.commands('compute'))['lab_jobs'],
                     dict(self.source.commands('quotas'))['members_1']):
            with self.assertRaises(SystemExit):
                self.probe(task, [''])

    @patch('frce_dashboard.sources.collect_ssh')
    def test_owner_quotas_are_complete_and_survive_a_failed_refresh_after_restart(self, ssh):
        commands = dict(self.source.commands('quotas'))
        for pool in (1, 2):
            self.assertEqual(commands[f'users_{pool}'][-3:], ['--list', 'alice', '--csv'])
            cmd, text = self.probe(commands[f'members_{pool}'], ['bob'], OWNER)
            self.assertEqual(cmd[-3:], ['--list', 'alice,bob', '--csv'])
            roster = parse_member_quota(text, CONFIG)
            self.assertEqual((roster['requested'], roster['missing']), (2, 1))
        reports = dict(users_1=OWNER, users_2=OWNER, group_1=GROUP, group_2=GROUP)
        ssh.return_value = {k: response(v) for k, v in reports.items()}
        first = self.source('quotas')
        self.assertEqual(first['collection_state'], 'ok', first['diagnostics'])
        pools = first['data']['pools']
        self.assertEqual(pools, normalize_quotas(reports, CONFIG)['pools'])
        self.assertEqual(pools['1']['you']['used_bytes'], '130')
        self.assertEqual(pools['2']['lab']['used_bytes'], '100')
        self.assertIsNone(pools['1']['service'])
        with tempfile.TemporaryDirectory() as tmp:
            usage = account_usage(first['data'], Path(tmp)/'latest.json', 'test')
        self.assertEqual((usage['source'], usage['requested'], usage['used_bytes']), ('users_1', 1, '130'))
        restored = Sources(CONFIG)
        restored.seed({'quotas': first})
        ssh.return_value['users_1'] = response('', 'unavailable')
        result = restored('quotas')
        self.assertEqual(result['collection_state'], 'partial')
        self.assertEqual(result['data']['pools'], pools)
        self.assertEqual(result['data']['checks']['users_1']['last_success_at'], AT)

    def test_group_without_special_project_directory_has_no_false_gap(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            (root/'analysis').mkdir()
            sample = shallow_projects(str(root))
        self.assertFalse(sample['partial'])
        self.assertEqual([r['path'] for r in sample['rows']], [str(root/'analysis')])

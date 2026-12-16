import contextlib
from datetime import datetime
import io
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from frce_dashboard.lab_slurm import (
    lab_history_argv, lab_queue_argv, normalize_lab_history, normalize_lab_queue)
from frce_dashboard.usage_history import FIELDS, normalize_history


CONFIG = dict(account='alice', service_account='service', lab_group='team', beegfs_path='/lab')
AT = '2026-12-16T17:00:00+00:00'
MEMBERS = [dict(name=name, id=i, label=name) for i, name in enumerate(['alice', 'bob', 'carol', 'service'], 10)]
FORMER = dict(CONFIG, former_members=[dict(name='past', id=27, label='Former Member'),
                                    dict(name='old', id=28, slurm_account='old'),
                                    dict(name='missing', id=None, label='missing'),
                                    dict(name='bob', id=11, label='Nora Gibes')])


def payload(stdout, members=MEMBERS):
    return json.dumps(dict(members=members, stdout=stdout))


def line(db, name, elapsed=370, work='/home/other', output='', error=''):
    return (f'{db}|56021268|{name}|COMPLETED|1797438990|1797439360|{elapsed}|48|'
            f'cpu=48,gres/gpu:l40s=4,gres/gpu=4|{work}|{output}|{error}')


class LabSlurmTests(unittest.TestCase):
    def probe(self, argv, names=('carol', 'bob', 'alice'), stdout=''):
        def lookup(name):
            if name == 'carol':
                raise KeyError(name)
            return SimpleNamespace(pw_name=name, pw_uid={'alice':10, 'bob':11, 'service':13}[name],
                                   pw_gecos='Gibes, Nora (Institution) [C],Room 003,private@example.org' if name=='bob'
                                   else 'Private <private@example.org>')
        with patch('sys.argv', ['-c', *argv[4:]]), \
                patch('grp.getgrnam', return_value=SimpleNamespace(gr_mem=names)) as group, \
                patch('pwd.getpwnam', side_effect=lookup), patch('subprocess.run') as run, \
                contextlib.redirect_stdout(io.StringIO()) as output:
            run.return_value = SimpleNamespace(returncode=0, stdout=stdout, stderr='')
            exec(argv[3], {})
        group.assert_called_once_with('team')
        if run.called:
            run.assert_called_once()
            self.assertLess(run.call_args.kwargs['timeout'], 8)
        return run.call_args.args[0] if run.called else None, output.getvalue()

    def test_one_bounded_queue_query_and_minimal_roster(self):
        cmd, text = self.probe(lab_queue_argv(CONFIG), stdout='{"jobs":[]}')
        self.assertEqual(cmd, ['squeue', '--json', '--user=bob,carol'])
        self.assertNotIn('private', text)
        self.assertNotIn('Room', text)
        result = normalize_lab_queue(text, CONFIG)
        self.assertEqual(result['members'][1], dict(name='bob', id=11, label='Nora Gibes'))
        self.assertEqual(result['members'][2], dict(name='carol', id=None, label='carol'))
        self.assertEqual([(r['account'],r['id'],r['rows']) for r in result['accounts']],
                         [('bob',11,[]), ('carol',None,[])])

    def test_empty_extra_roster_cannot_query_the_whole_queue(self):
        cmd, text = self.probe(lab_queue_argv(CONFIG), names=[])
        self.assertIsNone(cmd)
        self.assertEqual(normalize_lab_queue(text, CONFIG)['accounts'], [])

    def test_history_uses_personal_window_and_includes_service_only_in_lab_query(self):
        cmd, _ = self.probe(lab_history_argv(CONFIG, datetime.fromisoformat(AT)))
        self.assertEqual(cmd, ['env', 'TZ=UTC', 'SLURM_TIME_FORMAT=%s', 'sacct', '-X', '-n', '-P', '-D',
                               '-u', 'bob,carol,service', '-S', '2026-09-16T04:00:00', '-E', 'now',
                               '-o', FIELDS+',WorkDir,StdOut,StdErr'])

    def test_queue_has_one_group_per_member_and_retains_no_raw_command(self):
        bob = dict(job_id=1, job_state='RUNNING', user_name='bob', user_id=11, command='secret',
                   tres_alloc_str='cpu=8,gres/gpu=2')
        text = payload(json.dumps(dict(jobs=[bob, dict(bob,job_id=2,job_state='PENDING')])))
        result = normalize_lab_queue(text, CONFIG)
        active, empty = result['accounts']
        self.assertEqual((active['gpus'],active['pending_records'],empty['running_records']), (2,1,0))
        self.assertNotIn('secret', repr(result))

    def test_history_matches_native_results_and_limits_service_to_lab_paths(self):
        bob = line(1,'bob')
        rows = [bob, line(2,'carol',elapsed=0), line(3,'service',output='/lab/J123/out.txt'),
                line(4,'service',error='/lab/J8/error.txt'), line(5,'service',work='/lab'),
                line(6,'service',output='/lab-other/output.txt'), line(7,'service',work='/lab/../other')]
        result = normalize_lab_history(payload('\n'.join(rows)), CONFIG, AT)
        self.assertEqual((result['observed_at'],result['excluded_records']), (AT,2))
        person, idle, service = result['accounts']
        self.assertEqual(person, dict(normalize_history(bob.rsplit('|',3)[0], 'bob', AT), id=11, records=1))
        self.assertEqual((idle['allocations'],idle['records']), (0,1))
        self.assertEqual((service['allocations'],service['records']), (3,3))
        self.assertEqual(service['days'][-1]['gpu_seconds'], 370*4*3)
        for private in ('/lab', '/home', '56021268'):
            self.assertNotIn(private, repr(result))

    def test_empty_history_retains_each_member_including_service(self):
        result = normalize_lab_history(payload(''), CONFIG, AT)
        self.assertEqual([(a['account'],a['records']) for a in result['accounts']],
                         [('bob',0), ('carol',0), ('service',0)])

    def test_unsafe_names_and_ambiguous_rosters_fail_closed(self):
        for names in [['--all'], ['bob,other'], ['u'+str(i) for i in range(65)]]:
            with self.assertRaises((ValueError, SystemExit)):
                self.probe(lab_queue_argv(CONFIG), names)
        for members in [MEMBERS[:-1], MEMBERS+[MEMBERS[1]], MEMBERS+[dict(name='other',id=11,label='Other')],
                        MEMBERS+[dict(name='bad',id=5,label='private@example.org')]]:
            with self.assertRaises(ValueError):
                normalize_lab_history(payload('',members), CONFIG, AT)

    def test_mismatched_user_or_uid_and_invalid_output_fail_closed(self):
        for name in ['alice','service','other','bob']:
            with self.assertRaises(ValueError):
                normalize_lab_queue(payload(json.dumps(dict(jobs=[dict(user_name=name,user_id=999)]))), CONFIG)
        for text in [line(1,'alice'), line(2,'other'), 'broken|record', line(3,'bob')+'|extra']:
            with self.assertRaises(ValueError):
                normalize_lab_history(payload(text),CONFIG,AT)

    def test_raw_count_excludes_steps_and_out_of_window_jobs_but_counts_zero_duration(self):
        raw = [line(1,'bob',elapsed=0), line(2,'bob').replace('56021268','56021268.batch'),
               line(3,'bob').replace('1797438990|1797439360', '1000|1370')]
        result = normalize_lab_history(payload('\n'.join(raw)),CONFIG,AT)
        self.assertEqual(result['accounts'][0]['records'], 1)

    def test_storage_roster_never_changes_slurm_requests(self):
        now = datetime.fromisoformat(AT)
        self.assertEqual(lab_queue_argv(FORMER), lab_queue_argv(CONFIG))
        self.assertEqual(lab_history_argv(FORMER, now), lab_history_argv(CONFIG, now))
        self.probe(lab_history_argv(FORMER, now), stdout=line(1, 'bob'))

    def test_legacy_extra_reports_cannot_add_storage_only_members_to_slurm(self):
        old = dict(former_queried=['past'], former_stdout=line(2, 'past', work='/lab') + '|27',
                   retired_queried=['old'], retired_stdout=line(3, 'old', work='/lab') + '|old|28')
        report = json.dumps(dict(members=MEMBERS, stdout=line(1, 'bob'), **old))
        history = normalize_lab_history(report, FORMER, AT)
        self.assertEqual(history, normalize_lab_history(payload(line(1, 'bob')), CONFIG, AT))
        self.assertEqual(set(history), {'members', 'accounts', 'excluded_records', 'observed_at'})
        queue = json.dumps(dict(members=MEMBERS, stdout='{"jobs":[]}', **old))
        self.assertEqual(normalize_lab_queue(queue, FORMER), normalize_lab_queue(payload('{"jobs":[]}'), CONFIG))

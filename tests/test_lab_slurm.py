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

    def test_former_query_is_separate_by_numeric_uid_and_never_hits_live_queue(self):
        self.assertEqual(lab_queue_argv(FORMER), lab_queue_argv(CONFIG))
        config = dict(FORMER, former_members=FORMER['former_members']+[dict(name='deleted',id=28,label='deleted')])
        argv = lab_history_argv(config, datetime.fromisoformat(AT))
        def lookup(name):
            if name == 'past':
                return SimpleNamespace(pw_name='past', pw_uid=27)
            raise KeyError(name)
        with patch('sys.argv', ['-c', *argv[4:]]), \
                patch('grp.getgrnam', return_value=SimpleNamespace(gr_mem=['bob'])), \
                patch('pwd.getpwnam', side_effect=lookup), patch('subprocess.run') as run, \
                contextlib.redirect_stdout(io.StringIO()) as output:
            run.side_effect = [SimpleNamespace(returncode=0, stdout=line(1,'bob'), stderr=''),
                               SimpleNamespace(returncode=1, stdout='', stderr='private error')]
            exec(argv[3], {})
        current, former = [call.args[0] for call in run.call_args_list]
        self.assertEqual(current[current.index('-u')+1], 'bob,service')
        self.assertEqual(former[former.index('-u')+1], '27')
        self.assertEqual(former[-1], FIELDS+',WorkDir,StdOut,StdErr,UID')
        self.assertNotIn('private', output.getvalue())
        report = normalize_lab_history(output.getvalue(), config, AT)
        self.assertEqual(report['accounts'][0]['records'], 1)
        self.assertEqual(set(report['unavailable_former']), {'past','missing','deleted'})

    def test_former_usage_requires_uid_and_lab_folder_and_retains_unresolved_roster(self):
        rows = [line(2,'past',work='/lab/example')+'|27', line(3,'past',work='/lab-other')+'|27',
                line(4,'Unknown',output='/lab/project/job/log')+'|27']
        raw = dict(members=MEMBERS, stdout=line(1,'bob'), former_stdout='\n'.join(rows), former_queried=['past'])
        data = normalize_lab_history(json.dumps(raw), FORMER, AT)
        self.assertEqual(data['unavailable_former'], ['missing'])
        self.assertEqual(data['excluded_former_records'], 1)
        self.assertEqual(data['excluded_records'], 0)
        self.assertEqual([m['name'] for m in data['members'] if m.get('former')], ['past','missing'])
        self.assertEqual([r['account'] for r in data['accounts']], ['bob','carol','service','past'])
        self.assertEqual(data['accounts'][-1]['allocations'], 2)
        self.assertEqual(data['accounts'][-1]['id'], 27)
        self.assertNotIn('/lab', repr(data))

    def test_incorrect_former_uid_or_username_does_not_corrupt_current_results(self):
        for record in [line(2,'past',work='/lab')+'|999', line(2,'unrelated',work='/lab')+'|27']:
            raw = dict(members=MEMBERS, stdout=line(1,'bob'), former_stdout=record, former_queried=['past'])
            data = normalize_lab_history(json.dumps(raw), FORMER, AT)
            self.assertIn('past', data['unavailable_former'])
            self.assertEqual(data['accounts'][0]['allocations'], 1)
            self.assertEqual(len(data['accounts']), 3)

    def test_raw_count_excludes_steps_and_out_of_window_jobs_but_counts_zero_duration(self):
        raw = [line(1,'bob',elapsed=0), line(2,'bob').replace('56021268','56021268.batch'),
               line(3,'bob').replace('1797438990|1797439360', '1000|1370')]
        result = normalize_lab_history(payload('\n'.join(raw)),CONFIG,AT)
        self.assertEqual(result['accounts'][0]['records'], 1)

    def retired_probe(self, prior, stdout='', status=0, by_name=None, by_id=None):
        config = dict(CONFIG, former_members=prior)
        argv = lab_history_argv(config, datetime.fromisoformat(AT))
        with patch('sys.argv', ['-c', *argv[4:]]), \
                patch('grp.getgrnam', return_value=SimpleNamespace(gr_mem=['bob'])), \
                patch('pwd.getpwnam', side_effect=by_name or KeyError), \
                patch('pwd.getpwuid', side_effect=by_id or KeyError), \
                patch('subprocess.run') as run, contextlib.redirect_stdout(io.StringIO()) as output:
            run.side_effect = [SimpleNamespace(returncode=0, stdout=line(1,'bob'), stderr=''),
                               SimpleNamespace(returncode=status, stdout=stdout, stderr='')]
            exec(argv[3], {})
        for call in run.call_args_list:
            self.assertLess(call.kwargs['timeout'], 8)
        return [c.args[0] for c in run.call_args_list], normalize_lab_history(output.getvalue(), config, AT)

    def test_deleted_logins_use_one_explicitly_scoped_slurm_account_query(self):
        former = [dict(name='old', id=42, slurm_account='old'), dict(name='past', id=27, slurm_account='past')]
        rows = [line(2,'Unknown',output='/lab/job/log')+'|past|27',
                line(3,'old',work='/lab-other')+'|old|42']
        commands, report = self.retired_probe(former, '\n'.join(rows))
        current, retired = commands
        self.assertNotIn('-a',current)
        self.assertNotIn('-u',retired)
        offset = retired.index('-a')
        self.assertEqual(retired[offset:offset+3], ['-a','-A','old,past'])
        self.assertEqual(retired[-1], FIELDS+',WorkDir,StdOut,StdErr,Account,UID')
        self.assertEqual(retired[retired.index('-S')+1], current[current.index('-S')+1])
        self.assertEqual(report['unavailable_former'], [])
        self.assertEqual(report['excluded_former_records'], 1)
        self.assertEqual([(a['account'], a['records']) for a in report['accounts'][-2:]],
                         [('old',0), ('past',1)])
        self.assertNotIn('/lab',repr(report))

    def test_deleted_login_empty_success_differs_from_failed_or_mismatched_identity(self):
        former = [dict(name='past', id=27, slurm_account='past')]
        _, empty = self.retired_probe(former)
        self.assertEqual(empty['unavailable_former'], [])
        self.assertEqual(empty['accounts'][-1]['records'], 0)
        for status, suffix in [(1,'|past|27'), (0,'|wrong|27'), (0,'|past|99'), (0,'|27')]:
            with self.subTest(suffix=suffix):
                _, data = self.retired_probe(former, line(2,'past',work='/lab')+suffix, status)
                self.assertEqual(data['unavailable_former'], ['past'])
                self.assertEqual(data['accounts'][0]['records'], 1)

    def test_no_account_query_for_unverified_reassigned_or_ambiguous_identifiers(self):
        former = [dict(name='past',id=27,slurm_account='past')]
        def reassigned(name):
            if name == 'past':
                return SimpleNamespace(pw_name=name,pw_uid=999)
            raise KeyError(name)
        for rows, by_name, by_id in [
            ([dict(name='past', id=27)], None, None),
            ([dict(name='past', id=None, slurm_account='past')], None, None),
            ([dict(name='past', id=27, slurm_account='other')], None, None),
            ([dict(name='bob', id=27, slurm_account='bob')], None, None),
            (former, None, lambda uid: SimpleNamespace(pw_name='other',pw_uid=uid)),
            (former, reassigned, None),
            (former, None, OSError),
        ]:
            with self.subTest(rows=rows, by_name=by_name, by_id=by_id):
                commands, _ = self.retired_probe(rows, by_name=by_name, by_id=by_id)
                self.assertEqual(len(commands), 1)
                self.assertNotIn('-a', commands[0])

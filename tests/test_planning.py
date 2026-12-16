import contextlib
from datetime import datetime, timezone
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from frce_dashboard.collector import load_config
from frce_dashboard.planning import FIELDS, WEEK, normalize_planning, planning_argv
from frce_dashboard.service import Dashboard
from frce_dashboard.sources import Sources


CONFIG = dict(load_config(Path(__file__).parents[1] / 'tests/fixtures/config.json'), account='alice',
              service_account='service', lab_group='team', beegfs_path='/lab',
              former_members=[dict(name='former', id=888)])
MEMBERS = [dict(name=name, id=i, label=name) for i, name in enumerate(['alice', 'bob', 'service'], 1)]
TIME = datetime.now(timezone.utc).replace(microsecond=0)
NOW = int(TIME.timestamp())
AT = TIME.isoformat()


def line(index=1, **kwargs):
    tres = 'cpu=4,mem=1000K,node=1,gres/gpu=1,gres/gpu:l40s=1'
    row = dict(DBIndex=index, JobIDRaw='61234820', User='alice', State='COMPLETED',
               Partition='gpu', Submit=NOW-300, Eligible=NOW-150, Start=NOW-110, End=NOW-10,
               ElapsedRaw=100, AllocCPUS=4, AllocTRES=tres, ReqTRES=tres, TotalCPU='03:20.250',
               NNodes='1', WorkDir='/private/data', StdOut='/private/out', StdErr='/private/error')
    row.update(kwargs)
    return '|'.join(str(row.get(field, '')) for field in FIELDS)


def payload(*lines):
    return json.dumps(dict(members=MEMBERS, stdout='\n'.join(lines)))


def parse(*lines):
    return normalize_planning(payload(*lines), CONFIG, AT)


class PlanningTests(unittest.TestCase):
    def test_one_step_inclusive_query_for_current_roster_with_owner(self):
        argv = planning_argv(CONFIG)
        with patch('sys.argv', ['-c', *argv[4:]]), patch('pwd.getpwnam', side_effect=KeyError), \
                patch('grp.getgrnam', return_value=SimpleNamespace(gr_mem=['bob'])), \
                patch('subprocess.run', return_value=SimpleNamespace(returncode=0, stderr='', stdout='')) as call, \
                contextlib.redirect_stdout(io.StringIO()) as output:
            exec(argv[3], {})
        call.assert_called_once()
        command = call.call_args.args[0]
        self.assertEqual(command[command.index('-u')+1], 'alice,bob,service')
        self.assertEqual(command[command.index('-S')+1], 'now-7days')
        self.assertNotIn('-X', command)
        self.assertIn('--units=K', command)
        self.assertIn('NodeList', command[command.index('-o')+1].split(','))
        self.assertLess(call.call_args.kwargs['timeout'], 8)
        self.assertNotIn('former', output.getvalue())
        self.assertEqual(normalize_planning(output.getvalue(), CONFIG, AT)['buckets'], [])

    def test_repeated_job_ids_and_out_of_order_steps_join_by_attempt(self):
        step = line(User='', JobIDRaw='61234820.batch', MaxRSS='250K', NTasks='1')
        report = parse(step, line(), line(), step, line(2, Eligible=NOW-110),
                       line(1, User='', JobIDRaw='61234820.extern', MaxRSS='9K', NTasks='1'),
                       line(2, User='', JobIDRaw='61234821.batch', MaxRSS='500K', NTasks='1'))
        bucket, = report['buckets']
        self.assertEqual(bucket['waits'], [[0, 1], [40, 1]])
        self.assertEqual(bucket['submission_waits'], [[190, 2]])
        stats = bucket['efficiency']
        self.assertEqual((stats['completed'], stats['cpu_seconds'], stats['cpu_allocated_seconds']), (2,400.5,800))
        self.assertEqual((stats['memory_jobs'],stats['peak_kib']), (1,250))
        for secret in ('61234820', 'private', 'StdOut', 'JobIDRaw', 'TotalCPU', 'former'):
            self.assertNotIn(secret, json.dumps(report))

    def test_separate_start_end_windows_pending_and_missing_eligibility(self):
        result = parse(line(1, Start=NOW-WEEK, Submit=NOW-WEEK-90, Eligible=NOW-WEEK-20),
                       line(2, State='RUNNING', End='Unknown'),
                       line(3, State='PENDING', Start=NOW+3600),
                       line(4, State='CANCELLED by 22', Start=NOW-5, End=NOW-5, AllocTRES='', AllocCPUS=0),
                       line(5, Eligible='Unknown'), line(6, Eligible=NOW-60),
                       line(7, Eligible=NOW-500), line(8, State='FAILED', Eligible=NOW-150),
                       line(9, State='RUNNING', Start=NOW+1, End='Unknown'))
        b, = result['buckets']
        self.assertEqual(b['started'], 5)
        self.assertEqual(b['waits'], [[40,2]])
        self.assertEqual(b['submission_waits'], [[190,2]])
        self.assertEqual(b['efficiency']['completed'], 4)
        self.assertEqual(parse(line(State='PENDING', Start=NOW-10))['buckets'], [])

    def test_scope_and_requested_models_are_distinct_from_allocations(self):
        report = parse(line(1, User='service', StdOut='/lab/project/J1/slurm.log'),
                       line(2, User='service', WorkDir='/lab-neighbour/'),
                       line(3, User='bob', ReqTRES='cpu=4,gres/gpu=1'),
                       line(4, User='alice', ReqTRES='cpu=4,node=1', Partition='norm'),
                       line(5, ReqTRES='cpu=16,gres/gpu:l40s=4,gres/gpu=4'),
                       line(6, ReqTRES=''))
        self.assertEqual({(b['account'],b['model'],b['gpus'],b['started']) for b in report['buckets']},
                         {('service','l40s',1,1),('bob','gpu',1,1),('alice','cpu',0,1),
                          ('alice','l40s',4,1),('alice','unknown',None,1)})
        self.assertNotIn('slurm.log', json.dumps(report))

    def test_malformed_or_conflicting_results_are_rejected(self):
        for rows in [(line(1),line(1,TotalCPU='00:00:00')), (line(User='former'),),
                     (line(),line(User='bob',JobIDRaw='61234820.batch')), ('bad|response',)]:
            with self.assertRaises(ValueError):
                parse(*rows)

    def test_invalid_completion_dates_are_flagged_and_excluded(self):
        data = parse(line(End='Unknown'), line(2, Start='Unknown'), line(3, End=NOW+100),
                     line(4, End=NOW-150), line(5))
        self.assertEqual(data['skipped'], 4)
        self.assertEqual(data['buckets'][0]['efficiency']['completed'], 1)

    def test_balance_groups_completed_gpu_requests_by_host_and_both_resource_shapes(self):
        request = 'cpu=2,mem=512K,node=1,gres/gpu=1,gres/gpu:l40s=1'
        base = dict(NodeList='gpu-a1', ReqTRES=request)
        first = line(1, **base)
        batch = line(1, User='', JobIDRaw='61234820.batch', NTasks='1', MaxRSS='240K', **base)
        second = line(2, ElapsedRaw=90, **base)
        other_host = line(3, NodeList='gpu-a2.lab', ReqTRES=request)
        other_request = line(4, NodeList='gpu-a1', ReqTRES=request.replace('512K', '1000K'))
        other_allocation = line(5, **base, AllocCPUS=8, AllocTRES='cpu=8,mem=2000K,gres/gpu=2,node=1')
        result = parse(first, first, batch, second, other_host, other_request, other_allocation)
        bucket, = result['buckets']
        self.assertEqual(bucket['gpus'], 1)
        profiles = bucket['balance']
        self.assertEqual(len(profiles), 4)
        self.assertEqual(sum(p['jobs'] for p in profiles), bucket['efficiency']['completed'])
        pair, = [p for p in profiles if p['jobs']==2]
        self.assertEqual(pair, dict(node='gpu-a1', cpus=2, memory_bytes=str(512*1024),
            allocated_cpus=4, allocated_gpus=1, allocated_memory_bytes=str(1000*1024),
            jobs=2, elapsed_seconds=190, max_peak_kib=240, efficiency=dict(completed=2, cpu_jobs=2, cpu_seconds=400.5,
                cpu_allocated_seconds=760, memory_jobs=1, peak_kib=240, memory_allocated_kib=1000,
                gpu_jobs=2, gpu_telemetry_jobs=0, gpu_seconds=190)))
        for secret in ('61234820', 'private', 'JobIDRaw', 'DBIndex', 'NodeList', str(NOW-110)):
            self.assertNotIn(secret, json.dumps(profiles))

    def test_profile_peak_uses_only_single_task_batch_peaks_with_a_matching_allocation(self):
        records = []
        for index, peak in enumerate((250, 600, 100, 900), 1):
            records.extend([line(index, NodeList='gpu1'),
                            line(index, JobIDRaw='61234820.batch', User='', NTasks='1', MaxRSS=f'{peak}K')])
        records.append(line(4, JobIDRaw='61234820.0', User=''))
        records.append(line(5, NodeList='gpu2', MaxRSS='999K'))
        profiles = {p['node']:p for p in parse(*records)['buckets'][0]['balance']}
        self.assertEqual(profiles['gpu1']['efficiency']['peak_kib'], 950)
        self.assertEqual(profiles['gpu1']['max_peak_kib'], 600)
        self.assertIsNone(profiles['gpu2']['max_peak_kib'])

    def test_balance_excludes_ambiguous_shapes_without_discarding_other_metrics(self):
        cases = [dict(NodeList=s) for s in ('', 'Unknown', 'gpu-a,gpu-b', 'gpu[1-2]', '/private/path',
                                             'gpu a', 'gpu..1', '12345', 'n'*254)]
        cases += [dict(NNodes='2'), dict(ElapsedRaw='Unknown'), dict(ElapsedRaw='101'), dict(AllocCPUS=8),
                  dict(ReqTRES='mem=1000K,gres/gpu=1'), dict(ReqTRES='cpu=2,gres/gpu=1'),
                  dict(ReqTRES='cpu=2,mem=1000K,gres/gpu=1,node=2'),
                  dict(ReqTRES='cpu=2,mem=0K,gres/gpu=1'), dict(ReqTRES='cpu=2,mem=1000,gres/gpu=1'),
                  dict(AllocTRES='cpu=4,mem=1000K,node=1'), dict(AllocTRES='cpu=4,mem=1G,gres/gpu=1'),
                  dict(AllocTRES='cpu=4,mem=1000K,node=2,gres/gpu=1')]
        for changes in cases:
            with self.subTest(changes=changes):
                group, = parse(line(**dict({'NodeList':'gpu1'}, **changes)))['buckets']
                self.assertEqual(group['balance'], [])
                self.assertEqual(group['efficiency']['completed'], 1)

    def test_balance_scope_matches_completed_end_window_and_verified_cryo_jobs(self):
        options = dict(User='service', NodeList='gpu1', StdOut='/lab/project/J7/log')
        result = parse(line(1, **options, Start=NOW-WEEK-1), line(2, User='service', NodeList='gpu1'),
                       line(3, **options, State='RUNNING', End='Unknown'),
                       line(4, **options, State='FAILED'), line(5, **options, ReqTRES='cpu=4,mem=1000K'),
                       line(6, **options, Start=NOW-WEEK-100, End=NOW-WEEK))
        self.assertEqual([(b['gpus'], sum(p['jobs'] for p in b['balance'])) for b in result['buckets']],
                         [(1, 1), (0, 0)])
        self.assertNotIn('project', json.dumps(result))

    @patch('frce_dashboard.sources.collect_ssh')
    def test_separate_cache_cooldown_and_sanitized_failure(self, ssh):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'state.json'
            clock = [0]
            sources = Sources(CONFIG)
            def dashboard():
                d = Dashboard(CONFIG, path, sources, clock=lambda:clock[0])
                self.addCleanup(d.close)
                return d
            good = dict(stdout=payload(line()),exit_code=0,stderr='',timed_out=False,
                        observed_at=AT,duration_ms=22)
            ssh.side_effect = [dict(planning=good), dict(efficiency_history=good)]
            first = dashboard()
            self.assertEqual(first.refresh(groups=['planning']), ['planning'])
            first.wait()
            self.assertEqual(ssh.call_args_list[0].args[0], CONFIG['hosts']['compute'])
            self.assertEqual(ssh.call_args_list[0].args[1][0]['argv'], planning_argv(CONFIG))
            section = first.snapshot()['sections']['planning']
            self.assertEqual(section['last_success_at'], AT)
            self.assertEqual(section['cadence_seconds'], 3600)
            self.assertNotIn('planning', sources.readings)
            self.assertNotIn('private', path.read_text())
            restored = dashboard()
            self.assertEqual(restored.snapshot()['sections']['planning'], section)
            self.assertEqual(restored.refresh(True,['planning']), [])
            clock[0] += 301
            self.assertEqual(restored.refresh(False,['planning']), [])
            ssh.side_effect = [dict(planning=dict(good,stderr='secret diagnostic'))]
            self.assertEqual(restored.refresh(True,['planning']), ['planning'])
            restored.wait()
            after = restored.snapshot()['sections']['planning']
            self.assertEqual(after['collection_state'], 'error')
            self.assertEqual(after['data'], section['data'])
            self.assertEqual(after['last_success_at'], AT)
            self.assertNotIn('secret', path.read_text())

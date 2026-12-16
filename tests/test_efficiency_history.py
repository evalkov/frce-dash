from datetime import datetime
import json
import unittest

from frce_dashboard.efficiency_history import daily_results
from frce_dashboard.planning import FIELDS, normalize_planning


CONFIG = dict(account='alice', lab_group='team', service_account='svc', beegfs_path='/lab',
              former_members=[dict(name='former', id=31)])
MEMBERS = [dict(name=name, id=i, label=name) for i, name in enumerate(('alice', 'bob', 'svc'), 1)]
AT = '2026-03-11T12:00:00Z'
MIDNIGHT = int(datetime.fromisoformat('2026-03-08T05:00:00+00:00').timestamp())
NEXT = MIDNIGHT + 23*3600  # Spring transition in New York.
TRES = 'cpu=8,mem=4096K,node=1,gres/gpu=2,gres/gpu:l40s=2'


def line(db=1, finish=MIDNIGHT, **overrides):
    row = dict(DBIndex=db, JobIDRaw='61234999', User='alice', State='COMPLETED', Partition='gpu',
               Start=finish-100, End=finish, ElapsedRaw=100, AllocCPUS=8, TotalCPU='01:20.000',
               AllocTRES=TRES, ReqTRES=TRES, NNodes=1, NodeList='gpu-a',
               WorkDir='/private/analysis', StdOut='/private/out', StdErr='/private/err')
    row.update(overrides)
    return '|'.join(str(row.get(key, '')) for key in FIELDS)


def payload(*rows, members=MEMBERS):
    return json.dumps(dict(members=members, stdout='\n'.join(rows)))


def daily(*rows):
    return daily_results(payload(*rows), CONFIG, AT, MIDNIGHT-1, NEXT)


class DailyEfficiencyTests(unittest.TestCase):
    def test_eastern_finish_date_and_edges_preserve_whole_attempts(self):
        result = daily(line(4, NEXT+1), line(3, NEXT), line(2, NEXT-1), line(1), line(1), line(5, MIDNIGHT-1))
        self.assertEqual(result['members'], MEMBERS)
        self.assertEqual(result['skipped'], 0)
        first, second = result['buckets']
        self.assertEqual([first['date'], second['date']], ['2026-03-08', '2026-03-09'])
        self.assertEqual(first['efficiency']['completed'], 2)
        self.assertEqual(second['efficiency']['cpu_allocated_seconds'], 800)
        self.assertEqual(second['efficiency']['gpu_seconds'], 200)
        self.assertEqual(daily(line(1, MIDNIGHT-1), line(2, NEXT+1))['buckets'], [])

    def test_daily_metrics_match_planning_and_do_not_turn_gpu_counters_into_percentages(self):
        batch = dict(JobIDRaw='61234999.batch', User='', NTasks='1', MaxRSS='512K')
        rows = [line(**batch), line(2, **dict(batch, MaxRSS='1024K')), line(TRESUsageInAve='gres/gpuutil=72'),
                line(2), line(2), line(**batch)]
        group, = daily(*rows)['buckets']
        planned, = normalize_planning(payload(*rows), CONFIG, AT)['buckets']
        for key in ('account', 'partition', 'model', 'gpus', 'efficiency', 'balance'):
            self.assertEqual(group[key], planned[key])
        self.assertEqual(group['efficiency']['gpu_telemetry_jobs'], 1)
        self.assertEqual(group['balance'][0]['max_peak_kib'], 1024)
        for term in ('private', '61234999', str(MIDNIGHT), 'waits', 'started', 'gpuutil', 'gpu_percent'):
            self.assertNotIn(term, json.dumps(group))

    def test_cpu_review_rounds_up_per_job_and_ignores_unmeasurable_values(self):
        # The first job keeps one core. One microsecond more rounds the second up to two.
        bucket, = daily(line(), line(2, TotalCPU='01:20.000001'), line(3, TotalCPU='13:19'),
                        line(4, TotalCPU='00:00:00'), line(5, ElapsedRaw=101),
                        line(6, AllocCPUS=16), line(7, TotalCPU='18:00'))['buckets']
        self.assertEqual(bucket['efficiency']['completed'], 7)
        self.assertEqual(bucket['efficiency']['cpu_jobs'], 3)
        self.assertEqual(bucket['cpu_review_seconds'], (7+6)*100)
        one, = daily(line(AllocCPUS=1, AllocTRES='cpu=1', ReqTRES='cpu=1', TotalCPU='00:00.001'))['buckets']
        self.assertEqual(one['cpu_review_seconds'], 0)

    def test_failures_include_unstarted_attempts_without_contributing_efficiency(self):
        states = ['OOM', 'OUT_OF_MEMORY', 'TIMEOUT', 'NODE_FAIL', 'BOOT_FAIL', 'LAUNCH_FAILED', 'DEADLINE',
                  'FAILED', 'CANCELLED by 12', 'PENDING', 'RUNNING', 'SUSPENDED', 'REQUEUED', 'PREEMPTED']
        rows = [line(i, State=state, Start='Unknown', ElapsedRaw=0) for i, state in enumerate(states, 1)]
        result = daily(*rows, rows[0], line(1, User='', JobIDRaw='61234999.batch', State='OOM'))
        group, = result['buckets']
        self.assertEqual(result['skipped'], 0)
        self.assertEqual((group['failed'], group['oom'], group['timeouts']), (8, 2, 1))
        self.assertEqual(group['efficiency']['completed'], 0)
        self.assertEqual((group['balance'], group['cpu_review_seconds']), ([], 0))

    def test_scope_service_evidence_and_requested_shapes(self):
        result = daily(line(), line(2, Partition='other'), line(3, ReqTRES='cpu=1'),
                       line(4, ReqTRES='cpu=8,gres/gpu=1'), line(5, ReqTRES='cpu=8,gres/gpu=2'),
                       line(6, User='bob'), line(7, User='svc', StdErr='/lab/project/log'),
                       line(8, User='svc', State='TIMEOUT', WorkDir='/lab'),
                       line(9, User='svc', StdOut='/lab-neighbor/log'),
                       line(10, User='svc', WorkDir='/lab/../project', State='FAILED'))
        keys = {(b['account'], b['partition'], b['model'], b['gpus']) for b in result['buckets']}
        self.assertEqual(keys, {('alice','gpu','l40s',2), ('alice','other','l40s',2), ('alice','gpu','cpu',0),
                                ('alice','gpu','gpu',1), ('alice','gpu','gpu',2), ('bob','gpu','l40s',2),
                                ('svc','gpu','l40s',2)})
        service, = [b for b in result['buckets'] if b['account']=='svc']
        self.assertEqual((service['failed'], service['timeouts'], service['efficiency']['completed']), (1,1,1))
        self.assertNotIn('/lab', json.dumps(result))
        self.assertNotIn('former', json.dumps(result))
        ordinary = daily_results(payload(line(), members=MEMBERS[:1]), dict(CONFIG, service_account=''),
                                 AT, MIDNIGHT-1, NEXT)
        self.assertEqual(ordinary['buckets'][0]['account'], 'alice')

    def test_unusable_completion_evidence_is_partial_and_bad_joins_fail_closed(self):
        result = daily(line(), line(2, Start='Unknown'), line(3, End='Unknown'), line(4, Start=MIDNIGHT+1),
                       line(5, State='TIMEOUT', End='Unknown'), line(6, State=''), line(7, State='UNKNOWN'),
                       line(8, State=' COMPLETED'))
        self.assertEqual(result['skipped'], 7)
        self.assertEqual(result['buckets'][0]['efficiency']['completed'], 1)
        future = daily_results(payload(line(1, NEXT)), CONFIG, '2026-03-08T06:00:00Z', MIDNIGHT, NEXT)
        self.assertEqual((future['skipped'], future['buckets']), (1, []))
        for rows in ([line(), line(TotalCPU='03:00')], [line(User='former')], ['malformed'],
                     [line(), line(JobIDRaw='61234999.batch', User='bob')]):
            with self.assertRaises(ValueError):
                daily(*rows)
        for stamp, start, end in [(AT, NEXT, MIDNIGHT), ('2026-03-09', MIDNIGHT, NEXT), (AT, False, NEXT)]:
            with self.assertRaises(ValueError):
                daily_results(payload(), CONFIG, stamp, start, end)

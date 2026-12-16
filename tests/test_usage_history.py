from datetime import datetime
import unittest

from frce_dashboard import usage_history
from frce_dashboard.usage_history import history_argv


ACCOUNT = 'alice'
OBSERVED = '2026-12-16T16:00:00+00:00'


class HistoryQueryTests(unittest.TestCase):
    def test_query_targets_only_personal_allocations_from_eastern_midnight(self):
        self.assertEqual(history_argv(ACCOUNT, datetime.fromisoformat(OBSERVED)), [
            'env', 'TZ=UTC', 'SLURM_TIME_FORMAT=%s', 'sacct', '-X', '-n', '-P', '-D', '-u', ACCOUNT,
            '-S', '2026-09-16T04:00:00', '-E', 'now', '-o',
            'DBIndex,JobIDRaw,User,State,Start,End,ElapsedRaw,AllocCPUS,AllocTRES'])

    def test_query_uses_eastern_date_and_clamps_month_end_across_leap_years(self):
        for at, expected in [('2024-06-01T02:00:00+00:00', '2024-02-29T05:00:00'),
                             ('2026-05-31T18:00:00+00:00', '2026-02-28T05:00:00'),
                             ('2026-01-01T05:00:00+00:00', '2025-10-01T04:00:00')]:
            with self.subTest(at=at):
                argv = history_argv(ACCOUNT, datetime.fromisoformat(at))
                self.assertEqual(argv[argv.index('-S')+1], expected)

    def test_query_rejects_ambiguous_dates_and_account_lists_or_options(self):
        with self.assertRaises(ValueError):
            history_argv(ACCOUNT, datetime(2026, 12, 16))
        for account in ['', 'me,other', '--allusers', 'me name']:
            with self.subTest(account=account), self.assertRaises(ValueError):
                history_argv(account)


def epoch(when):
    return int(datetime.fromisoformat(when+'+00:00').timestamp())


def record(db=1, job='22', user=ACCOUNT, state='COMPLETED', start='2026-12-15T13:00',
           end='2026-12-15T14:00', elapsed=3600, cpus=2, tres='cpu=2,gres/gpu=1'):
    return '|'.join(map(str, (db, job, user, state, epoch(start) if start else 'Unknown',
                              epoch(end) if end else 'Unknown', elapsed, cpus, tres)))


def history(*records, at=OBSERVED):
    return usage_history.normalize_history('\n'.join(records), ACCOUNT, at)


class HistoryTests(unittest.TestCase):
    def test_real_format_counts_each_device_once_and_keeps_only_daily_totals(self):
        line = ('12345678901234567890|12345789|alice|COMPLETED|1797436800|1797437170|370|48|'
                'cpu=48,gres/gpu:l40s=4,gres/gpu=4,mem=480G,node=1')
        observed = '2026-12-16T17:00:00+00:00'
        result = history(line, line, at=observed)
        self.assertEqual((result['account'], result['timezone'], result['observed_at']),
                         (ACCOUNT, 'America/New_York', observed))
        self.assertEqual((result['start'], result['end']), ('2026-09-16', '2026-12-16'))
        self.assertEqual(len(result['days']), 92)
        self.assertEqual((result['allocations'], result['skipped'], result['estimated']), (1, 0, 0))
        day, = [d for d in result['days'] if d['gpu_seconds']]
        self.assertEqual(day, dict(date=result['first_record_date'], cpu_seconds=48*370,
                                   gpu_seconds=4*370, models={'l40s': 4*370}, failures={}))
        self.assertNotIn('12345789', repr(result))
        self.assertNotIn('12345678901234567890', repr(result))

    def test_requeues_failed_and_cancelled_allocations_count_but_steps_and_unstarted_jobs_do_not(self):
        result = history(record(1, state='REQUEUED'), record(2, state='FAILED', tres='cpu=2,node=1'),
                         record(3, state='CANCELLED by 123', tres='cpu=2,gres/gpu:a100=2'),
                         record(4, job='22.batch'), record(5, job='22.0'), record(6, state='PENDING'),
                         record(7, user='service'), record(8, state='CANCELLED', start=None,
                                                           end=None, elapsed=0, cpus=0, tres=''))
        self.assertEqual((result['allocations'], result['skipped']), (3, 0))
        self.assertEqual(result['days'][-2], dict(date='2026-12-15', cpu_seconds=21600,
                         gpu_seconds=10800, models={'gpu': 3600, 'a100': 7200}, failures={'FAILED': 1}))

    def test_clips_both_window_edges_and_running_jobs_use_reported_elapsed(self):
        result = history(record(1, start='2026-09-16T03:00', end='2026-09-16T05:00', elapsed=7200),
                         record(2, start='2026-09-16T03:00', end='2026-09-16T04:00'),
                         record(3, state='RUNNING', start='2026-12-16T04:30', end=None, elapsed=5400),
                         record(4, state='RUNNING', start='2026-12-16T15:30', end=None, elapsed=7200))
        self.assertEqual(result['first_record_date'], '2026-09-16')
        self.assertEqual(result['allocations'], 3)
        self.assertEqual(result['days'][0]['gpu_seconds'], 3600)
        self.assertEqual(result['days'][-2]['gpu_seconds'], 1800)
        self.assertEqual(result['days'][-1]['gpu_seconds'], 5400)

    def test_local_calendar_days_accommodate_both_dst_transitions(self):
        for start, end, at, hours in [
            ('2026-03-08T05:00', '2026-03-09T04:00', '2026-03-10T12:00:00Z', 23),
            ('2026-11-01T04:00', '2026-11-02T05:00', OBSERVED, 25),
        ]:
            with self.subTest(start=start):
                data = history(record(start=start, end=end, elapsed=hours*3600, tres='cpu=2'), at=at)
                day, = [d for d in data['days'] if d['cpu_seconds']]
                self.assertEqual(day, dict(date=start[:10], cpu_seconds=hours*7200, gpu_seconds=0, models={}, failures={}))
                self.assertEqual(data['estimated'], 0)

    def test_proration_of_suspended_work_keeps_exact_elapsed_across_midnight(self):
        data = history(record(start='2026-12-16T04:00', end='2026-12-16T06:00', elapsed=3001,
                              tres='cpu=2,gres/gpu=3,gres/gpu:l40s=1,gres/gpu:h200=2'))
        self.assertEqual(data['estimated'], 1)
        self.assertEqual(sorted(d['cpu_seconds'] for d in data['days'][-2:]), [3000, 3002])
        self.assertEqual(sum(d['gpu_seconds'] for d in data['days']), 3*3001)
        self.assertEqual(sum(d['models'].get('h200', 0) for d in data['days']), 2*3001)

    def test_running_elapsed_precedes_scheduled_end_and_open_suspensions_are_estimated(self):
        data = history(record(1, state='RUNNING', start='2026-12-16T15:00',
                              end='2026-12-18T15:00', elapsed=3540),
                       record(2, state='SUSPENDED', start='2026-12-16T15:00', end=None, elapsed=600))
        self.assertEqual(data['days'][-1]['gpu_seconds'], 4140)
        self.assertEqual(data['estimated'], 1)

    def test_bad_resources_and_uncertain_ends_are_disclosed(self):
        data = history(record(1), record(2, tres=''), record(3, cpus='bad'),
                       record(4, tres='cpu=2,gres/gpu=-2'), record(5, end=None),
                       record(6, tres='cpu=2,gres/gpu=4,gres/gpu:l40s=2'),
                       record(7, tres='cpu=7'), record(8, elapsed=99999))
        self.assertEqual((data['allocations'], data['skipped']), (1, 7))
        self.assertEqual(sum(d['gpu_seconds'] for d in data['days']), 3600)

    def test_no_usage_still_returns_a_date_ordered_grid(self):
        data = history()
        self.assertEqual((data['allocations'], data['skipped'], data['first_record_date']), (0, 0, None))
        self.assertEqual(data['days'][0], dict(date=data['start'], gpu_seconds=0, cpu_seconds=0, models={}, failures={}))
        self.assertEqual(data['days'][-1]['date'], data['end'])

    def test_invalid_source_or_conflicting_duplicate_rejects_whole_response(self):
        for lines in [('bad response',), (record(), 'partial|row'), (record(db='oops'),),
                      (record(job='not-a-job-id'),), (record(), record(job='23')), (record(tres=''),)]:
            with self.subTest(lines=lines), self.assertRaises(ValueError):
                history(*lines)
        with self.assertRaises(ValueError):
            history(record(), at='2026-12-16T16:00:00')

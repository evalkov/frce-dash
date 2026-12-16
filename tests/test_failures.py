from datetime import datetime
import json
import unittest

from frce_dashboard.lab_slurm import normalize_lab_history
from frce_dashboard.usage_history import normalize_history


# The seven-day window crosses the Eastern fall-back transition.
AT = '2026-11-03T12:00:00Z'
UNTIL = int(datetime.fromisoformat(AT).timestamp())
DAY = 86400


def record(index, state='FAILED', ago=60, elapsed=60, account='alice', job='87654321', started=True):
    end = UNTIL - ago if ago is not None else 'Unknown'
    start = (UNTIL - (ago or 0) - elapsed) if started else 'Unknown'
    return f'{index}|{job}|{account}|{state}|{start}|{end}|{elapsed}|2|cpu=2'


def history(*lines):
    return normalize_history('\n'.join(lines), 'alice', AT)


class FailureTests(unittest.TestCase):
    def test_rolling_windows_use_the_end_of_each_distinct_attempt(self):
        first = record(1, 'OUT_OF_MEMORY', DAY - 1, elapsed=3600)
        report = history(first, first, record(2, 'FAILED', DAY), record(3, 'TIMEOUT', 7*DAY - 1),
                         record(4, 'NODE_FAIL', 7*DAY), record(5, 'NODE_FAIL', 0),
                         record(6, 'FAILED', -1))
        self.assertEqual(report['failures']['24h'], {'OUT_OF_MEMORY':1, 'NODE_FAIL':1})
        self.assertEqual(report['failures']['7d'], {'OUT_OF_MEMORY':1, 'NODE_FAIL':1, 'FAILED':1, 'TIMEOUT':1})
        self.assertEqual(report['failures']['recent'], [[UNTIL-DAY+1, 1], [UNTIL, 1]])
        self.assertNotIn('87654321', json.dumps(report))
        with self.assertRaises(ValueError):
            history(first, record(1, 'TIMEOUT'))

    def test_zero_duration_failures_are_independent_of_allocation_seconds(self):
        report = history(record(1, 'BOOT_FAIL', elapsed=0, started=False), record(2, 'FAILED', elapsed=0),
                         record(3, 'DEADLINE', elapsed=0, started=False), record(4, 'TIMEOUT', ago=None, elapsed=0))
        self.assertEqual(report['failures']['24h'], {'BOOT_FAIL':1, 'FAILED':1, 'DEADLINE':1})
        self.assertEqual(report['failures']['undated'], 1)
        self.assertEqual(report['failures']['recent'], [[UNTIL-60, 3]])
        self.assertEqual(report['days'][-1]['failures'], report['failures']['24h'])
        self.assertEqual(report['allocations'], 0)
        self.assertEqual(sum(d['cpu_seconds'] for d in report['days']), 0)

    def test_success_cancellations_requeues_live_jobs_steps_and_other_users_are_not_failures(self):
        states = ['COMPLETED', 'CANCELLED by 999', 'PENDING', 'RUNNING', 'REQUEUED', 'SUSPENDED', 'PREEMPTED']
        report = history(*(record(i+1, state) for i, state in enumerate(states)),
                         record(20, job='123.batch'), record(21, account='bob'))
        self.assertEqual(report['failures'], {'24h':{}, '7d':{}, 'undated':0, 'recent':[]})
        self.assertEqual(history()['failures'], report['failures'])
        self.assertTrue(all(day['failures'] == {} for day in report['days']))
        self.assertGreater(report['allocations'], 0)

    def test_calendar_bounds_use_eastern_end_date_even_if_resource_use_was_on_previous_day(self):
        first = int(datetime.fromisoformat('2026-08-03T04:00:00Z').timestamp())
        midnight = int(datetime.fromisoformat('2026-11-03T05:00:00Z').timestamp())
        report = history(record(1, ago=UNTIL-first+1), record(2, 'BOOT_FAIL', ago=UNTIL-first),
                         record(3, 'OOM', ago=UNTIL-midnight), record(4, 'TIMEOUT', ago=UNTIL-midnight+1),
                         record(5, 'FAILED', ago=-1))
        self.assertEqual({day['date']:day['failures'] for day in report['days'] if day['failures']}, {
            '2026-08-03':{'BOOT_FAIL':1}, '2026-11-02':{'TIMEOUT':1}, '2026-11-03':{'OUT_OF_MEMORY':1}})
        self.assertEqual(report['failures']['recent'], [[midnight-1, 1], [midnight, 1]])
        self.assertEqual(report['days'][0]['cpu_seconds'], 0)

    def test_repeated_eastern_hour_keeps_both_real_seconds_and_combines_same_second_attempts(self):
        early = int(datetime.fromisoformat('2026-11-01T05:30:00Z').timestamp())
        late = early + 3600
        first = record(7, 'FAILED', ago=UNTIL-early)
        lines = [record(9, 'FAILED', ago=UNTIL-late), first, first, record(8, 'TIMEOUT', ago=UNTIL-early)]
        report = normalize_history('\n'.join(lines), 'alice', '2026-11-01T07:00:00Z')
        self.assertEqual(report['days'][-1]['failures'], {'FAILED':2, 'TIMEOUT':1})
        self.assertEqual(report['failures']['recent'], [[early, 2], [late, 1]])
        self.assertEqual(sum(n for _, n in report['failures']['recent']), sum(report['failures']['24h'].values()))

    def test_invalid_or_reversed_timestamps_never_create_recent_or_daily_failures(self):
        lines = []
        for index, end in enumerate(['Unknown','', '0', '4294967295', 'bad', str(UNTIL-61)], 1):
            fields = record(index, elapsed=0).split('|')
            fields[5] = end
            lines.append('|'.join(fields))
        report = history(*lines)
        self.assertEqual(report['failures'], {'24h':{}, '7d':{}, 'undated':len(lines), 'recent':[]})
        self.assertTrue(all(day['failures'] == {} for day in report['days']))

    def test_lab_uses_current_accounts_and_only_attributable_service_failures(self):
        config = dict(account='alice', service_account='svc', lab_group='team', beegfs_path='/lab',
                      former_members=[dict(name='past', id=9)])
        roster = [dict(name=name, label=name, id=i) for i, name in enumerate(['alice','bob','svc'], 1)]
        lines = [record(1, account='bob') + '|/home/bob||',
                 record(2, 'NODE_FAIL', account='svc') + '|/home/svc|/lab/private/job.log|',
                 record(3, account='svc') + '|/lab-other/private||']
        raw = json.dumps(dict(members=roster, stdout='\n'.join(lines)))
        result = normalize_lab_history(raw, config, AT)
        self.assertEqual({a['account']:a['failures']['24h'] for a in result['accounts']},
                         {'bob':{'FAILED':1}, 'svc':{'NODE_FAIL':1}})
        self.assertEqual([a['failures']['recent'] for a in result['accounts']], [[[UNTIL-60, 1]], [[UNTIL-60, 1]]])
        self.assertEqual(result['accounts'][-1]['days'][-1]['failures'], {'NODE_FAIL':1})
        self.assertEqual(result['excluded_records'], 1)
        for value in ('87654321', 'private', 'past'):
            self.assertNotIn(value, json.dumps(result))

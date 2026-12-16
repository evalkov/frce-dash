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
        self.assertNotIn('87654321', json.dumps(report))
        with self.assertRaises(ValueError):
            history(first, record(1, 'TIMEOUT'))

    def test_zero_duration_failures_are_independent_of_allocation_seconds(self):
        report = history(record(1, 'BOOT_FAIL', elapsed=0, started=False), record(2, 'FAILED', elapsed=0),
                         record(3, 'DEADLINE', elapsed=0, started=False), record(4, 'TIMEOUT', ago=None, elapsed=0))
        self.assertEqual(report['failures']['24h'], {'BOOT_FAIL':1, 'FAILED':1, 'DEADLINE':1})
        self.assertEqual(report['failures']['undated'], 1)
        self.assertEqual(report['allocations'], 0)
        self.assertEqual(sum(d['cpu_seconds'] for d in report['days']), 0)

    def test_success_cancellations_requeues_live_jobs_steps_and_other_users_are_not_failures(self):
        states = ['COMPLETED', 'CANCELLED by 999', 'PENDING', 'RUNNING', 'REQUEUED', 'SUSPENDED', 'PREEMPTED']
        report = history(*(record(i+1, state) for i, state in enumerate(states)),
                         record(20, job='123.batch'), record(21, account='bob'))
        self.assertEqual(report['failures'], {'24h':{}, '7d':{}, 'undated':0})
        self.assertEqual(history()['failures'], report['failures'])
        self.assertGreater(report['allocations'], 0)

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
        self.assertEqual(result['excluded_records'], 1)
        for value in ('87654321', 'private', 'past'):
            self.assertNotIn(value, json.dumps(result))

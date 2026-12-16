from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import unittest

from frce_dashboard.collector import load_config
from frce_dashboard.service import Dashboard


START = datetime(2026, 12, 10, 13, tzinfo=timezone.utc)


def reading(when, accounts, missing=0, state='ok'):
    rows = [dict(name=name, id=uid, used_bytes=str(size)) for name, uid, size in accounts]
    return dict(collection_state=state, data=dict(
        checks={'members_1':dict(state=state, last_success_at=when.isoformat())},
        pools={'1':dict(lab=dict(name='team', id=42, used_bytes='18000'))},
        members_1=dict(rows=rows, requested=len(rows)+missing, missing=missing)))


class AccountSummaryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.config = load_config(Path(__file__).resolve().parents[1] / 'tests/fixtures/config.json')
        self.path = Path(self.tmp.name) / 'latest.json'

    def refresh(self, result):
        dashboard = Dashboard(self.config, self.path, collect=lambda group: result)
        try:
            dashboard.refresh(True, ['quotas'])
            dashboard.wait(3)
            return dashboard.snapshot()['sections']['quotas']['data']['usage_1']
        finally:
            dashboard.close()

    def test_partial_subtotal_is_exact_and_growth_only_uses_matching_accounts(self):
        first = self.refresh(reading(START, [('me', 1, 200), ('service', 2, 900), ('former', 3, 500)]))
        self.assertIsNone(first['baseline_at'])
        self.assertIsNone(first['delta'])
        large = 2**54+1
        recent = self.refresh(reading(START+timedelta(days=5),
            [('me', 1, 300), ('service', 2, 600), ('new', 3, large)], missing=1))
        self.assertEqual(recent['used_bytes'], str(large+900))
        self.assertEqual(recent['requested'], 4)
        self.assertEqual(recent['baseline_at'], START.isoformat())
        self.assertEqual(recent['matched'], 2)
        self.assertEqual(recent['delta'], '-200')
        self.assertEqual({r['name']:r['delta'] for r in recent['rows']},
                         {'me':'100', 'service':'-300', 'new':None})
        self.assertEqual(json.loads(self.path.read_text())['sections']['quotas']['data']['usage_1'], recent)

    def test_selects_week_when_available_and_ignores_failed_or_incompatible_readings(self):
        for day, amount in [(0, 100), (0.8, 200), (1.5, 400)]:
            self.refresh(reading(START+timedelta(days=day), [('me', 1, amount)]))
        self.refresh(reading(START+timedelta(days=1), [('me', 1, 999)], state='error'))
        result = self.refresh(reading(START+timedelta(days=8), [('me', 1, 300)]))
        self.assertEqual(result['delta'], '100')
        self.assertEqual(result['baseline_at'], (START+timedelta(days=0.8)).isoformat())
        self.config = dict(self.config, lab_group='other')
        self.assertIsNone(self.refresh(reading(START+timedelta(days=8), [('me', 1, 301)]))['baseline_at'])

    def test_no_reports_are_unknown_and_an_outdated_sample_cannot_imply_growth(self):
        result = self.refresh(reading(START, [], missing=4))
        self.assertIsNone(result['used_bytes'])
        self.refresh(reading(START+timedelta(days=1), [('me', 1, 20)]))
        result = self.refresh(reading(START+timedelta(days=10), [('me', 1, 40)]))
        self.assertIsNone(result['delta'])
        self.assertIsNone(result['baseline_at'])

    def test_separate_account_check_is_a_dated_fallback_for_first_run(self):
        data = reading(START, [('me', 1, 20), ('service', 2, 30)])['data']
        data['pools']['1']['you'], data['pools']['1']['service'] = data.pop('members_1')['rows']
        data['checks']['users_1'] = data['checks'].pop('members_1')
        result = self.refresh(dict(collection_state='partial', data=data))
        self.assertEqual(result['source'], 'users_1')
        self.assertEqual(result['used_bytes'], '50')
        current = self.refresh(reading(START+timedelta(days=5), [('me', 1, 40), ('new', 8, 90)]))
        self.assertEqual(current['delta'], '20')
        self.assertEqual(current['matched'], 1)

    def test_live_pair_takes_precedence_over_stale_or_empty_member_report(self):
        initial = [('me', 1, 20), ('service', 2, 30), ('other', 3, 50)]
        self.refresh(reading(START, initial))
        now = START+timedelta(days=5)
        for members in [reading(START, initial, state='error'), reading(now, [], missing=3)]:
            data = members['data']
            pair = reading(now, [('me', 1, 90), ('service', 2, 10)])['data']
            data['checks']['users_1'] = pair['checks']['members_1']
            data['pools']['1']['you'], data['pools']['1']['service'] = pair['members_1']['rows']
            result = self.refresh(members)
            self.assertEqual(result['source'], 'users_1')
            self.assertEqual(result['observed_at'], now.isoformat())
            self.assertEqual(result['used_bytes'], '100')
            self.assertEqual(result['delta'], '50')

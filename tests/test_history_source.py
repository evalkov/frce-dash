from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from frce_dashboard.collector import load_config
from frce_dashboard.service import Dashboard, configuration_id
from frce_dashboard.sources import Sources
from frce_dashboard.usage_history import history_argv


OBSERVED = '2026-12-16T17:00:00+00:00'
RAW = ('12345678901234567890|12345789|alice|COMPLETED|1797436800|1797437170|370|48|'
       'cpu=48,gres/gpu:l40s=4,gres/gpu=4,mem=480G,node=1')


def reply(text=RAW, **changes):
    result = dict(stdout=text, stderr='', exit_code=0, timed_out=False,
                  observed_at=OBSERVED, duration_ms=7)
    return {'history': dict(result, **changes)}


class HistorySourceTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.cache = Path(folder.name)/'status.json'
        self.config = dict(load_config(Path(__file__).resolve().parents[1] / 'tests/fixtures/config.json'), account='alice')
        self.sources = Sources(self.config)
        self.clock = 10000

    def dashboard(self, collect=None):
        instance = Dashboard(self.config, self.cache, collect=collect or self.sources, clock=lambda: self.clock)
        self.addCleanup(instance.close)
        return instance

    @patch('frce_dashboard.sources.collect_ssh')
    def test_personal_history_has_its_own_bounded_query_and_keeps_only_aggregates(self, ssh):
        ssh.return_value = reply()
        dashboard = self.dashboard()
        self.assertEqual(dashboard.refresh(False, ['history']), ['history'])
        dashboard.wait()
        ssh.assert_called_once()
        self.assertEqual(ssh.call_args.args, (self.config['hosts']['compute'],
                                              [dict(key='history', argv=history_argv('alice'))]))
        self.assertTrue(0 < ssh.call_args.kwargs['timeout'] <= 28)
        section = dashboard.snapshot()['sections']['history']
        self.assertEqual(section['source'], self.config['hosts']['compute'])
        self.assertEqual(section['cadence_seconds'], 3600)
        self.assertEqual(section['collection_state'], 'ok')
        self.assertEqual(section['last_success_at'], OBSERVED)
        data = section['data']
        self.assertEqual((data['account'], data['observed_at'], data['allocations']), ('alice', OBSERVED, 1))
        self.assertEqual(sum(day['gpu_seconds'] for day in data['days']), 4*370)
        self.assertEqual(sum(day['cpu_seconds'] for day in data['days']), 48*370)
        self.assertNotIn('checks', data)
        for text in [self.cache.read_text(), json.dumps(self.sources.readings), json.dumps(self.sources.observations)]:
            self.assertNotIn('12345678901234567890', text)
            self.assertNotIn('12345789', text)

    @patch('frce_dashboard.sources.collect_ssh')
    def test_skipped_allocations_mark_an_aggregate_partial(self, ssh):
        ssh.return_value = reply(RAW + '\n101|12|alice|COMPLETED|Unknown|Unknown|10|4|cpu=4')
        dashboard = self.dashboard()
        dashboard.refresh(False, ['history'])
        dashboard.wait()
        section = dashboard.snapshot()['sections']['history']
        self.assertEqual(section['collection_state'], 'partial')
        self.assertEqual(section['last_success_at'], OBSERVED)
        self.assertEqual((section['data']['allocations'], section['data']['skipped']), (1, 1))
        self.assertIn('1', ' '.join(section['diagnostics']))
        self.clock += 600
        self.assertEqual(dashboard.refresh(False, ['history']), [])

    @patch('frce_dashboard.sources.collect_ssh')
    def test_history_uses_the_shared_ssh_limit(self, ssh):
        with patch.object(self.sources.host_slots, 'acquire', return_value=False):
            result = self.sources('history')
        ssh.assert_not_called()
        self.assertEqual(result['collection_state'], 'error')
        self.assertIsNone(result['data'])

    @patch('frce_dashboard.sources.collect_ssh')
    def test_errors_keep_the_previous_aggregate_and_source_time_even_after_restart(self, ssh):
        ssh.return_value = reply()
        dashboard = self.dashboard()
        dashboard.refresh(False, ['history'])
        dashboard.wait()
        first = dashboard.snapshot()['sections']['history']
        for failure in [reply('private-record'), reply(stderr='private-record', timed_out=True, exit_code=124)]:
            ssh.return_value = failure
            self.clock += 301
            self.assertEqual(dashboard.refresh(True, ['history']), ['history'])
            dashboard.wait()
            section = dashboard.snapshot()['sections']['history']
            self.assertEqual(section['collection_state'], 'error')
            self.assertEqual(section['data'], first['data'])
            self.assertEqual(section['last_success_at'], first['last_success_at'])
            self.assertNotIn('private-record', self.cache.read_text())
        restarted = self.dashboard()
        self.assertEqual(restarted.snapshot()['sections']['history'], section)
        self.assertEqual(restarted.refresh(True, ['history']), [])
        self.assertEqual(restarted.refresh(False, ['history']), [])
        self.clock += 301
        ssh.return_value = reply()
        self.assertEqual(restarted.refresh(False, ['history']), ['history'])
        restarted.wait()
        self.assertEqual(restarted.snapshot()['sections']['history']['collection_state'], 'ok')

    def test_automatic_hourly_updates_and_explicit_five_minute_cooldown_are_independent(self):
        now = datetime.now(timezone.utc).isoformat()
        def collect(group):
            if group == 'history':
                return dict(data=dict(account='alice', days=[], observed_at=now), collection_state='ok')
            return dict(data=None, collection_state='unavailable')
        dashboard = self.dashboard(collect)
        initial = dashboard.refresh(True)
        self.assertEqual(initial[:2], ['quotas','compute'])
        self.assertEqual(initial[-1], 'history')
        dashboard.wait()
        self.clock += 299
        self.assertNotIn('history', dashboard.refresh(True))
        dashboard.wait()
        self.clock += 1
        self.assertIn('history', dashboard.refresh(True))
        dashboard.wait()
        self.clock += 3599
        self.assertEqual(dashboard.refresh(False, ['history']), [])
        self.clock += 1
        self.assertEqual(dashboard.refresh(False, ['history']), ['history'])
        dashboard.wait()

    def test_pre_history_cache_and_fresh_or_stale_history_after_restart(self):
        config_id = configuration_id(self.config)
        saved = self.dashboard().snapshot()
        saved['sections'].pop('history', None)
        saved['sections']['compute']['data'] = {'nodes': ['existing']}
        self.cache.write_text(json.dumps(saved))
        now = datetime.now(timezone.utc)
        data = dict(account='alice', days=[], observed_at=now.isoformat())
        collect = Mock(return_value=dict(data=data, collection_state='ok'))
        dashboard = self.dashboard(collect)
        self.assertEqual(dashboard.snapshot()['sections']['compute']['data'], {'nodes':['existing']})
        self.assertEqual(dashboard.refresh(False, ['history']), ['history'])
        dashboard.wait()
        self.assertEqual(configuration_id(self.config), config_id)
        self.assertNotIn('history', self.config['cadence'])
        restarted = self.dashboard(collect)
        self.assertEqual(restarted.refresh(False, ['history']), [])
        self.assertEqual(restarted.refresh(True, ['history']), [])
        self.clock += 600
        self.assertEqual(restarted.refresh(False, ['history']), [])
        self.assertEqual(restarted.refresh(True, ['history']), ['history'])
        restarted.wait()
        saved = restarted.snapshot()
        stale = (now-timedelta(hours=2)).isoformat()
        history = saved['sections']['history']
        history.update(last_success_at=stale, last_attempt_at=stale)
        history['data']['observed_at'] = stale
        self.cache.write_text(json.dumps(saved))
        older = self.dashboard(collect)
        self.assertEqual(older.refresh(False, ['history']), ['history'])
        older.wait()

    def test_history_failure_cannot_discard_live_compute_data(self):
        def collect(group):
            if group == 'history':
                raise TimeoutError('Accounting timeout')
            return dict(data={'own': {'gpus': 4}}, collection_state='ok')
        dashboard = self.dashboard(collect)
        dashboard.refresh(True, ['history','compute'])
        dashboard.wait()
        sections = dashboard.snapshot()['sections']
        self.assertEqual(sections['compute']['data']['own']['gpus'], 4)
        self.assertEqual(sections['history']['collection_state'], 'error')
        self.assertIsNone(sections['history']['data'])
        self.assertIsNone(sections['history']['last_success_at'])
        self.clock += 299
        self.assertEqual(dashboard.refresh(False, ['history']), [])
        self.clock += 1
        self.assertEqual(dashboard.refresh(False, ['history']), ['history'])
        dashboard.wait()

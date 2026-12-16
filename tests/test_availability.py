from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from frce_dashboard.availability import Availability, INTERVAL, candidates
from frce_dashboard.collector import load_config
from frce_dashboard.service import Dashboard
from frce_dashboard.sources import Sources


ROOT = Path(__file__).resolve().parents[1]


def node(name='private-host', model='test-gpu', free=2):
    gpu = dict(total=4, candidate=free, unknown=0, allocated=4-free)
    return dict(name=name, category='mixed', partitions=['gpu', 'other'], gpu=gpu,
                gpus=[dict(model=model, **gpu)])


def reading(instant, free=2):
    return dict(checks=dict(nodes=dict(state='ok', last_success_at=instant.isoformat())),
                nodes=[node(free=free)], own={'job': 'private-job'})


class AvailabilityTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / 'latest.json'
        self.store = Availability(self.path, 'test')
        self.now = datetime(2026, 11, 1, 7, 5, tzinfo=timezone.utc)

    def test_aggregate_ignores_other_partitions_and_rejects_partial_readings(self):
        self.assertEqual(candidates(dict(nodes=[
            node(), node('extra', 'second', 0), dict(node('other'), partitions=['norm'])
        ])), {'': 2, 'test-gpu': 2, 'second': 0})
        for bad in [dict(node(), category='unknown'), dict(node(), gpus=[]),
                    dict(node(), gpu=dict(node()['gpu'], unknown=1)), dict(node(), name='')]:
            self.assertIsNone(candidates(dict(nodes=[node('good'), bad])))
        self.assertIsNone(candidates(dict(nodes=[node(), node()])))
        self.assertIsNone(candidates(dict(nodes=[])))

    def test_dst_fall_back_same_hour_distinct_real_slots_and_replacement(self):
        now = self.now
        for moment, free in [(now-timedelta(hours=2), 4), (now-timedelta(minutes=119), 2),
                             (now-timedelta(hours=2), 1), (now-timedelta(hours=1), 0)]:
            self.store.update(reading(moment, free), now=now)
        saved = Availability(self.path, 'test').update(now=now)
        self.assertEqual([row['model'] for row in saved['models']], ['', 'test-gpu'])
        for row in saved['models']:
            self.assertEqual(row['cells'], [dict(day=6, hour=1, total=2, n=2, days=1)])
        self.assertEqual(saved['last_at'], (now-timedelta(hours=1)).isoformat())
        self.assertEqual(self.store.path.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(b'private-', self.store.path.read_bytes())
        self.assertEqual(Availability(self.path, 'other').update(now=now)['models'], [])

    def test_rolling_eastern_window_excludes_expired_future_and_cached_samples(self):
        self.store.update(reading(self.now), now=self.now)
        newer = self.now+timedelta(days=27)
        data = reading(newer)
        data['checks']['nodes']['state'] = 'error'
        for invalid in (data, reading(newer+timedelta(days=1)), {}):
            stats = self.store.update(invalid, now=newer)
            self.assertTrue(stats['incomplete'])
            self.assertEqual(stats['last_at'], self.now.isoformat())
        self.assertEqual(self.store.update(now=newer+timedelta(days=1))['models'], [])

    def dashboard(self, collect):
        self.clock = 0
        dashboard = Dashboard(load_config(ROOT / 'tests/fixtures/config.json'), self.path, collect, clock=lambda: self.clock)
        self.addCleanup(dashboard.close)
        return dashboard

    def test_independent_of_queue_failure_and_history_write_errors(self):
        record = reading(datetime.now(timezone.utc))
        dashboard = self.dashboard(lambda group: dict(data=record, collection_state='partial'))
        dashboard.refresh(groups=['compute'])
        dashboard.wait()
        result = dashboard.snapshot()
        self.assertTrue(result['gpu_history']['models'])
        self.assertNotIn('gpu_history', json.loads(self.path.read_text()))
        self.clock += 120
        with patch.object(dashboard.availability, 'update', side_effect=OSError('private')):
            dashboard.refresh(groups=['compute'])
            dashboard.wait()
        snap = dashboard.snapshot()
        self.assertEqual(snap['sections']['compute']['collection_state'], 'partial')
        self.assertTrue(snap['gpu_history']['error'])
        self.assertNotIn('private', json.dumps(snap['gpu_history']))

    def test_idle_opt_in_is_session_only_and_does_not_refresh_live_sections(self):
        collector = Mock()
        collector.sample_resources.side_effect = [reading(datetime.now(timezone.utc)), None]
        dashboard = self.dashboard(collector)
        self.assertFalse(dashboard.sampling_tick())
        dashboard.set_sampling(True)
        before = dashboard.snapshot()['sections']
        self.clock += INTERVAL-1
        self.assertTrue(dashboard.sampling_tick())
        dashboard.touch()
        self.clock += 1
        self.assertTrue(dashboard.sampling_tick())
        collector.sample_resources.assert_not_called()
        self.clock += 61
        self.assertTrue(dashboard.sampling_tick())
        dashboard.wait()
        dashboard.sampling_tick()
        self.assertEqual([c.args[0] for c in collector.sample_resources.mock_calls], ['compute', 'beegfs'])
        collector.assert_not_called()
        snap = dashboard.snapshot()
        self.assertEqual(snap['sections'], before)
        self.assertTrue(snap['gpu_history']['models'])
        self.assertEqual(snap['sampling']['incomplete'], ['beegfs'])
        self.assertFalse(self.dashboard(collector).sampling_tick())
        dashboard.set_sampling(False)
        self.clock += INTERVAL
        self.assertFalse(dashboard.sampling_tick())

    def test_stale_build_releases_the_service_before_collecting(self):
        collector = Mock()
        dashboard = self.dashboard(collector)
        dashboard.set_sampling(True)
        self.clock += INTERVAL
        with patch('frce_dashboard.service.project_build', return_value='newer-build'):
            self.assertFalse(dashboard.sampling_tick())
        self.assertFalse(dashboard.snapshot()['sampling']['enabled'])
        collector.sample_resources.assert_not_called()

    @patch('frce_dashboard.sources.collect_ssh')
    def test_sampler_selects_only_four_commands_and_never_seeds_foreground_sources(self, ssh):
        def respond(host, tasks, timeout):
            outputs = {}
            for task in tasks:
                key = task['key']
                if key == 'nodes':
                    output = json.dumps({'nodes':[dict(name='node', partitions=['gpu'], state=['IDLE'],
                        cpus=8, alloc_cpus=0, effective_cpus=8, real_memory=100, alloc_memory=0,
                        tres='cpu=8,gres/gpu:a100=2', tres_used='cpu=0')]})
                else:
                    output = (ROOT/'tests'/'fixtures'/f'beegfs-{key}.txt').read_text()
                outputs[key] = dict(stdout=output, duration_ms=1, observed_at=datetime.now(timezone.utc).isoformat(),
                                    exit_code=0, timed_out=False, stderr='')
            return outputs
        ssh.side_effect = respond
        sources = Sources(load_config(ROOT / 'tests/fixtures/config.json'))
        dashboard = self.dashboard(sources)
        dashboard.set_sampling(True)
        self.clock += INTERVAL
        dashboard.sampling_tick()
        dashboard.wait()
        self.assertEqual([[item['key'] for item in c.args[1]] for c in ssh.call_args_list],
                         [['nodes'], ['pools','storage_targets','mirrors']])
        self.assertEqual(sources.observations, {})
        self.assertEqual(sources.readings, {})
        status = dashboard.snapshot()
        self.assertEqual(status['sampling']['incomplete'], [])
        self.assertIn('capacity-pool-1', status['storage_history'])
        self.assertEqual(status['gpu_history']['models'][0]['cells'][0]['total'], 2)
        data = sources.sample_resources('beegfs')
        data['pools'].append(dict(id=22, state='partial', usable_free_bytes=None))
        self.clock += INTERVAL
        with patch.object(sources, 'sample_resources',
                          side_effect=[reading(datetime.now(timezone.utc)), data]):
            dashboard.sampling_tick()
            dashboard.wait()
        status = dashboard.snapshot()
        self.assertEqual(status['sampling']['incomplete'], ['beegfs'])
        self.assertEqual(status['storage_history']['capacity-pool-1'][-1]['count'], 2)

import json
from pathlib import Path
import unittest
from unittest.mock import patch

from frce_dashboard.collector import load_config
from frce_dashboard.sources import Sources


ROOT = Path(__file__).resolve().parents[1]


def response(stdout, at='2026-12-09T19:00:00+00:00', stderr=''):
    return dict(stdout=stdout, stderr=stderr, exit_code=0, timed_out=False, observed_at=at, duration_ms=1)


class SourceTests(unittest.TestCase):
    def setUp(self):
        self.config = load_config(ROOT / 'config.json')
        self.sources = Sources(self.config)

    @patch('frce_dashboard.sources.collect_ssh')
    def test_malformed_success_preserves_previous_value_and_timestamp(self, ssh):
        node = dict(name='test-node', state=['IDLE'], cpus=8, alloc_cpus=0, effective_cpus=8,
                    real_memory=1000, alloc_memory=0, tres='cpu=8', tres_used='cpu=0', gres='', gres_used='')
        good = dict(nodes=response(json.dumps({'nodes': [node]})), jobs=response('{"jobs":[]}'))
        ssh.return_value = good
        self.assertEqual(self.sources('compute')['collection_state'], 'ok')
        ssh.return_value = dict(nodes=response('NOT JSON', at='2026-12-09T19:01:00+00:00'), jobs=good['jobs'])
        result = self.sources('compute')
        self.assertEqual(result['collection_state'], 'partial')
        check = result['data']['checks']['nodes']
        self.assertEqual(check['state'], 'error')
        self.assertEqual(check['last_success_at'], good['nodes']['observed_at'])
        self.assertEqual(result['data']['nodes'][0]['name'], 'test-node')

    @patch('frce_dashboard.sources.collect_ssh')
    def test_exact_no_mirror_diagnostic_is_success_but_other_stderr_is_not(self, ssh):
        fixtures = ROOT / 'tests' / 'fixtures'
        batch = {key: response((fixtures / f'beegfs-{key}.txt').read_text()) for key in
                 ('pools', 'storage_targets', 'metadata_targets', 'metadata_nodes', 'management', 'mirrors')}
        batch['mount'] = response(json.dumps(dict(state='ok', filesystem_type='beegfs', readable=True, searchable=True,
                                                 total_bytes='100', used_bytes='50', available_bytes='50', reserved_bytes='0')))
        batch['mirrors']['stderr'] = 'No mirror buddy groups defined.\n'
        ssh.return_value = batch
        result = self.sources('beegfs')
        self.assertEqual(result['collection_state'], 'ok')
        self.assertEqual(result['data']['checks']['mirrors']['state'], 'ok')
        batch['mirrors']['stderr'] = 'Cannot connect to management\n'
        result = self.sources('beegfs')
        self.assertEqual(result['collection_state'], 'partial')
        self.assertEqual(result['data']['health'], 'unknown')

    def test_every_probe_has_fixed_arguments_and_targets_only_configured_locations(self):
        commands = self.sources.commands('filesystems')
        self.assertEqual({key for key, _ in commands}, {row['id'] for row in self.config['locations']})
        for key, argv in commands:
            self.assertEqual(argv[:3], ['python3', '-I', '-c'])
            self.assertIn(argv[-3], [row['path'] for row in self.config['locations']])


if __name__ == '__main__':
    unittest.main()

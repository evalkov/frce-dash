import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

from frce_dashboard.collector import (
    atomic_json, load_config, merge_reading, remote_program, run_command,
)


class CollectorTests(unittest.TestCase):
    def test_empty_success_is_different_from_failed_command(self):
        empty = run_command([sys.executable, '-c', 'pass'])
        failed = run_command([sys.executable, '-c',
                              'import sys; print("partial"); sys.stderr.write("denied"); sys.exit(7)'])
        self.assertEqual(merge_reading(None, empty)['state'], 'ok')
        self.assertEqual(merge_reading(None, failed)['state'], 'error')
        self.assertEqual(failed['exit_code'], 7)
        self.assertIn('denied', failed['stderr'])

    def test_timeout_is_bounded_and_explicit(self):
        result = run_command([sys.executable, '-c', 'import time; time.sleep(10)'], timeout=0.1)
        self.assertTrue(result['timed_out'])
        self.assertLess(result['duration_ms'], 2000)
        self.assertEqual(merge_reading(None, result)['state'], 'error')

    def test_failed_refresh_keeps_original_observation(self):
        first = dict(stdout='123', stderr='', exit_code=0, timed_out=False,
                     observed_at='2026-12-09T10:00:00+00:00', duration_ms=10)
        previous = merge_reading(None, first)
        failure = dict(first, stdout='', stderr='connection refused', exit_code=255,
                       observed_at='2026-12-09T11:00:00+00:00')
        updated = merge_reading(previous, failure)
        self.assertEqual(updated['stdout'], '123')
        self.assertEqual(updated['last_success_at'], first['observed_at'])
        self.assertEqual(updated['last_attempt_at'], failure['observed_at'])
        self.assertEqual(updated['state'], 'error')

    def test_zero_exit_with_diagnostic_is_not_a_good_reading(self):
        result = dict(stdout='none', stderr='quota: connection refused', exit_code=0,
                      timed_out=False, observed_at='2026-12-09T10:00:00+00:00', duration_ms=10)
        self.assertEqual(merge_reading(None, result)['state'], 'error')

    def test_batch_keeps_results_independent(self):
        tasks = [dict(key='good', argv=[sys.executable, '-c', 'print("ok")']),
                 dict(key='bad', argv=[sys.executable, '-c', 'raise SystemExit(3)'])]
        result = run_command([sys.executable, '-I', '-'], input_text=remote_program(tasks))
        data = json.loads(result['stdout'])
        self.assertEqual(data['good']['stdout'].strip(), 'ok')
        self.assertEqual(data['bad']['exit_code'], 3)

    def test_atomic_snapshot_preserves_large_bytes_and_private_mode(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'state.json'
            atomic_json(path, {'bytes': '11847705391267841'})
            self.assertEqual(json.loads(path.read_text())['bytes'], '11847705391267841')
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(len(list(Path(folder).iterdir())), 1)

    def test_config_rejects_ssh_options_and_relative_paths(self):
        source = Path(__file__).parents[1] / 'config.json'
        config = json.loads(source.read_text())
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / 'config.json'
            config['hosts']['compute'] = '-oProxyCommand=bad'
            target.write_text(json.dumps(config))
            with self.assertRaises(ValueError):
                load_config(target)


if __name__ == '__main__':
    unittest.main()

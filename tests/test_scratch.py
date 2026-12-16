from datetime import datetime, timedelta, timezone
from pathlib import Path
import plistlib
import tempfile
import unittest
from unittest.mock import Mock, patch

from frce_dashboard.collector import atomic_json, load_config
from frce_dashboard.scratch import EASTERN, run_due, scope, scratch_status, summary_path
from frce_dashboard.service import Dashboard
from frce_dashboard import scratch_daily


class DailyScratchTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.cache = Path(folder.name) / 'latest.json'
        self.config = load_config(Path(__file__).parents[1] / 'tests/fixtures/config.json')
        self.target = scope(self.config)
        self.path = summary_path(self.cache, self.target)
        self.now = datetime(2025, 12, 9, 12, 15, tzinfo=timezone.utc)
        self.reading = dict(account=self.target[0], path=self.target[1], owner_uid=123,
                            bytes='2147483648', owned_bytes='1073741824', gaps=3, entries=12,
                            job_id='12345', node='node01', observed_at=self.now.isoformat())
        stub = patch('frce_dashboard.scratch.measure', return_value=self.reading)
        self.measure = stub.start()
        self.addCleanup(stub.stop)

    def test_eastern_calendar_gate_and_repeat_suppression(self):
        self.assertEqual(run_due(self.config, self.cache, self.now-timedelta(seconds=1)), 'not due')
        self.measure.assert_not_called()
        self.assertEqual(run_due(self.config, self.cache, self.now), 'measured')
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(run_due(self.config, self.cache, self.now+timedelta(hours=13)), 'already measured')
        self.measure.assert_called_once_with(*self.target)
        self.assertEqual(scratch_status(self.config, self.cache, self.now)['reading']['gaps'], 3)
        tomorrow = self.now+timedelta(days=1)
        self.measure.return_value = dict(self.reading, observed_at=tomorrow.isoformat(), gaps=0)
        self.assertEqual(run_due(self.config, self.cache, tomorrow), 'measured')
        self.assertEqual(self.measure.call_count, 2)
        summer = datetime(2026, 7, 1, 11, 14, tzinfo=timezone.utc)
        self.assertEqual(summer.astimezone(EASTERN).hour, 7)
        self.assertEqual(run_due(self.config, self.cache, summer), 'not due')

    def test_concurrent_runner_cannot_duplicate_job(self):
        def during(*args):
            self.assertTrue(scratch_status(self.config, self.cache, self.now)['running'])
            self.assertEqual(run_due(self.config, self.cache, self.now), 'running')
            return self.reading
        self.measure.side_effect = during
        run_due(self.config, self.cache, self.now)
        self.measure.assert_called_once()
        self.assertFalse(scratch_status(self.config, self.cache, self.now)['running'])

    def test_failure_preserves_reading_and_next_hour_can_retry(self):
        run_due(self.config, self.cache, self.now)
        later = self.now+timedelta(days=1)
        self.measure.side_effect = TimeoutError('private error')
        with self.assertRaises(TimeoutError):
            run_due(self.config, self.cache, later)
        status = scratch_status(self.config, self.cache, later)
        self.assertEqual(status['reading']['observed_at'], self.now.isoformat())
        self.assertTrue(status['error'])
        self.assertNotIn('private error', self.path.read_text())
        self.assertEqual(run_due(self.config, self.cache, later+timedelta(minutes=30)), 'waiting to retry')
        self.measure.side_effect = None
        retry = later+timedelta(hours=1)
        self.measure.return_value = dict(self.reading, observed_at=retry.isoformat())
        self.assertEqual(run_due(self.config, self.cache, retry), 'measured')
        self.assertIsNone(scratch_status(self.config, self.cache, retry)['error'])

    def test_cache_is_scoped_and_interrupted_checks_are_visible(self):
        self.assertIsNone(scratch_status(self.config, self.cache))
        atomic_json(self.path, dict(reading=self.reading, last_attempt_at=self.now.isoformat(), running=True))
        status = scratch_status(self.config, self.cache, self.now+timedelta(hours=1))
        self.assertFalse(status['running'])
        self.assertIn('interrupted', status['error'])
        self.assertIsNone(scratch_status(dict(self.config, hosts={'compute':'different'}), self.cache))
        other = dict(self.config, account='someone_else')
        self.assertIsNone(scratch_status(other, self.cache))
        with self.assertRaises(ValueError):
            run_due(other, self.cache, self.now)
        for changed in [dict(account='wrong'), dict(path='/tmp'), dict(owned_bytes='999999999999999999')]:
            atomic_json(self.path, dict(reading=dict(self.reading, **changed), last_attempt_at=self.now.isoformat()))
            self.assertIsNone(scratch_status(self.config, self.cache)['reading'])
        self.path.write_text('broken')
        self.assertIsNone(scratch_status(self.config, self.cache)['reading'])
        self.measure.assert_not_called()

    def test_dashboard_reads_summary_without_submitting_or_blocking_refresh(self):
        dashboard = Dashboard(self.config, self.cache)
        self.addCleanup(dashboard.close)
        self.assertIsNone(dashboard.snapshot()['scratch'])
        run_due(self.config, self.cache, self.now)
        dashboard.refresh(True, ['filesystems'])
        dashboard.wait()
        self.assertEqual(dashboard.snapshot()['scratch']['reading']['bytes'], self.reading['bytes'])
        self.measure.assert_called_once()
        self.assertNotIn('"scratch": {', self.cache.read_text())

    def test_agent_runs_only_gated_command_and_removes_its_own_plist(self):
        target = self.cache.with_name('schedule.plist')
        with patch.object(scratch_daily, 'PLIST', target), patch.object(scratch_daily.sys, 'platform', 'darwin'), \
                patch.object(scratch_daily.subprocess, 'run', return_value=Mock(returncode=1)) as launchctl:
            scratch_daily.configure(True, self.config)
            plist = plistlib.loads(target.read_bytes())
            self.assertEqual(plist['ProgramArguments'][1:], ['-m','frce_dashboard.scratch_daily','--if-due'])
            self.assertEqual(plist['StartCalendarInterval'], {'Minute':15})
            self.assertEqual(launchctl.call_args.args[0][1], 'bootstrap')
            launchctl.return_value = Mock(returncode=0)
            scratch_daily.configure(True, self.config)
            self.assertEqual(launchctl.call_args.args[0][1], 'print')
            scratch_daily.configure(False)
            self.assertEqual(launchctl.call_args.args[0][1], 'bootout')
            self.assertFalse(target.exists())

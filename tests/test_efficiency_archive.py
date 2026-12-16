from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from frce_dashboard.collector import load_config
from frce_dashboard.planning import FIELDS, planning_argv
from frce_dashboard.service import Dashboard, configuration_id
from frce_dashboard.sources import Sources


CONFIG = dict(load_config(Path(__file__).parents[1] / 'tests/fixtures/config.json'), account='alice',
              service_account='service', lab_group='team', beegfs_path='/lab')
MEMBERS = [dict(name=name, id=i, label=name) for i, name in enumerate(['alice', 'service'], 1)]
AT = '2026-03-15T17:00:00+00:00'


def row(index, finish, **changes):
    end = int(datetime.fromisoformat(finish + '+00:00').timestamp())
    fields = dict(DBIndex=index, JobIDRaw='61432177', User='alice', State='COMPLETED',
                  Partition='norm', Start=end-100, End=end, ElapsedRaw=100, AllocCPUS=4,
                  AllocTRES='cpu=4', ReqTRES='cpu=4', TotalCPU='01:20', NNodes=1,
                  WorkDir='/private/data', StdOut='/private/out', StdErr='/private/err')
    fields.update(changes)
    return '|'.join(str(fields.get(key, '')) for key in FIELDS)


def response(*rows, at=AT, members=MEMBERS, **changes):
    payload = json.dumps(dict(members=members, stdout='\n'.join(rows)))
    return dict(dict(stdout=payload, stderr='', exit_code=0, timed_out=False,
                     observed_at=at, duration_ms=15), **changes)


def interval(call):
    task, = call.args[1]
    argv = task['argv']
    return argv[argv.index('-S')+1], argv[argv.index('-E')+1]


class EfficiencyArchiveTests(unittest.TestCase):
    def setUp(self):
        ssh = patch('frce_dashboard.sources.collect_ssh')
        self.ssh = ssh.start()
        self.addCleanup(ssh.stop)
        self.sources = Sources(CONFIG)

    def collect(self, weekly, older=None):
        self.ssh.reset_mock()
        batches = [dict(planning=weekly)]
        if older is not None:
            batches.append(dict(efficiency_history=older))
        self.ssh.side_effect = batches
        section = self.sources('planning')
        self.assertEqual(self.ssh.call_count, len(batches))
        self.assertEqual(section['collection_state'], 'ok')
        self.assertEqual(section['diagnostics'], [])
        return section['data']['efficiency_history']

    def test_separate_bounded_step_query_with_exact_eastern_boundaries(self):
        first = row(1, '2025-12-16T05:00:00')
        before = row(2, '2025-12-16T04:59:59')
        fresh = row(3, '2026-03-09T04:00:00')
        older = row(4, '2026-03-09T03:59:59')
        history = self.collect(response(fresh, older), response(first, before, older, fresh))
        self.assertEqual((history['start_date'], history['end_date']), ('2025-12-16', '2026-03-15'))
        self.assertEqual((history['partial'], history['skipped']), (False, 0))
        self.assertEqual([b['date'] for b in history['buckets']], ['2025-12-16','2026-03-08','2026-03-09'])
        weekly, backfill = self.ssh.call_args_list
        self.assertEqual(weekly.args[1], [dict(key='planning', argv=planning_argv(CONFIG))])
        self.assertEqual(backfill.args[0], CONFIG['hosts']['compute'])
        self.assertEqual(interval(backfill), ('2025-12-16T04:59:59', '2026-03-09T04:00:00'))
        self.assertLess(backfill.kwargs['timeout'], weekly.kwargs['timeout'])
        expected = planning_argv(CONFIG)
        expected[expected.index('-S')+1], expected[expected.index('-E')+1] = interval(backfill)
        self.assertEqual(backfill.args[1][0]['argv'], expected)
        for secret in ('61432177','private','JobIDRaw'):
            self.assertNotIn(secret, json.dumps(history))

    def test_autumn_week_longer_than_168_hours_queries_the_entire_oldest_day(self):
        # 23:30 Eastern after the clock change. A rolling UTC week misses
        # the first half hour of the seventh calendar date, November 1.
        at = '2026-11-08T04:30:00+00:00'
        start = row(1, '2026-11-01T04:00:00')
        overlap = row(2, '2026-11-01T05:30:00')
        next_day = row(3, '2026-11-02T05:00:00')
        result = self.collect(response(overlap, next_day, at=at), response(start, overlap, at=at))
        self.assertEqual(result['end_date'], '2026-11-07')
        self.assertEqual(interval(self.ssh.call_args)[1], '2026-11-02T05:00:00')
        self.assertEqual([b['efficiency']['completed'] for b in result['buckets']], [2, 1])

    def test_no_extra_query_when_weekly_fetch_has_exhausted_the_shared_budget(self):
        def slow_fetch(*args, **kwargs):
            clock.monotonic.return_value += 27
            return dict(planning=response(row(1, '2026-03-12T12:00:00')))

        with patch('frce_dashboard.sources.time') as clock:
            clock.monotonic.return_value = 100
            self.ssh.side_effect = slow_fetch
            result = self.sources('planning')
        self.ssh.assert_called_once()
        self.assertEqual(result['collection_state'], 'ok')
        self.assertTrue(result['data']['efficiency_history']['partial'])
        self.assertEqual(result['data']['buckets'][0]['efficiency']['completed'], 1)

    def test_roll_forward_replaces_even_empty_days_and_trims_expired_ones(self):
        first = row(1, '2025-12-16T05:00:00')
        prior = row(2, '2026-03-08T12:00:00')
        recent = row(3, '2026-03-09T12:00:00')
        self.collect(response(recent, row(4, '2026-03-11T12:00:00')), response(first, prior))
        fresh = self.collect(response(row(5, '2026-03-11T12:00:00', State='FAILED'),
                                      members=MEMBERS[::-1], at='2026-03-16T17:00:00+00:00'))
        self.assertFalse(fresh['partial'])
        self.assertEqual([b['date'] for b in fresh['buckets']], ['2026-03-08','2026-03-09','2026-03-11'])
        self.assertEqual(fresh['buckets'][-1]['failed'], 1)
        self.assertEqual(fresh['buckets'][-1]['efficiency']['completed'], 0)
        cleared = self.collect(response(at='2026-03-16T18:00:00+00:00'))
        self.assertEqual([b['date'] for b in cleared['buckets']], ['2026-03-08','2026-03-09'])

    def test_missing_dates_recheck_the_previous_partial_day_only_through_the_gap(self):
        first = row(1, '2026-03-01T15:00:00')
        self.collect(response(row(2, '2026-03-15T12:00:00')), response(first))
        after = '2026-03-25T17:00:00+00:00'
        history = self.collect(response(at=after), response(row(3, '2026-03-15T18:00:00'), at=after))
        self.assertEqual(interval(self.ssh.call_args), ('2026-03-15T03:59:59', '2026-03-19T04:00:00'))
        self.assertEqual([b['date'] for b in history['buckets']], ['2026-03-01','2026-03-15'])
        self.assertFalse(history['partial'])

    def test_timeout_falls_back_and_saved_retry_window_fills_newest_first(self):
        bad = response(timed_out=True, exit_code=124, stderr='private error')
        recent = response(row(1, '2026-03-12T12:00:00'))
        history = self.collect(recent, bad)
        self.assertEqual((history['start_date'], history['partial']), ('2026-03-09', True))
        self.assertEqual(len(history['buckets']), 1)
        self.assertNotIn('private', json.dumps(history))
        self.sources = Sources(CONFIG)
        self.sources.seed(dict(planning=dict(data=dict(members=MEMBERS, efficiency_history=history))))
        first = self.collect(recent, response(row(1, '2026-02-10T12:00:00')))
        self.assertEqual(interval(self.ssh.call_args), ('2026-02-09T04:59:59','2026-03-09T04:00:00'))
        self.assertTrue(first['partial'])
        self.assertEqual(first['start_date'], '2026-02-09')
        second = self.collect(recent, response())
        self.assertEqual(second['start_date'], '2026-01-12')
        final = self.collect(recent, response())
        self.assertFalse(final['partial'])
        self.assertEqual([b['date'] for b in final['buckets']], ['2026-02-10','2026-03-12'])

    def test_changed_or_unverified_uid_never_retains_or_merges_prior_accounts(self):
        changed = [dict(MEMBERS[0], id=99), MEMBERS[1]]
        unverified = [dict(MEMBERS[0], id=None), MEMBERS[1]]
        earlier = response(row(1, '2026-03-01T15:00:00'))
        self.collect(response(), earlier)
        mismatch = self.collect(response(members=changed), earlier)
        self.assertEqual(mismatch['buckets'], [])
        self.assertTrue(mismatch['partial'])
        missing = self.collect(response(members=unverified))
        self.assertEqual(missing['buckets'], [])
        self.assertTrue(missing['partial'])

    def test_malformed_history_is_isolated_and_does_not_hide_weekly_results(self):
        history = self.collect(response(row(1, '2026-03-12T12:00:00')), response('private|malformed'))
        self.assertTrue(history['partial'])
        self.assertEqual(history['buckets'][0]['efficiency']['completed'], 1)
        self.assertNotIn('private', json.dumps(history))

    def test_skipped_historical_attempts_remain_partial_across_normal_refreshes(self):
        bad = row(2, '2026-03-01T15:00:00', Start='Unknown')
        history = self.collect(response(), response(bad))
        self.assertEqual((history['partial'], history['skipped']), (True, 1))
        again = self.collect(response())
        self.assertEqual((again['partial'], again['skipped']), (True, 1))

    def test_restart_upgrades_legacy_snapshot_then_reuses_saved_totals(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name)/'latest.json'
        at = datetime.now(timezone.utc).isoformat()
        legacy = dict(data=dict(members=MEMBERS, buckets=[], skipped=0, observed_at=at),
                      collection_state='ok', last_success_at=at)
        path.write_text(json.dumps(dict(schema_version=1, config_id=configuration_id(CONFIG),
                                        sections=dict(planning=legacy))))
        dashboard = Dashboard(CONFIG, path, self.sources)
        self.addCleanup(dashboard.close)
        self.sources.seed(dashboard.snapshot()['sections'])
        self.ssh.side_effect = [dict(planning=response(at=at)), dict(efficiency_history=response(at=at))]
        self.assertEqual(dashboard.refresh(False, ['planning']), ['planning'])
        dashboard.wait()
        section = dashboard.snapshot()['sections']['planning']
        self.assertFalse(section['data']['efficiency_history']['partial'])
        self.assertNotIn('efficiency_history',path.read_text())
        sidecar, = path.parent.glob('latest-efficiency-*.json')
        self.assertEqual(sidecar.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(sidecar.read_text())['section'],section)
        # An older window saves a snapshot that predates daily aggregation.
        legacy['data']['observed_at'] = AT
        path.write_text(json.dumps(dict(schema_version=1, config_id=configuration_id(CONFIG),
                                        sections=dict(planning=legacy))))
        self.sources = Sources(CONFIG)
        restored = Dashboard(CONFIG, path, self.sources)
        self.addCleanup(restored.close)
        self.sources.seed(restored.snapshot()['sections'])
        self.assertEqual(restored.refresh(True, ['planning']), [])
        self.assertEqual(restored.snapshot()['sections']['planning']['data'], section['data'])
        self.assertEqual(self.collect(response(at=at)), section['data']['efficiency_history'])
        legacy['data']['members'] = [dict(m, id=m['id']+10) for m in MEMBERS]
        path.write_text(json.dumps(dict(schema_version=1, config_id=configuration_id(CONFIG),
                                        sections=dict(planning=legacy))))
        changed = Dashboard(CONFIG, path, Sources(CONFIG))
        self.addCleanup(changed.close)
        self.assertNotIn('efficiency_history', changed.snapshot()['sections']['planning']['data'])

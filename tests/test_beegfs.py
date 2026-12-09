from copy import deepcopy
from pathlib import Path
import unittest

from frce_dashboard.beegfs import (
    parse_pools, parse_targets, parse_nodes, parse_mirrors, parse_quota,
    normalize_beegfs, normalize_quotas, capacity_pressure,
)


FIXTURES = Path(__file__).parent / 'fixtures'
THRESHOLDS = dict(warning_free_percent=15, critical_free_percent=5)


def sample_inputs():
    names = ('pools', 'storage_targets', 'metadata_targets', 'metadata_nodes', 'management', 'mirrors')
    texts = {name: (FIXTURES / f'beegfs-{name}.txt').read_text() for name in names}
    texts['mount'] = '{"state":"ok","filesystem_type":"beegfs","readable":true,"searchable":true}'
    checks = {name: dict(state='ok') for name in texts}
    return texts, checks


class BeeGFSTests(unittest.TestCase):
    def test_wrapped_pool_membership_and_empty_pool(self):
        pools = parse_pools((FIXTURES / 'beegfs-pools.txt').read_text())
        self.assertEqual(len(pools[0]['target_ids']), 39)
        self.assertEqual(len(pools[1]['target_ids']), 126)
        self.assertEqual(pools[2]['target_ids'], [])

    def test_captured_target_rows_preserve_units_and_free_percent(self):
        targets = parse_targets((FIXTURES / 'beegfs-storage_targets.txt').read_text())
        self.assertEqual(len(targets), 165)
        self.assertEqual(targets[0]['total_bytes'], str(round(84988.6 * 1024**3)))
        self.assertEqual(targets[0]['reported_free_percent'], 33)
        self.assertEqual(targets[0]['inodes_total_reported'], '57991.9M')

    def test_duplicate_and_malformed_targets_are_rejected(self):
        raw = (FIXTURES / 'beegfs-storage_targets.txt').read_text()
        with self.assertRaisesRegex(ValueError, 'Duplicate'):
            parse_targets(raw + raw.splitlines()[2] + '\n')
        with self.assertRaises(ValueError):
            parse_targets(raw + 'not a target\n')

    def test_complete_healthy_checks_and_zero_target_pool(self):
        texts, checks = sample_inputs()
        data = normalize_beegfs(texts, checks, THRESHOLDS)
        self.assertEqual(data['health'], 'healthy')
        self.assertEqual(data['diagnostics'], [])
        self.assertEqual(data['storage_online_good'], 165)
        self.assertEqual(data['metadata_online_good'], 22)
        empty = data['pools'][2]
        self.assertEqual(empty['state'], 'empty')
        self.assertIsNone(empty['free_percent'])

    def test_missing_target_hides_full_pool_totals(self):
        texts, checks = sample_inputs()
        lines = texts['storage_targets'].splitlines()
        texts['storage_targets'] = '\n'.join(line for line in lines if not line.lstrip().startswith('820 '))
        data = normalize_beegfs(texts, checks, THRESHOLDS)
        self.assertEqual(data['health'], 'unknown')
        self.assertIsNone(data['pools'][0]['free_bytes'])
        self.assertEqual(data['pools'][0]['missing_target_ids'], [820])
        self.assertIsNotNone(data['pools'][0]['reported_free_bytes'])

    def test_failed_check_cannot_be_healthy_and_does_not_hide_detected_fault(self):
        texts, checks = sample_inputs()
        checks['management']['state'] = 'error'
        data = normalize_beegfs(texts, checks, THRESHOLDS)
        self.assertEqual(data['health'], 'unknown')
        texts['storage_targets'] = texts['storage_targets'].replace('Online', 'Offline', 1)
        data = normalize_beegfs(texts, checks, THRESHOLDS)
        self.assertEqual(data['health'], 'degraded')
        self.assertTrue(data['faults'])

    def test_metadata_coverage_is_checked_against_registered_nodes(self):
        texts, checks = sample_inputs()
        texts['metadata_nodes'] += 'missing-meta [ID: 99999]\n'
        data = normalize_beegfs(texts, checks, THRESHOLDS)
        self.assertEqual(data['health'], 'unknown')
        self.assertEqual(data['missing_metadata_nodes'], [99999])

    def test_mirroring_never_silently_halves_raw_pool_free(self):
        texts, checks = sample_inputs()
        texts['mirrors'] = 'BuddyGroupID PrimaryTargetID SecondaryTargetID\n============ =============== =================\n1 820 821\n'
        data = normalize_beegfs(texts, checks, THRESHOLDS)
        pool = data['pools'][0]
        self.assertEqual(pool['capacity_scope'], 'raw targets; mirroring present')
        self.assertIsNone(pool['usable_free_bytes'])
        self.assertEqual(pool['free_bytes'], pool['reported_free_bytes'])

    def test_management_reachability_and_mirror_empty_output(self):
        self.assertFalse(parse_nodes('mgmt [ID: 1]\n Reachable: <no>\n', reachable=True)[0]['reachable'])
        self.assertEqual(parse_mirrors(''), [])
        with self.assertRaises(ValueError):
            parse_nodes('mgmt [ID: 1]\n', reachable=True)

    def test_duplicate_csv_headers_are_positional_and_large_bytes_exact(self):
        raw = 'name,id,size,hard,files,hard\nalice,42,9007199254740993,10000000000000000,170,200\n'
        quota = parse_quota(raw, ['alice'])[0]
        self.assertEqual(quota['used_bytes'], '9007199254740993')
        self.assertEqual(quota['headroom_bytes'], '992800745259007')
        self.assertEqual(quota['chunk_headroom'], '30')

    def test_unlimited_unknown_and_exceeded_limits_stay_distinct(self):
        raw = ('name,id,size,hard,files,hard\n'
               'a,1,100,unlimited,2,unlimited\n'
               'b,2,100,,2,\n'
               'c,3,100,90,2,1\n')
        a, b, c = parse_quota(raw, ['a', 'b', 'c'])
        self.assertEqual(a['limit_kind'], 'unlimited')
        self.assertIsNone(a['headroom_bytes'])
        self.assertEqual(b['limit_kind'], 'unknown')
        self.assertEqual(c['headroom_bytes'], '0')
        self.assertTrue(c['over_limit'])
        self.assertTrue(c['over_chunk_limit'])

    def test_missing_or_conflicting_quota_rows_are_not_zero(self):
        raw = 'name,id,size,hard,files,hard\nalice,42,1,unlimited,1,unlimited\n'
        with self.assertRaises(ValueError):
            parse_quota(raw, ['alice', 'service'])
        with self.assertRaises(ValueError):
            parse_quota(raw + 'alice,42,2,unlimited,2,unlimited\n', ['alice'])

    def test_quota_scopes_are_separate_and_partial_result_keeps_other_pool(self):
        raw = 'name,id,size,hard,files,hard\nalice,42,100,unlimited,1,unlimited\nservice,43,200,unlimited,2,unlimited\n'
        group = 'name,id,size,hard,files,hard\nlab,44,250,unlimited,2,unlimited\n'
        data = normalize_quotas({'users_1': raw, 'group_1': group, 'users_2': None, 'group_2': None},
                                dict(account='alice', service_account='service', lab_group='lab'))
        self.assertEqual(data['pools']['1']['you']['used_bytes'], '100')
        self.assertEqual(data['pools']['1']['lab']['used_bytes'], '250')
        self.assertIsNone(data['pools']['2']['you'])
        self.assertNotIn('total_owned_bytes', data)

    def test_capacity_thresholds_use_free_not_used_percent(self):
        self.assertEqual(capacity_pressure(80, THRESHOLDS), 'normal')
        self.assertEqual(capacity_pressure(10, THRESHOLDS), 'warning')
        self.assertEqual(capacity_pressure(4, THRESHOLDS), 'critical')
        self.assertEqual(capacity_pressure(None, THRESHOLDS), 'unknown')


if __name__ == '__main__':
    unittest.main()

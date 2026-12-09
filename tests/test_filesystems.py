import json
from pathlib import Path
import tempfile
import unittest

from frce_dashboard.collector import run_command
from frce_dashboard.filesystems import probe_argv, parse_filesystem, parse_system_quota, normalize_filesystems


class FilesystemTests(unittest.TestCase):
    def test_probe_reads_metadata_without_creating_files(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            result = run_command(probe_argv(str(path), 'unrelated-account', quota=False), timeout=4)
            self.assertEqual(result['exit_code'], 0, result['stderr'])
            value = json.loads(result['stdout'])
            self.assertEqual(value['state'], 'ok')
            self.assertTrue(value['readable'])
            self.assertEqual(list(path.iterdir()), [])
            self.assertIsInstance(value['total_bytes'], str)

    def test_missing_path_remains_an_error(self):
        result = run_command(probe_argv('/nonexistent/frce-dashboard-fixture', 'alice', quota=False), timeout=3)
        value = json.loads(result['stdout'])
        self.assertEqual(value['state'], 'missing')
        with self.assertRaises(ValueError):
            parse_filesystem(result['stdout'])

    def test_no_quota_record_is_not_an_unlimited_quota(self):
        for result in [dict(stdout='', stderr='', exit_code=1, timed_out=False),
                       dict(stdout='Disk quotas for user alice (uid 1): none\n', stderr='', exit_code=0, timed_out=False),
                       dict(stdout='', stderr='rpc: Connection refused', exit_code=0, timed_out=False)]:
            quota = parse_system_quota(result, '/home', 'alice')
            self.assertEqual(quota['state'], 'unavailable')
            self.assertIsNone(quota.get('headroom_bytes'))

    def test_finite_quota_in_kib_and_exit_one_for_exceeded_quota(self):
        result = dict(stdout='Disk quotas for user alice (uid 42):\n Filesystem blocks quota limit grace files quota limit grace\n/home 110* 90 100 1700000000 5 0 0 0\n',
                      stderr='', exit_code=1, timed_out=False)
        quota = parse_system_quota(result, '/home', 'alice')
        self.assertEqual(quota['state'], 'finite')
        self.assertEqual(quota['used_bytes'], str(110 * 1024))
        self.assertEqual(quota['hard_bytes'], str(100 * 1024))
        self.assertEqual(quota['headroom_bytes'], '0')
        self.assertTrue(quota['over_hard_limit'])
        self.assertEqual(quota['grace_expires_at'], 1700000000)

    def test_unlimited_requires_an_explicit_zero_limit_record(self):
        result = dict(stdout='Disk quotas for user alice (uid 42):\n Filesystem blocks quota limit grace files quota limit grace\n/home 10 0 0 0 5 0 0 0\n',
                      stderr='', exit_code=0, timed_out=False)
        self.assertEqual(parse_system_quota(result, '/home', 'alice')['state'], 'unlimited')
        self.assertEqual(parse_system_quota(result, '/home', 'other')['state'], 'unavailable')

    def test_filesystem_counters_and_aliases_are_not_summed(self):
        probe = dict(state='ok', total_bytes='1000', used_bytes='500', available_bytes='400', reserved_bytes='100',
                     filesystem_type='nfs4', backend='server:/export', mountpoint='/mount', resolved_path='/mount/a',
                     readable=True, writable=False, searchable=True, inodes_total='100', inodes_available='50',
                     quota=dict(state='unavailable', reason='No record'), account='alice')
        locations = [dict(id='a', path='/mount/a', label='A', host='h', aliases=[]),
                     dict(id='b', path='/mount/b', label='B', host='h2', aliases=[])]
        rows = normalize_filesystems({key: json.dumps(probe) for key in ('a', 'b')}, locations)['locations']
        self.assertFalse(rows[0]['writable'])
        self.assertEqual(rows[1]['same_filesystem_as'], 'a')
        self.assertEqual(rows[0]['available_bytes'], '400')
        probe['available_bytes'] = '900'
        with self.assertRaises(ValueError):
            parse_filesystem(json.dumps(probe))

    def test_one_unreachable_location_does_not_remove_other_locations(self):
        locations = [dict(id='a', path='/a', label='A', host='one', aliases=[]),
                     dict(id='b', path='/b', label='B', host='two', aliases=[])]
        data = normalize_filesystems({'a': None, 'b': None}, locations)
        self.assertEqual(len(data['locations']), 2)
        self.assertTrue(all(row['state'] == 'unavailable' for row in data['locations']))
        self.assertEqual(len(data['diagnostics']), 2)


if __name__ == '__main__':
    unittest.main()

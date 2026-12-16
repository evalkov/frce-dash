import ast
from contextlib import redirect_stdout
from datetime import datetime
import io
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from frce_dashboard import scratch_probe as probe


ACCOUNT = 'fixture'
PATH = '/scratch/cluster_scratch/' + ACCOUNT


def reading(**changes):
    result = dict(account=ACCOUNT, path=PATH, owner_uid=1234, bytes='8192', owned_bytes='4096',
                  entries=3, gaps=0, job_id='12345', node='cn001', observed_at='2000-01-01T12:00:00+00:00')
    result.update(changes)
    return result


def changed(info, **values):
    fields = {key: getattr(info, key) for key in ('st_dev', 'st_ino', 'st_mode', 'st_uid', 'st_nlink',
                                               'st_blocks', 'st_mtime_ns', 'st_ctime_ns')}
    return SimpleNamespace(**dict(fields, **values))


class ScratchProbeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'root'
        self.root.mkdir()
        self.fd = os.open(str(self.root), os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, self.fd)

    def scan(self, **kwargs):
        return probe._scan(self.fd, os.getuid(), time.monotonic()+10, **kwargs)

    def test_allocated_blocks_hardlinks_sparse_files_and_symlink_targets(self):
        data = self.root / 'data'
        data.write_bytes(b'x'*20000)
        os.link(str(data), str(self.root / 'hardlink'))
        sub = self.root / 'nested'
        sub.mkdir()
        child = sub / '.hidden'
        child.write_bytes(b'z'*4096)
        sparse = self.root / 'sparse'
        with sparse.open('wb') as handle:
            handle.truncate(16*1024**2)
        outside = Path(self.temp.name) / 'outside'
        outside.write_bytes(b'y'*100000)
        link = self.root / 'link'
        link.symlink_to(outside)
        directory_link = self.root / 'directory-link'
        directory_link.symlink_to(self.root, target_is_directory=True)
        result = self.scan()
        expected = sum(os.lstat(p).st_blocks*512 for p in [self.root, data, sub, child, sparse, link, directory_link])
        self.assertEqual(int(result['bytes']), expected)
        self.assertEqual(result['owned_bytes'], result['bytes'])
        self.assertEqual(result['entries'], 6)
        self.assertEqual(result['gaps'], 0)
        self.assertLess(int(result['bytes']), sparse.stat().st_size)

    def test_other_owners_are_separate_and_cross_device_entries_are_skipped(self):
        mine, other, mounted = [self.root / name for name in ('mine', 'other', 'mount')]
        for path in (mine, other, mounted):
            path.write_bytes(b'x'*4096)
        real_stat = os.stat
        def inspect(name, *args, **kwargs):
            info = real_stat(name, *args, **kwargs)
            if name == 'other':
                return changed(info, st_uid=os.getuid()+1)
            if name == 'mount':
                return changed(info, st_dev=info.st_dev+1)
            return info
        with patch.object(probe.os, 'stat', side_effect=inspect):
            result = self.scan()
        root_bytes = self.root.stat().st_blocks*512
        self.assertEqual(int(result['bytes']), root_bytes+mine.stat().st_blocks*512+other.stat().st_blocks*512)
        self.assertEqual(int(result['owned_bytes']), root_bytes+mine.stat().st_blocks*512)
        self.assertEqual((result['entries'], result['gaps']), (3, 1))

    def test_permission_gaps_keep_other_measurements_and_do_not_disclose_paths(self):
        (self.root / 'readable').write_bytes(b'x'*4096)
        denied = self.root / 'private-secret'
        denied.mkdir()
        (denied / 'hidden').write_bytes(b'y'*4096)
        real_open = os.open
        def open_dir(name, *args, **kwargs):
            if name == 'private-secret':
                raise PermissionError('unsafe /arbitrary/private-secret')
            return real_open(name, *args, **kwargs)
        with patch.object(probe.os, 'open', side_effect=open_dir):
            result = self.scan()
        self.assertEqual(result['gaps'], 1)
        self.assertGreater(int(result['bytes']), 0)
        self.assertNotIn('private', json.dumps(result))

    def test_directory_replacement_is_not_followed_and_namespace_changes_are_gaps(self):
        child = self.root / 'directory'
        child.mkdir()
        (child / 'secret').write_bytes(b'x'*4096)
        real_fstat = os.fstat
        def replaced(fd):
            info = real_fstat(fd)
            return info if fd == self.fd else changed(info, st_ino=info.st_ino+1)
        with patch.object(probe.os, 'fstat', side_effect=replaced):
            result = self.scan()
        self.assertEqual(result['gaps'], 1)
        self.assertEqual(int(result['bytes']), self.root.stat().st_blocks*512+child.stat().st_blocks*512)
        calls = 0
        def mutation(fd):
            nonlocal calls
            info = real_fstat(fd)
            if fd == self.fd:
                calls += 1
                if calls > 1:
                    return changed(info, st_mtime_ns=info.st_mtime_ns+1)
            return info
        with patch.object(probe.os, 'fstat', side_effect=mutation):
            self.assertGreater(self.scan()['gaps'], 0)

    def test_time_entry_depth_and_inode_state_limits_return_partial_summaries(self):
        sub = self.root / 'nested'
        sub.mkdir()
        (sub / 'inside').write_bytes(b'x'*4096)
        (self.root / 'outside').write_bytes(b'x'*4096)
        expired = probe._scan(self.fd, os.getuid(), time.monotonic()-1)
        self.assertEqual((expired['entries'], expired['gaps']), (0, 1))
        for limits in ({'max_entries': 1}, {'max_depth': 1}, {'max_seen': 1}):
            with self.subTest(limits=limits):
                self.assertGreater(self.scan(**limits)['gaps'], 0)

    def test_python36_scandir_uses_only_the_pinned_directory_descriptor(self):
        (self.root / 'data').write_bytes(b'x'*4096)
        real_scandir = os.scandir
        seen = []
        def proc_directory(path):
            seen.append(path)
            self.assertTrue(path.startswith('/proc/self/fd/'))
            return real_scandir(int(path.rsplit('/', 1)[1]))
        with patch.object(probe.sys, 'version_info', (3,6,8)), patch.object(probe.os, 'scandir', side_effect=proc_directory):
            result = self.scan()
        self.assertEqual(seen, ['/proc/self/fd/'+str(self.fd)])
        self.assertEqual((result['entries'],result['gaps']), (1,0))

    def test_configured_location_and_host_reject_options_commands_and_extra_paths(self):
        with patch.object(probe, '_exchange') as exchange:
            for account, path, host in [
                ('../other', PATH, 'frce'), (ACCOUNT, PATH+'/', 'frce'),
                (ACCOUNT, PATH+'/child', 'frce'), (ACCOUNT, '/scratch/cluster_scratch/other', 'frce'),
                (ACCOUNT, PATH, '-oProxyCommand=bad'), (ACCOUNT, PATH, 'frce;id'),
                (ACCOUNT, PATH, 'other@frce'), ('', PATH, 'frce'), (ACCOUNT, PATH, 'frce\n')]:
                with self.subTest(account=account, path=path, host=host), self.assertRaises(ValueError):
                    probe.measure(account, path, host)
            exchange.assert_not_called()

    def test_root_identity_and_every_path_component_are_checked_without_following_symlinks(self):
        identity = SimpleNamespace(pw_name=ACCOUNT, pw_uid=1234)
        with patch.object(probe.pwd, 'getpwnam', return_value=identity), \
             patch.object(probe.os, 'getuid', return_value=999), \
             patch.object(probe.os, 'geteuid', return_value=1234), patch.object(probe.os, 'open') as opener:
            with self.assertRaises(ValueError):
                probe._open_root(ACCOUNT, PATH)
            opener.assert_not_called()
        info = SimpleNamespace(st_uid=1234, st_mode=stat.S_IFDIR)
        with patch.object(probe.pwd, 'getpwnam', return_value=identity), \
             patch.object(probe.os, 'getuid', return_value=1234), \
             patch.object(probe.os, 'geteuid', return_value=1234), \
             patch.object(probe.os, 'open', side_effect=[100,101,102,103]) as opener, \
             patch.object(probe.os, 'close') as closer, patch.object(probe.os, 'fstat', return_value=info):
            self.assertEqual(probe._open_root(ACCOUNT, PATH), (103,1234))
            self.assertEqual([call.args[0] for call in opener.call_args_list], ['/', 'scratch', 'cluster_scratch', ACCOUNT])
            self.assertTrue(all(call.args[1] & os.O_NOFOLLOW for call in opener.call_args_list))
            self.assertEqual([call.args[0] for call in closer.call_args_list], [100,101,102])

    def test_remote_worker_requires_slurm_and_outputs_only_sanitized_failure_or_summary(self):
        output = io.StringIO()
        with patch.dict(probe.os.environ, {}, clear=True), patch.object(probe, '_open_root') as opener, redirect_stdout(output):
            self.assertEqual(probe._remote_main(ACCOUNT, PATH), 1)
        opener.assert_not_called()
        self.assertEqual(json.loads(output.getvalue()), {'error':'Scratch measurement failed'})
        output = io.StringIO()
        with patch.dict(probe.os.environ, {'SLURM_JOB_ID':'12345','SLURMD_NODENAME':'cn001'}), \
             patch.object(probe, '_open_root', return_value=(os.dup(self.fd), os.getuid())), redirect_stdout(output):
            self.assertEqual(probe._remote_main(ACCOUNT, PATH), 0)
        summary = json.loads(output.getvalue())
        self.assertEqual((summary['job_id'], summary['node']), ('12345','cn001'))
        self.assertIsNotNone(datetime.fromisoformat(summary['observed_at']).utcoffset())

    def test_summary_validation_is_strict_without_expiring_cached_readings(self):
        good = reading()
        self.assertEqual(probe.validate_reading(good, ACCOUNT, PATH), good)
        self.assertIsNot(probe.validate_reading(good, ACCOUNT, PATH), good)
        for changes in [{'account':'other'}, {'path':PATH+'/x'}, {'owner_uid':0}, {'owner_uid':True},
                        {'owner_uid':2**32-1}, {'bytes':8192}, {'bytes':'-1'}, {'bytes':'1e9'},
                        {'owned_bytes':'8193'}, {'entries':True}, {'entries':-1}, {'gaps':-1},
                        {'job_id':'../123'}, {'job_id':123}, {'node':'cn001;cmd'},
                        {'observed_at':'2026-12-16T12:00:00'}, {'observed_at':'broken'}, {'extra':'private'}]:
            with self.subTest(changes=changes), self.assertRaisesRegex(ValueError, '^Invalid scratch measurement summary$'):
                probe.validate_reading(reading(**changes), ACCOUNT, PATH)

    def test_measure_uses_fixed_bounded_srun_and_self_contained_python36_worker(self):
        with patch.object(probe, '_exchange', return_value=json.dumps(reading()).encode()) as exchange:
            self.assertEqual(probe.measure(ACCOUNT, PATH, 'frce'), reading())
        argv, program = exchange.call_args.args
        self.assertEqual(argv[:2], ['ssh','-T'])
        self.assertEqual(argv[-2], 'frce')
        for token in ['timeout --signal=TERM --kill-after=5s 360s', 'srun --partition=short --nodes=1',
                      '--ntasks=1 --cpus-per-task=1 --mem=512M --time=00:05:00', '--immediate=45', '/usr/bin/python3 -I -']:
            self.assertIn(token, argv[-1])
        self.assertNotIn(PATH, argv[-1])
        self.assertNotIn('sudo', argv[-1])
        source = program.decode()
        ast.parse(source, feature_version=(3,6))
        self.assertIn('_remote_main', source)
        self.assertNotIn('def measure', source)
        self.assertNotIn('subprocess', source)

    def test_transport_and_invalid_output_errors_do_not_echo_system_messages(self):
        for response in [b'not-json /arbitrary/secret', b'\xff', b'{"error":"/arbitrary/secret"}']:
            with patch.object(probe, '_exchange', return_value=response), self.assertRaises(ValueError) as error:
                probe.measure(ACCOUNT, PATH, 'frce')
            self.assertNotIn('secret', str(error.exception))
        with patch.object(probe.subprocess, 'Popen', side_effect=OSError('/arbitrary/secret')), self.assertRaises(OSError) as error:
            probe._exchange(['ssh'], b'x')
        self.assertEqual(str(error.exception), 'Scratch measurement transport failed')

    def test_exchange_bounded_stdout_stderr_and_deadline_using_only_local_processes(self):
        # These helpers are local Python children. No ssh/srun process is launched.
        output = probe._exchange([sys.executable, '-c', 'import sys; sys.stdin.buffer.read(); print("ok")'], b'payload')
        self.assertEqual(output.strip(), b'ok')
        for stream in ['stdout','stderr']:
            code = 'import sys; sys.stdin.buffer.read(); sys.'+stream+'.write("x"*20000)'
            with self.subTest(stream=stream), self.assertRaisesRegex(ValueError, 'output limit'):
                probe._exchange([sys.executable, '-c', code], b'payload')
        start = time.monotonic()
        with patch.object(probe, 'LOCAL_SECONDS', 0.05), self.assertRaises(TimeoutError):
            probe._exchange([sys.executable, '-c', 'import time; time.sleep(3)'], b'x'*100000)
        self.assertLess(time.monotonic()-start, 2)


if __name__ == '__main__':
    unittest.main()

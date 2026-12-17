"""Pool 1 Slurm worker and local receipt tests. Never submit to a real cluster."""

import contextlib
import gzip
import io
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from frce_dashboard import pool_inventory as jobs, pool_inventory_worker as worker
from frce_dashboard.collector import atomic_json, load_config
from frce_dashboard.inventory import inventory_path, read_inventory
from frce_dashboard.scan_import import build_inventory, fetch_report, import_job
from frce_dashboard.sources import Sources


def entry(*targets, kind='RAID0'):
    return ('Entry type: file\n+ Type: '+kind+'\n+ Number of storage targets: desired: 4; actual: '+
            str(len(targets))+'\n+ Storage targets:\n'+''.join(f'  + {n}\n' for n in targets)).encode()


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.root = self.directory / 'tree'
        self.root.mkdir()
        self.report = self.directory / 'report'
        self.report.mkdir()

    def test_failed_batch_never_shifts_placement_onto_another_file(self):
        paths = ['space path', 'bad\nfile', 'other', 'mixed', 'mirror']
        seen = []

        def probe(argv, *, input, **kwargs):
            names = input.decode().split('\0')[:-1]
            seen.append(names)
            self.assertTrue(input.endswith(b'\0'))
            self.assertIn('--null',argv)
            failed = 'bad\nfile' in names
            assigned = dict(zip(paths, [entry(3,4), b'', entry(6), entry(3,6), entry(3,kind='BuddyMirror')]))
            return subprocess.CompletedProcess(argv, 3 if failed else 0, b''.join(assigned[n] for n in names),
                                               b'vanished' if failed else b'')
        with patch.object(worker.subprocess, 'run', side_effect=probe):
            checks = list(worker.placements(['beegfs-ctl'], paths, {3,4}))
        self.assertEqual(seen[0],paths)
        self.assertEqual(checks,list(zip(paths,['pool1','unmeasured','other','unmeasured','unmeasured'])))

    def test_real_tree_only_indexes_allocated_pool1_files_and_their_ancestors(self):
        # Names include literal report delimiters. Only the metadata reader is mocked.
        deep = self.root / 'run\t1' / 'output\nset' / 'deep' / 'files'
        deep.mkdir(parents=True)
        original = deep / 'data'
        original.write_bytes(b'x'*4096)
        (self.root/'second link').hardlink_to(original)
        (self.root/'linked-dir').symlink_to(deep, target_is_directory=True)
        (self.root/'linked-file').symlink_to(original)
        (deep/'empty').touch()
        (self.root/'other').mkdir()
        (self.root/'other'/'cold').write_bytes(b'x'*4096)
        (self.root/'mixed').write_bytes(b'x'*4096)
        allocation = original.stat().st_blocks*512
        self.assertGreater(allocation,0)
        def place(command, paths, targets):
            for path in paths:
                yield path, {'cold':'other','mixed':'unmeasured'}.get(Path(path).name,'pool1')
        start = time.monotonic()
        with patch.object(worker,'placements',side_effect=place):
            data = worker.walk(str(self.root),['probe'],{1},2,start+10)
        with contextlib.redirect_stdout(io.StringIO()):
            worker.write_report(self.report,str(self.root),'12',{1},*data)
        config = dict(account='user',hosts={},lab_group='team',beegfs_path=str(self.root))
        cache = self.directory/'latest.json'
        target = inventory_path(config,cache,'1')
        info = build_inventory(self.report,target,str(self.root),'12','1')
        self.assertEqual((info['checked_files'], info['checked_dirs']), (5,6))
        self.assertEqual((info['files'],info['folders'],info['bytes']), (2,5,2*allocation))
        self.assertEqual(info['unreadable'],1)
        self.assertEqual(info['unverified'],1)
        rows = read_inventory(config,cache,dict(pool=['1'],mode=['direct']))['rows']
        self.assertEqual({r['relative'] for r in rows},{'',str(deep.relative_to(self.root))})
        self.assertEqual({r['own'] for r in rows},{str(allocation)})
        with gzip.open(self.report/'all_dirs.tsv.gz','rt') as f:
            contents = f.read()
        self.assertNotIn('/other',contents)
        self.assertNotIn('linked-',contents)
        self.assertNotIn('/data',contents)

    def reported_map(self, names, denied=()):
        root = str(self.root)
        direct = {root+'/'+name: (2**31+5, 1, 1700000000) for name in names}
        gaps = [('Permission denied', root+'/'+path) for path in denied]
        summary = dict(checked_files=len(direct), checked_dirs=1+sum(k.count('/')+1 for k in names),
                       unreadable=len(gaps), pending=0, unverified=0, linked_gib=0, partial=False)
        with contextlib.redirect_stdout(io.StringIO()):
            worker.write_report(self.report, root, '12', {1}, direct, gaps, summary)
        config = dict(account='user', hosts={}, lab_group='team', beegfs_path=root)
        cache = self.directory/'latest.json'
        build_inventory(self.report, inventory_path(config, cache, '1'), root, '12', '1')
        return lambda **params: read_inventory(config, cache, dict(pool=['1'], **{k: [str(v)] for k, v in params.items()}))

    def test_non_utf8_names_keep_distinct_sizes_dates_and_denied_paths(self):
        raw = os.fsdecode(b'run-\xff')
        names = [raw, os.fsdecode(b'run-\xfe'), 'run-�', 'run-%FF', '[bytes] run-%FF']
        read = self.reported_map(names, [raw+'/denied'])
        data = read(mode='direct')
        self.assertEqual(data['snapshot']['encoded_prefix'], '[bytes] ')
        self.assertEqual(len({r['name'] for r in data['rows']}), len(names))
        self.assertEqual(data['tree']['size'], str(len(names)*(2**31+5)))
        folder, = [r for r in data['rows'] if r['gaps']]
        self.assertTrue(folder['newest'])
        self.assertEqual(folder['name'], '[bytes] run-%FF')
        gap, = read(mode='gaps', id=folder['id'])['rows']
        self.assertTrue(gap['path'].endswith('/'+folder['name']+'/denied'))

    def test_long_valid_path_can_be_found_and_opened(self):
        read = self.reported_map(['x/'*1040+'leaf'])
        leaf, = read(q='leaf')['rows']
        self.assertEqual(len(read(id=leaf['id'])['trail']), 1042)

    def test_zero_usage_is_distinct_from_a_failed_query(self):
        (self.root/'cold').write_bytes(b'data')
        path = str(self.root/'cold')
        def scan(state):
            with patch.object(worker,'placements',return_value=[(path,state)]):
                return worker.walk(str(self.root),['probe'],{1},1,time.monotonic()+2)
        with self.assertRaises(ValueError):
            scan('unmeasured')
        direct, gaps, info = scan('other')
        self.assertFalse(direct or gaps)
        self.assertEqual(info['checked_files'],1)

    def test_only_norm_or_short_and_stable_membership_publish_a_report(self):
        with patch.dict(os.environ,SLURM_JOB_ID='12',SLURM_JOB_PARTITION='gpu',SLURM_CPUS_PER_TASK='64',
                        USER='example'), patch.object(worker,'walk',return_value=()) as walk, \
                patch.object(worker,'pool_targets',side_effect=[{1},{2}]), patch.object(worker,'write_report') as write:
            with self.assertRaisesRegex(ValueError,'CPU'):
                worker.run('/mnt/beegfs/team','/etc/bee.conf')
            walk.assert_not_called()
            os.environ['SLURM_JOB_PARTITION']='norm'
            with contextlib.redirect_stdout(io.StringIO()), \
                    patch.object(worker.os,'getcwd',return_value='/scratch/cluster_scratch/example/beegfs_scan'), \
                    patch.object(worker.os.path,'realpath',side_effect=lambda x:x):
                with self.assertRaisesRegex(ValueError,'changed'):
                    worker.run('/mnt/beegfs/team','/etc/bee.conf')
            self.assertEqual(walk.call_args.args[3],16)
            write.assert_not_called()


class Pool1JobTests(unittest.TestCase):
    def setUp(self):
        self.config = load_config(Path(__file__).parent/'fixtures/config.json')
        self.cache = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()/'latest.json'
        self.scan = jobs.Pool1Scan(self.config,self.cache)
        self.run = self.enterContext(patch.object(jobs.subprocess,'run'))

    def test_refreshing_checks_no_folders_and_checking_idle_does_not_submit(self):
        self.assertNotIn('project_hints',dict(Sources(self.config).commands('quotas')))
        self.assertEqual(self.scan.update('check'),dict(state='idle'))
        for bad in ('','/','/mnt/beegfs/','/mnt/beegfs/../other','/mnt/beegfs/a//b','/other/a'):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                jobs.Pool1Scan(dict(self.config,beegfs_path=bad),self.cache)
        self.run.assert_not_called()

    def test_cli_start_checks_the_other_services_folder_lock(self):
        from frce_dashboard.folders import FolderMonitor

        legacy = FolderMonitor(self.config, self.cache.parent)
        self.addCleanup(legacy.close)
        descriptor = legacy._lock_scan()
        self.assertIsNotNone(descriptor)
        self.run.return_value = subprocess.CompletedProcess([], 0, '1234\n', '')
        try:
            with self.assertRaisesRegex(ValueError, 'folder scan'):
                self.scan.update('start')
            self.run.assert_not_called()
        finally:
            os.close(descriptor)
        with patch.object(jobs, '_submit', return_value='1234'):
            self.assertEqual(self.scan.update('start')['job'], '1234')

    def test_only_one_submission_even_across_restarts(self):
        self.run.return_value = subprocess.CompletedProcess([],0,'1234;site\n','')
        value = self.scan.update('start')
        self.assertEqual(value,dict(job='1234',state='queued'))
        self.assertEqual(self.scan.receipt.stat().st_mode & 0o777,0o600)
        another = jobs.Pool1Scan(self.config,self.cache)
        self.assertEqual(another.update('start'),value)
        self.run.assert_called_once()
        argv, script = self.run.call_args.args[0],self.run.call_args.kwargs['input']
        self.assertIn('StrictHostKeyChecking=yes',argv)
        self.assertIn('BatchMode=yes',argv)
        self.assertIn('squeue -h',argv[-1])
        self.assertIn('sbatch --parsable',argv[-1])
        self.assertNotIn('os.scandir',argv[-1])
        self.assertIn('#SBATCH --partition=norm',script)
        self.assertIn('#SBATCH --cpus-per-task=16',script)
        self.assertNotIn(self.config['service_account'],script)
        program = script.split("<<'POOL1_PROGRAM'\n",1)[1].rsplit('POOL1_PROGRAM',1)[0]
        compile(program,'<slurm-worker>','exec')

    def test_checks_are_scoped_throttled_and_never_resubmit_on_failure(self):
        atomic_json(self.scan.receipt,dict(job='1234',state='queued'))
        self.run.return_value = subprocess.CompletedProcess([],0,
            '1234|other|other|RUNNING\n','')
        with self.assertRaises(ValueError):
            self.scan.update('check')
        self.assertEqual(self.scan.status()['state'],'queued')
        self.run.return_value = subprocess.CompletedProcess([],0,
            f"1234|beegfs_pool1|{self.config['account']}|RUNNING\n"
            "99s · 300 checked · 30 Pool 1 files · 5 folders · 2 gaps · 3 files/s\n",'')
        value = self.scan.update('check')
        self.assertEqual((value['state'],value['checked'],value['matched']),('running',300,30))
        self.assertEqual(self.scan.update('check'),value)
        self.assertEqual(self.run.call_count,2)
        self.run.return_value = subprocess.CompletedProcess([],0,
            f"1234|beegfs_pool1|{self.config['account']}|CANCELLED by user\n",'')
        with patch.object(jobs.time,'time',return_value=value['checked_at']+60):
            self.assertEqual(self.scan.update('check')['state'],'failed')
        self.assertEqual(self.scan.update('check')['state'],'failed')
        self.assertEqual(self.run.call_count,3)
        for call in self.run.call_args_list:
            self.assertNotIn('sbatch',call.args[0][-1])

    def test_completion_imports_only_the_requested_report_and_retries_safely(self):
        atomic_json(self.scan.receipt,dict(job='1234',state='running'))
        self.run.return_value = subprocess.CompletedProcess([],0,
            f"1234|beegfs_pool1|{self.config['account']}|COMPLETED\n",'')
        with patch.object(jobs,'fetch_report',side_effect=OSError('offline')):
            with self.assertRaises(OSError):
                self.scan.update('check')
        saved = self.scan.status()
        self.assertEqual(saved['state'],'ready')
        with patch.object(jobs.time,'time',return_value=saved['checked_at']+60), \
                patch.object(jobs,'fetch_report') as fetch:
            self.assertEqual(self.scan.update('check')['state'],'idle')
            fetch.assert_called_once_with(self.config,self.cache,'1234','1')
        self.assertFalse(self.scan.receipt.exists())
        self.run.assert_called_once()

    def test_manual_import_and_dashboard_cannot_publish_over_each_other(self):
        from types import SimpleNamespace

        profiles = SimpleNamespace(setup=False, config=self.config, paths=lambda config: (self.cache, None))
        atomic_json(self.scan.receipt, dict(job='1234', state='ready'))

        def manual(*args):
            self.assertEqual(self.scan.update('check')['state'], 'ready')
            return {'job': '1234'}

        with patch('frce_dashboard.scan_import.fetch_report', side_effect=manual), \
                patch.object(jobs, 'fetch_report') as automatic:
            self.assertEqual(import_job(profiles, '1234', '1')['job'], '1234')
            automatic.assert_not_called()
        self.assertEqual(self.scan.status()['state'], 'idle')

    def test_submit_does_not_lose_an_unimported_receipt(self):
        saved = dict(job='1234', state='ready')
        atomic_json(self.scan.receipt, saved)
        with patch.object(jobs, '_submit', return_value='1235') as submit:
            self.assertEqual(self.scan.update('start'), saved)
            with self.assertRaisesRegex(ValueError, 'ready'):
                self.scan.update('start', replace_ready='9876')
            submit.assert_not_called()
            self.assertEqual(self.scan.update('start', replace_ready='1234'), dict(job='1235', state='queued'))
            submit.assert_called_once_with(self.config)

    def test_invalid_job_cannot_reach_ssh_or_scp(self):
        for bad in ('0','../1','1;hostname','1\n2','-q'):
            with self.subTest(bad=bad):
                atomic_json(self.scan.receipt,dict(job=bad,state='running'))
                self.assertEqual(self.scan.update('check')['state'],'failed')
                with self.assertRaises(ValueError):
                    jobs._progress(self.config,bad)
                with self.assertRaises(ValueError):
                    fetch_report(self.config,self.cache,bad,'1')
        self.run.assert_not_called()

    def test_invalid_report_allows_a_fresh_update_without_touching_the_map(self):
        atomic_json(self.scan.receipt,dict(job='1234',state='ready'))
        target=inventory_path(self.config,self.cache,'1')
        target.write_bytes(b'existing')
        with patch.object(jobs,'fetch_report',side_effect=ValueError('wrong root')):
            with self.assertRaisesRegex(ValueError,'saved map is unchanged'):
                self.scan.update('check')
        self.assertEqual(self.scan.status()['state'],'failed')
        self.assertEqual(target.read_bytes(),b'existing')
        self.run.assert_not_called()
        with patch.object(jobs,'_submit',return_value='1235'):
            self.assertEqual(self.scan.update('start'),dict(job='1235',state='queued'))

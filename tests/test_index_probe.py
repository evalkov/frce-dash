import os
from pathlib import Path
import tempfile
import unittest
import subprocess
import sys
import json
from unittest.mock import patch

from frce_dashboard.index_probe import Inspector


class ProbeTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.root=Path(self.temp.name).resolve()
        self.queries=[]
        self.batches=[]
        self.pool={}
        def placements(paths):
            self.batches.append(paths)
            self.queries.extend(paths)
            return {p:self.pool.get(p,'pool1') for p in paths}
        self.probe=Inspector(dict(root=str(self.root),targets=[11]),placements)

    def tearDown(self):
        self.temp.cleanup()

    def run_command(self,**command):
        events=[]
        done=self.probe.execute(command,events.append)
        return events,done

    def snapshot(self):
        events,done=self.run_command(op='snapshot',path=str(self.root),shallow=False)
        self.assertTrue(done['complete'],events)
        return [e for e in events if e['kind']=='file'],done['stamp']

    def test_large_reuse_request_splits_changed_files_into_bounded_placement_queries(self):
        rows=[]
        for number in range(130):
            path=self.root/str(number)
            path.write_bytes(b'x')
            rows.append(dict(path=str(path),stamp='changed'))
        events,done=self.run_command(op='files',files=rows)
        self.assertTrue(done['complete'])
        self.assertEqual([len(batch) for batch in self.batches],[64,64,2])
        self.assertCountEqual([e['path'] for e in events if e['kind']=='file'],
                              [r['path'] for r in rows])

    def test_quiet_pass_reuses_placement_but_in_place_growth_is_detected(self):
        path=self.root/'file'
        path.write_bytes(b'x')
        files,stamp=self.snapshot()
        self.queries.clear()
        events,done=self.run_command(op='files',files=files)
        self.assertTrue(done['complete'])
        self.assertEqual(self.queries,[])
        self.assertTrue(events[0]['reused'])
        path.write_bytes(b'x'*10000)
        checked,_=self.run_command(op='inspect',paths=[str(self.root)])
        self.assertEqual(checked[0]['stamp'],stamp,'File growth does not modify the parent directory')
        events,done=self.run_command(op='files',files=files)
        self.assertEqual(len(self.queries),1)
        self.assertEqual(events[0]['logical'],10000)

    def test_file_owner_comes_from_lstat_for_snapshots_levels_and_reuse(self):
        path=self.root/'data'
        path.write_bytes(b'data')
        owner=path.stat().st_uid
        with patch('frce_dashboard.index_probe.os.getuid',return_value=owner+1):
            files,stamp=self.snapshot()
            levels,_=self.run_command(op='levels',scopes=[
                dict(path=str(self.root),service=True,shallow=True)])
            self.queries.clear()
            reused,_=self.run_command(op='files',files=[dict(files[0],uid=owner+1)])
        self.assertNotIn(':uid=',stamp)
        for record in (files[0],levels[0],reused[0]):
            self.assertEqual(record['uid'],owner)
            self.assertTrue(record['stamp'].endswith(':uid='+str(owner)))
        self.assertTrue(reused[0]['reused'])
        self.assertEqual(self.queries,[])

    def test_legacy_stamp_gains_owner_during_reuse_without_placement_check(self):
        path=self.root/'data'
        path.write_bytes(b'data')
        files,_=self.snapshot()
        previous=files[0].copy()
        previous.pop('uid',None)
        previous['stamp']=previous['stamp'].split(':uid=')[0]
        self.queries.clear()
        events,done=self.run_command(op='files',files=[previous])
        self.assertTrue(done['complete'])
        self.assertTrue(events[0]['reused'])
        self.assertEqual(events[0]['verified'],previous['verified'])
        self.assertEqual(events[0]['uid'],path.stat().st_uid)
        self.assertEqual(events[0]['stamp'],files[0]['stamp'])
        self.assertEqual(self.queries,[])

    def test_changed_file_owner_invalidates_reuse(self):
        path=self.root/'data'
        path.write_bytes(b'data')
        files,_=self.snapshot()
        owner=path.stat().st_uid
        previous=dict(files[0],uid=owner+1,stamp=files[0]['stamp'].split(':uid=')[0]+':uid='+str(owner+1))
        self.queries.clear()
        events,done=self.run_command(op='files',files=[previous])
        self.assertTrue(done['complete'])
        self.assertFalse(events[0]['reused'])
        self.assertEqual(events[0]['uid'],owner)
        self.assertEqual(self.queries,[str(path)])

    def test_new_nested_directories_and_changed_namespace_are_discovered(self):
        _,before=self.snapshot()
        child=self.root/'nested'
        child.mkdir()
        (child/'new').write_bytes(b'data')
        events,done=self.run_command(op='snapshot',path=str(self.root),shallow=False)
        self.assertTrue(done['complete'])
        self.assertNotEqual(done['stamp'],before)
        self.assertEqual([e['path'] for e in events if e['kind']=='child'],[str(child)])
        events,done=self.run_command(op='snapshot',path=str(child),shallow=False)
        self.assertEqual([e['path'] for e in events if e['kind']=='file'],[str(child/'new')])

    def test_renamed_and_replaced_files_refresh_identity_and_placement(self):
        original=self.root/'old'
        original.write_bytes(b'old')
        before,_=self.snapshot()
        original.rename(self.root/'renamed')
        original.write_bytes(b'new')
        files,_=self.snapshot()
        self.assertEqual({Path(e['path']).name for e in files},{'old','renamed'})
        old=next(e for e in files if e['path']==str(original))
        self.assertNotEqual(old['identity'],before[0]['identity'])
        self.pool[str(original)]='other'
        files,_=self.snapshot()
        self.assertEqual([Path(e['path']).name for e in files],['renamed'])

    def test_symlinks_are_excluded_and_sparse_bytes_are_allocated_bytes(self):
        path=self.root/'sparse'
        with path.open('wb') as file:
            file.write(b'data')
            file.truncate(8*1024*1024)
        (self.root/'alias').symlink_to(path)
        (self.root/'dir-alias').symlink_to(self.root,target_is_directory=True)
        files,_=self.snapshot()
        self.assertEqual(len(files),1)
        self.assertEqual(files[0]['allocated'],path.stat().st_blocks*512)

    def test_zero_allocation_outside_pool_is_watched_for_later_growth(self):
        path=self.root/'zero'
        path.touch()
        self.pool[str(path)]='other'
        files,_=self.snapshot()
        self.assertEqual(files[0]['placement'],'watch')
        self.pool[str(path)]='pool1'
        path.write_bytes(b'data')
        events,done=self.run_command(op='files',files=files)
        self.assertEqual(events[0]['placement'],'pool1')

    def test_permission_failure_is_not_a_confirmed_deletion(self):
        with patch('frce_dashboard.index_probe.os.scandir',side_effect=PermissionError('Denied')):
            events,done=self.run_command(op='snapshot',path=str(self.root),shallow=False)
        self.assertFalse(done['complete'])
        self.assertEqual(events[0]['kind'],'gap')

    def test_missing_directory_is_confirmed_only_with_accessible_parent(self):
        path=str(self.root/'gone')
        events,_=self.run_command(op='inspect',paths=[path])
        self.assertEqual(events[0]['state'],'missing')
        with patch('frce_dashboard.index_probe.os.scandir',side_effect=PermissionError('Denied')):
            events,_=self.run_command(op='inspect',paths=[path])
        self.assertEqual(events[0]['state'],'error')

    def test_unobserved_placement_remains_cached_until_full_verification(self):
        path=self.root/'file'
        path.write_bytes(b'data')
        files,_=self.snapshot()
        self.pool[str(path)]='other'
        events,done=self.run_command(op='files',files=files)
        self.assertTrue(events[0]['reused'])
        self.assertEqual(events[0]['verified'],files[0]['verified'])
        fresh,_=self.snapshot()
        self.assertEqual(fresh,[])

    def test_file_changed_during_placement_query_is_not_published(self):
        path=self.root/'racing'
        path.write_bytes(b'data')
        def racing(paths):
            path.write_bytes(b'changed'*100)
            return {p:'pool1' for p in paths}
        self.probe.placements=racing
        events,done=self.run_command(op='snapshot',path=str(self.root),shallow=False)
        self.assertFalse(done['complete'])
        self.assertFalse(any(e['kind']=='file' for e in events))

    def test_levels_honor_account_scopes_and_depth_from_the_lab_root(self):
        folders=['','projects','projects/project','projects/project/job','projects/project/job/maps',
                 'projects/other-account','user','user/a','user/a/b','user/a/b/c','another-user']
        for name in folders:
            folder=self.root/name
            folder.mkdir(exist_ok=True)
            (folder/'data').write_bytes(b'bytes')
        scopes=[dict(path=str(self.root/name),shallow=shallow,service=True)
                for name,shallow in [('projects/project',False),('user',False),('',True),('projects',True)]]
        with patch('frce_dashboard.index_probe.os.scandir',wraps=os.scandir) as scan:
            events,done=self.run_command(op='levels',scopes=scopes)
        expected={str(self.root/name) for name in
                  ('','projects','projects/project','projects/project/job','user','user/a','user/a/b')}
        self.assertTrue(done['complete'],events)
        self.assertEqual({call[0][0] for call in scan.call_args_list},expected)
        self.assertEqual(set(self.queries),{path+'/data' for path in expected})
        covered=[e['path'] for e in events if e['kind']=='covered']
        self.assertCountEqual(covered,expected)
        self.assertLess(covered.index(str(self.root/'user')), covered.index(str(self.root/'user/a')))
        self.assertEqual({e['kind'] for e in events},{'covered','file'})

    def test_level_rotation_finds_deep_allocations_before_all_projects_have_been_opened(self):
        scopes = []
        for branch in ('wide','small','third'):
            for i in range(120 if branch=='wide' else 2):
                project=self.root/branch/str(i)
                (project/'run').mkdir(parents=True)
                (project/'run'/'data').write_bytes(b'x')
                scopes.append(dict(path=str(project),shallow=False,service=False))
        opened=[]
        scan=os.scandir
        def record(path):
            opened.append(Path(path).relative_to(self.root).parts)
            return scan(path)
        with patch('frce_dashboard.index_probe.os.scandir',side_effect=record):
            events,done=self.run_command(op='levels',scopes=scopes,discover=True)
        self.assertTrue(done['complete'])
        self.assertEqual({p[0] for p in opened[:6] if len(p)==3}, {'wide','small','third'})
        self.assertEqual(len(opened),len(set(opened)))
        self.assertEqual(len(opened),248)
        self.assertEqual(sum(e['kind']=='discovered' for e in events),124)
        self.assertEqual(sum(e['kind']=='file' for e in events),124)
        self.assertLessEqual(len(self.batches),5)

    def test_a_large_open_listing_yields_to_siblings_without_early_coverage(self):
        scopes=[]
        # Regardless of order, two large directories must overlap in progress.
        for name in ('one','two'):
            branch=self.root/name
            branch.mkdir()
            for i in range(550):
                (branch/str(i)).touch()
            scopes.append(dict(path=str(branch),shallow=True,service=False))
        events,done=self.run_command(op='levels',scopes=scopes)
        self.assertTrue(done['complete'])
        first_closed=next(i for i,e in enumerate(events) if e['kind']=='covered')
        touched={os.path.dirname(e['path']) for e in events[:first_closed] if e['kind']=='file'}
        self.assertEqual(len(touched),2)
        self.assertEqual(len({os.path.dirname(p) for p in self.queries[:512]}), 2)
        self.assertEqual(len(set(self.queries)),1100)
        self.assertEqual(len(self.queries),1100)
        self.assertTrue(all(len(batch)<=256 for batch in self.batches))
        for scope in scopes:
            here=[e for e in events if e['path']==scope['path'] or os.path.dirname(e['path'])==scope['path']]
            self.assertEqual(here[-1]['kind'],'covered')
            self.assertEqual(sum(e['kind']=='file' for e in here),550)

    def test_levels_continuation_reopens_only_parents_needed_to_find_uncovered_folders(self):
        project=self.root/'user'/'project'
        finished=project/'done'
        pending=project/'pending'
        finished.mkdir(parents=True)
        pending.mkdir()
        covered=[self.root,project.parent,project,finished]
        for path in covered+[pending]:
            (path/'data').write_bytes(b'data')
        scopes=[dict(path=str(self.root),shallow=True,service=False),
                dict(path=str(project.parent),shallow=False,service=False)]
        with patch('frce_dashboard.index_probe.os.scandir',wraps=os.scandir) as scan:
            events,done=self.run_command(op='levels',scopes=scopes,covered=list(map(str,covered)))
        self.assertTrue(done['complete'],events)
        self.assertEqual([call[0][0] for call in scan.call_args_list],
                         [str(project.parent),str(project),str(pending)])
        self.assertEqual(self.queries,[str(pending/'data')])
        self.assertEqual([(e['kind'],e['path']) for e in events],
                         [('file',str(pending/'data')),('covered',str(pending))])

    def test_levels_batch_across_folders_and_stream_coverage_before_the_end(self):
        for i in range(140):
            folder=self.root/str(i)
            folder.mkdir()
            (folder/'file').write_bytes(b'data')
        events=[]
        scans_at_coverage=[]
        def output(event):
            events.append(event)
            if event['kind']=='covered' and event['path']!=str(self.root):
                scans_at_coverage.append(len(self.queries))
        done=self.probe.execute(dict(op='levels',scopes=[
            dict(path=str(self.root),service=False,shallow=False)]),output)
        self.assertTrue(done['complete'])
        self.assertEqual(done['metrics']['placement_files'],140)
        self.assertLessEqual(len(self.batches),3)
        self.assertLess(scans_at_coverage[0],140)
        self.assertEqual(len(scans_at_coverage),140)
        self.assertEqual(sum(e['kind']=='file' for e in events),140)

    def test_continuation_skips_finished_children_of_an_interrupted_parent(self):
        parent=self.root/'branch'/'project'
        finished=parent/'done'
        waiting=parent/'next'
        finished.mkdir(parents=True)
        waiting.mkdir()
        for path in (parent,finished,waiting):
            (path/'file').write_bytes(b'data')
        with patch('frce_dashboard.index_probe.os.scandir',wraps=os.scandir) as scan:
            events,done=self.run_command(op='levels',scopes=[dict(path=str(parent),shallow=False)],
                                         skip=[str(finished)],discover=True)
        self.assertTrue(done['complete'])
        self.assertEqual([call.args[0] for call in scan.call_args_list], [str(parent),str(waiting)])
        self.assertCountEqual(self.queries,[str(parent/'file'),str(waiting/'file')])
        self.assertEqual([e['path'] for e in events if e['kind']=='discovered'], [str(waiting)])

    def test_levels_skip_symlinks_and_other_placements_and_keep_sibling_coverage(self):
        for name in ('denied','ok','mixed','other'):
            (self.root/name).mkdir()
            (self.root/name/'file').write_bytes(b'data')
        (self.root/'alias').symlink_to(self.root/'ok',target_is_directory=True)
        (self.root/'ok'/'alias').symlink_to(self.root/'ok'/'file')
        (self.root/'other'/'empty').touch()
        self.pool={str(self.root/'mixed'/'file'):'unmeasured',str(self.root/'other'/'file'):'other',
                   str(self.root/'other'/'empty'):'other'}
        original=os.scandir
        def scan(path):
            if path==str(self.root/'denied'):
                raise PermissionError('Access denied')
            return original(path)
        with patch('frce_dashboard.index_probe.os.scandir',side_effect=scan):
            events,done=self.run_command(op='levels',scopes=[
                dict(path=str(self.root),service=False,shallow=False)])
        self.assertFalse(done['complete'])
        self.assertEqual([e['path'] for e in events if e['kind']=='file'],[str(self.root/'ok'/'file')])
        self.assertEqual({e['path'] for e in events if e['kind']=='gap'},
                         {str(self.root/'denied'),str(self.root/'mixed')})
        self.assertEqual({e['path'] for e in events if e['kind']=='covered'},
                         {str(self.root),str(self.root/'ok'),str(self.root/'other')})

    def test_levels_only_confirm_directories_stable_through_verification(self):
        (self.root/'file').write_bytes(b'data')
        def racing(paths):
            (self.root/'new').touch()
            return {p:'pool1' for p in paths}
        self.probe.placements=racing
        events,done=self.run_command(op='levels',scopes=[
            dict(path=str(self.root),service=False,shallow=True)])
        self.assertFalse(done['complete'])
        self.assertFalse(any(e['kind']=='covered' for e in events))
        self.assertEqual([e['path'] for e in events if e['kind']=='gap'],[str(self.root)])

    def test_levels_continue_after_a_placement_batch_failure(self):
        for name in ('bad','ok'):
            (self.root/name).mkdir()
            (self.root/name/'file').write_bytes(b'data')
        def placements(paths):
            if str(self.root/'bad'/'file') in paths:
                raise ValueError('Incomplete placement response')
            return {p:'pool1' for p in paths}
        self.probe.placements=placements
        events,done=self.run_command(op='levels',scopes=[
            dict(path=str(self.root),service=False,shallow=False)])
        self.assertFalse(done['complete'])
        self.assertEqual([e['path'] for e in events if e['kind']=='gap'],[str(self.root/'bad')])
        self.assertEqual([e['path'] for e in events if e['kind']=='covered'],
                         [str(self.root),str(self.root/'ok')])

    def test_levels_large_directory_is_not_covered_if_an_early_batch_failed(self):
        for i in range(300):
            (self.root/str(i)).touch()
        def placements(paths):
            self.batches.append(paths)
            if len(self.batches)==1:
                raise subprocess.TimeoutExpired('placement',30)
            return {p:'pool1' for p in paths}
        self.probe.placements=placements
        events,done=self.run_command(op='levels',scopes=[
            dict(path=str(self.root),service=False,shallow=True)])
        self.assertFalse(done['complete'])
        self.assertEqual(sum(len(batch) for batch in self.batches),300)
        self.assertTrue(any(e['kind']=='file' for e in events))
        self.assertFalse(any(e['kind']=='covered' for e in events))
        self.assertEqual([e['path'] for e in events if e['kind']=='gap'],[str(self.root)])

    def test_remote_protocol_finishes_and_eof_cancels_without_daemon_io_crash(self):
        (self.root/'file').write_bytes(b'data')
        program=('from frce_dashboard.index_probe import run_index_probe; '
                 'run_index_probe('+repr(dict(root=str(self.root),targets=[11]))+', '
                 'placements=lambda paths:{p:"pool1" for p in paths},verify_mount=False)')
        process=subprocess.Popen([sys.executable,'-u','-c',program],stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
        try:
            self.assertEqual(json.loads(process.stdout.readline())['kind'],'ready')
            process.stdin.write(json.dumps(dict(op='snapshot',path=str(self.root)))+'\n')
            process.stdin.flush()
            events=[]
            for line in process.stdout:
                event=json.loads(line)
                events.append(event)
                if event['kind']=='done':
                    break
            self.assertTrue(events[-1]['complete'])
            self.assertEqual(sum(e['kind']=='file' for e in events),1)
            process.stdin.close()
            self.assertEqual(process.wait(timeout=5),2)
            self.assertEqual(process.stderr.read(),'')
        finally:
            if process.poll() is None:
                process.kill()
            process.wait()
            process.stdin.close()
            process.stdout.close()
            process.stderr.close()


if __name__=='__main__':
    unittest.main()

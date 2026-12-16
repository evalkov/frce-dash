from pathlib import Path
import json
import tempfile
import unittest
from unittest.mock import patch

from frce_dashboard.folder_index import FolderIndex
from frce_dashboard.index_probe import Inspector
from frce_dashboard.index_scan import batches, collect_indexed


class CollectionTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.root=Path(self.temp.name).resolve()/'lab'
        self.root.mkdir()
        self.index=FolderIndex(Path(self.temp.name)/'index.sqlite',str(self.root))
        self.queries=[]
        self.timeout_path=None
        self.denied=False
        self.events=[]

    def tearDown(self):
        self.temp.cleanup()

    def preflight(self,config):
        return [11],dict(host='fake',gaps=[],scopes=[dict(path=str(self.root),shallow=False,service=False)])

    def factory(self,config,host,targets,service,stopped,deadline):
        outer=self
        def placements(paths):
            if outer.denied and any('/child/' in p for p in paths):
                raise PermissionError('Placement permission denied')
            outer.queries.extend(paths)
            return {p:'pool1' for p in paths}
        class Session:
            inspector=Inspector(dict(root=str(outer.root)),placements)
            def __enter__(self): return self
            def __exit__(self,*args): pass
            def request(self,command):
                if outer.timeout_path and command.get('path')==outer.timeout_path:
                    raise TimeoutError('Fixture deadline')
                events=[]
                done=self.inspector.execute(command,events.append)
                yield from events
                yield done
        return Session()

    def collect(self,full=False):
        collect_indexed({},self.index,lambda:False,self.events.append,full,
                        preflight_fn=self.preflight,session_factory=self.factory)

    def test_full_then_incremental_tracks_growth_and_new_files_without_quiet_queries(self):
        child=self.root/'child'
        child.mkdir()
        (child/'file').write_bytes(b'data')
        self.collect()
        self.assertFalse(self.index.status()['active'])
        self.assertEqual(len(self.queries),1)
        self.queries.clear()
        self.collect()
        self.assertEqual(self.index.status()['mode'],'incremental')
        self.assertEqual(self.queries,[])
        (child/'file').write_bytes(b'changed'*100)
        self.collect()
        self.assertEqual(len(self.queries),1)
        (child/'new').write_bytes(b'new')
        self.collect()
        self.assertEqual({Path(r['path']).name for r in self.index.files()},{'file','new'})

    def test_background_updates_known_files_without_repeating_the_initial_walk(self):
        child=self.root/'child'
        child.mkdir()
        (child/'a').write_bytes(b'abc')
        (self.root/'b').write_bytes(b'def')
        self.timeout_path=str(child)
        with self.assertRaises(TimeoutError):
            self.collect()
        self.timeout_path=None
        self.queries.clear()
        # Simulate previously indexed files with no owner stamp.
        with self.index.connect() as db:
            db.execute("UPDATE entries SET stamp=SUBSTR(stamp,1,INSTR(stamp,':uid=')-1)")
            db.execute('UPDATE directories SET checked_at=100 WHERE checked_at IS NOT NULL')
        collect_indexed({},self.index,lambda:False,self.events.append,budget=600,hints=[],
                        preflight_fn=self.preflight,session_factory=self.factory)
        self.assertEqual(self.queries,[str(child/'a')])
        self.assertEqual(len(list(self.index.files())),2)
        self.assertTrue(all(':uid=' in f['stamp'] for f in self.index.files()))
        self.assertFalse(self.index.status()['active'])
        self.assertTrue(self.events[-1]['batch_checked']>=2)

    def test_background_disconnect_keeps_pending_work_and_last_verified_data(self):
        def unavailable(*args):
            raise OSError('transient connection loss')
        with self.assertRaises(OSError):
            collect_indexed({},self.index,lambda:False,self.events.append,budget=600,hints=[],
                            preflight_fn=self.preflight,session_factory=unavailable)
        self.assertEqual(self.index.status()['pending'],1)
        self.assertEqual(self.index.status()['completed'],0)
        self.assertTrue(self.index.status()['active'])

    def test_reuse_requests_fit_the_ssh_protocol_even_for_long_unicode_paths(self):
        rows=[dict(path='目录'*200+str(i)) for i in range(550)]
        requests=list(batches(rows,512))
        self.assertEqual([r for batch in requests for r in batch],rows)
        self.assertTrue(all(len(json.dumps(dict(op='files',files=batch)))<1000000 for batch in requests))
        self.assertEqual([len(b) for b in batches([{}]*513,512)],[512,1])

    def test_slow_folder_shows_live_checks_without_counting_them_twice(self):
        for name in ('a','b'):
            (self.root/name).write_bytes(b'data')
        clock=[0.]
        def slow(*args):
            session=self.factory(*args)
            request=session.request
            def pulse(command):
                if command['op']=='snapshot':
                    for n in (1,3):
                        clock[0]+=10
                        yield dict(kind='heartbeat',inflight_files=n)
                yield from request(command)
            session.request=pulse
            return session
        with patch('frce_dashboard.index_scan.time.monotonic',side_effect=lambda:clock[0]):
            collect_indexed({},self.index,lambda:False,self.events.append,budget=600,hints=[],
                            preflight_fn=self.preflight,session_factory=slow)
        progress=[e for e in self.events if e['kind']=='progress']
        self.assertEqual([e['files'] for e in progress if not e['completed']],[0,1,3])
        self.assertEqual(progress[-1]['files'],4)
        self.assertEqual(self.index.cycle_info()['metrics']['files_checked'],4)

    def test_timeout_resumes_remaining_directories_without_restarting_completed_root(self):
        child=self.root/'child'
        child.mkdir()
        (self.root/'rootfile').write_bytes(b'data')
        (child/'file').write_bytes(b'data')
        self.timeout_path=str(child)
        with self.assertRaises(TimeoutError): self.collect()
        self.assertEqual([r['path'] for r in self.index.tasks()],[str(child)])
        progress=[event for event in self.events if event['kind']=='progress']
        self.assertEqual(progress[-1]['completed'],self.index.status()['completed'])
        self.timeout_path=None
        self.queries.clear()
        self.collect()
        self.assertEqual(self.queries,[str(child/'file')])

    def test_failed_full_directory_is_fully_retried_in_next_daily_update(self):
        child=self.root/'child'
        child.mkdir()
        (child/'file').write_bytes(b'data')
        self.collect()
        self.denied=True
        self.collect(full=True)
        self.assertTrue(self.index.gaps())
        self.assertEqual(len(list(self.index.files())),1)
        self.denied=False
        self.queries.clear()
        self.collect()
        self.assertIn(str(child/'file'),self.queries)
        self.assertFalse(self.index.gaps())

    def test_removed_tree_is_not_revisited_from_a_stale_inspection_batch(self):
        child=self.root/'child'
        child.mkdir()
        nested=child/'nested'
        nested.mkdir()
        (nested/'file').write_bytes(b'data')
        self.collect()
        (nested/'file').unlink()
        nested.rmdir()
        child.rmdir()
        self.collect()
        self.assertFalse(list(self.index.files()))
        self.assertFalse(self.index.gaps())

    def test_unavailable_account_does_not_starve_accessible_folders(self):
        scopes=[]
        for i in range(70):
            path=self.root/('a%02d'%i)
            path.mkdir()
            scopes.append(dict(path=str(path),shallow=False,service=True))
        accessible=self.root/'zz-accessible'
        accessible.mkdir()
        (accessible/'file').write_bytes(b'data')
        scopes.append(dict(path=str(accessible),shallow=False,service=False))
        self.preflight=lambda config:([11],dict(host='fake',gaps=[],scopes=scopes))
        original=self.factory
        def factory(config,host,targets,service,stopped,deadline):
            if service:
                raise OSError('Service account unavailable')
            return original(config,host,targets,service,stopped,deadline)
        self.factory=factory
        self.collect()
        self.assertEqual([r['path'] for r in self.index.files()],[str(accessible/'file')])
        self.assertTrue(self.index.gaps())
        self.assertFalse(self.index.status()['active'])

    def test_fast_directories_publish_exact_progress_per_batch_without_per_directory_counts(self):
        for i in range(128):
            (self.root/str(i)).mkdir()
        with patch('frce_dashboard.index_scan.time.monotonic',return_value=100), \
                patch.object(self.index,'status',wraps=self.index.status) as status:
            self.collect()
        progress=[event for event in self.events if event['kind']=='progress']
        self.assertEqual([event['completed'] for event in progress],[0,1,65,129,129])
        self.assertEqual(progress[-1]['total'],129)
        self.assertLess(status.call_count,10,'Progress must not recount a large index for each directory')

    def test_progress_updates_within_two_seconds_during_a_directory_batch(self):
        for i in range(16):
            (self.root/str(i)).mkdir()
        clock=[100.0]
        original=self.factory
        def factory(*args):
            session=original(*args)
            request=session.request
            def timed_request(command):
                if command['op']=='snapshot':
                    clock[0]+=.5
                yield from request(command)
            session.request=timed_request
            return session
        emitted=[]
        with patch('frce_dashboard.index_scan.time.monotonic',side_effect=lambda:clock[0]):
            collect_indexed({},self.index,lambda:False,lambda event:emitted.append((clock[0],event)),
                            preflight_fn=self.preflight,session_factory=factory)
        progress=[(when,event) for when,event in emitted if event['kind']=='progress']
        self.assertTrue(any(1<event['completed']<17 for _,event in progress))
        self.assertTrue(all(after[0]-before[0]<=2 for before,after in zip(progress,progress[1:])))
        self.assertEqual(progress[-1][1]['completed'],17)


if __name__=='__main__':
    unittest.main()

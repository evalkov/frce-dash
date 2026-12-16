import tempfile
import unittest
from pathlib import Path

from frce_dashboard.folder_index import FolderIndex, file_uid


ROOT='/mnt/beegfs/example'


def entry(name, size=100, identity=None):
    return dict(path=ROOT+'/'+name, identity=identity or name, allocated=size,
                logical=size, modified=100, stamp='file-v1', placement='pool1', verified=100)


class IndexTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.index=FolderIndex(Path(self.temp.name)/'index.sqlite',ROOT)
        self.scope=dict(path=ROOT,shallow=False,service=False)

    def tearDown(self):
        self.temp.cleanup()

    def save(self,path=ROOT,files=(),children=(),now=100,full=True):
        self.index.stage(path)
        self.index.stage_files(files)
        self.index.stage_children(children)
        self.index.commit(path,'dir-v1',full,True,now)

    def test_bootstrap_then_daily_reuse_and_weekly_verification(self):
        self.assertEqual(self.index.begin([11],[self.scope],now=100)['mode'],'full')
        self.save(files=[entry('file')])
        self.index.finish(now=101)
        self.assertEqual(self.index.begin([11],[self.scope],now=200)['mode'],'incremental')
        self.index.stage(ROOT)
        self.index.stage_files([entry('file',150)])
        self.index.commit(ROOT,'dir-v1',False,False,200)
        self.index.finish(now=201)
        self.assertEqual(list(self.index.files())[0]['allocated'],150)
        self.assertEqual(self.index.begin([11],[self.scope],now=101+7*86400)['mode'],'full')

    def test_owner_stamp_is_backward_compatible_and_not_duplicated_during_reuse(self):
        self.index.begin([11],[self.scope],now=100)
        self.save(files=[entry('legacy'),dict(entry('owner'),uid=12345),
                         dict(entry('root'),stamp='file-v1:uid=0',uid=0)])
        self.index.finish(now=101)
        restored=FolderIndex(self.index.path,ROOT)
        files=list(restored.files())
        self.assertEqual([file_uid(row['stamp']) for row in files],[None,12345,0])
        restored.begin([11],[self.scope],now=200)
        restored.stage(ROOT)
        restored.stage_files([dict(row,uid=file_uid(row['stamp'])) for row in files])
        restored.commit(ROOT,'dir-v1',False,False,200)
        self.assertEqual([row['stamp'] for row in restored.files()],
                         ['file-v1','file-v1:uid=12345','file-v1:uid=0'])

    def test_unknown_owners_are_not_assigned_to_a_user(self):
        for stamp in (None,'file-v1','file-v1:uid=','file-v1:uid=-2','file-v1:uid=25:more',
                      'file-v1:uid=unknown','file-v1:uid=4294967296'):
            with self.subTest(stamp=stamp):
                self.assertIsNone(file_uid(stamp))
        self.index.stage(ROOT)
        for uid in (-1,True,'123',2**32):
            with self.subTest(uid=uid), self.assertRaises(ValueError):
                self.index.stage_files([dict(entry('file'),uid=uid)])

    def test_quick_status_keeps_progress_without_directory_count(self):
        self.index.begin([11],[self.scope],now=100)
        self.save(children=[dict(path=ROOT+'/child',identity='child')])
        state=self.index.status()
        self.assertEqual(state.pop('known_directories'),2)
        self.assertEqual(self.index.status(quick=True),state)
        self.assertEqual((state['completed'],state['pending'],state['total']),(1,1,2))

    def test_priority_parent_does_not_requeue_finished_children_but_adds_replacements(self):
        children=[dict(path=ROOT+'/'+name,identity=name) for name in ('done','pending','replaced')]
        self.index.begin([11],[self.scope],now=100)
        self.save(children=children)
        for child in children:
            self.save(child['path'])
        self.index.finish(now=101)
        self.index.begin([11],[self.scope],now=200)
        self.save(ROOT+'/done',now=201)
        self.save(ROOT+'/replaced',[entry('replaced/stale')],now=201)
        self.index.stage(ROOT)
        self.index.stage_children(children[:2]+[dict(children[2],identity='new-inode'),
                                               dict(path=ROOT+'/new',identity='new')])
        self.index.commit(ROOT,'dir-v2',True,True,now=202,enqueue_existing=False)
        self.assertCountEqual([row['path'] for row in self.index.tasks()],
                              [ROOT+'/pending',ROOT+'/replaced',ROOT+'/new'])
        self.assertEqual(list(self.index.files()),[])

    def test_default_parent_listing_still_requeues_existing_children(self):
        self.index.begin([11],[self.scope],now=100)
        child=dict(path=ROOT+'/child',identity='child')
        self.save(children=[child])
        self.save(child['path'])
        self.index.finish(now=101)
        self.index.begin([11],[self.scope],now=200)
        self.save(child['path'],now=201)
        self.save(children=[child],now=202)
        self.assertTrue(self.index.is_pending(child['path']))

    def test_restart_keeps_queue_and_discards_uncommitted_replacement(self):
        self.index.begin([11],[self.scope],now=100)
        self.save(files=[entry('kept')],children=[dict(path=ROOT+'/child',identity='child')])
        self.index.stage(ROOT+'/child')
        self.index.stage_files([entry('child/uncommitted')])
        restored=FolderIndex(self.index.path,ROOT)
        state=restored.begin([11],[self.scope],now=200)
        self.assertEqual(state['started'],100)
        self.assertEqual([r['path'] for r in restored.tasks()], [ROOT+'/child'])
        self.assertEqual([r['path'] for r in restored.files()],[ROOT+'/kept'])

    def test_failed_directory_preserves_data_and_blocks_coverage(self):
        self.index.begin([11],[self.scope],now=100)
        self.save(files=[entry('kept')])
        self.index.finish(now=101)
        self.index.begin([11],[self.scope],now=200)
        self.index.stage(ROOT)
        self.index.stage_files([entry('incomplete')])
        self.index.fail(ROOT,'Permission denied')
        self.index.finish(now=201)
        self.assertEqual([r['path'] for r in self.index.files()],[ROOT+'/kept'])
        self.assertEqual(self.index.gaps()[0]['message'],'Permission denied')
        self.index.begin([11],[self.scope],now=300)
        self.assertIsNone(self.index.tasks()[0]['stamp'],'A failed directory must be fully retried')

    def test_many_coverage_failures_collapse_to_an_explicit_root_gap(self):
        with self.index.connect() as db:
            db.executemany('INSERT INTO errors VALUES (?,?)',[(ROOT+'/'+str(i),'Denied') for i in range(10001)])
        self.assertEqual(self.index.gaps()[0]['path'],ROOT)

    def test_confirmed_removed_child_deletes_its_files_and_pending_work(self):
        self.index.begin([11],[self.scope],now=100)
        self.save(children=[dict(path=ROOT+'/child',identity='child')])
        self.save(ROOT+'/child',[entry('child/file')])
        self.index.finish(now=101)
        self.index.begin([11],[self.scope],now=200)
        self.save(children=[],now=200)
        self.assertEqual(list(self.index.files()),[])
        self.assertEqual(self.index.tasks(),[])

    def test_target_change_forces_full_and_keeps_old_values_unverified(self):
        self.index.begin([11],[self.scope],now=100)
        self.save(files=[entry('file')])
        self.index.finish(now=101)
        state=self.index.begin([12],[self.scope],now=200)
        self.assertEqual(state['mode'],'full')
        self.assertIsNone(self.index.tasks()[0]['full_at'])
        self.assertEqual(list(self.index.files())[0]['allocated'],100)
        self.assertTrue(self.index.gaps())

    def test_hardlink_paths_survive_until_canonical_publication(self):
        self.index.begin([11],[self.scope],now=100)
        self.save(files=[entry('a',identity='shared'),entry('b',identity='shared')])
        self.assertEqual(len(list(self.index.files())),2)
        self.index.finish(now=101)
        self.index.begin([11],[self.scope],now=200)
        self.save(files=[entry('b',identity='shared')],now=200)
        self.assertEqual([r['path'] for r in self.index.files()],[ROOT+'/b'])

    def test_index_rejects_records_outside_active_directory(self):
        self.index.begin([11],[self.scope],now=100)
        self.index.stage(ROOT)
        with self.assertRaises(ValueError):
            self.index.stage_files([entry('../outside')])
        with self.assertRaises(ValueError):
            self.index.stage_files([entry('nested/file')])

    def test_changed_service_routing_invalidates_descendants_and_requeues_completed_work(self):
        self.index.begin([11],[self.scope],now=100)
        self.save(children=[dict(path=ROOT+'/child',identity='child')])
        self.save(ROOT+'/child',[entry('child/file')])
        self.index.finish(now=101)
        self.index.begin([11],[self.scope],full=True,now=200)
        self.save(children=[dict(path=ROOT+'/child',identity='child')],now=200)
        self.index.begin([11],[dict(self.scope,service=True)],now=201)
        tasks=self.index.tasks()
        self.assertEqual({r['path'] for r in tasks},{ROOT,ROOT+'/child'})
        self.assertTrue(all(r['service'] and r['stamp'] is None and r['full_at'] is None for r in tasks))


if __name__=='__main__':
    unittest.main()

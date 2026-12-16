import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from frce_dashboard.folder_index import FolderIndex
from frce_dashboard.priority import PriorityQueue


ROOT = '/lab'
NOW = 100000


class PriorityTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.index = FolderIndex(Path(directory.name) / 'index.sqlite', ROOT)
        self.index.begin([11], [dict(path=ROOT, service=False, shallow=False)], now=NOW-7200)
        self.index.stage(ROOT)
        self.index.commit(ROOT, 'dir', True, True, now=NOW)

    def add(self, names, pending=True, checked=NOW-7200):
        with self.index.connect() as db:
            for name in names:
                path = ROOT + '/' + name
                db.execute('INSERT INTO directories VALUES (?,?,?,0,0,?,?,?,?)',
                           (path, path.rpartition('/')[0], ROOT, name, 'dir', checked, checked))
                if pending:
                    db.execute('INSERT INTO pending(path) VALUES (?)', (path,))

    def files(self, name, sizes, stamp='legacy'):
        folder = ROOT + '/' + name
        with self.index.connect() as db:
            for i, size in enumerate(sizes):
                path = folder + '/' + str(i)
                db.execute('INSERT INTO entries VALUES (?,?,?,?,?,?,?,?,?)',
                           (path, folder, path, size, size, NOW-7200, stamp, 'pool1', NOW-7200))

    def queue(self, hints=()):
        with patch('frce_dashboard.priority.time.time', return_value=NOW):
            return PriorityQueue(self.index, hints)

    def paths(self, queue):
        return [r['path'] for r in queue.tasks()]

    def test_only_seed_known_stale_directories_and_their_ancestors(self):
        self.add(['a', 'a/b', 'a/b/c', 'fresh', 'denied', 'deep'], pending=False)
        with self.index.connect() as db:
            db.execute('UPDATE directories SET checked_at=? WHERE path=?', (NOW-30, ROOT+'/fresh'))
        self.index.fail(ROOT+'/denied', 'Permission denied')
        queue = self.queue(['/lab/a/b/c', '/lab/fresh', '/lab/denied', '/lab/unknown',
                            '/other', '/lab/../unsafe', '/lab/deep/a/b/c', '/lab/a//b', None])
        self.assertCountEqual(self.paths(queue), ['/lab/a', '/lab/a/b', '/lab/a/b/c'])
        self.assertEqual(self.index.status()['known_directories'], 7)
        self.assertEqual(self.index.status()['pending'], 3)
        self.assertEqual(len(self.paths(self.queue(['/lab/a/b/c']))), 3)

    def test_missing_hint_can_refresh_its_known_parent(self):
        self.add(['known'], pending=False)
        queue = self.queue(['/lab/known/new'])
        self.assertEqual(self.paths(queue), ['/lab/known'])
        self.assertFalse(self.index.is_pending('/lab/known/new'))

    def test_unknown_owner_priority_uses_sum_per_folder_and_skips_current_or_failed(self):
        self.add(['d'+str(i) for i in range(12)] + ['owned','failed'], pending=False)
        self.add(['fresh'], pending=False, checked=NOW-5)
        for i in range(12):
            self.files('d'+str(i), [i+1])
        self.files('owned', [1000], 'stamp:uid=0')
        self.files('failed', [1000])
        self.files('fresh', [1000])
        self.index.fail('/lab/failed','Denied')
        self.add(['many'], pending=False)
        self.files('many', [4,4,4,4])
        queue = self.queue()
        self.assertCountEqual(self.paths(queue), ['/lab/many'] + ['/lab/d'+str(i) for i in range(5,12)])

    def test_larger_ineligible_owners_do_not_block_the_next_eligible_parent(self):
        fresh = ['fresh'+str(i) for i in range(150)]
        self.add(fresh, pending=False, checked=NOW)
        with self.index.connect() as db:
            db.execute("""INSERT INTO entries
                          SELECT path||'/file',path,path,100,100,0,'legacy','pool1',0
                          FROM directories WHERE checked_at=?""", (NOW,))
        self.add(['eligible'], pending=False)
        self.files('eligible',[90])
        self.assertEqual(self.paths(self.queue()),['/lab/eligible'])

    def test_oldest_work_recent_descendants_nested_projects_and_large_branches_share_each_batch(self):
        self.add(['old'+str(i) for i in range(50)])
        self.add(['hot','projects','projects/one','projects/two','z','y','x','w'], pending=False)
        for branch in ('hot','projects/one','projects/two','z','y','x','w'):
            self.add([branch+'/file'+str(i) for i in range(80 if len(branch)==1 else 25)])
        queue = self.queue(['/lab/hot'])
        paths = self.paths(queue)
        self.assertEqual(len(paths), 32)
        self.assertEqual(len(set(paths)), 32)
        self.assertTrue({'/lab/old'+str(i) for i in range(8)} <= set(paths))
        self.assertIn('/lab/hot', paths)
        for branch in ('hot','projects/one','projects/two','z','y','x','w'):
            self.assertTrue(any(path.startswith('/lab/'+branch+'/') for path in paths), branch)
        for path in paths:
            self.index.fail(path, 'Unavailable')
        following = self.paths(queue)
        self.assertEqual(len(following),32)
        self.assertTrue(set(paths).isdisjoint(following))

    def test_range_seeks_ignore_similar_names_and_sql_wildcards(self):
        self.add(['old'+str(i) for i in range(40)])
        # Ensure the two adjacent prefixes cannot enter through the independent
        # large-branch allocation or FIFO slots.
        self.add(['a','b','c','d'], pending=False)
        for name in ('a','b','c','d'):
            self.add([name+'/'+str(i) for i in range(10)])
        self.add(['a%_', 'a%_x','abc'], pending=False)
        self.add(['a%_/right','a%_x/wrong','abc/wrong'])
        queue = self.queue(['/lab/a%_'])
        paths = self.paths(queue)
        self.assertIn('/lab/a%_/right',paths)
        self.assertNotIn('/lab/a%_x/wrong',paths)
        self.assertNotIn('/lab/abc/wrong',paths)

    def test_unexplored_nested_project_roots_are_scheduled_before_their_children_exist(self):
        self.add(['old'+str(i) for i in range(60)])
        self.add(['projects'], pending=False)
        self.add(['projects/project'])
        self.assertIn('/lab/projects/project', self.paths(self.queue()))

    def test_slow_head_is_still_included_but_cannot_always_block_a_restarted_worker(self):
        self.add(['item'+str(i) for i in range(40)])
        first = self.paths(self.queue())
        second = self.paths(self.queue())
        self.assertNotEqual(first[0], second[0])
        self.assertTrue(set(first[:8]) <= set(second))
        self.assertEqual([r['path'] for r in self.index.tasks(8)],first[:8])
        self.assertEqual(self.index.status()['pending'],40)

    def test_new_large_branch_gets_work_even_with_a_fifo_backlog(self):
        self.add(['old'+str(i) for i in range(60)])
        self.add(['new'], pending=False)
        queue = self.queue()
        self.add(['new/'+str(i) for i in range(60)])
        self.assertTrue(any(p.startswith('/lab/new/') for p in self.paths(queue)))

    def test_new_children_are_visible_and_the_queue_drains_without_reseeding(self):
        self.add(['hot'])
        queue = self.queue(['/lab/hot'])
        self.assertEqual(self.paths(queue), ['/lab/hot'])
        self.index.stage('/lab/hot')
        self.index.stage_children([dict(path='/lab/hot/new', identity='new')])
        self.index.commit('/lab/hot','updated',True,True,now=NOW,enqueue_existing=False)
        self.assertEqual(self.paths(queue), ['/lab/hot/new'])
        self.index.fail('/lab/hot/new','Denied')
        self.assertEqual(queue.tasks(), [])
        self.assertEqual(self.paths(self.queue(['/lab/hot','/lab/hot/new'])), [])

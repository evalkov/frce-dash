"""Synthetic scan reports only. These tests neither run a scan nor use SSH."""

import gzip
from contextlib import closing, redirect_stdout
import io
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from frce_dashboard.collector import load_config
from frce_dashboard.inventory import inventory_path, inventory_version, read_inventory
from frce_dashboard.pool_inventory_worker import write_report
from frce_dashboard.scan_import import build_inventory, import_job, GIB
from frce_dashboard.settings import PANELS, preferences


EXAMPLE_FOLDERS = [
    ('', 1, 16, 1, 328), ('/a', 2, 8, 2, 29),
    ('/a-other', 7, 7, 298, 298), ('/a/b', 0, 6, 0, 27),
    ('/a/b/c', 1, 6, 25, 27), ('/a/b/c/leaf', 5, 5, 2, 2)]


def write_fixture(source, root, names=EXAMPLE_FOLDERS, partial=False):
    _, _, total, _, count = names[0]
    direct = [r for r in names if r[1] > 1]
    big = sum(r[2] > 1 for r in names)
    state = 'PARTIAL, 1 folders not scanned' if partial else 'COMPLETE'
    (source / 'summary.md').write_text(
        f'# Disk usage: `{root}`\n\n- Status: {state}\n- Finished: 2026-11-04 19:20\n'
        f'- Total: {total:.1f} GiB in {count} files and {len(names)} folders\n'
        '- Entries that could not be read: 2\n'
        '- Data in hard-linked files, counted once per link: 0.1 GiB\n'
        f'- Folders over 1 GiB: {len(direct)} by own files, {big} including subfolders\n')
    (source / 'errors.tsv').write_text(
        f'Permission denied\t{root}/a/b/locked\nPermission denied\t{root}/missing\n'
        + (f'not scanned: time limit\t{root}/a/b/c/more\n' if partial else ''))
    with gzip.open(source / 'all_dirs.tsv.gz', 'wt') as f:
        f.write('direct_bytes\ttotal_bytes\tdirect_files\ttotal_files\tnewest_file\tpath\n')
        for name, own, size, files, n in names:
            f.write(f'{own*GIB}\t{size*GIB}\t{files}\t{n}\t2026-11-01\t{root}{name}\n')
    with (source / 'folders_direct.tsv').open('w') as f:
        f.write('GiB\tfiles\tnewest_file\tpath\n')
        for name, own, _, files, _ in direct:
            f.write(f'{own:.2f}\t{files}\t2025-09-04\t{root}{name}\n')


def write_pool1_fixture(source, root, denied=()):
    # Missing and added siblings force the same absolute path to have different
    # row IDs in the two independent snapshots.
    direct = {root+'/a': [2*GIB, 1, 1794096122], root+'/a/b/c/leaf': [3*GIB, 2, 1794096122],
              root+'/0-new': [GIB, 40, 1794096122]}
    gaps = [('unverified placement',root+'/a/mixed')] + [('Permission denied',root+path) for path in denied]
    info = dict(checked_files=328, checked_dirs=9, unverified=1, unreadable=len(gaps), linked_gib=0,
                pending=0, partial=False)
    with redirect_stdout(io.StringIO()):
        write_report(source, root, '4321', {5, 6}, direct, gaps, info)


class InventoryTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.source = self.directory / 'report'
        self.source.mkdir()
        self.config = load_config(Path(__file__).parent / 'fixtures' / 'config.json')
        self.root = self.config['beegfs_path']
        self.cache = self.directory / 'latest.json'
        self.target = inventory_path(self.config, self.cache)
        self.names = list(EXAMPLE_FOLDERS)
        self.write_fixture()

    def write_fixture(self, partial=False):
        write_fixture(self.source, self.root, self.names, partial)

    def build(self):
        return build_inventory(self.source, self.target, self.root, '1234')

    def view(self, **params):
        return read_inventory(self.config, self.cache, {key:[str(value)] for key,value in params.items()})

    def test_deep_browsing_exact_totals_and_distinct_rankings(self):
        self.assertIsNone(self.view())
        self.build()
        self.assertEqual(self.target.stat().st_mode & 0o777, 0o600)
        result = self.view()
        self.assertEqual(result['tree']['size'], str(16*GIB))
        self.assertEqual(result['tree']['descendants'], 5)
        self.assertEqual([r['name'] for r in result['rows']], ['a','a-other'])
        self.assertEqual(self.view(metric='files')['rows'][0]['name'], 'a-other')
        self.assertEqual(self.view(mode='all', large=1)['total'], 6)
        self.assertEqual(self.view(mode='direct', large=1)['total'], 3)
        self.assertEqual(self.view(mode='children', large=1)['total'], 2)
        self.assertEqual(self.view(mode='direct', metric='files')['rows'][0]['own_files'], 298)
        branch = self.view(id=2,mode='direct')
        self.assertEqual([r['relative'] for r in branch['rows']], ['b/c/leaf','','b/c'])
        self.assertEqual(branch['rows'][1]['newest'], '2025-09-04')
        self.assertIsNone(branch['rows'][2]['newest'])
        self.assertEqual(self.view(id=2, q='other')['total'], 0)
        self.assertEqual(self.view(q='LEAF')['rows'][0]['id'], 6)
        self.assertEqual(len(self.view(id=6)['trail']), 5)
        self.assertEqual(self.view(id=6)['total'], 0)
        child = result['tree']['children'][0]
        self.assertNotIn('children', child['children'][0]['children'][0])
        self.assertEqual(self.view(id=2)['tree']['children'][0]['children'][0]['children'][0]['id'], 6)

    def test_coverage_and_unreachable_paths(self):
        self.write_fixture(partial=True)
        info = self.build()
        self.assertTrue(info['partial'])
        self.assertEqual(info['gaps'], [dict(name='a',id=2,count=2),dict(name='missing',id=None,count=1)])
        self.assertEqual(self.view()['tree']['gaps'], 3)
        self.assertEqual(self.view(id=4)['tree']['gaps'], 2)
        self.assertEqual(self.view(id=3)['tree']['gaps'], 0)
        self.assertEqual(self.view(id=6)['tree']['gaps'], 0)

    def test_gap_paths_include_unindexed_children_and_stay_within_selection(self):
        self.write_fixture(partial=True)
        self.build()
        tree = self.view()
        self.assertEqual(tree['gap_counts'], dict(denied=2,pending=1))
        self.assertNotIn('/b/locked', json.dumps(tree))
        page = self.view(mode='gaps',kind='denied')
        self.assertEqual(page['version'], inventory_version(self.config,self.cache))
        self.assertEqual(page['rows'], [dict(kind='denied',reason='Permission denied',path=self.root+suffix)
                                        for suffix in ('/a/b/locked','/missing')])
        self.assertNotIn('tree', page)
        self.assertEqual(self.view(id=4)['gap_counts'], dict(denied=1,pending=1))
        self.assertEqual(self.view(id=5)['gap_counts'], dict(pending=1))
        self.assertEqual(self.view(id=3)['gap_counts'], {})
        self.assertEqual(self.view(mode='gaps',id=5)['rows'][0]['path'], self.root+'/a/b/c/more')
        self.assertEqual(self.view(mode='gaps',id=4,kind='denied')['rows'], page['rows'][:1])
        self.assertEqual(self.view(mode='gaps',id=3)['rows'], [])
        self.assertEqual(self.view(mode='gaps',q='B/LOCK')['rows'], page['rows'][:1])

    def test_gap_pages_are_sorted_and_bounded_with_literal_search(self):
        summary = self.source/'summary.md'
        summary.write_text(summary.read_text().replace('be read: 2','be read: 124'))
        paths = [self.root+f'/a/b/c/leaf/{i:03d}' for i in range(123)]
        (self.source/'errors.tsv').write_text(
            ''.join('Permission denied\t'+p+'\n' for p in reversed(paths))+
            f'Input/output error\t{self.root}/<x>%_\\tfile\n')
        self.build()
        self.assertEqual(self.view(id=6)['gap_counts'], dict(denied=123))
        first = self.view(mode='gaps',kind='denied')
        self.assertEqual(first['total'], 123)
        self.assertLess(len(first['rows']), 123)
        self.assertEqual(first['limit'], len(first['rows']))
        actual = [r['path'] for start in range(0,123,first['limit'])
                  for r in self.view(mode='gaps',id=6,offset=start)['rows']]
        self.assertEqual(actual, paths)
        self.assertEqual(self.view(mode='gaps',id=6,offset=999)['rows'][-1]['path'],paths[-1])
        self.assertEqual(self.view(mode='gaps',q='%_')['rows'],
                         [dict(path=self.root+'/<x>%_\tfile',reason='Input/output error',kind='other')])
        self.assertEqual(self.view(mode='gaps',q="' OR 1=1")['total'],0)

    def test_old_snapshot_still_browses_without_inventing_gap_paths(self):
        info = self.build()
        info.pop('gap_counts')
        with closing(sqlite3.connect(self.target)) as db, db:
            db.execute('DROP TABLE scan_gaps')
            db.execute('UPDATE snapshot SET data=?',(json.dumps(info),))
        self.assertNotIn('gap_counts', self.view())
        self.assertEqual(self.view()['tree']['gaps'],2)
        with self.assertRaises(ValueError):
            self.view(mode='gaps')

    def test_pool1_is_independent_and_switching_matches_names_not_row_ids(self):
        self.build()
        self.assertIsNone(self.view(pool='1'))
        version = inventory_version(self.config,self.cache)
        one = inventory_path(self.config,self.cache,'1')
        write_pool1_fixture(self.source,self.root)
        build_inventory(self.source,one,self.root,'4321','1')
        self.assertEqual(version,inventory_version(self.config,self.cache))
        self.assertEqual(self.view()['tree']['size'],str(16*GIB))
        self.assertEqual(self.view(pool='1')['tree']['size'],str(6*GIB))
        self.assertEqual(self.view(pool='1')['snapshot']['target_count'],2)
        self.assertEqual(self.view(pool='1')['tree']['files'],43)
        self.assertEqual(self.view(pool='1',mode='direct',large=1)['total'],2)
        self.assertEqual(self.view(pool='1',metric='files')['rows'][0]['name'],'0-new')
        self.assertEqual(self.view(pool='1',q='leaf')['rows'][0]['size'],str(3*GIB))
        self.assertEqual(self.view(pool='1')['tree']['gaps'],1)
        self.assertEqual(self.view(pool='1')['gap_counts'],dict(unverified=1))
        self.assertEqual(self.view(pool='1',mode='gaps',kind='denied')['rows'],[])
        self.assertEqual(self.view(pool='1',mode='gaps',kind='unverified')['rows'],
                         [dict(path=self.root+'/a/mixed',reason='unverified placement',kind='unverified')])
        match = self.view(id=2)['alternate']
        self.assertTrue(match['exact'])
        self.assertEqual(match['id'],3)
        self.assertEqual(match['size'], str(5*GIB))
        self.assertEqual(match['root_size'], str(6*GIB))
        self.assertEqual(self.view(pool='1',id=3)['alternate']['id'],2)
        self.assertEqual(self.view(pool='1',id=3)['alternate']['root_size'], str(16*GIB))
        self.assertFalse(self.view(id=3)['alternate']['exact'])
        self.assertEqual(self.view(id=3)['alternate']['id'],1)
        with self.assertRaises(ValueError):
            self.view(pool='1',version='stale')
        # A copied all-pools DB cannot masquerade as verified Pool 1 data.
        one.write_bytes(self.target.read_bytes())
        with self.assertRaises(ValueError):
            self.view(pool='1')
        self.assertIsNone(self.view()['alternate'])

    def test_malformed_pool1_input_cannot_replace_either_map(self):
        self.build()
        write_pool1_fixture(self.source,self.root)
        one = inventory_path(self.config,self.cache,'1')
        build_inventory(self.source,one,self.root,'4321','1')
        summary = self.source/'pool1.json'
        info = json.loads(summary.read_text())
        previous = one.read_bytes()
        for change in (dict(pool='all'),dict(root='/other'),dict(job='1234'),dict(checked_files=1),
                       dict(bytes=6*GIB+1),dict(targets=[]),dict(targets=[4,4]),dict(unverified=0),
                       dict(unreadable=0),dict(partial=True),dict(finished='bad'),dict(linked_gib=10)):
            summary.write_text(json.dumps({**info,**change}))
            with self.subTest(change=change), self.assertRaises(ValueError):
                build_inventory(self.source,one,self.root,'4321','1')
            self.assertEqual(one.read_bytes(),previous)
        self.assertEqual(self.view()['tree']['size'],str(16*GIB))
        self.assertEqual(self.view(pool='1')['tree']['size'],str(6*GIB))

    def test_grouped_slices_and_bounded_paging(self):
        self.names[0] = ('',1,43,1,355)
        self.names.extend((f'/folder{i:02}',1,1,1,1) for i in range(27))
        self.write_fixture()
        self.build()
        result = self.view()
        tree = result['tree']
        self.assertEqual(len(result['rows']), 20)
        self.assertEqual(len(self.view(offset=20)['rows']), 9)
        self.assertEqual(tree['other']['count'], 19)
        self.assertEqual(int(tree['own'])+int(tree['other']['size'])+sum(int(c['size']) for c in tree['children']),
                         int(tree['size']))
        self.assertEqual(tree['files'], tree['own_files']+tree['other']['files']+sum(c['files'] for c in tree['children']))
        self.assertEqual(self.view(offset=10)['rows'][0]['name'], 'folder08')

    def test_malformed_or_mis_scoped_reports_never_replace_good_data(self):
        self.build()
        old = inventory_version(self.config, self.cache)
        for name in ['/../bad','/a/./b','/a//bad','-different/root']:
            self.names[-1] = (name,5,5,2,2)
            self.write_fixture()
            with self.assertRaises(ValueError):
                self.build()
        self.names[-1] = ('/a/b/c/leaf',5,6,2,2)
        self.write_fixture()
        with self.assertRaises(ValueError):
            self.build()
        self.assertEqual(inventory_version(self.config,self.cache), old)
        self.assertEqual(self.view()['tree']['size'], str(16*GIB))
        for field in ['account','beegfs_path','lab_group']:
            self.assertIsNone(read_inventory(dict(self.config, **{field:'other'}),self.cache,{}))

    def test_untrusted_input_cannot_choose_a_file_or_query(self):
        self.build()
        for bad in [dict(pool='2'),dict(pool='../1'),dict(mode='delete'), dict(metric='files DESC'), dict(q='ab'*65), dict(id=0),
                    dict(id=2**63), dict(id=100), dict(offset=-1), dict(path='/etc'), dict(version='stale'),
                    dict(kind='denied'), dict(mode='gaps',kind='invalid'), dict(mode='gaps',large='1'),
                    dict(mode='gaps',version='stale'), dict(mode='gaps',q='x'*4097)]:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.view(**bad)
        self.assertEqual(self.view(q='%')['total'], 0)
        self.assertEqual(self.view(q="' OR 1=1")['total'], 0)
        with self.assertRaises(ValueError):
            read_inventory(self.config, self.cache, {'metric':['size','files']})
        with patch('frce_dashboard.scan_import.subprocess.run') as scp:
            for job in ['../1', '4;true', '-v', '0', None]:
                with self.assertRaises(ValueError):
                    import_job(type('P',(),dict(config=self.config,setup=False)), job)
            scp.assert_not_called()

    def test_old_layout_inserts_inventory_without_overwriting_choices(self):
        before = [p for p in reversed(PANELS) if p not in ('inventory','efficiency')]
        current = preferences(dict(order=before,hidden=['planner']))
        self.assertEqual(current['order'][current['order'].index('folders')-1], 'inventory')
        self.assertEqual([p for p in current['order'] if p in before], before)
        self.assertEqual(current['hidden'], ['planner'])

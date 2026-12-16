import tempfile
import unittest
import threading
import time
import subprocess
import sys
import json
import os
import pwd
from pathlib import Path
from unittest.mock import patch

from frce_dashboard.folder_history import FolderHistory
from frce_dashboard.folder_index import FolderIndex
from frce_dashboard.folder_probe import parse_entries, placement_state
from frce_dashboard.folders import FolderMonitor


ROOT = '/mnt/beegfs/example'


class ScopeDiscoveryTests(unittest.TestCase):
    def test_routing_uses_ownership_and_the_configured_root(self):
        from frce_dashboard.folder_scan import discovery_program
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory).resolve()
            (root/'unrelated-name'/'nested').mkdir(parents=True)
            (root/'alias').symlink_to(root/'unrelated-name')
            def discover(service):
                code=discovery_program(str(root),service)
                data=json.loads(subprocess.check_output([sys.executable,'-I','-c',code]))
                self.assertEqual(data['gaps'], [])
                return {str(Path(s['path']).relative_to(root)):(s['shallow'],s['service'])
                        for s in data['scopes']}
            self.assertEqual(discover(''), {'.':(True,False),'unrelated-name':(False,False)})
            self.assertEqual(discover(pwd.getpwuid(os.getuid()).pw_name),
                             {'.':(True,True),'unrelated-name':(True,True),'unrelated-name/nested':(False,True)})


def record(path, key, allocated, modified=100):
    return dict(kind='file', path=ROOT + '/' + path, identity=key,
                allocated=allocated, logical=allocated * 2, modified=modified)


class PlacementTests(unittest.TestCase):
    def test_file_patterns_are_parsed_in_order_and_mixed_pools_excluded(self):
        output = ('Entry type: file\nEntryID: abc\n+ Type: RAID0\n'
                  '+ Number of storage targets: desired: 2; actual: 2\n'
                  '+ Storage targets:\n  + 11\n  + 12\n\n')
        entries = parse_entries(output, 1)
        self.assertEqual(placement_state(entries[0], {11, 12}), 'pool1')
        self.assertEqual(placement_state(entries[0], {11}), 'unmeasured')
        self.assertEqual(placement_state(entries[0], {99}), 'other')
        with self.assertRaises(ValueError):
            parse_entries(output, 2)
        with self.assertRaises(ValueError):
            parse_entries(output.replace('  + 12\n', ''), 1)

    def test_mirror_group_ids_cannot_be_treated_as_other_pool_target_ids(self):
        self.assertEqual(placement_state(dict(kind='BuddyMirror',targets=[900]),{11,12}), 'unmeasured')

    def test_worker_exits_cleanly_while_cancel_channel_is_still_open(self):
        with tempfile.TemporaryDirectory() as directory:
            directory=str(Path(directory).resolve())
            allocated_file=Path(directory, 'file')
            with allocated_file.open('wb') as handle:
                handle.write(b'data')
                handle.truncate(8*1024*1024)
            Path(directory, 'alias').symlink_to(allocated_file)
            with Path(directory, 'empty-sparse').open('wb') as handle:
                handle.truncate(8*1024*1024)
            output='Entry type: file\n+ Type: RAID0\n+ Number of storage targets: desired: 1; actual: 1\n+ Storage targets:\n  + 11\n'
            fake_script='import sys; paths=sys.stdin.read().split(chr(0))[:-1]; print('+repr(output)+'*len(paths))'
            program = '''import subprocess,sys
from frce_dashboard.folder_probe import run_probe
original=subprocess.Popen
def fake(argv, **kwargs):
    if 'text' in kwargs: raise TypeError('Python 3.6 Popen does not accept text')
    return original([sys.executable,'-c',FAKE_SCRIPT], **kwargs)
subprocess.Popen=fake
run_probe(SETTINGS)
'''.replace('FAKE_SCRIPT', repr(fake_script)).replace('SETTINGS', repr(dict(root=directory, path=directory, shallow=True, targets=[11], beegfs_config='/ignored')))
            process = subprocess.Popen([sys.executable, '-u', '-c', program], stdin=subprocess.PIPE,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            try:
                events=[]
                for line in process.stdout:
                    event=json.loads(line)
                    events.append(event)
                    if event.get('kind') == 'finished':
                        break
                self.assertEqual(process.wait(timeout=5), 0, process.stderr.read())
                files=[e for e in events if e['kind']=='file']
                self.assertEqual(len(files),1)
                self.assertEqual(files[0]['allocated'],allocated_file.stat().st_blocks*512)
                self.assertEqual(files[0]['logical'],8*1024*1024)
            finally:
                if process.poll() is None:
                    process.kill()
                process.wait()
                process.stdin.close()
                process.stdout.close()
                process.stderr.close()


class HistoryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db = Path(self.temp.name) / 'folders.sqlite'
        self.history = FolderHistory(self.db, ROOT, 'test-scope')

    def tearDown(self):
        self.temp.cleanup()

    def scan(self, when, files, gaps=None, state='complete'):
        scan = self.history.begin(when)
        self.history.add_files(scan, files)
        self.history.finish(scan, when + 60, state, gaps or [])
        return scan

    def test_deduplicates_hardlinks_by_canonical_path_and_keeps_exact_bytes(self):
        self.scan(1_000_000, [record('b/link', 'same', 2**54),
                              record('a/original', 'same', 2**54),
                              record('a/sparse', 'sparse', 4096)])
        view = self.history.view(ROOT)
        self.assertEqual(int(view['tree']['bytes']), 2**54 + 4096)
        self.assertEqual(view['tree']['files'], 2)
        a = self.history.view(ROOT + '/a')['tree']
        self.assertEqual(int(a['direct_bytes']), 2**54 + 4096)
        self.assertIsNone(view['baseline'])
        self.assertEqual(view['history_state'], 'building')

    def test_comparison_handles_new_deleted_and_shrinking_directories(self):
        start = 2_000_000
        self.scan(start, [record('old/file', 'old', 400), record('grow/file', 'g', 100)])
        self.scan(start + 7*86400, [record('new/file', 'n', 200), record('grow/file', 'g', 500)])
        view = self.history.view(ROOT)
        changes = {row['path']: row['delta'] for row in view['changes']}
        self.assertEqual(changes[ROOT + '/old'], '-400')
        self.assertEqual(changes[ROOT + '/grow'], '400')
        self.assertEqual(changes[ROOT + '/new'], '200')
        self.assertEqual(view['history_state'], 'ready')

    def test_view_depth_is_absolute_and_preserves_deeper_allocations(self):
        start = 2_000_000
        self.scan(start, [record('a/b/c/deeper/file', 'old', 15)])
        self.scan(start + 7*86400, [record('a/b/c/deeper/more/file', 'nested', 50, start+1),
                                    record('a/b/c/file', 'direct', 10)])
        for level, suffix in enumerate(('', '/a', '/a/b', '/a/b/c')):
            node = self.history.view(ROOT + suffix)['tree']
            for depth in range(level, 4):
                self.assertEqual(node['level'], depth)
                self.assertEqual((node['bytes'], node['files']), ('60', 2))
                if depth < 3:
                    node, = node['children']
            self.assertEqual(node['children'], [])
            self.assertEqual(node['direct_bytes'], '10')
        with self.assertRaises(ValueError):
            self.history.view(ROOT + '/a/b/c/deeper')

    def test_terminal_card_reads_only_selected_path_for_both_scans_and_includes_deletions(self):
        start = 2_000_000
        self.scan(start, [record('a/b/c/d/f', 'file', 30), record('a/b/gone/d/f', 'old', 4)])
        self.scan(start + 7*86400, [record('a/b/c/d/f', 'file', 50, start+1)])
        rows = self.history.view(ROOT + '/a/b')['changes']
        self.assertEqual([row['delta'] for row in rows], ['20', '-4'])
        self.assertEqual((rows[0]['bytes'], rows[0]['files'], rows[0]['recent_bytes'],
                          rows[0]['previous_bytes']), ('50', 1, '50', '30'))
        statements = []
        with self.history.connect() as db, patch.object(self.history, 'connect', return_value=db):
            db.set_trace_callback(statements.append)
            for row in rows:
                view = self.history.view(row['path'])
                self.assertEqual(view['selected_summary'], row)
                self.assertEqual((view['changes'], view['child_count']), ([], 0))
                if row['name'] == 'gone':
                    self.assertIsNone(view['tree'])
        self.assertTrue(any('FROM dirs' in sql for sql in statements))
        self.assertFalse(any('parent' in sql.lower() for sql in statements), statements)

    def test_sunburst_accounts_for_every_byte_and_file_when_node_budget_runs_out(self):
        # The 120th real node is a group that still has eight subfolders.
        files = [record(f'p{i}/g{j}/d{k}/deep/f', (i, j, k), 2)
                 for i in range(8) for j in range(8) for k in range(8)]
        files[0] = record('p0/g0/d1/deep/another', 'second', 2)
        files.extend(record(f'p{i}/g{j}/direct', (i, j), 1) for i in range(8) for j in range(8))
        self.scan(2_000_000, files)
        tree = self.history.view()['tree']
        self.assertEqual((tree['bytes'], tree['files']), ('1088', 576))
        self.assertEqual(len(tree['children']), 8)
        self.assertTrue(all(len(p['children']) == 8 and all(c['path'] for c in p['children'])
                            for p in tree['children']), 'Use the second ring before spending slots on level three')
        pending = [tree]
        seen = 0
        while pending:
            node = pending.pop()
            seen += 1
            if node['level'] < 3:
                children = node['children']
                self.assertEqual(int(node['bytes']), int(node['direct_bytes']) +
                                 sum(int(child['bytes']) for child in children))
                self.assertEqual(node['files'], int(node['level'] == 2) +
                                 sum(child['files'] for child in children))
                pending.extend(child for child in children if child['path'])
        self.assertEqual(seen, 120)

    def test_unfinished_or_unscoped_partial_readings_on_either_side_disable_growth(self):
        start = 2_000_000
        for side in ('current', 'baseline'):
            for reason in ('unfinished', 'root', 'unspecified'):
                with self.subTest(side=side, reason=reason):
                    self.history.scope = side + reason
                    for name, when, amount in [('baseline', start, 10), ('current', start+7*86400, 100)]:
                        gaps = [dict(path=ROOT)] if name == side and reason == 'root' else []
                        if name != side and reason == 'unfinished':
                            gaps = [dict(path=ROOT+'/unrelated')]
                        partial = bool(gaps) or (name == side and reason == 'unspecified')
                        scan = self.scan(when, [record('a/b/c/file', 'file', amount)], gaps,
                                         'partial' if partial else 'complete')
                        if name == side and reason == 'unfinished':
                            with self.history.connect() as db:
                                db.execute('INSERT INTO scan_metadata VALUES (?,?)',
                                           (scan, json.dumps(dict(unfinished=True))))
                    self.assertIsNone(self.history.view()['changes'][0]['delta'])
                    view = self.history.view(ROOT + '/a/b/c')
                    self.assertIsNone(view['selected_summary']['delta'])
                    self.assertIsNone(view['baseline'])

    def test_an_unfinished_checkpoint_cannot_hide_a_valid_weekly_baseline(self):
        start = 2_000_000
        self.scan(start, [record('a/b/c/file', 'file', 50)])
        unfinished = self.scan(start+60, [record('a/b/c/file', 'file', 5)])
        with self.history.connect() as db:
            db.execute('INSERT INTO scan_metadata VALUES (?,?)', (unfinished, '{"unfinished":true}'))
        self.scan(start + 7*86400+60, [record('a/b/c/file', 'file', 75)])
        view = self.history.view(ROOT + '/a/b/c')
        self.assertEqual(view['selected_summary']['delta'], '25')

    def test_sibling_gaps_in_opposite_scans_do_not_turn_into_additions_or_deletions(self):
        start = 2_000_000
        self.scan(start, [record('a/b/old/f', 'old', 20), record('a/b/ok/f', 'ok', 10)],
                  [dict(path=ROOT+'/a/b/new/missing')], 'partial')
        self.scan(start + 7*86400, [record('a/b/new/f', 'new', 80), record('a/b/ok/f', 'ok', 50)],
                  [dict(path=ROOT+'/a/b/old')], 'partial')
        view = self.history.view(ROOT + '/a/b')
        self.assertEqual({row['name']: row['delta'] for row in view['changes']},
                         dict(new=None, old=None, ok='40'))
        for row in view['changes']:
            self.assertEqual(self.history.view(row['path'])['selected_summary'], row)

    def test_permission_gap_never_becomes_zero_or_growth(self):
        start = 3_000_000
        self.scan(start, [record('private/file', 'p', 400), record('public/file', 'u', 100)])
        self.scan(start + 7*86400, [record('public/file', 'u', 200)],
                  [dict(path=ROOT + '/private', message='Permission denied')], 'partial')
        view = self.history.view(ROOT)
        changes = {row['path']: row['delta'] for row in view['changes']}
        self.assertIsNone(changes[ROOT + '/private'])
        self.assertEqual(changes[ROOT + '/public'], '100')
        self.assertFalse(view['tree']['complete'])

    def test_cancelled_scan_does_not_replace_last_measurement_and_restart_keeps_it(self):
        self.scan(4_000_000, [record('kept/file', 'k', 500)])
        self.scan(4_001_000, [], state='cancelled')
        reloaded = FolderHistory(self.db, ROOT, 'test-scope')
        self.assertEqual(reloaded.view(ROOT)['tree']['bytes'], '500')

    def test_outside_paths_and_invalid_sizes_are_rejected(self):
        scan = self.history.begin(5_000_000)
        bad = record('../outside', 'x', 10)
        with self.assertRaises(ValueError):
            self.history.add_files(scan, [bad])
        with self.assertRaises(ValueError):
            self.history.add_files(scan, [record('a', 'x', -1)])

    def test_scope_changes_and_stale_baselines_do_not_generate_deltas(self):
        self.scan(6_000_000, [record('a/file', 'a', 10)])
        self.scan(6_000_000 + 10*86400, [record('a/file', 'a', 20)])
        self.assertIsNone(self.history.view(ROOT)['baseline'])
        changed = FolderHistory(self.db, ROOT, 'different-scope')
        self.assertIsNone(changed.view(ROOT)['tree'])

    def test_checkpoints_keep_files_for_final_deduplication_and_mark_pending_scopes(self):
        scan = self.history.begin(7_000_000)
        self.history.add_files(scan, [record('b/file','shared',100)])
        self.history.finish(scan, 7_000_060, 'partial', [dict(path=ROOT+'/a',message='Not scanned yet')], final=False)
        self.assertFalse(self.history.view(ROOT)['tree']['complete'])
        self.history.add_files(scan, [record('a/link','shared',100),record('a/new','new',50)])
        self.history.finish(scan, 7_000_120)
        self.assertEqual(self.history.view(ROOT)['tree']['bytes'],'150')
        self.assertTrue(self.history.view(ROOT)['tree']['complete'])

    def test_usable_baseline_is_not_hidden_by_a_more_recent_incomplete_scan(self):
        start=8_000_000
        self.scan(start, [record('a/file','a',100)])
        self.scan(start+3600, [], [dict(path=ROOT+'/a',message='Permission denied')], 'partial')
        self.scan(start+7*86400+3600, [record('a/file','a',150)])
        row=self.history.view(ROOT)['changes'][0]
        self.assertEqual(row['delta'],'50')

    def test_restart_discards_abandoned_file_records_but_keeps_checkpoint(self):
        scan=self.history.begin(9_000_000)
        self.history.add_files(scan,[record('a/file','a',100)])
        self.history.finish(scan,9_000_060,'partial',[dict(path=ROOT+'/b',message='Not scanned yet')],final=False)
        self.history.recover()
        with self.history.connect() as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM files').fetchone()[0],0)
        self.assertEqual(self.history.view(ROOT)['tree']['bytes'],'100')

    def test_history_retention_removes_expired_observations_and_aggregates(self):
        start=10_000_000
        expired=self.scan(start,[record('a/file','a',100)])
        current=self.scan(start+31*86400,[record('a/file','a',200)])
        with self.history.connect() as db:
            self.assertIsNone(db.execute('SELECT id FROM scans WHERE id=?',(expired,)).fetchone())
            self.assertEqual(db.execute('SELECT COUNT(*) FROM dirs WHERE scan=?',(expired,)).fetchone()[0],0)
            self.assertEqual(db.execute('SELECT id FROM scans').fetchone()[0],current)
        self.assertEqual(self.history.view(ROOT)['tree']['bytes'],'200')

    def test_index_publication_deduplicates_links_and_labels_cached_comparisons(self):
        index=FolderIndex(Path(self.temp.name)/'index.sqlite',ROOT)
        scope=dict(path=ROOT,shallow=False,service=False)
        start=11_000_000
        def publish(when,full):
            index.begin([11],[scope],full=full,now=when)
            index.stage(ROOT)
            index.stage_files([dict(record(name,'shared',100),stamp='same',placement='pool1',verified=start)
                               for name in ('a','b')])
            index.commit(ROOT,'directory',full,True,when)
            index.finish(now=when+1)
            scan=self.history.begin(when)
            self.history.publish_index(scan,index,when=when+1,final=True)
        publish(start,True)
        first=self.history.view()
        self.assertEqual(first['tree']['bytes'],'100')
        self.assertFalse(first['measurement']['estimated'])
        publish(start+7*86400,False)
        current=self.history.view()
        self.assertTrue(current['measurement']['estimated'])
        self.assertTrue(current['comparison_estimated'])
        self.assertTrue(current['tree']['estimated'])
        self.assertEqual(current['measurement']['cached_files'],2)

    def test_comparison_prefers_verified_baseline_over_newer_incremental_estimate(self):
        start=12_000_000
        self.scan(start,[record('a/file','a',100)])
        estimate=self.scan(start+3600,[record('a/file','a',200)])
        with self.history.connect() as db:
            db.execute('INSERT INTO scan_metadata VALUES (?,?)',(estimate,json.dumps(dict(estimated=True))))
        self.scan(start+7*86400+3600,[record('a/file','a',150)])
        view=self.history.view()
        self.assertFalse(view['comparison_estimated'])
        self.assertEqual(view['changes'][0]['delta'],'50')

    def test_estimated_baseline_keeps_its_own_verification_dates(self):
        start=13_000_000
        baseline=self.scan(start,[record('a/file','a',100)])
        evidence=dict(estimated=True,last_full_at='1970-05-25T00:00:00+00:00',scope_dates=[dict(path=ROOT,oldest_check='1970-05-26T00:00:00+00:00')])
        with self.history.connect() as db:
            db.execute('INSERT INTO scan_metadata VALUES (?,?)',(baseline,json.dumps(evidence)))
        self.scan(start+7*86400,[record('a/file','a',150)])
        view=self.history.view()
        self.assertTrue(view['comparison_estimated'])
        self.assertEqual(view['baseline']['measurement'],evidence)


class MonitorTests(unittest.TestCase):
    def test_timeout_after_last_directory_cannot_publish_verified_coverage(self):
        with tempfile.TemporaryDirectory() as directory:
            config=dict(beegfs_path=ROOT,hosts={'storage':'frce-xfer'},service_account='cryosparc')
            def collect(config,index,stopped,emit,full=False):
                now=time.time()
                index.begin([11],[dict(path=ROOT,shallow=False,service=False)],now=now)
                index.stage(ROOT)
                index.commit(ROOT,'same',True,True,now)
                emit(dict(kind='progress',path=ROOT,completed=1,total=1,mode='full'))
                raise TimeoutError('Deadline before final target verification')
            with patch('frce_dashboard.folders.collect_indexed',collect):
                monitor=FolderMonitor(config,Path(directory))
                monitor.start(force=True)
                monitor.thread.join(timeout=3)
                view=monitor.view()
                self.assertFalse(view['tree']['complete'])
                self.assertTrue(view['measurement']['estimated'])
                self.assertEqual(view['gaps'][0]['path'],ROOT)
                monitor.close()

    def test_index_preflight_timeout_keeps_previous_observation(self):
        with tempfile.TemporaryDirectory() as directory:
            config=dict(beegfs_path=ROOT,hosts={'storage':'frce-xfer'},service_account='cryosparc')
            monitor=FolderMonitor(config,Path(directory))
            old=monitor.history.begin(time.time()-100)
            monitor.history.add_files(old,[record('kept','kept',123)])
            monitor.history.finish(old)
            with patch('frce_dashboard.folders.collect_indexed',side_effect=TimeoutError('Preflight timeout')):
                self.assertTrue(monitor.start(force=True))
                monitor.thread.join(timeout=3)
            self.assertEqual(monitor.view()['tree']['bytes'],'123')
            self.assertEqual(monitor.status()['state'],'error')
            monitor.close()

    def test_default_monitor_publishes_index_and_accepts_explicit_full_verification(self):
        with tempfile.TemporaryDirectory() as directory:
            requested=[]
            def collect(config,index,stopped,emit,full=False):
                requested.append(full)
                now=time.time()
                index.begin([11],[dict(path=ROOT,shallow=False,service=False)],full=full,now=now)
                index.stage(ROOT)
                index.stage_files([dict(record('file','file',50),stamp='same',placement='pool1',verified=now)])
                index.commit(ROOT,'directory',True,True,now)
                index.finish(now=now+1)
                emit(dict(kind='progress',completed=1,total=1,path=ROOT,mode='full',unit='directories',files=1))
            config=dict(beegfs_path=ROOT,hosts={'storage':'frce-xfer'},service_account='cryosparc')
            with patch('frce_dashboard.folders.collect_indexed',collect):
                monitor=FolderMonitor(config,Path(directory))
                with self.assertRaises(ValueError): monitor.start(full='yes')
                self.assertTrue(monitor.start(force=True,full=True))
                monitor.thread.join(timeout=3)
                view=monitor.view()
                self.assertEqual(requested,[True])
                self.assertEqual(view['scan']['state'],'complete')
                self.assertEqual(view['tree']['bytes'],'50')
                self.assertFalse(view['measurement']['estimated'])
                self.assertTrue(view['index']['ready'])
                monitor.close()

    def test_single_manual_scan_and_cancel_across_instances(self):
        with tempfile.TemporaryDirectory() as directory:
            entered = threading.Event()
            def collect(config, stopped, emit):
                entered.set()
                emit(record('a/file', 'a', 50))
                while not stopped():
                    time.sleep(.01)
            config = dict(beegfs_path=ROOT, hosts={'storage':'frce-xfer'},
                          beegfs_config='/etc/beegfs/beegfs-client.conf', service_account='cryosparc')
            monitor = FolderMonitor(config, Path(directory), collect=collect)
            other = FolderMonitor(config, Path(directory), collect=collect)
            self.assertTrue(monitor.start(force=True))
            self.assertTrue(entered.wait(2))
            state=json.loads(monitor.progress_path.read_text())
            state['updated']=time.time()-121
            monitor.progress_path.write_text(json.dumps(state))
            self.assertTrue(other.running, 'A held scan lock remains live during long local aggregation')
            self.assertFalse(other.start(True))
            other.cancel()
            monitor.close()
            self.assertEqual(monitor.status()['state'], 'cancelled')
            self.assertFalse(other.start())
            self.assertIsNone(monitor.view()['tree'])


if __name__ == '__main__':
    unittest.main()

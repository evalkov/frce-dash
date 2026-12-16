from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sqlite3
import tempfile
import unittest

from frce_dashboard.account_usage import account_usage
from frce_dashboard.beegfs import summarize_beegfs
from frce_dashboard.storage_history import StorageHistory


NOW = datetime(2026, 12, 16, 12, tzinfo=timezone.utc)
CONFIG = dict(account='me', service_account='svc', lab_group='team', locations=[
    dict(id='home', host='transfer', path='/home/me'),
    dict(id='beegfs', host='transfer', path='/lab'),
    dict(id='scratch', host='transfer', path='/scratch'),
])


def quota(name, uid, used):
    return dict(name=name, id=uid, used_bytes=str(used))


def live(when=NOW):
    return dict(state='ok', last_success_at=when.isoformat())


def capacity(when=NOW, targets=(1,2), totals=(500,500), free=100):
    rows = [dict(id=i, node_id=9, pool_id=1, total_bytes=str(size), free_bytes=str(free),
                 reachability='Online', consistency='Good', free_percent=20, inode_free_percent=90)
            for i, size in zip(targets, totals)]
    inventory = dict(pools=[dict(id=1, target_ids=list(targets), buddy_group_ids=[])],
                     storage_targets=rows, mirrors=[])
    checks = {k:live(when) for k in inventory}
    checks['pools'] = live(when+timedelta(seconds=1))
    result = summarize_beegfs(inventory, checks, dict(warning_free_percent=15, critical_free_percent=5))
    return dict(result, checks=checks)


class StorageHistoryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.cache = Path(tmp.name)/'status.json'
        self.history = StorageHistory(self.cache, 'test', CONFIG)
        self.pool = dict(you=quota('me', 1, 10), service=quota('svc', 2, 40), lab=quota('team', 3, 100))

    def test_quota_scopes_keep_separate_success_dates_and_never_add_accounts(self):
        later = NOW + timedelta(minutes=4)
        checks = dict(users_1=live(), group_1=live(later), users_2=live(later),
                      group_2=dict(live(), state='cached'), members_1=live(later))
        data = dict(checks=checks, pools={'1':self.pool, '2':self.pool},
                    usage_1=dict(source='members_1', observed_at=later.isoformat(),
                                 rows=[quota('me',1,99),quota('svc',2,888)]))
        self.history.record('quotas', data)
        report = self.history.read()
        self.assertEqual(set(report), {'1-you','1-service','1-lab','2-you','2-service'})
        self.assertEqual(report['1-you'][0]['used_bytes'], '10')
        self.assertEqual(report['1-service'][0]['used_bytes'], '40')
        self.assertEqual(report['1-lab'][0]['used_bytes'], '100')
        self.assertEqual(report['1-you'][0]['observed_at'], NOW.isoformat())
        self.assertEqual(report['1-lab'][0]['observed_at'], later.isoformat())
        self.assertEqual(report['2-you'][0]['observed_at'], later.isoformat())
        checks['group_2'] = live()
        self.history.record('quotas', data)
        self.assertEqual(self.history.read()['2-lab'][0]['used_bytes'], '100')

    def test_shared_capacity_matches_current_target_inventory_and_restarts_after_a_change(self):
        def record(hour, **kwargs):
            self.history.record('beegfs', capacity(NOW+timedelta(hours=hour), **kwargs))
        record(0)
        record(1, targets=(2,1), free=75)
        record(1, targets=(2,1), free=75)
        restored = StorageHistory(self.cache, 'test', CONFIG)
        self.assertEqual(set(restored.read()), {'capacity-pool-1'})
        day, = restored.read()['capacity-pool-1']
        self.assertEqual((day['first_bytes'],day['used_bytes'],day['total_bytes'],day['count']),
                         ('800','850','1000',2))
        self.assertEqual(day['observed_at'], (NOW+timedelta(hours=1)).isoformat())
        record(2, targets=(2,3))   # Same total, different membership.
        record(1)                   # Delayed replay must not roll back the active scope.
        self.assertEqual(len(restored.read_hourly()['capacity-pool-1']),1)
        record(3)                   # Returning to the old scope also restarts the series.
        self.assertEqual(restored.read()['capacity-pool-1'][0]['count'],1)
        record(4, totals=(400,600))
        self.assertEqual(len(restored.read_hourly()['capacity-pool-1']),1)
        record(5, totals=(2**60,2**60))
        day, = restored.read()['capacity-pool-1']
        self.assertEqual((day['count'],day['total_bytes'],day['used_bytes']),(1,str(2**61),str(2**61-200)))

    def test_rounded_target_size_drift_is_bounded_against_the_original_inventory(self):
        size = 85000 * 1024**3
        for hour, step in enumerate([0, 1, 8, 11]):
            data = capacity(NOW+timedelta(hours=hour), totals=(size, size+round(step*1024**3/10)))
            self.history.record('beegfs', data)
            day, = self.history.read()['capacity-pool-1']
            self.assertEqual(day['count'], hour+1 if hour < 3 else 1)
            self.assertEqual(day['total_bytes'], data['pools'][0]['total_bytes'])
        data = capacity(NOW+timedelta(hours=4), totals=(size, size+1024**3))
        data['targets'][0]['node_id'] += 1
        self.history.record('beegfs', data)
        self.assertEqual(self.history.read()['capacity-pool-1'][0]['count'], 1)

    def test_incomplete_mirrored_or_stale_capacity_never_enters_history(self):
        for check in ('pools','storage_targets','mirrors'):
            invalid = capacity()
            invalid['checks'][check]['state'] = 'error'
            self.history.record('beegfs', invalid)
        for patch in (dict(complete=False),dict(usable_free_bytes=None),dict(target_ids=[1,3]),
                      dict(capacity_scope='raw targets; mirroring present'),dict(total_bytes='1001')):
            invalid = capacity()
            invalid['pools'][0].update(patch)
            self.history.record('beegfs', invalid)
        self.assertEqual(self.history.read(),{})
        self.assertEqual(self.history.read_hourly(),{})

    def test_network_capacity_requires_a_verified_mount_and_excludes_home_aliases_and_reserved_bytes(self):
        def record(i, when, **overrides):
            location = dict(CONFIG['locations'][i], state='ok', observed_at=when.isoformat(),
                            filesystem_type='nfs4', backend='nas:/vol', mountpoint='/scratch',
                            total_bytes='1100', used_bytes='700', available_bytes='300', reserved_bytes='100')
            location.update(overrides)
            self.history.record('filesystems',dict(locations=[location],checks={location['id']:live(when)}))
        record(0,NOW)
        record(2,NOW,backend=None)
        record(2,NOW,same_filesystem_as='other')
        record(2,NOW,reserved_bytes=None)
        self.assertEqual(set(self.history.read()),{'fs-home','fs-scratch'})
        record(2,NOW)
        record(2,NOW+timedelta(hours=1))
        day, = self.history.read()['capacity-fs-scratch']
        self.assertEqual((day['total_bytes'],day['used_bytes'],day['count']),('1000','700',2))
        record(2,NOW+timedelta(hours=2),backend='nas:/replacement')
        self.assertEqual(self.history.read()['capacity-fs-scratch'][0]['count'],1)
        self.assertEqual(self.history.read()['fs-scratch'][0]['count'],3)

    def test_live_fallback_requires_matching_identity_and_fresh_source(self):
        checks = dict(users_1=dict(live(), state='error'), members_1=live())
        sample = dict(source='members_1', observed_at=NOW.isoformat(),
                      rows=[quota('me',1,77), quota('svc',999,80), quota('other',5,400)])
        data = dict(checks=checks, pools={'1':self.pool}, usage_1=sample)
        self.history.record('quotas', data)
        sample['rows'] = [quota('svc',2,200)]
        checks['members_1']['state'] = 'error'
        self.history.record('quotas', data)
        checks['members_1'] = live(NOW+timedelta(hours=1))
        self.history.record('quotas', data)
        self.assertEqual(set(self.history.read()), {'1-you'})
        self.assertEqual(self.history.read()['1-you'][0]['used_bytes'], '77')
        data['pools'] = {}
        sample['observed_at'] = checks['members_1']['last_success_at']
        self.history.record('quotas', data)
        self.assertEqual(self.history.read()['1-service'][0]['used_bytes'], '200')

    def test_only_successful_configured_network_locations_use_mount_observation_time(self):
        def location(i, kind):
            return dict(CONFIG['locations'][i], state='ok', observed_at=NOW.isoformat(),
                        filesystem_type=kind, used_bytes='42')
        checks = {key:live(NOW+timedelta(minutes=5)) for key in ('home','beegfs','scratch','unknown')}
        rows = [location(0,'nfs4'),location(1,'beegfs'),location(2,'xfs'),
                dict(location(2,'cifs'), id='unknown'),dict(location(2,'nfs'),path='/wrong')]
        self.history.record('filesystems', dict(locations=rows, checks=checks))
        self.assertEqual(set(self.history.read()), {'fs-home','fs-beegfs'})
        self.assertEqual(self.history.read()['fs-home'][0]['observed_at'], NOW.isoformat())
        checks['scratch']['state'] = 'error'
        self.history.record('filesystems', dict(locations=[location(2,'cifs')], checks=checks))
        self.assertNotIn('fs-scratch', self.history.read())
        checks['scratch'] = live()
        self.history.record('filesystems', dict(locations=[location(2,'cifs')], checks=checks))
        self.assertIn('fs-scratch', self.history.read())

    def test_out_of_order_and_fall_back_samples_are_exact_and_deduplicated(self):
        largest = 2**70 + 1
        times = ['2026-11-01T03:50:00+00:00','2026-11-01T05:30:00+00:00',
                 '2026-11-01T06:30:00+00:00','2026-11-02T04:30:00+00:00']
        self.history.insert(('1-you',times[i],str(v)) for i,v in
                            [(3,123),(0,88),(2,9),(1,largest),(2,888)])
        self.history.insert([('1-you',times[1].replace('+00:00','Z'),'2')])
        report = StorageHistory(self.cache, 'test', CONFIG).read()['1-you']
        self.assertEqual([day['date'] for day in report], ['2026-10-31','2026-11-01'])
        self.assertEqual(report[1], dict(date='2026-11-01', first_at=times[1], observed_at=times[3],
                         first_bytes=str(largest), used_bytes='123', min_bytes='9', max_bytes=str(largest), count=3))
        hours = self.history.read_hourly()['1-you']
        self.assertEqual([r['date'] for r in hours], ['2026-11-01T03:00:00Z','2026-11-01T05:00:00Z',
                                                       '2026-11-01T06:00:00Z','2026-11-02T04:00:00Z'])
        self.assertEqual([r['count'] for r in hours], [1,1,1,1])
        self.assertEqual(self.history.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(StorageHistory(self.cache, 'another', CONFIG).read(), {})

    def test_concurrent_readings_and_retention_for_late_imports(self):
        def add(i):
            self.history.insert([('fs-home', (NOW+timedelta(minutes=i)).isoformat(), str(i))])
        with ThreadPoolExecutor(max_workers=4) as executor:
            list(executor.map(add, range(20)))
        self.assertEqual(self.history.read()['fs-home'][0]['count'], 20)
        self.assertEqual(self.history.read_hourly()['fs-home'][0]['count'], 20)
        self.history.insert(('1-you', (NOW-timedelta(days=i)).isoformat(), str(i)) for i in range(104))
        self.history.insert([('1-you',(NOW-timedelta(days=110)).isoformat(),'4')])
        self.assertEqual(len(self.history.read()['1-you']), 100)
        self.assertEqual(self.history.read()['1-you'][0]['used_bytes'], '99')

    def test_replaying_pre_hourly_database_backfills_only_missing_samples(self):
        early = (NOW + timedelta(minutes=10)).isoformat()
        late = (NOW + timedelta(minutes=45)).isoformat()
        records = [('1-you', late, '9'), ('1-you', early, str(2**64+1))]
        self.history.insert(records)
        original = self.history.read()
        with self.history._connect() as db:
            db.execute('DROP TABLE hourly')
            db.execute('DROP TABLE hourly_seen')
        restored = StorageHistory(self.cache, 'test', CONFIG)
        self.assertEqual(restored.read_hourly(), {})
        restored.insert(records[:1])
        restored.insert(records)
        restored.insert(records)
        self.assertEqual(restored.read(), original)
        self.assertEqual(restored.read_hourly()['1-you'],
                         [dict(original['1-you'][0], date='2026-12-16T12:00:00Z')])

    def test_hourly_retention_cannot_shorten_daily_history(self):
        records = [('fs-home',(NOW-timedelta(hours=i)).isoformat(),str(i)) for i in range(80)]
        self.history.insert(records)
        self.history.insert(records[::-1])
        hours = self.history.read_hourly()['fs-home']
        self.assertEqual(len(hours), 48)
        self.assertEqual([r['used_bytes'] for r in hours], [str(i) for i in reversed(range(48))])
        self.assertEqual(sum(r['count'] for r in self.history.read()['fs-home']), 80)

    def test_import_reads_only_this_configuration_and_matches_names_and_numeric_ids_once(self):
        def legacy(at, rows, state='ok'):
            data = dict(members_1=dict(rows=rows,requested=len(rows)),
                        checks=dict(members_1=dict(live(at),state=state)))
            account_usage(data, self.cache, 'test')
        legacy(NOW,[quota('me',1,88),quota('svc',2,44),quota('other',7,600)])
        legacy(NOW+timedelta(minutes=5),[quota('me',2,100),quota('svc',1,200)])
        legacy(NOW+timedelta(minutes=6),[quota('me',1,99)],'error')
        self.history.import_pool1({})
        self.history.import_pool1({'1': self.pool})
        legacy(NOW+timedelta(minutes=10),[quota('me',1,500)])
        again = StorageHistory(self.cache,'test',CONFIG)
        again.import_pool1({'1': self.pool})
        report = again.read()
        self.assertEqual(set(report), {'1-you','1-service'})
        self.assertEqual(report['1-you'][0]['count'], 1)
        self.assertEqual(report['1-you'][0]['used_bytes'], '88')
        self.assertEqual(report['1-service'][0]['used_bytes'], '44')
        other = StorageHistory(self.cache,'other',CONFIG)
        other.import_pool1({'1': self.pool})
        self.assertEqual(other.read(), {})

    def test_malformed_explicit_import_rolls_back(self):
        for sample in [('1-lab', NOW.isoformat(), '-1'),('bad',NOW.isoformat(),'2'),
                       ('1-you','2026-12-16T10:00:00','2')]:
            with self.subTest(sample=sample), self.assertRaises(ValueError):
                self.history.insert([('1-service', NOW.isoformat(), '2'), sample])
        self.assertEqual(self.history.read(), {})
        self.assertEqual(self.history.read_hourly(), {})

    def test_live_members_each_have_independent_pool_and_timestamp_with_no_missing_zeros(self):
        later = NOW+timedelta(minutes=2)
        data = dict(checks=dict(members_1=live(),members_2=live(later)),
                    members_1=dict(rows=[quota('me',1,50),quota('svc',2,0),quota('alice',7,90)],
                                   members=[dict(name='missing',id=8)]),
                    members_2=dict(rows=[quota('alice',7,500)]))
        self.history.record('quotas',data)
        data['checks']['members_1'] = dict(live(later),state='error')
        data['checks']['members_2'] = dict(live(),state='cached')
        self.history.record('quotas',data)
        for report in (self.history.read(), self.history.read_hourly()):
            self.assertEqual(set(report), {'member-1-1','member-1-2','member-1-7','member-2-7',
                                          '1-members','2-members'})
            self.assertEqual(report['1-members'][0]['used_bytes'], '140')
            self.assertEqual(report['2-members'][0]['used_bytes'], '500')
            self.assertEqual(report['member-1-2'][0]['used_bytes'], '0')
            self.assertEqual(report['member-1-7'][0]['used_bytes'], '90')
            self.assertEqual(report['member-2-7'][0]['observed_at'], later.isoformat())
            self.assertTrue(all(series[0]['count']==1 for series in report.values()))

    def test_member_import_is_per_identity_and_independent_of_pair_migration(self):
        def remember(offset, rows):
            data = dict(members_1=dict(rows=rows,requested=len(rows)),
                        checks=dict(members_1=live(NOW+timedelta(minutes=offset))))
            account_usage(data,self.cache,'test')
        def record(offset, rows):
            self.history.record('quotas',dict(members_1=dict(rows=rows),
                checks=dict(members_1=live(NOW+timedelta(minutes=offset)))))
        remember(0, [quota('me',1,44),quota('alice',7,55),quota('bob',8,66)])
        remember(1, [quota('other',7,77),quota('alice',88,11)])
        self.history.import_pool1({'1':self.pool})
        record(2, [quota('me',1,45),quota('alice',7,56)])
        self.assertEqual(self.history.read()['member-1-1'][0]['first_bytes'],'44')
        self.assertNotIn('member-1-8', self.history.read())
        remember(3, [quota('alice',7,900)])
        self.history = StorageHistory(self.cache,'test',CONFIG)
        record(4, [quota('alice',7,57),quota('bob',8,67)])
        for report in (self.history.read(), self.history.read_hourly()):
            alice = report['member-1-7'][0]
            self.assertEqual((alice['first_bytes'],alice['max_bytes'],alice['count']),('55','57',3))
            self.assertEqual(report['member-1-8'][0]['first_bytes'],'66')
        record(5, [quota('new_owner',7,5)])
        self.assertEqual(self.history.read()['member-1-7'][0]['first_bytes'],'5')
        self.assertEqual(self.history.read_hourly()['member-1-7'][0]['count'],1)
        record(2, [quota('alice',7,56)])
        self.assertEqual(self.history.read()['member-1-7'][0]['used_bytes'],'5')

    def test_member_retention_and_missing_quota_rows_never_create_zero_points(self):
        for age in (100,99,2,1,0):
            report = dict(members=[dict(name='alice',id=7)], rows=[quota('alice',7,age+4)])
            self.history.record('quotas',dict(members_2=report,
                checks=dict(members_2=live(NOW-timedelta(days=age)))))
        report['rows'] = []
        self.history.record('quotas',dict(members_2=report,
            checks=dict(members_2=live(NOW+timedelta(minutes=5)))))
        self.assertEqual([r['used_bytes'] for r in self.history.read()['member-2-7']],['103','6','5','4'])
        self.assertEqual([r['used_bytes'] for r in self.history.read_hourly()['member-2-7']],['5','4'])

    def test_corrupt_legacy_file_does_not_block_live_quota_writes(self):
        self.history.insert([('1-you', NOW.isoformat(), '7')])
        self.history.legacy.write_bytes(b'broken sqlite file')
        later = live(NOW + timedelta(minutes=1))
        data = dict(checks=dict(users_1=later, members_1=later, members_2=later),
                    pools={'1': self.pool}, members_1=dict(rows=[quota('me',1,10)]),
                    members_2=dict(rows=[quota('alice',7,50)]))
        self.history.record('quotas', data)
        self.assertTrue(self.history.member_import_failed)
        restored = StorageHistory(self.cache, 'test', CONFIG)
        for report in (restored.read(), restored.read_hourly()):
            self.assertEqual(report['1-you'][0]['count'], 2)
            self.assertEqual(report['1-you'][0]['first_bytes'], '7')
            self.assertEqual(report['1-you'][0]['used_bytes'], '10')
            self.assertEqual(report['1-members'][0]['used_bytes'], '10')
            self.assertEqual(report['member-2-7'][0]['used_bytes'], '50')
        self.history.record('quotas', dict(checks=dict(members_1=dict(state='error'))))
        self.assertTrue(self.history.member_import_failed)
        with self.assertRaises(sqlite3.Error):
            self.history.import_pool1({'1': self.pool})

    def test_incomplete_member_import_rolls_back_and_retries_after_repair(self):
        data = dict(checks=dict(members_1=live()), members_1=dict(rows=[quota('me',1,8)], requested=1))
        account_usage(data, self.cache, 'test')
        db = sqlite3.connect(self.history.legacy)
        self.addCleanup(db.close)
        with db:
            db.execute("INSERT INTO samples VALUES (?, 'null')", (NOW.timestamp()+10,))
        data['checks']['members_1'] = live(NOW+timedelta(minutes=1))
        data['members_1']['rows'] = [quota('me',1,10)]
        self.history.record('quotas', data)
        self.assertTrue(self.history.member_import_failed)
        self.assertEqual(self.history.read()['member-1-1'][0]['first_bytes'], '10')
        with db:
            db.execute("DELETE FROM samples WHERE accounts='null'")
        self.history.record('quotas', data)
        self.assertFalse(self.history.member_import_failed)
        for report in (self.history.read(), self.history.read_hourly()):
            for key in ('member-1-1', '1-members'):
                self.assertEqual(report[key][0]['first_bytes'], '8')
                self.assertEqual(report[key][0]['used_bytes'], '10')
                self.assertEqual(report[key][0]['count'], 2)

    def test_member_subtotals_only_compare_the_current_set_of_reported_identities(self):
        def record(hour, rows, state='ok'):
            data = dict(members_1=dict(rows=rows,members=[dict(name='missing',id=55)]),
                        checks=dict(members_1=dict(live(NOW+timedelta(hours=hour)),state=state)))
            self.history.record('quotas',data)
        big = 2**64 + 3
        record(0,[quota('me',1,big), quota('svc',2,20)])
        record(1,[quota('me',1,500)])
        self.assertEqual(self.history.read()['1-members'][0]['first_bytes'],'500')
        self.assertEqual(len(self.history.read_hourly()['1-members']),1)
        record(2,[quota('renamed',1,400),quota('svc',2,5)])
        self.assertEqual(self.history.read()['1-members'][0]['first_bytes'],'405')
        record(3,[quota('svc',2,15),quota('me',1,big),quota('me',1,big)])
        record(1,[quota('me',1,500)])  # Late replay cannot change the current scope.
        record(4,[],state='error')
        day, = self.history.read()['1-members']
        self.assertEqual((day['first_bytes'],day['used_bytes'],day['count']),(str(big+20),str(big+15),2))
        self.assertEqual(len(self.history.read_hourly()['1-members']),2)
        record(5,[])
        restored = StorageHistory(self.cache,'test',CONFIG)
        for report in (restored.read(),restored.read_hourly()):
            self.assertNotIn('1-members',report)
            self.assertIn('member-1-2',report)

    def test_pool_one_subtotal_import_requires_exact_previous_roster_and_runs_once_per_cohort(self):
        pair = [quota('me',1,100), quota('svc',2,40)]
        group = pair + [quota('alice',5,12)]
        def legacy(hour, rows):
            data = dict(members_1=dict(rows=rows,requested=len(rows)),
                        checks=dict(members_1=live(NOW+timedelta(hours=hour))))
            account_usage(data,self.cache,'test')
        def current(hour, rows):
            self.history.record('quotas',dict(members_1=dict(rows=rows),
                checks=dict(members_1=live(NOW+timedelta(hours=hour)))))
        legacy(0,pair)
        legacy(1,group)
        legacy(2,pair+[quota('other',5,800)])
        legacy(3,pair+[quota('alice',6,900)])
        legacy(4,group+[quota('extra',7,20)])
        self.history.import_pool1({'1':self.pool})
        current(5,[quota('alice',5,13), *pair])
        legacy(6,group)
        self.history = StorageHistory(self.cache,'test',CONFIG)
        current(7,[quota('alice',5,14), *pair])
        rows = self.history.read_hourly()['1-members']
        self.assertEqual([r['used_bytes'] for r in rows],['152','153','154'])
        current(8,pair)
        self.assertEqual(len(self.history.read_hourly()['1-members']),2)

    def test_construction_is_lazy_and_file_errors_propagate_on_use(self):
        self.assertFalse(self.history.path.exists())
        self.cache.write_text('an invalid parent directory')
        history = StorageHistory(self.cache/'status.json', 'test', CONFIG)
        with self.assertRaises(OSError):
            history.read()

    def test_no_later_import_of_new_member_history_if_no_legacy_store_existed(self):
        self.history.import_pool1({'1':self.pool})
        data = dict(members_1=dict(rows=[quota('me',1,77)], requested=1),
                    checks=dict(members_1=live()))
        account_usage(data, self.cache, 'test')
        self.history.import_pool1({'1':self.pool})
        self.assertEqual(self.history.read(), {})

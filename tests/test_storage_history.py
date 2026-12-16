from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
import tempfile
import unittest

from frce_dashboard.account_usage import account_usage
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

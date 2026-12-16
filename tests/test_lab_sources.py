import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from frce_dashboard.collector import with_former_members
from frce_dashboard.service import Dashboard
from frce_dashboard.sources import Sources


FIRST = '2026-12-16T17:00:00+00:00'
SECOND = '2026-12-16T18:00:00+00:00'
MEMBERS = [dict(name=name, id=i, label=name) for i, name in enumerate(('alice', 'bob', 'svc'), 10)]
PAST = dict(name='past', id=27, label='Past Member')
ROW = '1|90347281|bob|COMPLETED|1797339600|1797343200|3600|4|cpu=4,gres/gpu=1|/lab/private-job||'
EMPTY_CLUSTER = '{"rows":[],"other_records":0}'


def reading(stdout, at=FIRST, **kwargs):
    result = dict(stdout=stdout, stderr='', exit_code=0, timed_out=False, observed_at=at, duration_ms=5)
    return dict(result, **kwargs)


def report(stdout, **kwargs):
    return json.dumps(dict(members=MEMBERS, stdout=stdout, **kwargs))


class LabSourceTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.cache = Path(folder.name) / 'latest.json'
        self.config = dict(account='alice', service_account='svc', lab_group='team', beegfs_path='/lab',
                           hosts=dict(compute='scheduler', storage='storage'), locations=[], pool_labels={},
                           default_partitions=[], capacity_thresholds={},
                           cadence=dict(compute=60, beegfs=120, quotas=300, filesystems=120, policy=600))
        self.clock = 0
        ssh = patch('frce_dashboard.sources.collect_ssh')
        self.ssh = ssh.start()
        self.addCleanup(ssh.stop)

    def dashboard(self):
        sources = Sources(self.config)
        dashboard = Dashboard(self.config, self.cache, collect=sources, clock=lambda: self.clock)
        self.addCleanup(dashboard.close)
        sources.seed(dashboard.snapshot()['sections'])
        return dashboard

    def refresh(self, dashboard, key, **responses):
        self.ssh.return_value = responses
        self.assertEqual(dashboard.refresh(False, [key]), [key])
        dashboard.wait()
        return dashboard.snapshot()['sections'][key]

    def test_hourly_lab_history_retains_only_aggregates_after_timeout_and_restart(self):
        dashboard = self.dashboard()
        first = self.refresh(dashboard, 'lab_history', lab_history=reading(report(ROW)))
        self.assertEqual(first['collection_state'], 'ok')
        self.assertEqual(first['cadence_seconds'], 3600)
        host, tasks = self.ssh.call_args.args
        self.assertEqual((host, [task['key'] for task in tasks]), ('scheduler', ['lab_history']))
        bob = next(a for a in first['data']['accounts'] if a['account'] == 'bob')
        self.assertEqual(sum(day['gpu_seconds'] for day in bob['days']), 3600)
        self.clock += 3599
        self.assertEqual(dashboard.refresh(False, ['lab_history']), [])
        self.clock += 1
        failed = reading('private-partial-result', SECOND, stderr='private-log', timed_out=True, exit_code=1)
        latest = self.refresh(dashboard, 'lab_history', lab_history=failed)
        self.assertEqual(latest['collection_state'], 'error')
        self.assertIn('timed out', ' '.join(latest['diagnostics']))
        self.assertEqual(latest['last_success_at'], FIRST)
        self.assertEqual(latest['data'], first['data'])
        self.assertEqual(self.dashboard().snapshot()['sections']['lab_history'], latest)
        for text in (self.cache.read_text(), json.dumps(dashboard.collect.readings),
                     json.dumps(dashboard.collect.observations)):
            self.assertNotIn('private-', text)
            self.assertNotIn('90347281', text)

    def test_restart_strips_legacy_former_history_before_first_refresh_and_during_failure(self):
        self.config['former_members'] = [PAST]
        dashboard = self.dashboard()
        first = self.refresh(dashboard, 'lab_history', lab_history=reading(report(ROW)))
        saved = json.loads(self.cache.read_text())
        sections = saved['sections']
        history = sections['lab_history']
        history.update(collection_state='partial', diagnostics=['Former account history unavailable for 1 accounts'])
        history['data'].update(unavailable_former=['retired'], excluded_former_records=4)
        history['data']['members'].append(dict(PAST, former=True))
        history['data']['accounts'].append(dict(account='past', id=27, records=1))
        quota = dict(members_1=dict(rows=[dict(name='past', id=27, former=True, used_bytes='500')]))
        sections['quotas'].update(data=quota)
        self.cache.write_text(json.dumps(saved))

        restarted = self.dashboard()
        restored = restarted.snapshot()['sections']
        self.assertEqual(restored['lab_history'], first)
        self.assertEqual(restored['quotas']['data'], quota)
        self.clock += 3600
        error = reading('', SECOND, exit_code=1)
        latest = self.refresh(restarted, 'lab_history', lab_history=error)
        self.assertEqual(latest['collection_state'], 'error')
        self.assertEqual(latest['data'], first['data'])
        self.assertEqual(json.loads(self.cache.read_text())['sections']['lab_history'], latest)

    def test_restart_preserves_lab_queue_timestamp_when_personal_queue_updates(self):
        node = dict(name='node', state=['IDLE'], cpus=8, alloc_cpus=0, effective_cpus=8,
                    real_memory=1000, alloc_memory=0, tres='cpu=8', tres_used='cpu=0')
        inventory = json.dumps(dict(nodes=[node]))
        job = dict(job_id=19, job_state='RUNNING', user_name='bob', user_id=11,
                   tres_alloc_str='cpu=8,gres/gpu=2', command='private-raw-command')
        lab = report(json.dumps(dict(jobs=[job])))
        first = self.refresh(self.dashboard(), 'compute', nodes=reading(inventory),
                             jobs=reading('{"jobs":[]}'), cryosparc_jobs=reading('{"jobs":[]}'),
                             lab_jobs=reading(lab), cluster_users=reading(EMPTY_CLUSTER))
        self.assertEqual(first['collection_state'], 'ok')
        self.assertEqual(first['data']['lab']['accounts'][0]['gpus'], 2)
        saved = json.loads(self.cache.read_text())
        lab_data = saved['sections']['compute']['data']['lab']
        lab_data['members'].append(dict(PAST, former=True))
        lab_data['accounts'].append(dict(account='past', id=27, rows=[]))
        self.cache.write_text(json.dumps(saved))
        personal = dict(job, user_name='alice', user_id=10)
        restarted = self.dashboard()
        self.assertEqual(restarted.snapshot()['sections']['compute']['data']['lab'], first['data']['lab'])
        latest = self.refresh(restarted, 'compute', nodes=reading(inventory, SECOND),
                              jobs=reading(json.dumps(dict(jobs=[personal])), SECOND),
                              cryosparc_jobs=reading('{"jobs":[]}', SECOND),
                              cluster_users=reading(EMPTY_CLUSTER, SECOND),
                              lab_jobs=reading('', SECOND, stderr='private-raw-error', exit_code=1))
        self.assertEqual(latest['collection_state'], 'partial')
        self.assertEqual(latest['data']['lab'], first['data']['lab'])
        self.assertEqual(latest['data']['own']['gpus'], 2)
        check = latest['data']['checks']['lab_jobs']
        self.assertEqual((check['state'], check['last_success_at'], check['last_attempt_at']),
                         ('error', FIRST, SECOND))
        self.assertTrue(any('lab_jobs' in message for message in latest['diagnostics']))
        self.assertNotIn('private-raw-', self.cache.read_text())

    def test_cluster_snapshot_survives_restart_and_malformed_response_while_lab_updates(self):
        row = dict(user='outside', partition='gpu1', running=1, pending=2, cpus=16, gpus=2,
                   models={'l40s': 2}, pending_cpus=32, pending_gpus=4)
        cluster = dict(rows=[row], other_records=1)
        first = self.refresh(self.dashboard(), 'compute',
                             cluster_users=reading(json.dumps(cluster), notes=['private-note']))
        self.assertEqual(first['data']['cluster'], cluster)
        self.assertIsNone(first['data']['lab'])
        self.assertIsNone(first['data']['own'])
        self.assertIsNone(first['data']['nodes'])
        self.assertEqual(first['collection_state'], 'partial')
        restarted = self.dashboard()
        malformed = dict(cluster, rows=[dict(row, command='private-raw-command')])
        current = self.refresh(restarted, 'compute',
                               cluster_users=reading(json.dumps(malformed), SECOND),
                               lab_jobs=reading(report('{"jobs":[]}'), SECOND))
        self.assertEqual(current['data']['cluster'], cluster)
        self.assertEqual(current['data']['lab']['members'], MEMBERS)
        self.assertEqual(current['data']['checks']['lab_jobs']['last_success_at'], SECOND)
        check = current['data']['checks']['cluster_users']
        self.assertEqual((check['state'], check['last_success_at'], check['last_attempt_at']),
                         ('error', FIRST, SECOND))
        self.assertEqual(check['error'], 'Invalid cluster_users response')
        self.assertIsNone(restarted.collect.readings['compute']['cluster_users']['stdout'])
        for text in (self.cache.read_text(), json.dumps(restarted.collect.readings),
                     json.dumps(restarted.collect.observations)):
            self.assertNotIn('private-', text)

    def test_first_cluster_timeout_keeps_personal_reading_and_distinguishes_empty_recovery(self):
        dashboard = self.dashboard()
        failed = reading('private-partial-result', stderr='private-log', timed_out=True, exit_code=124)
        first = self.refresh(dashboard, 'compute', jobs=reading('{"jobs":[]}'), cluster_users=failed)
        self.assertEqual(first['collection_state'], 'partial')
        self.assertIsNone(first['data']['cluster'])
        self.assertEqual(first['data']['own']['rows'], [])
        self.assertIsNone(first['data']['checks']['cluster_users']['last_success_at'])
        self.assertIn('timed out', first['data']['checks']['cluster_users']['error'])
        self.assertNotIn('private-', self.cache.read_text())
        self.clock += 60
        updated = self.refresh(dashboard, 'compute', jobs=reading('', SECOND, exit_code=1),
                               cluster_users=reading(EMPTY_CLUSTER, SECOND))
        self.assertEqual(updated['data']['cluster'], dict(rows=[], other_records=0))
        self.assertEqual(updated['data']['checks']['cluster_users']['last_success_at'], SECOND)
        self.assertEqual(updated['data']['checks']['jobs']['last_success_at'], FIRST)
        self.assertIsNone(dashboard.collect.readings['compute']['cluster_users']['stdout'])

    def test_private_roster_applies_only_to_matching_account_and_group(self):
        path = self.cache.with_name('config.json')
        private = path.with_name('former-members.local.json')
        private.write_text(json.dumps(dict(account='alice', group='team', members=[PAST])))
        for alternate in (dict(account='other'), dict(lab_group='other')):
            self.assertNotIn('former_members', with_former_members(dict(self.config, **alternate), path))
        self.assertEqual(with_former_members(self.config, path)['former_members'], [PAST])
        self.assertNotIn('former_members', self.config)
        private.write_text(json.dumps(dict(account='alice', group='team', members=[dict(PAST, id='27')])))
        with self.assertRaises(ValueError):
            with_former_members(self.config, path)

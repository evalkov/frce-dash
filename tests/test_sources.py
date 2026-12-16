import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from frce_dashboard.cluster_users import cluster_users_argv
from frce_dashboard.collector import load_config
from frce_dashboard.lab_slurm import lab_queue_argv
from frce_dashboard.service import Dashboard
from frce_dashboard.sources import Sources


ROOT = Path(__file__).resolve().parents[1]


def response(stdout, at='2026-12-09T19:00:00+00:00', stderr=''):
    return dict(stdout=stdout, stderr=stderr, exit_code=0, timed_out=False, observed_at=at, duration_ms=1)


def job(job_id, account, folder):
    return dict(job_id=job_id, user_name=account, current_working_directory=folder,
                job_state=['RUNNING'], tres_alloc_str='cpu=4,gres/gpu=2',
                command='private-raw-command', environment=['private-raw-environment'])


class SourceTests(unittest.TestCase):
    def setUp(self):
        self.config = load_config(ROOT / 'tests/fixtures/config.json')
        self.sources = Sources(self.config)

    @patch('frce_dashboard.sources.collect_ssh')
    def test_malformed_success_preserves_previous_value_and_timestamp(self, ssh):
        node = dict(name='test-node', state=['IDLE'], cpus=8, alloc_cpus=0, effective_cpus=8,
                    real_memory=1000, alloc_memory=0, tres='cpu=8', tres_used='cpu=0', gres='', gres_used='')
        roster = [dict(name=self.config[k], id=i, label=self.config[k])
                  for i, k in enumerate(('account','service_account'), 1)]
        good = dict(nodes=response(json.dumps({'nodes': [node]})), jobs=response('{"jobs":[]}'),
                    lab_jobs=response(json.dumps(dict(members=roster, stdout='{"jobs":[]}'))),
                    cluster_users=response('{"rows":[],"other_records":0}'),
                    cryosparc_jobs=response('{"jobs":[]}'))
        ssh.return_value = good
        self.assertEqual(self.sources('compute')['collection_state'], 'ok')
        ssh.return_value = dict(good, nodes=response('NOT JSON', at='2026-12-09T19:01:00+00:00'))
        result = self.sources('compute')
        self.assertEqual(result['collection_state'], 'partial')
        check = result['data']['checks']['nodes']
        self.assertEqual(check['state'], 'error')
        self.assertEqual(check['last_success_at'], good['nodes']['observed_at'])
        self.assertEqual(result['data']['nodes'][0]['name'], 'test-node')

    @patch('frce_dashboard.sources.collect_ssh')
    def test_exact_no_mirror_diagnostic_is_success_but_other_stderr_is_not(self, ssh):
        fixtures = ROOT / 'tests' / 'fixtures'
        batch = {key: response((fixtures / f'beegfs-{key}.txt').read_text()) for key in
                 ('pools', 'storage_targets', 'metadata_targets', 'metadata_nodes', 'management', 'mirrors')}
        batch['mount'] = response(json.dumps(dict(state='ok', filesystem_type='beegfs', readable=True, searchable=True,
                                                 total_bytes='100', used_bytes='50', available_bytes='50', reserved_bytes='0')))
        batch['mirrors']['stderr'] = 'No mirror buddy groups defined.\n'
        ssh.return_value = batch
        result = self.sources('beegfs')
        self.assertEqual(result['collection_state'], 'ok')
        self.assertEqual(result['data']['checks']['mirrors']['state'], 'ok')
        batch['mirrors']['stderr'] = 'Cannot connect to management\n'
        result = self.sources('beegfs')
        self.assertEqual(result['collection_state'], 'partial')
        self.assertEqual(result['data']['health'], 'unknown')

    def test_every_probe_has_fixed_arguments_and_targets_only_configured_locations(self):
        commands = self.sources.commands('filesystems')
        self.assertEqual({key for key, _ in commands}, {row['id'] for row in self.config['locations']})
        for key, argv in commands:
            self.assertEqual(argv[:3], ['python3', '-I', '-c'])
            self.assertIn(argv[-3], [row['path'] for row in self.config['locations']])

    @patch('frce_dashboard.sources.collect_ssh')
    def test_restart_keeps_cached_personal_usage_when_job_query_fails(self, ssh):
        node = dict(name='n', state=['IDLE'], cpus=8, alloc_cpus=0, effective_cpus=8,
                    real_memory=1000, alloc_memory=0, tres='cpu=8', tres_used='cpu=0')
        jobs = {'jobs':[job(10, self.config['account'], '/home/user')]}
        ssh.return_value = dict(nodes=response(json.dumps({'nodes':[node]})), jobs=response(json.dumps(jobs)),
                                cryosparc_jobs=response('{"jobs":[]}'))
        previous = self.sources('compute')
        previous['data']['own'].pop('rows', None)  # A cache written before job details were available.
        previous['data'].pop('cluster', None)
        restarted = Sources(self.config)
        restarted.seed({'compute':previous})
        unreachable = response('', at='2026-12-09T20:00:00+00:00', stderr='SSH unreachable')
        ssh.return_value = dict(ssh.return_value, jobs=unreachable, cluster_users=unreachable)
        result = restarted('compute')
        self.assertEqual(result['data']['own']['gpus'], 2)
        self.assertNotIn('rows', result['data']['own'])
        self.assertIsNone(result['data']['cluster'])
        self.assertIsNone(result['data']['checks']['cluster_users']['last_success_at'])
        self.assertEqual(result['data']['checks']['jobs']['last_success_at'], '2026-12-09T19:00:00+00:00')
        self.assertEqual(result['collection_state'], 'partial')

    @patch('frce_dashboard.sources.collect_ssh')
    def test_compute_batch_uses_configured_accounts_and_group_and_filters_before_caching(self, ssh):
        config = dict(self.config, account='alice', service_account='labsvc', beegfs_path='/lab')
        sources = Sources(config)
        ssh.return_value = dict(
            nodes=response('', stderr='Nodes unavailable'),
            jobs=response(json.dumps({'jobs':[job(1,'alice','/home/alice'), job(2,'bob','/home/other')]})),
            cryosparc_jobs=response(json.dumps({'jobs':[job(3,'labsvc','/lab/projects/P1/J1'),
                                                       job(4,'labsvc','/lab-private/secret-project')]})))
        with tempfile.TemporaryDirectory() as folder:
            cache = Path(folder)/'cache.json'
            dashboard = Dashboard(config, cache, collect=sources)
            try:
                dashboard.refresh(True, ['compute'])
                dashboard.wait()
                snapshot = dashboard.snapshot()
            finally:
                dashboard.close()
            self.assertEqual(snapshot['service_account'], 'labsvc')
            section = snapshot['sections']['compute']
            self.assertEqual(section['collection_state'], 'partial')
            data = section['data']
            self.assertIsNone(data['nodes'])
            self.assertIsNone(data['scheduler_update'])
            self.assertEqual(data['checks']['nodes']['state'], 'error')
            for field, account in [('own','alice'), ('cryosparc','labsvc')]:
                self.assertEqual(data[field]['account'], account)
                self.assertEqual(len(data[field]['rows']), 1)
                self.assertEqual(data[field]['gpus'], 2)
            for text in (cache.read_text(), json.dumps(sources.readings)):
                self.assertNotIn('private-raw-', text)
                self.assertNotIn('secret-project', text)
                self.assertNotIn('/home/other', text)
        ssh.assert_called_once()
        host, tasks = ssh.call_args.args
        self.assertEqual(host, config['hosts']['compute'])
        self.assertEqual(sum(task['key']=='cluster_users' for task in tasks), 1)
        self.assertEqual({task['key']:task['argv'] for task in tasks},
                         {'nodes':['scontrol','--json','show','nodes'],
                          'jobs':['squeue','--json','--user=alice'],
                          'cryosparc_jobs':['squeue','--json','--user=labsvc'],
                          'lab_jobs':lab_queue_argv(config),
                          'cluster_users':cluster_users_argv()})

    @patch('frce_dashboard.sources.collect_ssh')
    def test_each_queue_keeps_its_own_timestamp_and_snapshot_across_errors_and_restart(self, ssh):
        first = '2026-12-09T19:00:00+00:00'
        second = '2026-12-09T19:01:00+00:00'
        third = '2026-12-09T19:02:00+00:00'
        service = job(3, self.config['service_account'], self.config['beegfs_path']+'/projects/P1/J1')
        personal = job(1, self.config['account'], '/home/me')
        ssh.return_value = dict(nodes=response('', first, stderr='Unavailable'),
                                jobs=response('', first, stderr='Queue unavailable'),
                                cryosparc_jobs=response(json.dumps({'jobs':[service]}), first))
        previous = self.sources('compute')
        self.assertEqual(previous['collection_state'], 'partial')
        self.assertIsNone(previous['data']['own'])
        self.assertIsNone(previous['data']['checks']['jobs']['last_success_at'])
        restarted = Sources(self.config)
        restarted.seed({'compute':previous})
        ssh.return_value = dict(nodes=response('', second, stderr='Unavailable'),
                                jobs=response(json.dumps({'jobs':[personal]}), second),
                                cryosparc_jobs=response('not-json', second))
        current = restarted('compute')
        data = current['data']
        self.assertEqual(data['cryosparc'], previous['data']['cryosparc'])
        self.assertEqual(data['checks']['jobs']['last_success_at'], second)
        self.assertEqual(data['checks']['cryosparc_jobs']['state'], 'error')
        self.assertEqual(data['checks']['cryosparc_jobs']['last_success_at'], first)
        self.assertEqual(data['checks']['cryosparc_jobs']['last_attempt_at'], second)
        ssh.return_value = dict(nodes=response('', third, stderr='Unavailable'),
                                jobs=response('', third, stderr='private-raw-diagnostic'),
                                cryosparc_jobs=response('{"jobs":[]}', third))
        updated = restarted('compute')
        self.assertEqual(updated['data']['own'], data['own'])
        self.assertEqual(updated['data']['checks']['jobs']['last_success_at'], second)
        self.assertEqual(updated['data']['checks']['cryosparc_jobs']['last_success_at'], third)
        self.assertEqual(updated['data']['cryosparc']['rows'], [])
        self.assertNotIn('private-raw-diagnostic', json.dumps(updated))

    @patch('frce_dashboard.sources.collect_ssh')
    def test_restart_keeps_target_capacity_when_only_target_command_fails(self, ssh):
        fixtures = ROOT / 'tests' / 'fixtures'
        batch = {key: response((fixtures / f'beegfs-{key}.txt').read_text()) for key in
                 ('pools', 'storage_targets', 'metadata_targets', 'metadata_nodes', 'management', 'mirrors')}
        batch['mount'] = response(json.dumps(dict(state='ok', filesystem_type='beegfs', readable=True, searchable=True,
                                                 total_bytes='100', used_bytes='50', available_bytes='50', reserved_bytes='0')))
        ssh.return_value = batch
        previous = self.sources('beegfs')
        restarted = Sources(self.config)
        restarted.seed({'beegfs':previous})
        batch['storage_targets'] = response('', at='2026-12-09T20:00:00+00:00', stderr='Management timeout')
        result = restarted('beegfs')
        self.assertEqual(result['data']['pools'][0]['free_bytes'], previous['data']['pools'][0]['free_bytes'])
        self.assertEqual(len(result['data']['targets']), 10)
        self.assertEqual(result['data']['health'], 'unknown')
        self.assertEqual(result['data']['checks']['storage_targets']['last_success_at'], '2026-12-09T19:00:00+00:00')


if __name__ == '__main__':
    unittest.main()

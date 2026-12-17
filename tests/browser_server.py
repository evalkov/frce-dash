"""Serve the real setup and settings APIs using a disposable, offline profile."""

from datetime import datetime, timezone
from pathlib import Path
import sys
import tempfile
from threading import Thread
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from frce_dashboard.beegfs import normalize_beegfs, normalize_quotas
from frce_dashboard.inventory import inventory_path
from frce_dashboard.scan_import import build_inventory
from frce_dashboard.server import create_server
from frce_dashboard.settings import LocalDashboard, Profiles
from frce_dashboard.slurm import normalize_nodes, normalize_jobs
from test_beegfs import sample_inputs
from test_inventory import write_fixture, write_pool1_fixture


def node(number, model=''):
    spec = ',gres/gpu=4,gres/gpu:' + model + '=4' if model else ''
    cpus = 16 if model else 64
    used = ',gres/gpu=3,gres/gpu:' + model + '=3' if model else ''
    return dict(name=f'example{number}', state=['MIXED'], cpus=96, alloc_cpus=cpus, effective_cpus=96,
                partitions=['gpu' if model else 'norm'], real_memory=262144, alloc_memory=0,
                tres='cpu=96' + spec, tres_used=f'cpu={cpus}' + used, gres='gpu:'+model+':4' if model else '', gres_used='')


def quota_data(config, now):
    header = 'name,id,size,hard,files,hard\n'
    owner = f"{config['account']},101,2147483648,unlimited,5,unlimited\n"
    people = owner
    if config['service_account']:
        people += f"{config['service_account']},202,1073741824,unlimited,3,unlimited\n"
    texts = {f'users_{pool}': header + people for pool in (1, 2)}
    if config['lab_group']:
        for pool in (1, 2):
            texts[f'group_{pool}'] = header + f"{config['lab_group']},303,3221225472,unlimited,8,unlimited\n"
    data = normalize_quotas(texts, config)
    rows = [dict(q, delta=None) for k, q in data['pools']['1'].items() if k != 'lab' and q]
    data['usage_1'] = dict(observed_at=now, requested=len(rows), source='users_1', rows=rows,
                           used_bytes=str(sum(int(row['used_bytes']) for row in rows)), delta=None)
    return data, texts.keys()


class OfflineDashboard(LocalDashboard):
    def _open(self, config, monitor=None):
        dashboard = super()._open(config, monitor)
        if config.get('beegfs_path'):
            with tempfile.TemporaryDirectory() as folder:
                write_fixture(Path(folder), config['beegfs_path'])
                build_inventory(Path(folder), inventory_path(config, dashboard.cache_path),
                                config['beegfs_path'], '1234')
                write_pool1_fixture(Path(folder), config['beegfs_path'],
                                    [f'/private/{i:02d}' for i in range(50)] + ['/private/<img src=x>'])
                build_inventory(Path(folder), inventory_path(config, dashboard.cache_path, '1'),
                                config['beegfs_path'], '4321', '1')
        return dashboard

    def refresh(self, force=False, groups=None):
        return []

    def snapshot(self):
        status = super().snapshot()
        config = self.profiles.config
        now = datetime.now(timezone.utc).isoformat()

        def reading(key, data, checks=()):
            if data is not None:
                data['checks'] = {k: dict(state='ok', last_success_at=now, last_attempt_at=now)
                                  for k in checks}
            status['sections'][key].update(collection_state='ok', data=data, refreshing=False,
                                           last_success_at=now, last_attempt_at=now, diagnostics=[])

        nodes = normalize_nodes(dict(nodes=[node(1), node(2), node(3, 'h200'), node(4, 'l40s')]))
        nodes['own'] = normalize_jobs({'jobs': []}, config['account'])
        if config['service_account']:
            nodes['cryosparc'] = normalize_jobs({'jobs': []}, config['service_account'])
        reading('compute', nodes, ['nodes', 'jobs', 'cryosparc_jobs'])
        reading('quotas', *quota_data(config, now))
        raw, checks = sample_inputs()
        reading('beegfs', normalize_beegfs(raw, checks, config['capacity_thresholds']), checks)
        locations = [dict(row, account=config['account'], resolved_path=row['path'], state='ok',
                          backend='storage.example:/'+row['id'], mountpoint=row['path'],
                          filesystem_type='beegfs' if row['id']=='beegfs' else 'nfs',
                          readable=True, writable=True, searchable=True, owner_uid=101,
                          total_bytes=str(256*1024**3), used_bytes=str(64*1024**3),
                          available_bytes=str(192*1024**3), quota={'state':'unavailable'})
                     for row in config['locations']]
        reading('filesystems', {'locations': locations}, [row['id'] for row in locations])
        reading('policy', dict(account=config['account'], partitions=[], qos={}))
        return status


def main():
    login = dict(account='example_owner', home='/home/example_owner', groups=['example_team'],
                 scratch='/scratch/cluster_scratch/example_owner', locations=[], beegfs_path=None)
    with tempfile.TemporaryDirectory() as tmp, \
            patch('frce_dashboard.settings.discover_profile', return_value=login), \
            patch('frce_dashboard.pool_inventory._submit', return_value='7654'), \
            patch('frce_dashboard.pool_inventory._progress', return_value=dict(
                job='7654', state='running', checked=12345, matched=567, folders=50, gaps=1)), \
            patch('subprocess.Popen', side_effect=AssertionError('Offline browser test attempted a process')):
        dashboard = OfflineDashboard(Profiles(ROOT/'config.json', Path(tmp)/'latest.json'))
        assert dashboard.profiles.setup
        with create_server(dashboard, port=0) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                print(f'http://127.0.0.1:{server.server_port}', flush=True)
                sys.stdin.readline()
            finally:
                server.shutdown()
                thread.join()
                dashboard.close()


if __name__ == '__main__':
    main()

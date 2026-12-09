"""Connect the fixed read-only probes to their domain parsers."""

import json
import threading

from .collector import collect_ssh, merge_reading
from .slurm import normalize_nodes, normalize_jobs, normalize_policy


class Sources:
    def __init__(self, config):
        self.config = config
        self.readings = {}
        self.host_slots = threading.BoundedSemaphore(2)

    def commands(self, group):
        account = self.config['account']
        if group == 'compute':
            return [('nodes', ['scontrol', '--json', 'show', 'nodes']),
                    ('jobs', ['squeue', '--json', f'--user={account}'])]
        if group == 'policy':
            return [('partitions', ['scontrol', '--json', 'show', 'partitions']),
                    ('qos', ['sacctmgr', '-nP', 'show', 'qos', 'format=Name,MaxTRESPU,MaxJobsPU,Flags']),
                    ('associations', ['sacctmgr', '-nP', 'show', 'assoc', 'where', f'user={account}',
                                      'format=Cluster,Account,Partition,QOS,DefaultQOS,GrpTRES,MaxTRES'])]
        return []

    def __call__(self, group):
        commands = self.commands(group)
        if not commands:
            return dict(data=None, collection_state='unavailable', diagnostics=['Collector not connected yet'])
        host = self.config['hosts']['compute' if group in ('compute', 'policy') else 'storage']
        with self.host_slots:
            fresh = collect_ssh(host, [dict(key=key, argv=argv) for key, argv in commands])
        readings = self.readings.setdefault(group, {})
        for key, result in fresh.items():
            readings[key] = merge_reading(readings.get(key), result)
        checks = {key: {k: v for k, v in reading.items() if k != 'stdout'} for key, reading in readings.items()}
        diagnostics = [f"{key}: {r['error']}" for key, r in readings.items() if r['state'] != 'ok']

        def text(key):
            if readings[key]['stdout'] is None:
                raise ValueError(f'{key}: no successful reading available')
            return readings[key]['stdout']

        try:
            if group == 'compute':
                data = normalize_nodes(json.loads(text('nodes')))
                diagnostics.extend(data.pop('diagnostics', []))
                try:
                    data['own'] = normalize_jobs(json.loads(text('jobs')))
                    diagnostics.extend(data['own']['diagnostics'])
                except (ValueError, TypeError, KeyError) as exc:
                    data['own'] = None
                    diagnostics.append(str(exc))
            elif group == 'policy':
                data = normalize_policy(json.loads(text('partitions')), text('qos'), text('associations'), self.config['account'])
            data['checks'] = checks
        except (ValueError, TypeError, KeyError) as exc:
            return dict(data=None, collection_state='error', diagnostics=[*diagnostics, str(exc)])
        return dict(data=data, collection_state='partial' if diagnostics else 'ok', diagnostics=diagnostics)
